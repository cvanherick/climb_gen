"""Extract MediaPipe landmarks and measure visible contacts on The Way Up videos."""

import argparse
import csv
import hashlib
import json
import math
import re
from collections import Counter
from pathlib import Path

from collect_tb2_media import DEFAULT_OUTPUT, write_json

LIMBS = {"lh": "left_hand", "rh": "right_hand", "lf": "left_foot", "rf": "right_foot"}
CONTACT_POINTS = {"lh": (15, 17, 19), "rh": (16, 18, 20), "lf": (31,), "rf": (32,)}
FPS = 25


def load_contacts(path, hold_count):
    by_frame = {}
    with path.open(newline="", encoding="utf-8-sig") as stream:
        reader = csv.reader(stream)
        next(reader)
        for label, first, last, occluded in reader:
            match = re.fullmatch(r"(lh|rh|lf|rf)\s*(\d+|w|\(wrong hold\))", label.strip())
            if not match:
                raise ValueError(f"{path}:{reader.line_num}: invalid contact label {label!r}")
            limb, value = match.groups()
            hold = int(value) if value.isdigit() else None
            contact_type = "hold" if hold is not None else "wall" if value == "w" else "off_route_hold"
            if hold is not None and not 0 <= hold < hold_count:
                raise ValueError(f"{path}: hold {hold} is outside the annotated route")
            hidden = set()
            for span in occluded.split(","):
                if span.strip():
                    a, _, b = span.strip().partition("-")
                    hidden.update(range(int(a), int(b or a) + 1))
            for frame in range(int(first), int(last) + 1):
                by_frame.setdefault(frame, []).append((limb, hold, frame in hidden, contact_type))
    return by_frame


def confidence(point):
    return min(point.visibility, point.presence)


def endpoint(pose, limb, width, height):
    points = [pose[index] for index in CONTACT_POINTS[limb]]
    if min(confidence(point) for point in points) < .45:
        return None
    weights = (.28, .36, .36) if len(points) == 3 else (1,)
    return (
        sum(weight * p.x * width for p, weight in zip(points, weights)),
        sum(weight * p.y * height for p, weight in zip(points, weights)),
    )


def box_distance(point, hold):
    upper, lower = hold["topLeftCorner"], hold["bottomRightCorner"]
    x, y = point
    return math.hypot(max(0, upper["x"] - x, x - lower["x"]),
                      max(0, upper["y"] - y, y - lower["y"]))


def track_clip(clip, root, output, model, stride, mp, cv2):
    annotations = [root / path for path in clip["annotations"]]
    holds = json.loads(annotations[1].read_text())["holds"]
    contacts = load_contacts(annotations[0], len(holds))
    stats = Counter()
    cap = cv2.VideoCapture(str(root / clip["video"]))
    if not cap.isOpened() or abs(cap.get(cv2.CAP_PROP_FPS) - FPS) > .01:
        cap.release()
        raise ValueError(f"expected a {FPS} FPS compact video for {clip['sequence_id']}")
    options = mp.tasks.vision.PoseLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=str(model)),
        running_mode=mp.tasks.vision.RunningMode.VIDEO,
    )
    temporary = output.with_suffix(".part")
    try:
        with mp.tasks.vision.PoseLandmarker.create_from_options(options) as tracker, temporary.open("w") as writer:
            index = -1
            while cap.grab():
                index += 1
                if index % stride:
                    continue
                ok, frame = cap.retrieve()
                if not ok:
                    continue
                height, width = frame.shape[:2]
                if (width, height) != (720, 1280):
                    raise ValueError("the contact boxes require compact 720×1280 video")
                image = mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
                result = tracker.detect_for_video(image, index * (1000 // FPS))
                image_pose = result.pose_landmarks[0] if result.pose_landmarks else None
                world_pose = result.pose_world_landmarks[0] if result.pose_world_landmarks else None
                stats["frames"] += 1
                stats["pose_frames"] += int(image_pose is not None)
                active = []
                for limb, hold, hidden, contact_type in contacts.get(index, []):
                    label = {"limb": LIMBS[limb], "hold_index": hold, "occluded": hidden}
                    if contact_type == "off_route_hold":
                        label["type"] = contact_type
                    active.append(label)
                    if hold is None or hidden:
                        continue
                    tag = "hand" if limb.endswith("h") else "foot"
                    stats[f"{tag}_visible_contacts"] += 1
                    position = endpoint(image_pose, limb, width, height) if image_pose else None
                    if position is None:
                        continue
                    stats[f"{tag}_confident_contacts"] += 1
                    if box_distance(position, holds[hold]) <= 15:
                        stats[f"{tag}_within_15px"] += 1

                def encode(points):
                    if points is None:
                        return None
                    return [[round(p.x, 5), round(p.y, 5), round(p.z, 5), round(float(confidence(p)), 4)]
                            for p in points]

                writer.write(json.dumps({
                    "frame": index, "t_sec": index / FPS,
                    "image_landmarks": encode(image_pose), "body_relative_landmarks_m": encode(world_pose),
                    "annotated_contacts": active,
                }, separators=(",", ":"), allow_nan=False) + "\n")
        if not stats["frames"]:
            raise ValueError(f"no frames decoded in {clip['video']}")
        temporary.replace(output)
    finally:
        cap.release()
        temporary.unlink(missing_ok=True)
    return dict(stats)


def run(manifest, model, output, limit, stride, sequences=None):
    import cv2
    import mediapipe as mp

    payload = json.loads(manifest.read_text())
    if payload.get("schema_version") != 1:
        raise ValueError("unsupported Way Up manifest")
    available = payload["clips"]
    if sequences and not sequences <= {clip["sequence_id"] for clip in available}:
        raise ValueError("one or more requested sequences are missing from the manifest")
    clips = [clip for clip in available if not sequences or clip["sequence_id"] in sequences][:limit]
    output.mkdir(parents=True, exist_ok=True)
    report = {"benchmark": "The Way Up visible annotated contacts", "metric": "within 15 pixels of annotated hold box",
              "model": model.name, "model_sha256": hashlib.sha256(model.read_bytes()).hexdigest(), "frame_stride": stride,
              "clips": [], "totals": {}}
    totals = Counter()
    for clip in clips:
        if clip["source"]["rights"].get("training_permitted") is not True:
            raise ValueError(f"missing permission for {clip['sequence_id']}")
        sequence_id = clip["sequence_id"]
        if sequence_id != Path(sequence_id).name:
            raise ValueError("invalid sequence ID")
        path = output / (sequence_id + ".jsonl")
        stats = track_clip(clip, manifest.parent, path, model, stride, mp, cv2)
        totals.update(stats)
        report["clips"].append({**clip, "landmarks": path.name, "stats": stats})
        report["totals"] = dict(totals)
        write_json(output / "report.json", report)
        print(f"{sequence_id}: {stats.get('pose_frames', 0)}/{stats['frames']} tracked frames", flush=True)
    print(json.dumps(report["totals"], indent=2), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_OUTPUT / "way-up/manifest.json")
    parser.add_argument("--model", type=Path, required=True, help="Local MediaPipe Pose Landmarker .task file")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT / "way-up-poses")
    parser.add_argument("--clips", type=int, default=4, help="Number of available clips to process")
    parser.add_argument("--stride", type=int, default=2, help="Take every Nth source frame")
    parser.add_argument("--sequences", help="Comma-separated sequence IDs from the manifest")
    args = parser.parse_args()
    if args.clips < 1 or args.stride < 1:
        parser.error("--clips and --stride must be positive")
    run(args.manifest, args.model, args.output, args.clips, args.stride,
        set(args.sequences.split(",")) if args.sequences else None)


if __name__ == "__main__":
    main()

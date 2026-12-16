"""Discover Kilter board clips and cache research-only human pose annotations."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import math
from pathlib import Path
import re
from time import sleep
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from collect_tb2_media import DEFAULT_OUTPUT, HEADERS, write_json

DATASET = "https://huggingface.co/datasets/knightnemo/kilter-climb-real2sim"
REVISION = "ce5449e0c9908af77e9cd2d6209a45e354b97b18"
BASE = f"{DATASET}/resolve/{REVISION}/"
ANNOTATIONS = ("human_smplx.npz", "contacts.json", "wall.json", "calib.json", "metrics.json")
MIB = 1024**2


def get_file(out, relative, limit):
    path = out / relative
    stamp = path.with_name(path.name + ".sha256")
    if path.is_file() and stamp.is_file():
        digest = sha256(path.read_bytes()).hexdigest()
        if stamp.read_text().strip() == digest:
            return {"path": relative, "bytes": path.stat().st_size, "sha256": digest}
    path.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(3):
        try:
            with urlopen(Request(BASE + relative, headers=HEADERS), timeout=30) as reply:
                data = reply.read(limit + 1)
            if len(data) > limit or len(data) == 0:
                raise ValueError(f"{relative} exceeds its size limit or is empty")
            break
        except OSError as exc:
            if attempt == 2 or (isinstance(exc, HTTPError) and exc.code not in {429, 500, 502, 503, 504}):
                raise
            sleep(2 ** attempt)
    digest = sha256(data).hexdigest()
    temp = path.with_suffix(path.suffix + ".part")
    temp.write_bytes(data)
    temp.replace(path)
    stamp.write_text(digest + "\n")
    return {"path": relative, "bytes": len(data), "sha256": digest}


def discover(out, angle, tolerance):
    for file in ("LICENSE.md", "metadata.jsonl"):
        get_file(out, file, MIB)
    catalogue = [json.loads(line) for line in (out / "metadata.jsonl").read_text().splitlines() if line.strip()]
    ranked = sorted(catalogue, key=lambda x: (abs((x.get("climb_angle_deg") or 0) - angle), -x.get("score_human", 0), x["id"]))
    seen = set()
    records = []
    for record in ranked:
        clip = record["id"]
        if not re.fullmatch(r"[a-zA-Z0-9_-]{5,80}", clip):
            raise ValueError(f"Unsupported clip id {clip!r}")
        source = record.get("source_url") or clip
        frames, fps = record.get("frames") or 0, record.get("fps") or 0
        difference = abs((record.get("climb_angle_deg") or 0) - angle)
        exclusion = ("duplicate source" if source in seen else
                     "wall angle outside requested range" if difference > tolerance else
                     "quality below good" if record.get("quality") != "good" else None)
        seen.add(source)
        records.append({"id": clip, "source_url": record.get("source_url"), "platform": record.get("source_platform"),
                        "uploader": record.get("source_uploader"), "capture_date": None,
                        "upload_date": record.get("source_upload_date"), "camera_angle": None,
                        "board": "Kilter Board", "wall_angle_deg": record.get("climb_angle_deg"),
                        "route": record.get("climb_uuid"), "grade": record.get("climb_grade"), "style": None,
                        "frames": frames, "fps": fps, "duration": frames/fps if fps > 0 else None,
                        "resolution": [record.get("width"), record.get("height")],
                        "quality": record.get("quality"), "quality_score": record.get("score_human"),
                        "status": "excluded" if exclusion else "discovered", "exclusion_reason": exclusion})
    return records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT / "kilter-real2sim")
    parser.add_argument("--angle", type=float, default=40)
    parser.add_argument("--tolerance", type=float, default=5)
    parser.add_argument("--clips", type=int, default=24)
    parser.add_argument("--budget-mib", type=int, default=100)
    parser.add_argument("--workers", type=int, default=3, choices=range(1, 7))
    parser.add_argument("--discover-only", action="store_true")
    args = parser.parse_args()
    if not math.isfinite(args.angle) or not math.isfinite(args.tolerance) or args.tolerance < 0 or args.clips < 1 or args.budget_mib < 3:
        parser.error("Use a finite angle, nonnegative tolerance, and positive clip and storage bounds")
    records = discover(args.output, args.angle, args.tolerance)
    manifest = {"schema_version": 1, "source": {"dataset": "Kilter Climb Real2Sim", "url": DATASET,
                "version": REVISION, "license": f"{BASE}LICENSE.md", "permitted_use": "local research on derived annotations",
                "training_eligible": "research only", "redistribution_eligible": False,
                "attribution": "Cite the repository and retain original uploader credit",
                "video_acquisition": False}, "clips": records}
    manifest_path = args.output / "manifest.json"
    if manifest_path.is_file():
        previous = {x["id"]: x for x in json.loads(manifest_path.read_text())["clips"]}
        for row in records:
            prior = previous.get(row["id"], {})
            if prior.get("status") == "acquired":
                row["assets"] = prior["assets"]
                if row["status"] == "discovered":
                    row["status"] = "acquired"
    write_json(manifest_path, manifest)
    if args.discover_only:
        print(f"Indexed {len(records)} recordings without downloading footage or annotations")
        return
    # Reserve the worst-case per clip. Cached entries are verified by checksum too.
    per_clip = 3 * MIB
    limit = min(args.clips, (args.budget_mib*MIB - MIB)//per_clip)
    selected = [row for row in records if row["exclusion_reason"] is None][:limit]
    def acquire(row):
        folder = f"clips/{row['id']}/"
        try:
            assets = [get_file(args.output, folder + name, (2*MIB if name.endswith(".npz") else MIB//4))
                      for name in ANNOTATIONS]
            return {"status": "acquired", "assets": assets}
        except (OSError, ValueError) as exc:
            return {"status": "failed", "exclusion_reason": str(exc)}
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for row, result in zip(selected, pool.map(acquire, selected)):
            row.update(result)
            write_json(manifest_path, manifest)
            print(f"{row['id']}: {row['status']}", flush=True)
    print(f"{sum(r['status'] == 'acquired' for r in records)} research recordings cached")


if __name__ == "__main__":
    main()

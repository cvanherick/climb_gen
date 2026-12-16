"""Build confidence-filtered climbing movement windows and a compact replay library."""

import argparse
from collections import Counter, defaultdict
import csv
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import subprocess

import numpy as np

from collect_tb2_media import DEFAULT_OUTPUT, ROOT, write_json

LIMBS = {"lh": "leftHand", "rh": "rightHand", "lf": "leftFoot", "rf": "rightFoot"}
KILTER_LIMBS = {"left_hand": "leftHand", "right_hand": "rightHand", "left_foot": "leftFoot", "right_foot": "rightFoot"}
SMPLX = ("pelvis", "leftHip", "rightHip", "lumbar", "leftKnee", "rightKnee", "thoracic",
         "leftAnkle", "rightAnkle", "ribCage", "leftFoot", "rightFoot", "neck", "leftClavicle",
         "rightClavicle", "head", "leftShoulder", "rightShoulder", "leftElbow", "rightElbow", "leftWrist", "rightWrist")
IMAGE_JOINTS = {"head": 0, "leftShoulder": 11, "rightShoulder": 12, "leftElbow": 13, "rightElbow": 14,
                "leftWrist": 15, "rightWrist": 16, "leftHip": 23, "rightHip": 24, "leftKnee": 25,
                "rightKnee": 26, "leftAnkle": 27, "rightAnkle": 28, "leftHeel": 29, "rightHeel": 30,
                "leftFoot": 31, "rightFoot": 32}
SAMPLE_COUNT = 9


def load_catalogue(path):
    return json.loads(path.read_text())["clips"]


def read_way_contacts(path, fps):
    contacts = []
    with path.open(newline="", encoding="utf-8-sig") as stream:
        for label, start, end, hidden in list(csv.reader(stream))[1:]:
            match = re.fullmatch(r"(lh|rh|lf|rf)\s*(\d+|w|\(wrong hold\))", label.strip())
            if not match:
                continue
            limb, hold = match.groups()
            contacts.append({"limb": LIMBS[limb], "id": hold, "start": int(start)/fps, "end": int(end)/fps,
                             "source": "manual", "occlusion_annotation": bool(hidden)})
    return contacts


def way_up_sequences(manifest, poses):
    for clip in load_catalogue(manifest):
        if clip["source"]["license"] != "CC-BY-4.0" or not clip["source"]["rights"]["training_permitted"]:
            continue
        usage, routes, _ = (manifest.parent / relative for relative in clip["annotations"])
        holds = {}
        for index, hold in enumerate(json.loads(routes.read_text())["holds"]):
            a, b = hold["topLeftCorner"], hold["bottomRightCorner"]
            holds[str(index)] = [(a["x"]+b["x"])/2, -(a["y"]+b["y"])/2, 0]
        pose_path = poses / (clip["sequence_id"] + ".jsonl")
        poses_raw = [json.loads(row) for row in pose_path.read_text().splitlines()] if pose_path.is_file() else []
        timestamps, pelvis, quality, joints, joint_quality = [], [], [], [], []
        torso_scales = []
        for row in poses_raw:
            landmarks = np.asarray(row["image_landmarks"] or [], dtype=float)
            if landmarks.shape != (33, 4):
                continue
            neck, hips = landmarks[[11, 12]], landmarks[[23, 24]]
            timestamps.append(row["t_sec"])
            xy = hips[:, :2].mean(axis=0) * [720, -1280]
            pelvis.append([*xy, 0])
            quality.append(float(min(hips[:, 3])))
            visible = landmarks[list(IMAGE_JOINTS.values())]
            joints.append(visible[:, :2]*[720,-1280])
            joint_quality.append(visible[:, 3])
            if min(np.concatenate([hips[:, 3], neck[:, 3]])) > .55:
                torso_scales.append(float(np.linalg.norm((neck[:, :2].mean(axis=0)-hips[:, :2].mean(axis=0))*[720,1280])))
        if not torso_scales:
            continue
        yield {"id": clip["sequence_id"], "group": clip["participant_group"], "route": clip["sequence_id"].split("-")[-1],
               "source": "way-up", "license": "CC-BY-4.0", "deploy": True, "angle": 0,
               "coordinates": "image pixels, +Y up; depth unavailable", "holds": holds,
               "contacts": read_way_contacts(usage, 25), "times": np.asarray(timestamps), "root": np.asarray(pelvis),
               "quality": np.asarray(quality), "joint_names": list(IMAGE_JOINTS), "joints": np.asarray(joints),
               "joint_quality": np.asarray(joint_quality), "scale": float(np.median(torso_scales)), "frames": len(poses_raw)}


def kilter_sequences(manifest):
    digests = set()
    for clip in load_catalogue(manifest):
        if clip["status"] != "acquired":
            continue
        base = manifest.parent / "clips" / clip["id"]
        payload = (base / "human_smplx.npz").read_bytes()
        digest = sha256(payload).hexdigest()
        if digest in digests:
            continue
        digests.add(digest)
        calibration = json.loads((base / "calib.json").read_text())
        quality = json.loads((base / "metrics.json").read_text())["human"]
        if not calibration.get("ok") or quality.get("reproj_frac", 1) > .025:
            continue
        panel = next(f for f in json.loads((base / "wall.json").read_text())["facets"] if f["id"] == "panel")
        # The upstream frame stores one world-space board axis per column.
        basis, origin = np.array(panel["frame"]), np.array(panel["origin"])
        if not np.allclose(basis.T @ basis,np.eye(3),atol=1e-4) or np.linalg.det(basis)<.99:
            raise ValueError(f"Invalid Kilter board frame for {clip['id']}")
        labels = json.loads((base / "contacts.json").read_text())
        with np.load(base / "human_smplx.npz", allow_pickle=False) as pose:
            fps = float(pose["fps"])
            points = (pose["joints_world"] - origin) @ basis
            valid = pose["valid"] & np.isfinite(points).all(axis=(1,2))
            if not (0 < fps <= 240) or valid.mean() < .7:
                continue
            scale = np.linalg.norm(points[valid,12] - points[valid,0],axis=1)
            if not .28 < np.median(scale) < .75:
                continue
            contacts = [{"limb": KILTER_LIMBS[c["effector"]], "id": c["hold"], "start": c["t0"]/fps,
                         "end": c["t1"]/fps, "source": "inferred"} for c in labels["contacts"] if c["effector"] in KILTER_LIMBS]
            yield {"id": clip["id"], "group": clip.get("uploader") or clip["id"], "route": clip.get("route"),
                   "source": "kilter-real2sim", "license": "research-only", "deploy": False,
                   "angle": clip["wall_angle_deg"], "coordinates": "panel metres (+X across, +Y up, +Z toward climber)",
                   "holds": {h["id"]:((np.array(h["p"])-origin) @ basis).tolist() for h in labels["holds"]},
                   "contacts": contacts, "times": np.arange(len(points))/fps, "root": points[:,0],
                   "joints": points, "joint_names": SMPLX, "joint_quality": np.repeat(valid[:,None],len(SMPLX),axis=1),
                   "rotations": pose["body_pose"].reshape(-1,21,3),
                   "hold_normals": {h["id"]:(np.array(h["n"]) @ basis).tolist() for h in labels["holds"]},
                   "quality": valid.astype(float), "scale": float(np.median(scale)), "frames": len(points)}


def joint_samples(sequence,query):
    times=sequence["times"]
    indices=np.clip(np.searchsorted(times,query),1,len(times)-1)
    result=[]
    for when,i in zip(query,indices):
        if abs(times[i-1]-when)<abs(times[i]-when):
            i-=1
        if abs(times[i]-when)>.12:
            continue
        positions={name:[round(float(v),5) for v in p] for name,p,c in
                   zip(sequence["joint_names"],sequence["joints"][i],sequence["joint_quality"][i])
                   if c>=.6 and np.isfinite(p).all()}
        frame={"time":round(float(times[i]),5),"joints":positions}
        if "rotations" in sequence and sequence["quality"][i]>=.6:
            frame["local_axis_angle_rad"]={name:[round(float(v),5) for v in rotation] for name,rotation in
                                          zip(SMPLX[1:],sequence["rotations"][i]) if np.isfinite(rotation).all()}
        if positions and (not result or result[-1]["time"]!=frame["time"]):
            result.append(frame)
    return result


def normalize_window(sequence, old, new):
    holds, scale = sequence["holds"], sequence["scale"]
    limb = old["limb"]
    release, catch = old["end"], new["start"]
    duration = catch-release
    if old["id"] == new["id"] or old["id"] not in holds or new["id"] not in holds or not .16 <= duration <= 2.6:
        return None
    anchors = [c for c in sequence["contacts"] if c["limb"] != limb and c["id"] in holds
               and c["start"] <= release+.04 and c["end"] >= catch-.04]
    if len({c["limb"] for c in anchors}) < 2:
        return None
    direction = -1 if limb.startswith("left") else 1
    source, target = np.asarray(holds[old["id"]]), np.asarray(holds[new["id"]])
    delta = (target-source)/scale
    if np.linalg.norm(delta[:2]) < .11 or np.linalg.norm(delta) > 3.4:
        return None
    support = np.asarray([holds[c["id"]] for c in anchors]).mean(axis=0)
    support_delta = (support-source)/scale
    kind="hand" if limb.endswith("Hand") else "foot"
    category = ("match" if any(c["id"] == new["id"] for c in anchors) else
                "cross" if delta[0]*direction < -.55 else
                "high" if kind=="foot" and delta[1] > .55 else
                "long" if math.hypot(*delta[:2])>1.08 else "controlled")
    prep_time=min(.34,max(.18,.43*duration))
    settle_time=min(.34,max(.18,.37*duration))
    before, after=release-prep_time,catch+settle_time
    times=sequence["times"]
    valid=(sequence["quality"]>=.60)&(times>=before-.12)&(times<=after+.12)
    stamps=times[valid]
    query=np.linspace(before, after, SAMPLE_COUNT)
    if len(stamps)<5 or stamps[0]>before+.05 or stamps[-1]<after-.05 or np.diff(stamps).max()>.25:
        return None
    positions=sequence["root"][valid]
    result=np.stack([np.interp(query,stamps,positions[:,axis]) for axis in range(3)],axis=1)
    if not np.isfinite(result).all() or np.max(np.linalg.norm(np.diff(result, axis=0),axis=1))/scale>.9:
        return None
    # The measured root path is stored as a residual around a chord. This
    # preserves the direction/timing of shifts without carrying absolute body or hold positions.
    chord=np.linspace(result[0],result[-1],SAMPLE_COUNT)
    residual=((result-chord)/scale)*[direction,1,1]
    def anchor(contact):
        return {**contact,"position":holds[contact["id"]],"normal":sequence.get("hold_normals",{}).get(contact["id"])}
    return {"kind": kind, "category": category, "limb": limb, "window_ms": round(1000*(after-before)),
            "phase": [round(1000*prep_time),round(1000*duration),round(1000*settle_time)],
            "geometry": [round(float(v),3) for v in [delta[0]*direction,delta[1],support_delta[0]*direction,support_delta[1]]],
            "root_residual": np.clip(np.rint(100*residual),-55,55).astype(int).tolist(),
            "release": release, "catch": catch, "supports": sorted({c["limb"] for c in anchors}),
            "contacts": [anchor(c) for c in [old,new,*anchors]],
            "body_scale":round(scale,5),"joint_samples":joint_samples(sequence,query),
            "quality": round(float(sequence["quality"][valid].mean()),3)}


def movements(sequence):
    previous = {}
    for contact in sorted(sequence["contacts"], key=lambda row: row["start"]):
        limb = contact["limb"]
        prior = previous.get(limb)
        previous[limb] = contact
        if prior and prior["end"] <= contact["start"]:
            row = normalize_window(sequence,prior,contact)
            if row:
                yield row


def build(sequences):
    rows, stats = [], defaultdict(lambda: {"clips": 0, "frames": 0, "groups": set(), "routes": set(), "angles": Counter(),
                                          "categories": Counter()})
    for sequence in sequences:
        source = sequence["source"]
        record = stats[source]
        record["clips"] += 1
        record["frames"] += sequence["frames"]
        record["groups"].add(sequence["group"])
        record["routes"].add(sequence["route"])
        record["angles"][sequence["angle"]] += 1
        group = sequence["group"]
        for candidate in movements(sequence):
            record["categories"][candidate["kind"] + ":" + candidate["category"]] += 1
            rows.append({"recording": sequence["id"], "climber_group": group, "route": sequence["route"],
                         "source": source, "license": sequence["license"], "deploy": sequence["deploy"],
                         "angle": sequence["angle"], "coordinates": sequence["coordinates"], **candidate})
    for record in stats.values():
        record["groups"] = len(record["groups"])
        record["routes"] = len(record["routes"])
        record["moves"] = sum(record["categories"].values())
    return rows, dict(stats)


def coordination(rows):
    """Mirror left transfers and extract relative trunk lean and pelvic roll.

    Remove each transfer's end-to-end rotation. The TB2 solver supplies
    both actual stances. No camera depth is inferred from vertical footage.
    """
    curves = []
    for row in rows:
        side = -1 if row["limb"].startswith("left") else 1
        angles = []
        for frame in row["joint_samples"]:
            joints = frame["joints"]
            if not all(s + j in joints for s in ("left", "right") for j in ("Hip", "Shoulder")):
                continue
            left, right, ls, rs = [np.array(joints[k][:2]) for k in
                                   ("leftHip", "rightHip", "leftShoulder", "rightShoulder")]
            axis = (ls + rs - left - right) / 2
            across = right - left
            if axis[1] < .35 * row["body_scale"] or across[0] < .12 * row["body_scale"]:
                continue
            angles.append([frame["time"], math.atan2(-axis[0], axis[1]), math.atan2(across[1], across[0])])
        if len(angles) < 7:
            continue
        samples = np.array(angles)
        if np.max(np.diff(samples[:, 0])) > .35:
            continue
        query = np.linspace(samples[0, 0], samples[-1, 0], SAMPLE_COUNT)
        track = np.column_stack([np.interp(query, samples[:, 0], samples[:, i]) for i in (1, 2)])
        residual = side * (track - np.linspace(track[0], track[-1], SAMPLE_COUNT))
        if np.max(np.abs(residual)) < .75:
            curves.append(residual)
    if len(curves) < 8:
        return {}
    return {"lean_roll_rad": np.round(np.median(curves, axis=0), 4).tolist(), "observations": len(curves)}


def library(rows):
    clips = [row for row in rows if row["deploy"] and row["license"] == "CC-BY-4.0" and row["source"] == "way-up"]
    # Keep one route and one participant out together when producing the shipped reference library.
    test_group = "p8"
    test_route = "green" if any(r["route"] == "green" for r in clips) else None
    train = [r for r in clips if r["climber_group"] != test_group and r["route"] != test_route]
    test = [r for r in clips if r["climber_group"] == test_group and (test_route is None or r["route"] == test_route)]
    records = [{k:r[k] for k in ("kind","category","phase","geometry","root_residual","quality")} for r in train]
    median = {kind: {"root_residual": np.rint(np.median([r["root_residual"] for r in records if r["kind"]==kind],axis=0)).astype(int).tolist(),
                     "transfer_ms": round(float(np.median([r["phase"][1] for r in records if r["kind"]==kind])))}
              for kind in sorted({r["kind"] for r in records})}
    for kind in median:
        median[kind].update(coordination([r for r in train if r["kind"] == kind]))
    return {"schemaVersion": 1, "source": "The Way Up", "url": "https://zenodo.org/records/15196867",
            "credit": "Anna Maschek and David Schedl", "license": "CC-BY-4.0", "wallAngle": 0,
            "holdout": {"climber":test_group,"route":test_route,"moves":len(test)}, "median": median,"references": records}, train, test


def joint_progress(sequence, limb, start, end, target_delta):
    """Track wrist or ankle progress along its travel axis, excluding swaps and long gaps."""
    k = sequence["joint_names"].index(limb.replace("Foot", "Ankle").replace("Hand", "Wrist"))
    times = sequence["times"]
    good = (sequence["joint_quality"][:, k] >= .6) & (times >= start-.2) & (times <= end+.2)
    stamps = times[good]
    if len(stamps) < 5 or stamps[0] > start+.08 or stamps[-1] < end-.08 or np.diff(stamps).max() > .25:
        return None
    samples = np.linspace(start, end, 9)
    positions = sequence["joints"][good, k]
    path = np.column_stack([np.interp(samples, stamps, positions[:, j]) for j in range(2)])
    chord = path[-1] - path[0]
    if (not np.isfinite(path).all() or np.linalg.norm(chord) < .35*sequence["scale"]
            or np.linalg.norm(chord-target_delta) > .55*np.linalg.norm(target_delta)):
        return None
    s = (path-path[0]) @ chord / (chord @ chord)
    lateral = path-path[0]-np.outer(s, chord)
    if np.max(abs(lateral)) > .55*sequence["scale"] or np.max(abs(s-.5)) > .79:
        return None
    return s


def cadence(manifest, sequences, holdout):
    """Contact times do not require a successful pose fit or visible wrists."""
    poses = {s["id"]: s for s in sequences if s["source"] == "way-up"}
    train, test = [], []
    for clip in load_catalogue(manifest):
        src = clip["source"]
        if src["license"] != "CC-BY-4.0" or not src["rights"]["training_permitted"]:
            continue
        name = clip["sequence_id"]
        usage, layout, _ = [manifest.parent / path for path in clip["annotations"]]
        boxes = json.loads(layout.read_text())["holds"]
        centers = {str(i): np.array([(h["topLeftCorner"][a] + h["bottomRightCorner"][a])/2
                                      for a in ("x", "y")]) * [1, -1] for i,h in enumerate(boxes)}
        contacts = sorted(read_way_contacts(usage, 25), key=lambda c:c["start"])
        previous = {}
        for c in contacts:
            limb = c["limb"]
            old = previous.get(limb)
            previous[limb] = c
            if not old or old["id"] == c["id"] or old["id"] not in centers or c["id"] not in centers:
                continue
            start, end = old["end"], c["start"]
            supports = {p["limb"] for p in contacts if p["limb"] != limb and p["id"] in centers
                        and p["start"] <= start+.04 and p["end"] >= end-.04}
            if len(supports)<2 or not .16 <= end-start <= 2.6:
                continue
            delta = centers[c["id"]] - centers[old["id"]]
            kind = "foot" if limb.endswith("Foot") else "hand"
            path = joint_progress(poses[name], limb, start, end, delta) if kind=="foot" and name in poses else None
            row = (kind, np.linalg.norm(delta), round(1000*(end-start)), path)
            # Exclude both the test climber and the entire second route from fitting.
            if name.endswith("-orange") and clip["participant_group"] != holdout["climber"]:
                train.append(row)
            elif name.endswith("-green"):
                test.append(row)
    ref_scales = [p["scale"] for p in poses.values() if p["route"]=="orange" and p["group"]!=holdout["climber"]]
    if not ref_scales or not train:
        return {}, {}
    scale = np.median(ref_scales)
    result, report = {}, {"training_moves":len(train), "other_route_moves":len(test)}
    for kind in ("hand", "foot"):
        # Distances in torso lengths approximate scale on this fixed camera.
        rows = [(d/scale, ms) for k,d,ms,_ in train if k==kind]
        bins = []
        for lo, hi in [(0,1), (1,1.6), (1.6,4)]:
            group = [(d,ms) for d,ms in rows if lo<=d<hi]
            if len(group)>=8:
                d, ms = np.median(group, axis=0)
                bins.append([round(float(d),3),round(ms)])
        if len(bins)<2:
            continue
        result[kind] = {"duration_by_span":bins, "samples":len(rows)}
        other = [(d/scale, ms) for k,d,ms,_ in test if k==kind]
        if other:
            distances, observed = np.array(other).T
            predicted = np.interp(distances,*np.array(bins).T)
            report[kind] = {"count":len(other), "duration_mae_ms":round(float(np.mean(abs(predicted-observed))),1)}
    # Fit one bounded time warp to the median. This preserves zero speed at
    # toe release and placement and cannot overshoot a small landing surface.
    paths = [s for *_,s in train if s is not None]
    if len(paths)>=8 and "foot" in result:
        t = np.linspace(0,1,9)
        def progress(lead):
            x = t + lead*t*(1-t)
            return x**3*(10+x*(-15+6*x))
        median = np.median(paths,axis=0)
        lead = min(np.arange(0,.86,.01), key=lambda w:np.mean((progress(w)-median)**2))
        result["foot"].update(lead=round(float(lead),2), tracked=len(paths))
        other = [s for *_,s in test if s is not None]
        if other:
            report["ankle_progress"] = {"count":len(other), "old_mae":float(np.mean(abs(other-progress(0)))),
                                         "vertical_fit_mae":float(np.mean(abs(other-progress(lead))))}
    return result, report


def compare_replay(sequences, export):
    """Diagnostic only. Compare normalized travel, excluding IK, clearance arcs and timing error."""
    # Exercise the shipped motion code directly. No steep-board tracks or
    # statistics from this comparison enter the distributable library.
    js = """
    require(process.argv[1]);
    const motion = require('./motion');
    const curves = {};
    for (const kind of ['hand','foot']) {
        const move = {kind, technique:kind==='hand'?'controlled reach':'foot placement',
                      stride:1, geometry:[0,1], side:1, highStep:0};
        const sample = () => Array.from({length:9},(_,i)=>motion.frame(move,null,.25+i/16,.25,.75).reach);
        const old = sample();
        move.transfer = motion.transferProfile(move);
        curves[kind] = {old, current:sample()};
    }
    console.log(JSON.stringify(curves));
    """
    curves = json.loads(subprocess.check_output(["node","-e",js,str(export.resolve())],cwd=ROOT))
    paths = defaultdict(list)
    for seq in sequences:
        if seq["source"] != "kilter-real2sim" or seq["angle"] != 40:
            continue
        for move in movements(seq):
            a,b = move["contacts"][:2]  # release and catch precede any supports
            delta = np.subtract(b["position"],a["position"])[:2]
            path = joint_progress(seq,move["limb"],move["release"],move["catch"],delta)
            if path is not None:
                paths[move["kind"]].append(path)
    return {kind:{"count":len(rows), **{name+"_mae":round(float(np.mean(abs(np.asarray(rows)-pred))),5)
                                        for name,pred in curves[kind].items()}} for kind,rows in paths.items()}


def timing_benchmark(train, test):
    if not train or not test:
        return None
    metric={"type":"transfer duration absolute error (ms)","test":len(test)}
    total, retrieval = [], []
    for row in test:
        candidates = [p for p in train if p["kind"]==row["kind"]]
        if not candidates:
            continue
        predicted=np.median([p["phase"][1] for p in candidates])
        similar=sorted(candidates,key=lambda p: np.linalg.norm(np.subtract(row["geometry"],p["geometry"]))
                       + .48*(p["category"]!=row["category"]))[:5]
        total.append(abs(row["phase"][1]-predicted))
        retrieval.append(abs(row["phase"][1]-np.median([p["phase"][1] for p in similar])))
    return {**metric,"median_by_limb_mae":round(float(np.mean(total)),1),"five_nearest_mae":round(float(np.mean(retrieval)),1)} if total else None


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--way-up",type=Path,default=DEFAULT_OUTPUT/"way-up/manifest.json")
    parser.add_argument("--poses",type=Path,default=DEFAULT_OUTPUT/"way-up-poses-heavy")
    parser.add_argument("--kilter",type=Path,default=DEFAULT_OUTPUT/"kilter-real2sim/manifest.json")
    parser.add_argument("--output",type=Path,default=DEFAULT_OUTPUT/"motion")
    parser.add_argument("--export",type=Path,default=ROOT/"data/tb2-motion-library.js")
    parser.add_argument("--check-replay",action="store_true",help="Compare JS phase curves against 40° inferred tracks (requires Node)")
    args=parser.parse_args()
    sequences=list(way_up_sequences(args.way_up,args.poses))
    if args.kilter.is_file():
        sequences.extend(kilter_sequences(args.kilter))
    rows,stats=build(sequences)
    payload,train,test=library(rows)
    payload["cadence"], cadence_report = cadence(args.way_up, sequences, payload["holdout"])
    if not payload["references"]:
        raise SystemExit("No open reference windows met the quality requirements")
    args.output.mkdir(parents=True,exist_ok=True)
    with (args.output/"windows.jsonl").open("w") as target:
        for row in rows:
            target.write(json.dumps(row,separators=(",",":"))+"\n")
    args.export.write_text("globalThis.CLIMBGEN_MOTION_LIBRARY="+json.dumps(payload,separators=(",",":"))+";\n")
    report={"schema_version":1,"datasets":stats,"cadence":cadence_report,"exported_windows":len(payload["references"]),
            "holdout":payload["holdout"],"timing":timing_benchmark(train,test)}
    if args.check_replay:
        report["steep_board_progress"] = compare_replay(sequences,args.export)
    write_json(args.output/"report.json",report)
    print(json.dumps(report,indent=2))


if __name__=="__main__":
    main()

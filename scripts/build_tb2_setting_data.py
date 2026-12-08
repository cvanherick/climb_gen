"""Prepare a compact route and motion reference for ClimbGen's TB2 runtime."""

import argparse
import base64
import csv
import hashlib
import json
import math
import re
import sqlite3
import statistics
import struct
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "data/media-research"
GRADES = [f"V{i}" for i in range(12)]


def hand_signature(holds, mirror):
    """Canonicalize the roles of the hand holds under a horizontal reflection."""
    def encode(reflect):
        return "|".join(sorted(f"{reflect.get(id_, id_)}r{role}" for id_, role in holds if role != 8))
    return min(encode({}), encode(mirror))


def hash32(value):
    result = 2166136261
    for code in value.encode("ascii"):
        result = ((result ^ code) * 16777619) & 0xffffffff
    return result


def motion_pacing(manifest):
    catalogue = json.loads(manifest.read_text())
    times = defaultdict(list)
    participants = set()
    for clip in catalogue["clips"]:
        if clip["source"]["rights"]["training_permitted"] is not True:
            continue
        participants.add(clip["participant_group"])
        labels = next(path for path in clip["annotations"] if path.endswith("_holdUsage.csv"))
        with (manifest.parent / labels).open(newline="") as source:
            reader = csv.reader(source)
            next(reader)
            rows = sorted(reader, key=lambda row: int(row[1]))
        prior = {}
        for label, first, last, _ in rows:
            match = re.fullmatch(r"(lh|rh|lf|rf)\s*(\d+|w|\(wrong hold\))", label.strip())
            if not match:
                raise ValueError(f"Unrecognized limb label in {labels}: {label}")
            limb, hold = match.groups()
            if limb in prior:
                old, released = prior[limb]
                gap = (int(first) - released) / 25
                # Discard hold matches and long pauses with no coded contact.
                if hold.isdigit() and old.isdigit() and hold != old and .12 <= gap <= 3:
                    times["hand" if limb.endswith("h") else "foot"].append(gap)
            prior[limb] = hold, int(last)
    return {
        "source": "The Way Up, CC BY 4.0",
        "sourceUrl": "https://zenodo.org/records/15196867",
        "wallAngle": 0,
        "participants": len(participants),
        **{limb: {"count": len(values), "medianMs": round(1000 * statistics.median(values))}
           for limb, values in times.items()},
    }


def board_routes(database, board):
    query = """
        SELECT c.uuid, c.frames, g.boulder_name, s.quality_average, s.ascensionist_count, c.is_nomatch
        FROM climbs c JOIN climb_stats s ON c.uuid=s.climb_uuid
        JOIN difficulty_grades g ON g.difficulty=round(s.display_difficulty)
        WHERE c.layout_id=10 AND s.angle=40 AND c.is_listed AND NOT c.is_draft AND c.frames_count=1
          AND c.edge_left>=-68 AND c.edge_right<=68 AND c.edge_bottom>=0 AND c.edge_top<=144
        ORDER BY c.uuid
    """
    with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as connection:
        for uuid, frames, grade, quality, ascents, no_match in connection.execute(query):
            holds = [(int(id_), int(role)) for id_, role in re.findall(r"p(\d+)r([5678])", frames)]
            if not holds or len({id_ for id_, _ in holds}) != len(holds) or any(id_ not in board for id_, _ in holds):
                continue
            yield {"id": uuid, "grade": grade.split("/")[-1], "quality": quality,
                   "ascents": ascents, "no_match": bool(no_match), "holds": holds}


def collect(database, data, media_manifest):
    coords = {(p["x"], p["y"]): p["id"] for p in data["placements"]}
    board = {p["id"]: p for p in data["placements"]}
    mirror = {id_: coords[(-x, y)] for (x, y), id_ in coords.items() if (-x, y) in coords}
    bundled = {route["id"].lower() for route in data["routes"]}
    linked = set()
    with media_manifest.open() as stream:
        for record in map(json.loads, stream):
            if record["kind"] not in ("video", "beta_post"):
                continue
            linked.update(s["climb_id"].lower() for s in record["sources"] if s.get("layout") == "Mirror"
                          and s.get("fits_12x12") and s.get("angle_deg") == 40)
    grouped = defaultdict(list)
    signatures = set()
    routes = 0
    for route in board_routes(database, board):
        uuid, holds, grade, quality, ascents, no_match = (
            route[key] for key in ("id", "holds", "grade", "quality", "ascents", "no_match")
        )
        starts = [board[id_] for id_, role in holds if role == 5]
        middle = [board[id_] for id_, role in holds if role == 6]
        ends = [board[id_] for id_, role in holds if role == 7]
        hands = [*starts, *middle, *ends]
        if not starts or not middle or not ends:
            continue
        signature = hand_signature(holds, mirror)
        signatures.add(hash32(signature))
        routes += 1
        if (grade not in GRADES or uuid.lower() in bundled or no_match or quality < 2.4 or ascents < 3
            or not 1 <= len(starts) <= 2 or not 3 <= len(middle) <= 5 or len(ends) != 1
            or not any(role == 8 for _, role in holds) or max(p["y"] for p in starts) > 44
            or max(p["y"] for p in hands) - min(p["y"] for p in hands) < 48):
            continue
        line = sorted(middle, key=lambda p: (p["y"], p["x"]))
        # Use broad route shape bins so each grade includes a range of lines.
        x_span = max(p["x"] for p in hands) - min(p["x"] for p in hands)
        changes = sum((b["x"] - a["x"]) * (c["x"] - b["x"]) < -36 for a, b, c in zip(line, line[1:], line[2:]))
        group = (min(3, x_span // 16), min(2, changes), len(middle))
        # Small bonus for an example with community beta available for human review.
        weight = quality + .1 * math.log1p(min(50, ascents)) + .15 * (uuid.lower() in linked)
        grouped[(grade, group)].append((weight, signature, {k: v for k, v in route.items() if k != "no_match"}))
    candidates = {grade: [] for grade in GRADES}
    for (grade, _), items in sorted(grouped.items()):
        seen = set()
        for _, hand_line, route in sorted(items, key=lambda item: (-item[0], item[2]["id"])):
            if hand_line not in seen:
                candidates[grade].append(route)
                seen.add(hand_line)
            if len(seen) == 4:
                break
    return {
        "templates": [route for grade in GRADES for route in candidates[grade]],
        "handSignatures": base64.b64encode(struct.pack(f"<{len(signatures)}I", *sorted(signatures))).decode("ascii"),
        "metadata": {"communityRoutes": routes, "uniqueHandSignatures": len(signatures), "reviewLinkedRoutes": len(linked),
                     "newTemplatesByGrade": dict(Counter(route["grade"] for routes in candidates.values() for route in routes)),
                     "databaseSha256": hashlib.sha256(database.read_bytes()).hexdigest()},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=RESEARCH / "sources/tb2-public-5.0.7.sqlite")
    parser.add_argument("--media", type=Path, default=RESEARCH / "tb2-media.jsonl")
    parser.add_argument("--motion", type=Path, default=RESEARCH / "way-up/manifest.json")
    parser.add_argument("--output", type=Path, default=ROOT / "data/tb2-setting-data.js")
    args = parser.parse_args()
    text = (ROOT / "data/tb2-mirror-40.js").read_text()
    data = json.JSONDecoder().raw_decode(text.split(" = ", 1)[1])[0]
    result = collect(args.db, data, args.media)
    result["pacing"] = motion_pacing(args.motion)
    args.output.write_text("globalThis.CLIMBGEN_SETTING_DATA = " + json.dumps(result, separators=(",", ":")) + ";\n")
    print(json.dumps({"setting": result["metadata"], "pacing": result["pacing"]}, indent=2))


if __name__ == "__main__":
    main()

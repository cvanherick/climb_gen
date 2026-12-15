"""Build TB2 Mirror hold silhouettes and register optional calibrated shape scans."""
import argparse
import json
import math
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
COMPASS = {name: i * math.tau / 16 for i, name in enumerate(
    "E ENE NE NNE N NNW NW WNW W WSW SW SSW S SSE SE ESE".split())}
# Front artwork registered to the installed Mirror wood silhouettes (normalized
# UV, x/y in board inches). Both images use the same 498 hold placements.
MIRROR_ART = {
    "url": "https://cdn.shopify.com/s/files/1/0653/3706/5653/files/4_12x12TB2MirrorLayout_29246f0f-4ded-4e7a-95d3-33d439cf1ee8.png?v=1748981228",
    "uv": [[0.00626191864, 0.000000187811818, 0.501692332],
           [-0.000000346721320, -0.00626572850, 0.956478439]],
}


def load_script(path):
    return json.loads((ROOT / path).read_text().split("=", 1)[1].strip().rstrip(";"))


def round_outline(points):
    return [[round(float(x), 2), round(float(y), 2)] for x, y in points]


def footprint(image, labels, stats, label, anchor):
    x, y, width, height, _ = stats[label]
    ys, xs = np.where(labels[y:y + height, x:x + width] == label)
    color = np.median(image[ys + y, xs + x, :3], axis=0)[::-1]
    color = np.clip(color * 0.85 + (9, 8, 6), 38, 222).astype(int).tolist()
    # The SVG board art spans these board coordinates, while the panel is 144 in wide.
    pixels = np.column_stack((xs + x, ys + y))
    world = (pixels - anchor) * [136 / image.shape[1], -144 / image.shape[0]]
    hull = cv2.convexHull(world.astype("float32"))
    hull = cv2.approxPolyDP(hull, 0.14, True).reshape(-1, 2).tolist()
    minor = min(cv2.minAreaRect(world.astype("float32"))[1])
    result = {"depth": round(float(np.clip(0.45 * minor, 0.55, 3.1)), 2),
              "outline": round_outline(hull), "color": color}

    # Retain photographed waist and lip recesses that the convex hull fills
    # in. A center cap is safe only when every perimeter edge faces outward
    # from the anchor. Keep the hull for contact fitting and fallback visuals.
    mask = (labels[y:y + height, x:x + width] == label).astype("uint8")
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    outline = (max(contours, key=cv2.contourArea).reshape(-1, 2) + [x, y] - anchor) * [136 / image.shape[1], -144 / image.shape[0]]
    outline = cv2.approxPolyDP(outline.astype("float32"), 0.12, True).reshape(-1, 2)
    cross_from_anchor = outline[:, 0] * np.roll(outline[:, 1], -1) - outline[:, 1] * np.roll(outline[:, 0], -1)
    star_shaped = (cross_from_anchor > 0).all() or (cross_from_anchor < 0).all()
    hull_area = cv2.contourArea(np.array(hull, dtype="float32"))
    outline_area = cv2.contourArea(outline)
    if star_shaped and 0.74 * hull_area < outline_area < 0.96 * hull_area:
        result["silhouette"] = round_outline(outline)
    return result


def install_scans(path, meshes, catalog):
    manifest = json.loads(path.read_text())
    if (manifest.get("board"), manifest.get("layoutId"), manifest.get("units"), manifest.get("frame")) != (
        "TB2 Mirror 12x12", 10, "mm", "light-pipe-origin-marker-north-z-out"
    ):
        raise ValueError("Expected scans aligned to the TB2 Mirror board, in millimeters.")

    placements = {}
    for hold_id, hold in catalog.items():
        placements.setdefault(hold["shape"], []).append(hold_id)

    triangles = 0
    for shape, scan in manifest["shapes"].items():
        if shape not in placements or not isinstance(scan.get("source"), str) or not scan["source"].strip():
            raise ValueError(f"Invalid Mirror shape or missing source: {shape}")
        vertices = np.asarray(scan["vertices"], dtype=float)
        faces = np.asarray(scan["triangles"])
        if (vertices.ndim != 2 or vertices.shape[1] != 3 or len(vertices) < 4 or not np.isfinite(vertices).all()
                or faces.ndim != 2 or faces.shape[1] != 3 or len(faces) < 4 or faces.dtype.kind not in "iu"
                or faces.min() < 0 or faces.max() >= len(vertices)):
            raise ValueError(f"Invalid mesh vertices or triangles: {shape}")
        if abs(vertices[:, 2].min()) > 1 or vertices[:, 2].max() < 2:
            raise ValueError(f"The mounting plane must be at z=0 for {shape}.")
        # Limit expanded triangles because each placement is uploaded to WebGL.
        triangles += len(faces) * len(placements[shape])
        if triangles > 140_000:
            raise ValueError("Simplify the meshes to fit 140,000 installed triangles.")
        vertices = vertices / 25.4
        vertices[:, 2] -= vertices[:, 2].min()
        xy = vertices[:, :2]
        for hold_id in placements[shape]:
            angle = COMPASS[catalog[hold_id]["installationMarker"]] - COMPASS["N"]
            c, s = math.cos(angle), math.sin(angle)
            rotated = vertices.copy()
            rotated[:, :2] = xy @ [[c, s], [-s, c]]
            hull = cv2.convexHull(rotated[:, :2].astype("float32"))
            hull = cv2.approxPolyDP(hull, 0.035, True).reshape(-1, 2)
            if len(hull) < 3 or cv2.pointPolygonTest(hull, (0, 0), False) < 0:
                raise ValueError(f"The light pipe origin must lie on the hold footprint for {shape}.")
            spec = meshes[hold_id]
            spec.pop("silhouette", None)
            spec.update({"outline": round_outline(hull), "depth": round(float(rotated[:, 2].max()), 4),
                         "scan": {"source": scan["source"], "vertices": rotated.round(4).tolist(),
                                  "triangles": faces.tolist()}})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scans", type=Path, help="calibrated TB2 Mirror scan manifest (see docs/hold-references)")
    args = parser.parse_args()
    placements = load_script("data/tb2-mirror-40.js")["placements"]
    catalog = load_script("data/tb2-hold-spectrum.js")["holds"]
    hardware = json.loads((ROOT / "docs/hold-references/tb2-mirror-hardware.json").read_text())
    if hardware["layoutId"] != 10:
        raise ValueError("The hardware table must be for the TB2 Mirror.")
    meshes = {}
    missing = []
    for material in ("wood", "plastic"):
        image = cv2.imread(str(ROOT / f"assets/tb2-12x12-mirror-{material}.png"), cv2.IMREAD_UNCHANGED)
        alpha = 128 if material == "wood" else 195
        _, labels, stats, centers = cv2.connectedComponentsWithStats((image[:, :, 3] > alpha).astype("uint8"))
        components = np.where((stats[:, 4] > 18) & (stats[:, 4] < 5000))[0]
        used = set()
        for hold in placements:
            if hold["set"].lower() != material:
                continue
            anchor = np.array([(hold["x"] + 68) * image.shape[1] / 136,
                               (144 - hold["y"]) * image.shape[0] / 144])
            distances = np.linalg.norm(centers[components] - anchor, axis=1)
            nearest = int(components[distances.argmin()])
            if distances.min() > 12 or nearest in used:
                missing.append(str(hold["id"]))
                continue
            used.add(nearest)
            meshes[str(hold["id"])] = footprint(image, labels, stats, nearest, anchor)

    # Reuse the matching official shape from a clear installation when its
    # silhouette cannot be matched, rotating it by the printed direction marker.
    for id in missing:
        hold = catalog[id]
        source_id = next(key for key in meshes if catalog[key]["shape"] == hold["shape"]
                         and catalog[key]["material"] == hold["material"])
        source = meshes[source_id]
        angle = COMPASS[hold["installationMarker"]] - COMPASS[catalog[source_id]["installationMarker"]]
        c, s = math.cos(angle), math.sin(angle)
        meshes[id] = {**source, "rotatedFrom": int(source_id)}
        for field in ("outline", "silhouette"):
            if field in source:
                meshes[id][field] = [[round(x*c - y*s, 2), round(x*s + y*c, 2)] for x, y in source[field]]
    assert len(meshes) == len(placements)
    if args.scans:
        install_scans(args.scans, meshes, catalog)
    for hold_id, spec in meshes.items():
        spec["lightPipeMm"], spec["screwCount"] = hardware["shapes"][catalog[hold_id]["shape"]]
    data = {"layoutId": 10, "depthsEstimated": any("scan" not in spec for spec in meshes.values()),
            "mirrorArt": MIRROR_ART, "hardwareSource": hardware["source"], "holds": meshes}
    (ROOT / "data/tb2-hold-geometry.js").write_text(
        "globalThis.CLIMBGEN_HOLD_GEOMETRY = " + json.dumps(data, separators=(",", ":")) + ";\n")
    print(f"Reconstructed {len(meshes)} hold footprints ({len(missing)} rotated from matching shapes).")


if __name__ == "__main__":
    main()

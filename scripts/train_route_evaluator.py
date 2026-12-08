"""Train a compact TB2 grade and community-quality evaluator."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from hold_spectrum import FEATURE_NAMES as SPECTRUM_FEATURES, route_features, SPECTRUM
from build_tb2_setting_data import board_routes, hand_signature, hash32

ROOT = Path(__file__).resolve().parents[1]
FEATURE_NAMES = ["starts", "hands", "finishes", "feet", "handMeanX", "handMeanY", "handSpanX", "handSpanY", "routeMeanX", "routeMeanY", "routeSpanX", "routeSpanY", "handPairMean", "nearestMean", "finishProgress", "bboxDensity"]
FEATURE_NAMES += SPECTRUM_FEATURES
GRADES = [f"V{i}" for i in range(12)]


def load_data():
    source = (ROOT / "data/tb2-mirror-40.js").read_text()
    start = source.index("window.CLIMBGEN_DATA = ") + len("window.CLIMBGEN_DATA = ")
    return json.JSONDecoder().raw_decode(source[start:])[0]


def features(route, placement_map):
    pts = [(placement_map.get(int(identifier)), int(role)) for identifier, role in route.get("holds", [])]
    pts = [(p, role) for p, role in pts if p]
    starts = [p for p, role in pts if role == 5]
    hands = [p for p, role in pts if role in (6, 7)]
    finishes = [p for p, role in pts if role == 7]
    feet = [p for p, role in pts if role == 8]
    active = [p for p, role in pts if role in (5, 6, 7)]

    def mean(items, key):
        return float(np.mean([p[key] for p in items])) if items else 0.0

    def span(items, key):
        vals = [p[key] for p in items]
        return float(max(vals) - min(vals)) if vals else 0.0

    pairwise = [float(np.hypot(a["x"] - b["x"], a["y"] - b["y"])) for i, a in enumerate(hands) for b in hands[i + 1:]]
    nearest = []
    for i, a in enumerate(hands):
        distances = [float(np.hypot(a["x"] - b["x"], a["y"] - b["y"])) for j, b in enumerate(hands) if i != j]
        if distances:
            nearest.append(min(distances))
    return [len(starts), len(hands), len(finishes), len(feet), mean(hands, "x"), mean(hands, "y"), span(hands, "x"), span(hands, "y"), mean(active, "x"), mean(active, "y"), span(active, "x"), span(active, "y"), float(np.mean(pairwise)) if pairwise else 0.0, float(np.mean(nearest)) if nearest else 0.0, mean(finishes, "y") - mean(starts, "y"), len(pts) / max(1.0, span(active, "x") * span(active, "y"))] + route_features(route, placement_map)


def grade_probabilities(logits):
    exponent = np.exp(logits - logits.max(axis=1, keepdims=True))
    return exponent / exponent.sum(axis=1, keepdims=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=int, default=2026)
    parser.add_argument("--epochs", type=int, default=1400)
    parser.add_argument('--geometry-only', action='store_true')
    parser.add_argument('--db', type=Path, help="Use the larger local public TB2 snapshot")
    parser.add_argument('--baseline', type=Path, help="Evaluate an existing model on the same holdout")
    parser.add_argument('--output', type=Path, default=ROOT / 'data/tb2-route-evaluator.js')
    args = parser.parse_args()
    feature_names = FEATURE_NAMES[:16] if args.geometry_only else FEATURE_NAMES
    data = load_data()
    placements = {int(p["id"]): p for p in data["placements"]}
    source = board_routes(args.db, placements) if args.db else data["routes"]
    routes = [r for r in source if r.get("grade") in GRADES and r.get("quality") is not None
              and len(r.get("holds", [])) >= 3 and (not args.db or r["ascents"] >= 3)]
    x = np.asarray([features(r, placements)[:len(feature_names)] for r in routes], dtype=np.float64)
    y_grade = np.asarray([GRADES.index(r["grade"]) for r in routes], dtype=np.int64)
    y_quality = np.asarray([float(r["quality"]) for r in routes], dtype=np.float64)
    if args.db:
        coordinates = {(p["x"], p["y"]): p["id"] for p in placements.values()}
        mirror = {p["id"]: coordinates.get((-p["x"], p["y"]), p["id"]) for p in placements.values()}
        bundled = {hand_signature(route["holds"], mirror) for route in data["routes"]}
        keys = [hand_signature(route["holds"], mirror) for route in routes]
        held_out = np.array([key not in bundled and hash32(f"{args.seed}|{key}") % 5 == 0 for key in keys])
        train, valid = np.flatnonzero(~held_out), np.flatnonzero(held_out)
    else:
        rng = np.random.default_rng(args.seed)
        order = rng.permutation(len(routes))
        split = max(1, int(len(routes) * 0.8))
        train, valid = order[:split], order[split:]
    if not len(train) or not len(valid):
        raise ValueError("Need both training and held-out routes")
    mean = x[train].mean(axis=0)
    scale = x[train].std(axis=0)
    scale[scale < 1e-8] = 1.0
    z = (x - mean) / scale
    weights = np.sqrt(np.clip([float(r.get("ascents", 0)) for r in routes], 1, 2500))
    weights /= weights[train].mean()
    # The centre grades dominate the full snapshot. Give the tail grades
    # enough influence that a V0 or V11 request can select useful templates.
    grade_weights = weights[train].copy()
    if args.db:
        grade_mass = np.bincount(y_grade[train], weights=grade_weights, minlength=len(GRADES))
        grade_weights /= np.maximum(1, grade_mass[y_grade[train]]) ** .45
        grade_weights /= grade_weights.mean()

    # Multiclass logistic regression trained with full-batch Adam.
    w = np.zeros((len(GRADES), x.shape[1]), dtype=np.float64)
    b = np.zeros(len(GRADES), dtype=np.float64)
    mw, vw, mb, vb = np.zeros_like(w), np.zeros_like(w), np.zeros_like(b), np.zeros_like(b)
    one_hot = np.eye(len(GRADES))[y_grade[train]]
    lr, reg = 0.025, 0.012
    for step in range(1, args.epochs + 1):
        logits = z[train] @ w.T + b
        probs = grade_probabilities(logits)
        delta = (probs - one_hot) * grade_weights[:, None] / len(train)
        gw = delta.T @ z[train] + reg * w
        gb = delta.sum(axis=0)
        for grad, first, second, param in ((gw, mw, vw, w), (gb, mb, vb, b)):
            first *= 0.9; first += 0.1 * grad
            second *= 0.999; second += 0.001 * grad * grad
            param -= lr * (first / (1 - 0.9**step)) / (np.sqrt(second / (1 - 0.999**step)) + 1e-8)

    # Weighted ridge regression for the 1–5 community rating.
    design = np.column_stack((z[train], np.ones(len(train))))
    penalty = np.eye(design.shape[1]) * 0.2; penalty[-1, -1] = 0
    root_weight = np.sqrt(weights[train])
    coef = np.linalg.solve((design * root_weight[:, None]).T @ (design * root_weight[:, None]) + penalty, (design * root_weight[:, None]).T @ (y_quality[train] * root_weight))
    grade_valid_logits = z[valid] @ w.T + b
    grade_prob = grade_probabilities(grade_valid_logits)
    expected_grade = grade_prob @ np.arange(len(GRADES))
    quality_prediction = np.clip(z[valid] @ coef[:-1] + coef[-1], 1, 5)
    grade_prior = float(np.mean(y_grade[train]))
    quality_prior = float(np.mean(y_quality[train]))
    metrics = {
        "gradeExactAccuracy": float(np.mean(np.argmax(grade_prob, axis=1) == y_grade[valid])),
        "gradeMeanAbsoluteError": float(np.mean(np.abs(expected_grade - y_grade[valid]))),
        "gradePriorMeanAbsoluteError": float(np.mean(np.abs(grade_prior - y_grade[valid]))),
        "qualityMeanAbsoluteError": float(np.mean(np.abs(quality_prediction - y_quality[valid]))),
        "qualityPriorMeanAbsoluteError": float(np.mean(np.abs(quality_prior - y_quality[valid]))),
        "qualityLabelRange": [float(np.min(y_quality)), float(np.max(y_quality))],
        "validationRoutes": int(len(valid)),
    }
    if args.baseline:
        raw = args.baseline.read_text().split(" = ", 1)[1]
        prior = json.JSONDecoder().raw_decode(raw)[0]
        if prior["featureNames"] != feature_names or prior["gradeLabels"] != GRADES:
            raise ValueError("Baseline uses different inputs or grade labels")
        baseline_z = (x[valid] - np.asarray(prior["featureMean"])) / np.asarray(prior["featureScale"])
        baseline_grade = grade_probabilities(baseline_z @ np.asarray(prior["gradeWeights"]).T + prior["gradeBias"]) @ np.arange(len(GRADES))
        baseline_quality = np.clip(baseline_z @ np.asarray(prior["qualityWeights"]) + prior["qualityBias"], 1, 5)
        metrics["previousGradeMeanAbsoluteError"] = float(np.mean(np.abs(baseline_grade - y_grade[valid])))
        metrics["previousQualityMeanAbsoluteError"] = float(np.mean(np.abs(baseline_quality - y_quality[valid])))
    model = {
        "featureNames": feature_names,
        "featureMean": mean.tolist(),
        "featureScale": scale.tolist(),
        "gradeLabels": GRADES,
        "gradeWeights": w.tolist(),
        "gradeBias": b.tolist(),
        "qualityWeights": coef[:-1].tolist(),
        "qualityBias": float(coef[-1]),
        "metadata": {"trainingRoutes": int(len(train)), "validationRoutes": int(len(valid)), "ratingsAreCommunityScores": True, "split": "New mirror-grouped routes outside the bundled library" if args.db else "Bundled route split", "holdSpectrum": None if args.geometry_only else {"schemaVersion": 1, "provisional": True, "knownHandHolds": sum(h["handTier"] is not None for h in SPECTRUM["holds"].values())}, "negativeExamples": "None. The quality model estimates community ratings on established climbs.", "metrics": metrics},
    }
    script = "window.CLIMBGEN_ROUTE_EVALUATOR = " + json.dumps(model, separators=(",", ":")) + ";\n"
    out = args.output
    out.write_text(script)
    print(json.dumps({"output": str(out), "trainingRoutes": len(train), "validationRoutes": len(valid), "gradeCounts": {grade: int(np.sum(y_grade[train] == i)) for i, grade in enumerate(GRADES)}, "metrics": metrics}, indent=2))


if __name__ == "__main__":
    main()

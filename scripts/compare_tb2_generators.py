"""Compare exported Transformer routes, DDPM samples and community templates."""

import argparse
import concurrent.futures
import json
import subprocess
import tempfile
import time
from collections import Counter
from pathlib import Path

import numpy as np
import torch

from sample_transformer import Novelty, library
from serve_generation import DIFFUSION_PATH, GRADES, RNN_PATH, ROOT, GenerationModels, load_data
from train_transformer import mirrors, read_script

STYLES = ("static", "dynamic", "traverse", "compression", "footwork", "cross",
          "power", "sustained", "any", "footwork", "compression", "dynamic")


def evaluate_worker(rows, directory, number, expanded):
    path = Path(directory) / f"requests-{number}.json"
    path.write_text(json.dumps(rows))
    result = subprocess.run(["node", str(ROOT / "scripts/benchmark_generation.cjs"), str(path),
                             str(ROOT / "route_generator.js"), str(expanded)],
                            check=True, stdout=subprocess.PIPE, text=True)
    return json.loads(result.stdout.splitlines()[-1])


def compare(db, pool, repeat, checks, workers, expanded):
    data = load_data()
    models = GenerationModels(data, RNN_PATH, DIFFUSION_PATH)
    mirror = mirrors(data["placements"])
    novelty = Novelty(library(data, db), mirror)
    rng = np.random.default_rng(831)
    requests = [[] for _ in range(workers)]
    for i, (grade, style) in enumerate(zip(GRADES, STYLES)):
        for run in range(repeat):
            name = f"TB2 comparison {grade} {style} {run}"
            started = time.perf_counter()
            raw = models.diffusion_samples(grade, style, 48, rng)
            diff_ms = (time.perf_counter() - started) * 1000
            ddpm = []
            used = set()
            for holds in raw:
                key = novelty.classify(holds)
                identity = tuple(sorted(tuple(pair) for pair in holds))
                if key == "novel" and identity not in used:
                    ddpm.append({"holds": holds, "model": "diffusion"})
                    used.add(identity)
            transformed = pool["routes"][grade][style]
            indices = rng.permutation(len(transformed))[:12]
            transformer = [{"holds": transformed[index], "model": "transformer", "ordered": True} for index in indices]
            for mode, candidates, inference in (
                ("transformer", transformer, 0.),
                ("diffusion", ddpm[:12], diff_ms),
                ("mixed", [*transformer[:6], *ddpm[:6]], diff_ms),
                ("template", [], 0.),
            ):
                requests[i % workers].append({"mode": mode, "grade": grade, "style": style,
                                               "name": name, "sequence": run, "checks": checks, "timeMs": inference,
                                               "candidates": candidates, "template": mode == "template"})
    with tempfile.TemporaryDirectory(prefix="climbgen-comparison-") as directory:
        with concurrent.futures.ThreadPoolExecutor(workers) as pool_executor:
            jobs = [pool_executor.submit(evaluate_worker, batch, directory, i, expanded)
                    for i, batch in enumerate(requests) if batch]
            results = [row for job in jobs for row in job.result()]
    for mode in ("transformer", "diffusion", "mixed", "template"):
        rows = [r for r in results if r["mode"] == mode]
        playable = [r for r in rows if r.get("holds")]
        rated = [r for r in playable if r["style"] != "any"]
        novel = Counter(novelty.classify(r["holds"]) for r in playable)
        proposals = [holds for r in rows for holds in r.get("candidateHolds", [])]
        candidate_novelty = Counter(novelty.classify(holds) for holds in proposals)
        hand_counts = Counter(sum(role == 6 for _, role in r["holds"]) for r in playable)
        # Measure mirror-aware hold-set diversity within a grade, with
        # cross-grade pairs excluded from the statistic.
        def hand_set(holds, reflect):
            return {(mirror.get(i, i) if reflect else i, role) for i, role in holds if role != 8}

        diversity = []
        for i, r in enumerate(playable):
            a = hand_set(r["holds"], False)
            for other in playable[i + 1:]:
                if other["grade"] != r["grade"]:
                    continue
                overlap = max(len(a & b) / len(a | b) for b in (hand_set(other["holds"], False), hand_set(other["holds"], True)))
                diversity.append(1 - overlap)
        print(json.dumps({
            "mode": mode, "trials": len(rows), "complete": len(playable), "styled": sum(r["style"] != "any" for r in rows),
            "styleMatches": sum(r["styleMatched"] for r in rated),
            "styleFit": round(float(np.mean([r.get("styleFit", 0) for r in rows if r["style"] != "any"])), 3),
            "gradeMAE": round(float(np.mean([r["gradeError"] for r in playable])), 3) if playable else None,
            "qualityEstimate": round(float(np.mean([r["quality"] for r in playable])), 3) if playable else None,
            "forerunScore": round(float(np.mean([r["settingScore"] for r in playable])), 3) if playable else None,
            "betaPlans": sum(r["playable"] for r in rows), "betaChecks": sum(r["checked"] for r in rows),
            "candidateNovelty": dict(candidate_novelty), "selectedNovelty": dict(novel), "handCounts": dict(hand_counts),
            "withinGradeHandDiversity": round(float(np.mean(diversity)), 3) if diversity else None,
            "medianSelectionMs": round(float(np.median([r["betaMs"] for r in rows]))),
            "medianLiveInferenceMs": round(float(np.median([r["inferenceMs"] for r in rows]))),
        }), flush=True)
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--pool", type=Path, default=ROOT / "data/tb2-transformer-pool.js")
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--checks", type=int, default=4)
    parser.add_argument("--expanded", type=int, default=200)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--results", type=Path)
    args = parser.parse_args()
    torch.set_num_threads(2)
    comparison = compare(args.db, read_script(args.pool), args.repeats, args.checks, args.workers, args.expanded)
    if args.results:
        args.results.write_text(json.dumps(comparison, indent=2))


if __name__ == "__main__":
    main()

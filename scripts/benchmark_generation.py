"""Compare diffusion and the combined model on matched TB2 generation requests."""

import argparse
import hashlib
import json
import subprocess
import tempfile
import time
from pathlib import Path

import torch

from serve_generation import DIFFUSION_PATH, GRADES, RNN_PATH, ROOT, GenerationModels, load_data

BENCHMARK_STYLES = (
    "static", "dynamic", "traverse", "compression", "footwork", "cross",
    "power", "sustained", "any", "footwork", "compression", "dynamic",
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--expanded", type=int, default=240)
    args = parser.parse_args()
    torch.set_num_threads(2)
    models = GenerationModels(load_data(), RNN_PATH, DIFFUSION_PATH)
    rows = []
    for index, (grade, style) in enumerate(zip(GRADES, BENCHMARK_STYLES)):
        name = f"Reference {grade} {style}"
        seed = int.from_bytes(hashlib.sha256(name.encode()).digest()[:8], "big")
        for mode in ("hybrid", "diffusion"):
            started = time.perf_counter()
            batch = models.candidates(grade, style, mode, seed, 12)
            rows.append(dict(batch, style=style, name=name, sequence=index, mode=mode,
                             timeMs=1000 * (time.perf_counter() - started)))
    with tempfile.TemporaryDirectory(prefix="climbgen-benchmark-") as directory:
        fixture = Path(directory) / "batches.json"
        fixture.write_text(json.dumps(rows), encoding="utf-8")
        subprocess.run(["node", str(ROOT / "scripts/benchmark_generation.cjs"), str(fixture),
                        str(ROOT / "route_generator.js"), str(args.expanded)], check=True)


if __name__ == "__main__":
    main()

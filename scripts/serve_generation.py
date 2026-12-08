"""Serve the TB2 interface and sample from the GRU and diffusion checkpoints."""

import argparse
import hashlib
import json
from collections import Counter, defaultdict
from itertools import combinations
from pathlib import Path

import numpy as np
import torch
from flask import Flask, Response, jsonify, request, send_from_directory

from train_diffusion import (GRADES, MODEL_PATH as DIFFUSION_PATH, NUM_STEPS, ROOT,
                             GradeConditionalDenoiser, load_data, project_scores_onto_route,
                             route_passes_app_quality, sample_diffusion)
from train_rnn import MODEL_PATH as RNN_PATH, SequentialSampler, hand_mirror, hand_signature

MODES = ("hybrid", "rnn", "diffusion")
STYLES = ("any", "static", "dynamic", "traverse", "compression", "footwork", "cross", "power", "sustained")


class GenerationModels:
    def __init__(self, data, rnn_path, diffusion_path):
        placements = data["placements"]
        self.placements = placements
        self.positions = {p["id"]: p for p in placements}
        self.mirror = hand_mirror(placements)
        setting_text = (ROOT / "data/tb2-setting-data.js").read_text(encoding="utf-8")
        setting = json.loads(setting_text.strip().removeprefix("globalThis.CLIMBGEN_SETTING_DATA = ").removesuffix(";"))
        routes = [*data["routes"], *setting["templates"]]
        self.community = {hand_signature(r["holds"], self.mirror) for r in routes}
        self.rnn = SequentialSampler(torch.load(rnn_path, weights_only=True, map_location="cpu"), placements)
        checkpoint = torch.load(diffusion_path, weights_only=True, map_location="cpu")
        if (checkpoint["hold_ids"] != [p["id"] for p in placements]
                or checkpoint["grades"] != GRADES or checkpoint["timesteps"] != NUM_STEPS):
            raise ValueError("The diffusion checkpoint uses a different board, grade order, or noise schedule.")
        state = checkpoint["state_dict"]
        self.diffusion = GradeConditionalDenoiser(len(placements), state["hold_context"],
                                                   width=state["input.weight"].shape[0])
        self.diffusion.load_state_dict(state)
        self.diffusion.eval()
        self.betas = torch.linspace(1.0e-4, 0.02, NUM_STEPS)
        self.alphas = 1 - self.betas
        self.alpha_bar = torch.cumprod(self.alphas, dim=0)
        self.references = defaultdict(list)
        self.dyno_references = defaultdict(list)
        self.frequency = defaultdict(lambda: defaultdict(Counter))
        for route in routes:
            grade = route["grade"]
            if grade not in GRADES or not route_passes_app_quality(route["holds"], self.positions):
                continue
            self.references[grade].append(route)
            holds = route["holds"]
            feet = sorted((h for h in holds if h[1] == 8), key=lambda h: self.positions[h[0]]["y"])[:2]
            ends = [h for h in holds if h[1] in (5, 7)]
            for middle in combinations((h for h in holds if h[1] == 6), 3):
                compact = [*ends, *middle, *feet]
                if route_passes_app_quality(compact, self.positions):
                    self.dyno_references[grade].append({"holds": compact})
            for hold_id, role in holds:
                self.frequency[grade][role][str(hold_id)] += 1

    def diffusion_samples(self, grade, style, size, rng):
        references = self.dyno_references[grade] if style == "dynamic" else self.references[grade]
        if not references:
            return []
        with torch.inference_mode():
            generator = torch.Generator().manual_seed(int(rng.integers(0, 2 ** 63 - 1)))
            scores = sample_diffusion(self.diffusion, [grade] * size, self.betas, self.alphas,
                                      self.alpha_bar, len(self.placements), generator=generator)
        result = []
        for score in scores:
            projected = project_scores_onto_route(score, references[rng.integers(len(references))],
                                                 self.placements, rng, self.frequency[grade], min_hand_edits=2)
            if projected:
                result.append(projected[0])
        return result

    def candidates(self, grade, style, mode, seed, count):
        rng = np.random.default_rng(seed)
        if grade == "any":
            grade = str(rng.choice(GRADES))
        seen = self.community.copy()

        def collect(sampler, label, amount):
            result = []
            for _ in range(3):
                for holds in sampler(grade, style, max(24, amount * 6), rng):
                    if not holds or not route_passes_app_quality(holds, self.positions):
                        continue
                    key = hand_signature(holds, self.mirror)
                    if key in seen:
                        continue
                    seen.add(key)
                    result.append({"holds": holds, "model": label})
                    if len(result) == amount:
                        return result
            return result

        if mode == "rnn":
            result = collect(self.rnn.sample, "rnn", count)
        elif mode == "diffusion":
            result = collect(self.diffusion_samples, "diffusion", count)
        else:
            recurrent = collect(self.rnn.sample, "rnn", (count + 1) // 2)
            diffusion = collect(self.diffusion_samples, "diffusion", count - len(recurrent))
            # Interleave so the browser can compare both models within its beta search budget.
            result = [row for i in range(max(len(recurrent), len(diffusion)))
                      for batch in (recurrent, diffusion) for row in batch[i:i + 1]]
        return {"grade": grade, "candidates": result}


def create_app(models, dist=ROOT / "dist"):
    app = Flask(__name__, static_folder=None)
    app.config["MAX_CONTENT_LENGTH"] = 4096

    @app.get("/")
    def index():
        html = (dist / "index.html").read_text(encoding="utf-8")
        return Response(html.replace('<html lang="en">', '<html lang="en" data-generation-backend="true">', 1),
                        mimetype="text/html")

    @app.get("/<path:filename>")
    def assets(filename):
        return send_from_directory(dist, filename)

    @app.get("/api/health")
    def health():
        return jsonify({"models": MODES[1:]})

    @app.post("/api/candidates")
    def candidates():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify(error="Send a JSON object."), 400
        grade, style = payload.get("grade", "any"), payload.get("style", "any")
        mode = payload.get("model", "hybrid")
        name, sequence = payload.get("name", ""), payload.get("sequence", 0)
        count = payload.get("count", 8)
        if (grade not in ("any", *GRADES) or style not in STYLES or mode not in MODES
                or not isinstance(name, str) or len(name) > 64
                or type(sequence) is not int or not 0 <= sequence < 2 ** 32
                or type(count) is not int or not 2 <= count <= 12):
            return jsonify(error="Invalid grade, style, model, name, sequence, or candidate count."), 400
        seed_inputs = json.dumps([name, grade, style, sequence], ensure_ascii=True).encode()
        seed = int.from_bytes(hashlib.sha256(seed_inputs).digest()[:8], "big")
        return jsonify(models.candidates(grade, style, mode, seed, count))

    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rnn", type=Path, default=RNN_PATH)
    parser.add_argument("--diffusion", type=Path, default=DIFFUSION_PATH)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if not (ROOT / "dist/index.html").is_file():
        parser.error("Build the app with python3 scripts/build_pages.py first.")
    for path in (args.rnn, args.diffusion):
        if not path.is_file():
            parser.error(f"Missing model checkpoint: {path}. See README.md for training commands.")
    torch.set_num_threads(min(4, torch.get_num_threads()))
    models = GenerationModels(load_data(), args.rnn, args.diffusion)
    create_app(models).run(host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()

"""Sample grade-conditioned TB2 routes and export a static browser candidate pool."""

import argparse
import base64
import json
from collections import Counter
from pathlib import Path

import numpy as np
import torch

from build_tb2_setting_data import board_routes, hand_signature, hash32
from train_diffusion import GRADES, ROOT, load_data
from train_transformer import (BOS, END, FINISH, FOOT, HAND, MAX_FEET, MAX_HANDS, MAX_TOKENS,
                               MODEL_PATH, START, STYLES, HoldTransformer, mirrors, read_script, route_ok)


class RouteSampler:
    def __init__(self, checkpoint, placements):
        self.ids = np.array([p["id"] for p in placements])
        if self.ids.tolist() != checkpoint["hold_ids"] or GRADES != checkpoint["grades"] or list(STYLES) != checkpoint["styles"]:
            raise ValueError("Transformer checkpoint uses a different board or grade vocabulary")
        state = checkpoint["state_dict"]
        self.model = HoldTransformer(state["hold_features"][:-2])
        self.model.load_state_dict(state)
        self.model.eval()
        self.x = np.array([p["x"] for p in placements])
        self.y = np.array([p["y"] for p in placements])
        self.distance = np.hypot(self.x[:, None] - self.x, self.y[:, None] - self.y)
        self.tier = state["hold_features"][:-2, 2:6].numpy() @ np.arange(4)
        self.pull = state["hold_features"][:-2, 14:16].numpy()
        self.has_pull = state["hold_features"][:-2, 16].numpy()
        # Foot geometry and directional grip support stay soft. The beam
        # planner checks the complete route later.
        self.foot_support = ((self.y[:, None] - self.y >= 9)
                             & (self.y[:, None] - self.y <= 40)
                             & (np.abs(self.x[:, None] - self.x) <= 25))

    @torch.inference_mode()
    def sample(self, grade, style, count, rng):
        n = len(self.ids)
        grade_ids = torch.full((count,), GRADES.index(grade), dtype=torch.long)
        # The community labels cannot identify crossovers, opposition or
        # foot-led movement. Those styles are shaped by runtime masks/biases.
        style_id = STYLES.index(style) if style not in ("cross", "compression", "footwork") else 0
        style_ids = torch.full_like(grade_ids, style_id)
        angles = torch.full((count,), 40.)
        past_ids = np.full((count, MAX_TOKENS), n + 1, dtype=np.int64)
        past_roles = np.full_like(past_ids, BOS)
        past_ids[:, 0] = n
        chosen = np.zeros((count, n), dtype=bool)
        counts = np.zeros((count, END + 1), dtype=int)
        status = np.ones(count, dtype=int)  # 1 active, 0 complete, -1 dead end
        row_ids = np.arange(count)
        start_a = np.zeros(count, dtype=int)
        start_b = start_a.copy()
        left, right, last = (start_a.copy() for _ in range(3))
        last_side = np.ones(count, dtype=bool)
        finish_id = start_a.copy()
        prior_dx = np.zeros(count)
        # Sample a board zone, target height and emphasis per route, rather
        # than forcing every candidate through the same center lane.
        zone = rng.uniform(-56, 56, count)
        finish_rise = rng.uniform(44 if style != "dynamic" else 32, 101 if style != "dynamic" else 76, count)
        crux = rng.integers(1, 5, count)
        limit_hands = 3 if style == "dynamic" else MAX_HANDS
        limit_feet = 2 if style == "dynamic" else MAX_FEET
        for offset in range(MAX_TOKENS):
            if not np.any(status == 1):
                break
            ids = torch.from_numpy(past_ids[:, :offset + 1])
            roles = torch.from_numpy(past_roles[:, :offset + 1])
            role_logits, states = self.model(ids, roles, grade_ids, style_ids, angles)
            role_scores = role_logits[:, -1].numpy()
            allow = np.zeros_like(role_scores, dtype=bool)
            has_start = counts[:, START] > 0
            has_finish = counts[:, FINISH] > 0
            allow[:, START] = (counts[:, START] == 0) | ((counts[:, START] == 1) & (counts[:, HAND] == 0))
            left_dist, right_dist = self.distance[left], self.distance[right]
            reach = np.minimum(left_dist, right_dist)
            low = np.minimum(self.y[start_a], self.y[start_b])
            uphill = (self.y >= low[:, None] + 28) & (self.y >= self.y[last, None] - 7)
            finish_mask = uphill & (reach <= 42)
            finish_ready = (counts[:, HAND] >= (4 if style == "sustained" else 1)) & finish_mask.any(axis=1)
            allow[:, HAND] = has_start & ~has_finish & (counts[:, HAND] < limit_hands)
            allow[:, FINISH] = has_start & ~has_finish & finish_ready
            allow[:, FOOT] = has_finish & (counts[:, FOOT] < limit_feet)
            allow[:, END] = has_finish & (counts[:, FOOT] > 0)
            phase = np.argmax(np.where(allow, role_scores + rng.gumbel(size=allow.shape) * .68, -np.inf), axis=1)
            dead = (status == 1) & ~allow.any(1)
            status[dead] = -1
            status[(status == 1) & (phase == END)] = 0
            if not np.any(status == 1):
                break
            hold_scores = self.model.hold_logits(states[:, -1], torch.from_numpy(phase)).numpy()
            masks = np.zeros_like(chosen)
            for current in (START, HAND, FINISH, FOOT):
                rows = np.flatnonzero((phase == current) & (status == 1))
                if not len(rows):
                    continue
                if current == START:
                    separated = (self.distance[start_a[rows]] <= 36) & (self.distance[start_a[rows]] >= 5)
                    space = (self.y >= 16) & (self.y <= 46)
                    masks[rows] = space & np.where(counts[rows, START, None] > 0, separated, True)
                    hold_scores[rows] -= np.abs(self.x - zone[rows, None]) / 37
                elif current in (HAND, FINISH):
                    gap = reach[rows]
                    dx = self.x - self.x[last[rows], None]
                    dy = self.y - self.y[last[rows], None]
                    target = low[rows] + finish_rise[rows]
                    if current == FINISH:
                        masks[rows] = finish_mask[rows]
                        hold_scores[rows] -= np.abs(self.y - target[:, None]) / 34 + .18 * self.tier
                    else:
                        masks[rows] = (gap <= 42) & (dy >= -17) & (self.y >= low[rows, None] - 10)
                        hold_scores[rows] -= np.maximum(0, self.y - target[:, None] + 6) / 20
                        hold_scores[rows] += np.clip(dy / 19, -.8, .66)
                        theme = counts[rows, HAND, None] == crux[rows, None]
                        if style in ("cross", "traverse"):
                            hold_scores[rows] += np.clip(np.abs(dx) / 23, 0, 1.3)
                            if style == "traverse":
                                hold_scores[rows] += .48 * (dx * prior_dx[rows, None] > 0)
                            else:
                                bias = np.where(last_side[rows, None], 1, -1)
                                hold_scores[rows] += .80 * theme * (bias * dx > 9)
                        if style == "compression":
                            held = np.where(last_side[rows], left[rows], right[rows])
                            squeeze_x = self.x[held, None] - self.x
                            hold_scores[rows] += theme * (1.0 - np.abs(np.abs(squeeze_x) - 14) / 16
                                                          - np.abs(self.y - self.y[held, None]) / 19)
                        if style in ("power", "dynamic"):
                            desired = np.where(theme, 34, 22 if style == "dynamic" else 30)
                            hold_scores[rows] -= np.abs(gap - desired) / 18
                            hold_scores[rows] -= theme * .25 * self.tier
                        if style == "static":
                            hold_scores[rows] -= np.maximum(0, gap - 24) / 12
                        if style == "any":
                            hold_scores[rows] += .45 * theme * (dx * prior_dx[rows, None] < -55)
                    # Pull towards the estimated support-side shoulder. Use
                    # directional evidence as a soft preference only.
                    span_x = (self.x[left[rows]] + self.x[right[rows]])[:, None] / 2 - self.x
                    span_y = (self.y[left[rows]] + self.y[right[rows]])[:, None] / 2 - self.y - 13
                    projected = (span_x * self.pull[:, 0] + span_y * self.pull[:, 1]) / np.maximum(1, np.hypot(span_x, span_y))
                    hold_scores[rows] += projected * self.has_pull * .48
                else:
                    headroom = self.y <= self.y[finish_id[rows], None] - 11
                    first = counts[rows, FOOT] == 0
                    reachable = self.foot_support[start_a[rows]] | self.foot_support[start_b[rows]]
                    hand_placements = (past_roles[rows, :offset + 1] == HAND)
                    history = np.minimum(past_ids[rows, :offset + 1], n - 1)
                    later = (self.foot_support[history] & hand_placements[:, :, None]).any(axis=1)
                    masks[rows] = headroom & np.where(first[:, None], reachable, later | reachable)
                    use_later = style in ("footwork", "compression", "sustained")
                    if use_later:
                        hold_scores[rows] += .9 * (~first[:, None] & later & ~reachable)
            masks &= ~chosen
            status[(status == 1) & ~masks.any(1)] = -1
            selected = np.argmax(np.where(masks, hold_scores / .92 + rng.gumbel(size=masks.shape), -np.inf), axis=1)
            active = status == 1
            if offset + 1 >= MAX_TOKENS:
                break
            past_ids[active, offset + 1] = selected[active]
            past_roles[active, offset + 1] = phase[active]
            chosen[row_ids[active], selected[active]] = True
            starts = active & (phase == START)
            first_start = starts & (counts[:, START] == 0)
            start_a[first_start] = selected[first_start]
            start_b[starts] = selected[starts]
            left[starts] = start_a[starts]
            right[starts] = start_b[starts]
            hand_moves = active & (phase == HAND)
            use_right = right_dist[row_ids, selected] + np.where(last_side, 3., 0.)                 <= left_dist[row_ids, selected] + np.where(last_side, 0., 3.)
            left[hand_moves & ~use_right] = selected[hand_moves & ~use_right]
            right[hand_moves & use_right] = selected[hand_moves & use_right]
            last_side[hand_moves] = use_right[hand_moves]
            prior_dx[hand_moves] = self.x[selected[hand_moves]] - self.x[last[hand_moves]]
            last[starts | hand_moves] = selected[starts | hand_moves]
            finish_id[active & (phase == FINISH)] = selected[active & (phase == FINISH)]
            counts[row_ids[active], phase[active]] += 1
        return [[[int(self.ids[i]), int(role + 5)] for i, role in zip(past_ids[r, 1:], past_roles[r, 1:])
                 if role < END] for r in row_ids[status == 0]]


class Novelty:
    def __init__(self, routes, mirror):
        self.mirror = mirror
        self.exact = set()
        self.subsets = set()
        for route in routes:
            holds = [(int(i), int(role)) for i, role in route["holds"] if role != 8]
            self.exact.add(hand_signature(holds, mirror))
            if len(holds) <= MAX_HANDS + 4:
                self.subsets.update(self.deletions(holds))

    def deletions(self, holds):
        return {hand_signature(holds[:i] + holds[i + 1:], self.mirror) for i in range(len(holds))}

    def browser_index(self):
        # Export an approximate membership index rather than the underlying
        # community layouts. Extra matches only cause a candidate to be skipped.
        bits = bytearray(1 << 18)
        mask = len(bits) * 8 - 1
        for key in self.subsets:
            start, stride = hash32(key), hash32("near|" + key) | 1
            for i in range(4):
                index = (start + i * stride) & mask
                bits[index >> 3] |= 1 << (index & 7)
        return base64.b64encode(bits).decode("ascii")

    def classify(self, holds):
        key = hand_signature(holds, self.mirror)
        if key in self.exact:
            return "exact"
        if key in self.subsets or any(k in self.exact or k in self.subsets for k in self.deletions([h for h in holds if h[1] != 8])):
            return "near"
        return "novel"


def library(data, db):
    positions = {p["id"]: p for p in data["placements"]}
    public = read_script(ROOT / "data/tb2-setting-data.js")["templates"]
    return [*data["routes"], *public, *(board_routes(db, positions) if db else ())]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path)
    parser.add_argument("--model", type=Path, default=MODEL_PATH)
    parser.add_argument("--per-style", type=int, default=36)
    parser.add_argument("--sample-size", type=int, default=144)
    parser.add_argument("--output", type=Path, default=ROOT / "data/tb2-transformer-pool.js")
    args = parser.parse_args()
    torch.set_num_threads(min(4, torch.get_num_threads()))
    data = load_data()
    checkpoint = torch.load(args.model, map_location="cpu", weights_only=True)
    sampler = RouteSampler(checkpoint, data["placements"])
    positions = {p["id"]: p for p in data["placements"]}
    mirror = mirrors(data["placements"])
    novelty = Novelty(library(data, args.db), mirror)
    rng = np.random.default_rng(4051)
    candidates = {}
    seen, outcomes = set(), Counter()
    for grade in GRADES:
        bucket = {}
        for style in STYLES:
            kept = []
            for _ in range(3):
                for holds in sampler.sample(grade, style, args.sample_size, rng):
                    if not route_ok(holds, positions):
                        continue
                    result = novelty.classify(holds)
                    outcomes[result] += 1
                    key = hand_signature(holds, mirror)
                    if result == "novel" and key not in seen:
                        seen.add(key)
                        kept.append(holds)
                    if len(kept) >= args.per_style:
                        break
                if len(kept) >= args.per_style:
                    break
            bucket[style] = kept
        candidates[grade] = bucket
        print(grade, {style: len(rows) for style, rows in bucket.items()}, flush=True)
    metadata = {key: checkpoint[key] for key in ("train", "validation", "test", "validationLoss")}
    payload = {"layoutId": 10, "angle": 40, "conditioning": "grade + weak movement labels", "model": "transformer",
               "checkpoint": metadata, "novelty": dict(outcomes), "nearIndex": novelty.browser_index(), "routes": candidates}
    args.output.write_text("globalThis.CLIMBGEN_TRANSFORMER_POOL = " + json.dumps(payload, separators=(",", ":")) + ";\n")
    print(f"Exported {len(seen)} routes; pre-export novelty counts: {dict(outcomes)}", flush=True)


if __name__ == "__main__":
    main()

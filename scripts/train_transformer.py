"""Train a causal hold-and-role Transformer for the fixed 40° TB2 Mirror."""

import argparse
import copy
import json
import math
from collections import Counter
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

from build_tb2_setting_data import board_routes, hand_signature, hash32
from hold_spectrum import SPECTRUM, hold_context
from train_diffusion import GRADES, ROOT, load_data

MODEL_PATH = ROOT / "models/tb2-transformer.pt"
STYLES = ("any", "static", "dynamic", "traverse", "compression", "footwork", "cross", "power", "sustained")
START, HAND, FINISH, FOOT, END, BOS = range(6)
MAX_HANDS = 10
MAX_FEET = 7
MAX_TOKENS = 2 + MAX_HANDS + 1 + MAX_FEET + 1
WIDTH, LAYERS, HEADS = 128, 4, 4
COMPASS = "E ENE NE NNE N NNW NW WNW W WSW SW SSW S SSE SE ESE".split()


def read_script(path):
    return json.loads(path.read_text(encoding="utf-8").split(" = ", 1)[1].strip().removesuffix(";"))


def mirrors(placements):
    coords = {(p["x"], p["y"]): p["id"] for p in placements}
    return {p["id"]: coords[(-p["x"], p["y"])] for p in placements if (-p["x"], p["y"]) in coords}


def hold_features(placements):
    profiles = read_script(ROOT / "data/tb2-hold-profiles.js")["holds"]
    local_file = ROOT / "local/hold_vectors/tb2_mirror_force_vectors.json"
    vectors = json.loads(local_file.read_text()).get("holds", {}) if local_file.is_file() else {}
    result = []
    for p, h in zip(placements, hold_context(placements)):
        profile = profiles.get(str(p["id"]), {})
        pull = profile.get("pull") or {}
        confidence = 1. if profile.get("verified") else .28 if pull and not profile.get("unknown") else 0.
        reviewed = vectors.get(str(p["id"]), {})
        if reviewed and (reviewed.get("x"), reviewed.get("y")) == (p["x"], p["y"]):
            x, y = reviewed.get("pull_x", 0), reviewed.get("pull_y", 0)
            magnitude = math.hypot(x, y)
            if magnitude > .01:
                pull = {"x": x / magnitude, "y": y / magnitude}
                confidence = 1. if reviewed.get("labelled") else .55
        grip = min(4., float(profile.get("aspectRatio") or 1.)) / 4
        result.append([p["x"] / 72, p["y"] / 144, *h,
                       float(pull.get("x", 0)), float(pull.get("y", 0)), confidence, grip,
                       float(reviewed.get("strength") or 0)])
    return torch.tensor(result, dtype=torch.float32)


def route_ok(holds, positions):
    counts = Counter(role for _, role in holds)
    if (not 1 <= counts[5] <= 2 or not 1 <= counts[6] <= MAX_HANDS
            or counts[7] != 1 or not 1 <= counts[8] <= MAX_FEET
            or len({i for i, _ in holds}) != len(holds)):
        return False
    starts = [positions[i] for i, role in holds if role == 5]
    finish = next(positions[i] for i, role in holds if role == 7)
    return (max(p["y"] for p in starts) <= 48 and finish["y"] >= min(p["y"] for p in starts) + 24
            and any(positions[i]["y"] <= max(p["y"] for p in starts) - 6 for i, role in holds if role == 8))


def infer_orders(holds, coords, distance):
    """Find several inexpensive hand orders with paired anchors. These are weak labels."""
    starts = sorted((i for i, role in holds if role == 5), key=lambda i: coords[i][0])
    hand = tuple(i for i, role in holds if role == 6)
    finish = next(i for i, role in holds if role == 7)
    feet = [i for i, role in holds if role == 8]
    states = [(0., starts[0], starts[-1], hand, (), -1)]
    for _ in hand:
        next_states = {}
        for cost, left, right, rest, prefix, last_side in states:
            last = prefix[-1] if prefix else left
            for target in rest:
                remaining = tuple(i for i in rest if i != target)
                down = max(0, coords[last][1] - coords[target][1] - 7)
                for side, origin in enumerate((left, right)):
                    gap = distance[origin, target]
                    if gap > 45:
                        continue
                    key = (target if side == 0 else left, target if side == 1 else right, remaining, side)
                    score = cost + gap + 1.5 * down + (3 if last_side == side else 0)
                    value = (score, key[0], key[1], remaining, prefix + (target,), side)
                    if key not in next_states or score < next_states[key][0]:
                        next_states[key] = value
        states = sorted(next_states.values())[:9]
        if not states:
            return []
    completions = sorted((cost + min(distance[left, finish], distance[right, finish]), prefix)
                         for cost, left, right, _, prefix, _ in states
                         if min(distance[left, finish], distance[right, finish]) <= 45)
    result = []
    for _, order in completions:
        if order in result:
            continue
        result.append(order)
        if len(result) == 2:
            break
    return [(starts, order, finish, feet) for order in result]


def encode(line, coords):
    starts, hands, finish, feet = line
    path = [*starts, *hands, finish]
    # Feet are tokens after the finish, ordered by when they might first
    # support the hand line. No chronological foot beta is asserted.
    def foot_order(i):
        slots = [j for j, contact in enumerate(path)
                 if 10 <= coords[contact][1] - coords[i][1] <= 46 and abs(coords[contact][0] - coords[i][0]) <= 30]
        return (min(slots, default=len(path)), coords[i][1], coords[i][0])
    feet = sorted(feet, key=foot_order)
    y0 = sum(coords[i][1] for i in starts) / len(starts)
    x0 = sum(coords[i][0] for i in starts) / len(starts)
    points = np.array([[x0, y0], *(coords[i] for i in hands), coords[finish]])
    moves = np.diff(points, axis=0)
    distances = np.linalg.norm(moves, axis=1)
    ranked = np.sort(distances)
    span = np.ptp(points[:, 0])
    if len(hands) <= 4 and ranked[-1] >= 29 and ranked[-1] - ranked[-2] >= 9:
        style = "dynamic"
    elif span >= 46 and sum(abs(m[0]) >= 14 for m in moves) >= 2:
        style = "traverse"
    elif len(hands) >= 6 and np.std(distances) < 9:
        style = "sustained"
    elif sum(distances >= 27) >= 2:
        style = "power"
    elif ranked[-1] <= 25:
        style = "static"
    else:
        style = "any"
    tokens = [(i, START) for i in starts] + [(i, HAND) for i in hands] + [(finish, FINISH)] + [(i, FOOT) for i in feet]
    return tokens, STYLES.index(style)


def dataset(data, db, beta_file=None, corpus_file=None):
    placements = data["placements"]
    positions = {p["id"]: p for p in placements}
    mirror = mirrors(placements)
    atlas = SPECTRUM["holds"]
    mirrored_installations = {
        a for a, b in mirror.items()
        if atlas[str(a)]["shape"] == atlas[str(b)]["shape"]
        and positions[a]["set"] == positions[b]["set"]
        and (sum(COMPASS.index(atlas[str(i)]["installationMarker"]) for i in (a, b)) - 8) % 16 == 0
    }
    ids = {p["id"]: i for i, p in enumerate(placements)}
    coords = np.array([(p["x"], p["y"]) for p in placements])
    distance = np.linalg.norm(coords[:, None, :] - coords[None, :, :], axis=-1)
    bundle = read_script(ROOT / "data/tb2-setting-data.js")["templates"]
    public = [*data["routes"], *bundle]
    known = {hand_signature(r["holds"], mirror) for r in public}
    community = [*public, *(board_routes(db, positions) if db else ())]
    beta = json.loads(beta_file.read_text()) if beta_file else {}
    groups = {}
    for route in community:
        if route.get("grade") not in GRADES or (route.get("ascents") or 0) < 3:
            continue
        holds = [(int(i), int(role)) for i, role in route["holds"]]
        if not route_ok(holds, positions):
            continue
        key = hand_signature(holds, mirror)
        weight = float(route.get("quality") or 2) + .12 * math.log1p(route["ascents"])
        if key not in groups or weight > groups[key][0]:
            groups[key] = (weight, route, holds)
    train, valid, test = [], [], []
    teacher_used = 0
    for key, (_, route, holds) in groups.items():
        split = hash32(f"transformer-v1|{key}") % 20
        # The shared test set excludes the existing DDPM's training pool and
        # the shipped template library, including their mirrored hand layouts.
        destination = test if (key not in known and split < 2) else valid if split in (2, 3) else train
        if not db and split < 2:
            destination = test
        grade = GRADES.index(route["grade"])
        indexed = [(ids[i], role) for i, role in holds]
        orders = infer_orders(indexed, coords, distance)
        teacher = beta.get(key)
        hand_set = {i for i, role in holds if role == 6}
        if destination is train and teacher and set(teacher) == hand_set and len(teacher) == len(hand_set) and orders:
            starts, _, finish, feet = orders[0]
            orders.append((starts, tuple(ids[i] for i in teacher), finish, feet))
            teacher_used += 1
        if not orders:
            continue
        encodings = list({tuple(tokens): style for tokens, style in (encode(line, coords) for line in orders)}.items())
        if destination is train and all(i in mirrored_installations for i, _ in holds):
            paired = [(ids[mirror[i]], role) for i, role in holds]
            for line in infer_orders(paired, coords, distance)[:1]:
                tokens, style = encode(line, coords)
                if tuple(tokens) not in dict(encodings):
                    encodings.append((tuple(tokens), style))
        destination.append({"key": key, "id": route["id"], "holds": holds, "grade": grade,
                            "quality": float(route.get("quality") or 2), "ascents": route["ascents"],
                            "orders": encodings})
    assert train and valid and test and len({r["grade"] for r in train}) == len(GRADES)
    assert len({r["key"] for rows in (train, valid, test) for r in rows}) == sum(map(len, (train, valid, test)))
    print(f"Mirror groups: {len(train)} train, {len(valid)} validation, {len(test)} test. "
          f"Training groups with alternate orders or mirrors: {sum(len(r['orders']) > 1 for r in train)}; "
          f"planner orders included: {teacher_used}.", flush=True)
    if corpus_file:
        corpus_file.write_text(json.dumps({"train": train, "validation": valid, "test": test}, separators=(",", ":")))
    return train, valid, test


class HoldTransformer(nn.Module):
    def __init__(self, context):
        super().__init__()
        self.count = len(context)
        self.register_buffer("hold_features", F.pad(context, (0, 0, 0, 2)))
        self.hold = nn.Embedding(self.count + 2, WIDTH)
        self.metadata = nn.Linear(context.shape[-1], WIDTH, bias=False)
        self.role = nn.Embedding(BOS + 1, WIDTH)
        self.position = nn.Embedding(MAX_TOKENS, WIDTH)
        self.grade = nn.Embedding(len(GRADES), WIDTH)
        self.style = nn.Embedding(len(STYLES), WIDTH)
        self.angle = nn.Linear(1, WIDTH, bias=False)
        self.transformer = nn.TransformerEncoder(
            nn.TransformerEncoderLayer(WIDTH, HEADS, WIDTH * 2, .08, activation="gelu", batch_first=True, norm_first=True),
            num_layers=LAYERS, norm=nn.LayerNorm(WIDTH), enable_nested_tensor=False)
        self.next_role = nn.Linear(WIDTH, END + 1)
        self.next_hold = nn.Linear(WIDTH, self.count)

    def forward(self, ids, roles, grades, styles, angle):
        length = ids.shape[1]
        conditions = self.grade(grades) + self.style(styles) + self.angle((angle[:, None] - 30) / 20)
        tokens = self.hold(ids) + self.metadata(self.hold_features[ids]) + self.role(roles)
        tokens = tokens + self.position(torch.arange(length, device=ids.device)) + conditions[:, None]
        causal_mask = torch.ones((length, length), dtype=torch.bool, device=ids.device).triu(diagonal=1)
        state = self.transformer(tokens, mask=causal_mask, is_causal=True)
        return self.next_role(state), state

    def hold_logits(self, state, next_roles):
        return self.next_hold(state + self.role(next_roles))


def batch(rows, n, rng=None):
    lines = [row["orders"][rng.integers(len(row["orders"])) if rng is not None else 0] for row in rows]
    width = max(len(line) for line, _ in lines) + 1
    prior_ids = torch.full((len(rows), width), n + 1, dtype=torch.long)
    prior_roles = torch.full_like(prior_ids, BOS)
    role_labels = torch.full_like(prior_ids, -100)
    hold_labels = torch.full_like(prior_ids, -100)
    for i, (line, _) in enumerate(lines):
        holds, roles = zip(*line)
        prior_ids[i, :len(line) + 1] = torch.tensor([n, *holds])
        prior_roles[i, :len(line) + 1] = torch.tensor([BOS, *roles])
        role_labels[i, :len(line) + 1] = torch.tensor([*roles, END])
        hold_labels[i, :len(line)] = torch.tensor(holds)
    grades = torch.tensor([r["grade"] for r in rows])
    styles = torch.tensor([style if rng is None or rng.random() > .38 else 0 for _, style in lines])
    return prior_ids, prior_roles, grades, styles, torch.full((len(rows),), 40.), role_labels, hold_labels


def loss(model, inputs):
    ids, roles, grades, styles, angle, next_roles, next_ids = inputs
    role_logits, state = model(ids, roles, grades, styles, angle)
    hold_logits = model.hold_logits(state, next_roles.clamp_min(0))
    role_loss = F.cross_entropy(role_logits.transpose(1, 2), next_roles, reduction="none")
    hold_loss = F.cross_entropy(hold_logits.transpose(1, 2), next_ids, reduction="none")
    return (role_loss + hold_loss).sum(1) / (next_roles != -100).sum(1)


@torch.inference_mode()
def evaluate(model, rows):
    model.eval()
    metrics = [(row["grade"], value) for i in range(0, len(rows), 128)
               for row, value in zip(rows[i:i + 128], loss(model, batch(rows[i:i + 128], model.count)).tolist())]
    return float(np.mean([np.mean([value for label, value in metrics if label == g])
                          for g in sorted({label for label, _ in metrics})]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path)
    parser.add_argument("--epochs", type=int, default=18)
    parser.add_argument("--seed", type=int, default=180)
    parser.add_argument("--output", type=Path, default=MODEL_PATH)
    parser.add_argument("--corpus", type=Path)
    parser.add_argument("--planner-orders", type=Path)
    parser.add_argument("--resume", type=Path)
    args = parser.parse_args()
    if args.epochs < 1:
        parser.error("--epochs must be positive")
    torch.set_num_threads(min(6, torch.get_num_threads()))
    torch.manual_seed(args.seed)
    rng = np.random.default_rng(args.seed)
    data = load_data()
    train, valid, test = dataset(data, args.db, args.planner_orders, args.corpus)
    model = HoldTransformer(hold_features(data["placements"]))
    if args.resume:
        state = torch.load(args.resume, weights_only=True, map_location="cpu")["state_dict"]
        state["hold_features"] = model.hold_features
        model.load_state_dict(state)
    optimizer = torch.optim.AdamW(model.parameters(), lr=.00065 if not args.resume else .00022, weight_decay=.02)
    counts = Counter(row["grade"] for row in train)
    weights = np.array([(1 + max(0, row["quality"] - 2.4) * 1.2) * math.log1p(row["ascents"]) ** .45
                        / counts[row["grade"]] ** .4 for row in train])
    weights /= weights.sum()
    best = evaluate(model, valid) if args.resume else math.inf
    best_state = copy.deepcopy(model.state_dict())
    args.output.parent.mkdir(parents=True, exist_ok=True)
    for epoch in range(args.epochs):
        model.train()
        choices = rng.choice(len(train), len(train), replace=True, p=weights)
        train_loss = 0.
        for offset in range(0, len(choices), 112):
            rows = [train[i] for i in choices[offset:offset + 112]]
            value = loss(model, batch(rows, model.count, rng)).mean()
            optimizer.zero_grad()
            value.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            train_loss += value.item() * len(rows)
        val = evaluate(model, valid)
        print(f"Epoch {epoch + 1}: train {train_loss / len(train):.3f}, validation {val:.3f}", flush=True)
        if val < best:
            best, best_state = val, copy.deepcopy(model.state_dict())
            checkpoint = {"state_dict": best_state, "hold_ids": [p["id"] for p in data["placements"]],
                          "grades": GRADES, "styles": list(STYLES), "train": len(train), "validation": len(valid),
                          "test": len(test), "validationLoss": best, "seed": args.seed}
            torch.save(checkpoint, args.output)
    model.load_state_dict(best_state)
    print(f"Held-out macro next-token NLL {evaluate(model, test):.3f}; checkpoint {args.output}", flush=True)


if __name__ == "__main__":
    main()

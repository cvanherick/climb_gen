"""Train and sample a grade-conditioned GRU on inferred TB2 hold sequences."""

import argparse
import copy
import math
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

from build_tb2_setting_data import board_routes, hand_signature, hash32
from train_diffusion import (GRADES, ROLE_ORDER, ROLE_TO_CHANNEL, ROOT, load_data,
                             movement_plan, route_passes_app_quality)

MODEL_PATH = ROOT / "models/tb2-rnn.pt"
MAX_FEET = 5


class HoldGRU(nn.Module):
    def __init__(self, hold_count):
        super().__init__()
        self.hold_count = hold_count
        self.hold = nn.Embedding(hold_count + 2, 64, padding_idx=hold_count + 1)
        self.grade = nn.Embedding(len(GRADES), 20)
        self.role = nn.Embedding(len(ROLE_ORDER), 12)
        self.recurrent = nn.GRU(96, 128, batch_first=True)
        self.output = nn.Linear(128, hold_count)

    def forward(self, previous, grade, role, state=None):
        grades = self.grade(grade)[:, None, :].expand(-1, previous.shape[1], -1)
        inputs = torch.cat((self.hold(previous), grades, self.role(role)), dim=-1)
        hidden, state = self.recurrent(inputs, state)
        return self.output(hidden), state


def hand_mirror(placements):
    coords = {(p["x"], p["y"]): p["id"] for p in placements}
    return {p["id"]: coords.get((-p["x"], p["y"]), p["id"]) for p in placements}


def ordered_route(holds, positions):
    plan = movement_plan(holds, positions)
    if plan is None:
        return None
    starts = sorted((i for i, role in holds if role == 5), key=lambda i: (positions[i]["x"], i))
    feet = sorted((i for i, role in holds if role == 8), key=lambda i: (positions[i]["y"], i))
    return ([(i, 5) for i in starts] + [(s["id"], s["role"]) for s in plan]
            + [(i, 8) for i in feet[:MAX_FEET]])


def training_examples(data, database):
    placements = data["placements"]
    positions = {p["id"]: p for p in placements}
    mirror = hand_mirror(placements)
    by_key = {}
    routes = list(data["routes"])
    if database:
        routes.extend(r for r in board_routes(database, positions) if r["ascents"] >= 3)
    for route in routes:
        grade = route["grade"]
        if grade not in GRADES or route.get("no_match"):
            continue
        holds = [(int(i), int(role)) for i, role in route["holds"]]
        if not route_passes_app_quality(holds, positions):
            continue
        key = hand_signature(holds, mirror)
        previous = by_key.get(key)
        if previous and route.get("ascents", 0) <= previous["ascents"]:
            continue
        by_key[key] = {**route, "holds": holds}
    groups = defaultdict(list)
    for key, route in by_key.items():
        line = ordered_route(route["holds"], positions)
        if line:
            groups[route["grade"]].append((key, line))
    train, validation = [], []
    for grade, items in sorted(groups.items()):
        items.sort(key=lambda row: (hash32(row[0]), row[0]))
        valid_size = max(1, round(len(items) * .12)) if len(items) > 1 else 0
        for destination, part in ((validation, items[:valid_size]), (train, items[valid_size:])):
            destination.extend((GRADES.index(grade), line) for _, line in part)
    missing = set(range(len(GRADES))) - {grade for grade, _ in train}
    if missing or not validation:
        raise ValueError(f"Insufficient grouped TB2 data for training. Missing grades: {[GRADES[i] for i in sorted(missing)]}")
    return train, validation


def tensors(examples, index):
    width = max(len(line) for _, line in examples)
    previous = torch.full((len(examples), width), len(index) + 1, dtype=torch.long)
    roles = torch.zeros_like(previous)
    target = torch.full_like(previous, -100)
    for row, (_, line) in enumerate(examples):
        ids = [index[i] for i, _ in line]
        previous[row, :len(line)] = torch.tensor([len(index), *ids[:-1]])
        roles[row, :len(line)] = torch.tensor([ROLE_TO_CHANNEL[role] for _, role in line])
        target[row, :len(line)] = torch.tensor(ids)
    grades = torch.tensor([grade for grade, _ in examples])
    return previous, grades, roles, target


def batch_loss(model, batch):
    previous, grades, roles, target = batch
    logits, _ = model(previous, grades, roles)
    losses = F.cross_entropy(logits.transpose(1, 2), target, reduction="none")
    return losses.sum(1) / (target != -100).sum(1)


def train(data, database, epochs, seed):
    torch.manual_seed(seed)
    train_rows, validation_rows = training_examples(data, database)
    ids = [p["id"] for p in data["placements"]]
    index = {i: offset for offset, i in enumerate(ids)}
    train_data, valid_data = tensors(train_rows, index), tensors(validation_rows, index)
    model = HoldGRU(len(ids))
    optim = torch.optim.AdamW(model.parameters(), lr=.002)
    grade_counts = Counter(grade for grade, _ in train_rows)
    weights = torch.tensor([1 / math.sqrt(grade_counts[g]) for g, _ in train_rows])
    schedules = {grade: Counter() for grade in GRADES}
    for grade, line in train_rows:
        counts = Counter(role for _, role in line)
        schedules[GRADES[grade]][tuple(counts[role] for role in ROLE_ORDER)] += 1
    best_loss, best = math.inf, None
    for epoch in range(epochs):
        model.train()
        train_loss = 0
        for batch_idx in torch.multinomial(weights, len(weights), replacement=True).split(96):
            optim.zero_grad()
            loss = batch_loss(model, tuple(column[batch_idx] for column in train_data)).mean()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optim.step()
            train_loss += loss.item() * len(batch_idx)
        model.eval()
        with torch.no_grad():
            losses = torch.cat([batch_loss(model, tuple(column[start:start + 96] for column in valid_data))
                                for start in range(0, len(validation_rows), 96)])
            grades = valid_data[1]
            valid_loss = float(torch.stack([losses[grades == g].mean() for g in grades.unique()]).mean())
        if valid_loss < best_loss:
            best_loss, best = valid_loss, copy.deepcopy(model.state_dict())
        print(f"Epoch {epoch + 1}/{epochs}  train {train_loss / len(train_rows):.3f}  validation {valid_loss:.3f}", flush=True)
    return {"state_dict": best, "hold_ids": ids, "grades": GRADES, "seed": seed,
            "training_routes": len(train_rows), "validation_routes": len(validation_rows),
            "validation_loss": best_loss, "schedules": {
                grade: [[list(counts), n] for counts, n in counter.items()] for grade, counter in schedules.items()
            }}


class SequentialSampler:
    def __init__(self, checkpoint, placements):
        self.ids = np.array([p["id"] for p in placements])
        if self.ids.tolist() != checkpoint["hold_ids"] or checkpoint["grades"] != GRADES:
            raise ValueError("The GRU checkpoint uses a different board or grade order.")
        self.model = HoldGRU(len(self.ids))
        self.model.load_state_dict(checkpoint["state_dict"])
        self.model.eval()
        self.schedules = checkpoint["schedules"]
        self.x = np.array([p["x"] for p in placements])
        self.y = np.array([p["y"] for p in placements])
        self.dist = np.hypot(self.x[:, None] - self.x, self.y[:, None] - self.y)

    @torch.inference_mode()
    def sample(self, grade, style, count, rng):
        available = self.schedules[grade]
        weights = [row[1] for row in available]
        starts, hands, _, feet = available[rng.choice(len(available), p=np.array(weights) / sum(weights))][0]
        if style == "dynamic":
            hands, feet = 3, min(feet, 2)
        elif style == "sustained":
            hands = 5
        roles = [5] * starts + [6] * hands + [7] + [8] * feet
        grade_ids = torch.full((count,), GRADES.index(grade), dtype=torch.long)
        previous = torch.full((count, 1), len(self.ids), dtype=torch.long)
        chosen = np.zeros((count, len(roles)), dtype=int)
        used = np.zeros((count, len(self.ids)), dtype=bool)
        rows = np.arange(count)
        live = np.ones(count, dtype=bool)
        state = None
        for step, role in enumerate(roles):
            phase = torch.full_like(previous, ROLE_TO_CHANNEL[role])
            logits, state = self.model(previous, grade_ids, phase, state)
            if role == 5:
                mask = np.broadcast_to((self.y >= 16) & (self.y <= 44), used.shape).copy()
                if step == 1:
                    mask &= (self.dist[chosen[:, 0]] <= 35) & (self.x >= self.x[chosen[:, 0], None])
            else:
                start_y = self.y[chosen[:, :starts]].mean(axis=1, keepdims=True)
                start_x = self.x[chosen[:, :starts]].mean(axis=1, keepdims=True)
                if role in (6, 7):
                    if step == starts:
                        left = chosen[:, 0].copy()
                        right = chosen[:, starts - 1].copy()
                    d_left, d_right = self.dist[left], self.dist[right]
                    height = self.y[chosen[:, step - 1], None]
                    mask = (np.minimum(d_left, d_right) <= 36) & (self.y >= height - 14)
                    if role == 7:
                        mask &= (self.y >= start_y + 48) & (self.y >= height)
                    else:
                        progress = step - starts + 1
                        mask &= (self.y >= start_y + 4 * progress) & (self.y <= start_y + 27 * progress)
                        if style == "dynamic" and progress == 3:
                            logits[:, 0] += torch.from_numpy(np.minimum(d_left, d_right) / 28 - .7).float()
                elif step == starts + hands + 1:
                    mask = ((self.y <= start_y - 8) & (self.y >= start_y - 33)
                            & (np.abs(self.x - start_x) <= 26))
                else:
                    hand_ids = chosen[:, :starts + hands]
                    mask = ((self.y >= self.y[chosen[:, step - 1], None])
                            & (self.y <= self.y[chosen[:, starts + hands], None] - 16)
                            & (self.dist[hand_ids].min(axis=1) <= 36))
            mask &= ~used
            live &= mask.any(axis=1)
            # Dead rows stay in the batch to keep the recurrent state aligned.
            scores = logits[:, 0].numpy() / .95 + rng.gumbel(size=mask.shape)
            selected = np.argmax(np.where(mask, scores, -np.inf), axis=1)
            chosen[:, step] = selected
            used[rows, selected] = True
            if role == 6:
                use_left = d_left[rows, selected] < d_right[rows, selected]
                left = np.where(use_left, selected, left)
                right = np.where(use_left, right, selected)
            previous = torch.from_numpy(selected[:, None])
        return [[[int(self.ids[i]), role] for i, role in zip(row, roles)] for row in chosen[live]]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, help="Optional TB2 SQLite snapshot for additional community routes")
    parser.add_argument("--epochs", type=int, default=30)
    parser.add_argument("--seed", type=int, default=180)
    parser.add_argument("--output", type=Path, default=MODEL_PATH)
    args = parser.parse_args()
    if args.epochs < 1:
        parser.error("--epochs must be positive")
    torch.set_num_threads(min(4, torch.get_num_threads()))
    checkpoint = train(load_data(), args.db, args.epochs, args.seed)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    torch.save(checkpoint, args.output)
    print(f"Saved {args.output} ({checkpoint['training_routes']} train, {checkpoint['validation_routes']} validation)")


if __name__ == "__main__":
    main()

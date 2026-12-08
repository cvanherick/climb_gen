/* Compose new TB2 problems from grade-matched holds and movement patterns. */
(function attach(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ClimbGenRouteGenerator = api;
})(typeof globalThis === 'object' ? globalThis : this, (root) => {
  if (!root.ClimbGenHoldSpectrum && typeof require === 'function') require('./hold_spectrum');
  if (!root.CLIMBGEN_SETTING_DATA && typeof require === 'function') require('./data/tb2-setting-data');
  const settingData = root.CLIMBGEN_SETTING_DATA;
  const roles = { start: 5, hand: 6, finish: 7, foot: 8 };
  const signature = (holds) => holds.map(([id, role]) => `${id}r${role}`).sort().join('|');
  function hash(value) {
    let h = 2166136261;
    for (const ch of String(value)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function randomFrom(seed) {
    let state = seed || 1;
    return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
  }
  const clamp01 = (value) => Math.min(1, Math.max(0, value));
  const styles = {
    any: { label: 'Any style', description: 'Try a different movement theme each time.' },
    static: { label: 'Static', description: 'Shorter reaches from stable, supported positions.' },
    dynamic: { label: 'Dyno-like', description: 'A compact setup into one long reach and a positive catch.' },
    traverse: { label: 'Traverse', description: 'Link sideways moves before climbing to the finish.', intent: 'rising traverse' },
    compression: { label: 'Compression', description: 'Bring the hands into opposition and support the squeeze with your feet.', intent: 'compression' },
    footwork: { label: 'Technical footwork', description: 'Place and load a higher foot before reaching.', intent: 'foot-led reach' },
    cross: { label: 'Cross-through', description: 'Reach one hand across the other through the crux.', intent: 'cross-through' },
    power: { label: 'Power', description: 'Link multiple big pulls from established footholds.', intent: 'power sequence' },
    sustained: { label: 'Sustained', description: 'Climb a longer sequence of similarly demanding moves.', intent: 'sustained sequence' },
  };
  // Offsets from the starting stance to the setup, crux and exit. Width,
  // height and handedness vary independently before choosing real holds.
  const patterns = {
    'change of direction': { beats: [[12, 14], [31, 27], [13, 44], [1, 56], [12, 70]], crux: 2 },
    'rising traverse': { beats: [[7, 16], [24, 26], [42, 38], [40, 54], [32, 70]], crux: 2 },
    'setup and reach': { beats: [[3, 12], [9, 23], [21, 49], [16, 58], [11, 72]], crux: 2 },
    'compression': { beats: [[-9, 15], [18, 27], [4, 31], [14, 49], [20, 66]], crux: 2 },
    'foot-led reach': { beats: [[7, 13], [13, 22], [21, 48], [14, 58], [24, 72]], crux: 2 },
    'cross-through': { beats: [[-9, 12], [9, 21], [25, 34], [17, 51], [31, 70]], crux: 2 },
    'power sequence': { beats: [[-8, 13], [18, 24], [-6, 42], [17, 54], [3, 71]], crux: 2 },
    'sustained sequence': { beats: [[7, 13], [17, 26], [12, 39], [23, 51], [15, 64], [24, 78]], crux: 3 },
  };
  const phrases = Object.keys(patterns);
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const mean = values => values.reduce((sum, n) => sum + n, 0) / Math.max(1, values.length);
  function lengthConsistency(lengths) {
    const center = mean(lengths);
    const spread = Math.sqrt(mean(lengths.map(length => (length - center) ** 2)));
    return clamp01(1 - spread / Math.max(1, center * .62));
  }
  function inwardPull(point, side) {
    const profile = point?.profile;
    if (!profile || profile.unknown) return 0;
    return clamp01(-side * (profile.pull?.x ?? 0)) * (profile.verified ? 1 : .6);
  }
  function handSignature(holds, mirror) {
    const hands = holds.filter(([, role]) => role !== roles.foot);
    const original = signature(hands);
    return [original, signature(hands.map(([id, role]) => [mirror.get(String(id)) ?? id, role]))].sort()[0];
  }
  function oneHandRemoved(holds, mirror) {
    const hands = holds.filter(([, role]) => role !== roles.foot);
    return hands.map((_, index) => handSignature(hands.filter((_, i) => i !== index), mirror));
  }
  function movementFit(points, phrase) {
    // Work in board coordinates. A mirrored sequence has the same character.
    const moves = points.slice(1).map((point, index) => {
      const dx = point.x - points[index].x, dy = point.y - points[index].y;
      return { dx, dy, length: Math.hypot(dx, dy) };
    });
    if (phrase === 'power sequence') {
      const lengths = moves.map(move => move.length).sort((a, b) => b - a);
      return clamp01(((lengths[1] ?? 0) - 12) / 12);
    }
    if (phrase === 'sustained sequence') {
      return clamp01((moves.length - 3) / 3) * lengthConsistency(moves.map(move => move.length));
    }
    let best = 0;
    for (let i = 1; i < moves.length; i++) {
      const a = moves[i - 1], b = moves[i];
      const width = clamp01(Math.min(Math.abs(a.dx), Math.abs(b.dx)) / 16);
      let fit;
      if (phrase === 'change of direction') {
        fit = a.dx * b.dx < 0 ? width : 0;
      } else if (phrase === 'rising traverse' || phrase === 'cross-through') {
        fit = a.dx * b.dx > 0 ? width * clamp01((a.dy + b.dy) / 16) : 0;
      } else if (phrase === 'compression') {
        fit = clamp01((20 - b.length) / 12) * clamp01(Math.abs(b.dx) / 8) * clamp01((a.length - b.length) / 10);
      } else if (phrase === 'foot-led reach') {
        fit = clamp01((b.dy - 14) / 16) * clamp01((20 - a.length) / 12);
      } else {
        // Look for contrasting beats, with a shorter move after the crux.
        const reset = moves[i + 1];
        fit = reset ? clamp01((b.length - a.length) / 14) * clamp01((b.length - reset.length) / 12) : 0;
      }
      best = Math.max(best, fit);
    }
    return best;
  }
  function handLine(holds, placements, plan) {
    const points = (role) => holds.filter(([, r]) => r === role).map(([id]) => placements.get(String(id)));
    const starts = points(roles.start);
    const first = { x: 0, y: 0 };
    for (const p of starts) { first.x += p.x / starts.length; first.y += p.y / starts.length; }
    if (plan) {
      const touched = new Set(holds.filter(([, r]) => r === roles.start).map(([id]) => String(id)));
      const line = [first];
      for (const step of plan.steps || []) {
        const id = String(step.id);
        if (!step.limb?.endsWith('Hand') || touched.has(id) || !placements.has(id)) continue;
        touched.add(id);
        line.push(placements.get(id));
      }
      return line;
    }
    return [first, ...points(roles.hand).sort((a,b) => a.y - b.y || a.x - b.x), ...points(roles.finish)];
  }
  function betaFit(holds, placements, plan, phrase) {
    const steps = plan.steps || [];
    const reached = new Set();
    const advances = steps.filter(step => {
      if (!step.limb?.endsWith('Hand') || ![roles.hand, roles.finish].includes(step.role) || reached.has(String(step.id))) return false;
      reached.add(String(step.id));
      return true;
    });
    const lengths = advances.map(step => step.movementDistance).filter(Number.isFinite);
    if (phrase === 'power sequence') {
      const secondReach = [...lengths].sort((a, b) => b - a)[1] ?? 0;
      return clamp01((secondReach - 24) / 20);
    }
    if (phrase === 'sustained sequence') {
      const effort = advances.filter(step => Number.isFinite(step.movementDistance)).map(step => {
        const tier = placements.get(String(step.id))?.difficulty?.handTier;
        return step.movementDistance * (1 + .14 * (tier ?? 1)) + (step.releaseSupportDistance ?? 0) * .16;
      });
      return clamp01((advances.length - 3) / 3) * (.35 + .65 * lengthConsistency(effort));
    }
    if (phrase === 'cross-through') {
      return Math.max(0, ...advances.filter(step => step.role === roles.hand && step.movementType === 'cross-through')
        .map(step => .45 + .55 * clamp01((step.movementDistance - 8) / 24)));
    }
    if (phrase !== 'compression' && phrase !== 'foot-led reach') {
      return movementFit(handLine(holds, placements, plan), phrase);
    }
    let best = 0;
    const span = contacts => {
      const left = placements.get(String(contacts?.leftHand)), right = placements.get(String(contacts?.rightHand));
      if (!left || !right || left === right) return null;
      const [outerLeft, outerRight] = left.x <= right.x ? [left, right] : [right, left];
      return { across: outerRight.x - outerLeft.x, rise: Math.abs(left.y - right.y),
        opposition: Math.min(inwardPull(outerLeft, -1), inwardPull(outerRight, 1)) };
    };
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i], before = steps[i - 1];
      if (!step.limb?.endsWith('Hand') || step.role !== roles.hand) continue;
      if (phrase === 'compression') {
        const a = span(before?.contacts ?? plan.initialContacts), b = span(step.contacts);
        if (a && b && b.rise <= 16) {
          const geometry = clamp01((a.across - b.across) / 14) * clamp01((32 - b.across) / 14)
            * clamp01(b.across / 8);
          best = Math.max(best, geometry * .7 + b.opposition * .3);
        }
      } else if (before?.limb?.endsWith('Foot') && before.pose && step.pose) {
        const prior = steps[i - 2]?.contacts ?? plan.initialContacts;
        const from = placements.get(String(prior?.[before.limb]));
        const to = placements.get(String(before.id));
        const target = placements.get(String(step.id));
        if (!from || !to || !target) continue;
        const stepUp = clamp01((to.y - from.y - 3) / 14);
        const reach = clamp01((step.movementDistance - 10) / 17);
        const alignment = clamp01(1 - Math.abs(target.x - to.x) / 32);
        best = Math.max(best, stepUp * reach * alignment);
      }
    }
    return best;
  }
  function usesCrux(plan, pair) {
    if (!pair) return false;
    const [setup, catchHold] = pair.map(String);
    return plan.steps.some((step, index) => {
      if (step.role !== roles.hand || !step.limb?.endsWith('Hand') || String(step.id) !== catchHold) return false;
      const contacts = plan.steps[index - 1]?.contacts ?? plan.initialContacts;
      return [contacts?.leftHand, contacts?.rightHand].some(id => String(id) === setup);
    });
  }
  function designTarget(line, pivot, phrase, side, grade) {
    const before = line[pivot - 1], after = line[pivot + 1];
    if (phrase === 'compression') return { x: before.x + side * 9, y: before.y + 6 };
    if (phrase === 'foot-led reach') return { x: before.x + (after.x - before.x) * .35, y: before.y + 8 };
    const mix = phrase === 'setup and reach' ? 0.28 : 0.5;
    const bend = phrase === 'change of direction' ? side * (10 + grade * 0.6) : 0;
    return { x: before.x + (after.x - before.x) * mix + bend, y: before.y + (after.y - before.y) * mix };
  }
  function assess(holds, placements, options = {}) {
    const get = (id) => placements.get(String(id)) || placements.get(id);
    const starts = holds.filter(([, role]) => role === roles.start).map(([id]) => get(id)).filter(Boolean);
    const hands = holds.filter(([, role]) => role === roles.hand).map(([id]) => get(id)).filter(Boolean);
    const finishes = holds.filter(([, role]) => role === roles.finish).map(([id]) => get(id)).filter(Boolean);
    const feet = holds.filter(([, role]) => role === roles.foot).map(([id]) => get(id)).filter(Boolean);
    if (starts.length < 1 || starts.length > 2 || hands.length < 3 || hands.length > 5 || finishes.length !== 1 || !feet.length) return { ok: false, reason: 'hold roles' };
    const allHands = [...starts, ...hands, ...finishes];
    const startY = starts.reduce((n, p) => n + p.y, 0) / starts.length;
    const finishY = finishes[0].y;
    const verticalSpan = Math.max(...allHands.map((p) => p.y)) - Math.min(...allHands.map((p) => p.y));
    const lowMiddleCount = hands.filter((p) => p.y < startY - 10).length;
    const isolatedDistance = Math.max(...hands.map((p) => Math.min(...allHands.filter((q) => q !== p).map((q) => Math.hypot(p.x - q.x, p.y - q.y)))));
    if (starts.some((p) => p.y > (options.maxStartY ?? 44))) return { ok: false, reason: 'start hold too high' };
    if (starts.length > 1 && Math.hypot(starts[0].x - starts[1].x, starts[0].y - starts[1].y) > 40) return { ok: false, reason: 'start holds too far apart' };
    if (finishY - startY < (options.minFinishProgress ?? 24)) return { ok: false, reason: 'finish below route progress' };
    if (verticalSpan < (options.minVerticalSpan ?? 48)) return { ok: false, reason: 'route too compressed vertically' };
    if (lowMiddleCount > 1) return { ok: false, reason: 'too many hands below the start' };
    if (isolatedDistance > (options.maxHoldGap ?? 36)) return { ok: false, reason: 'isolated hand hold' };
    if (!hasProgressingHandSequence(starts, hands, finishes[0], options.maxReach ?? 36)) return { ok: false, reason: 'no upward hand sequence' };
    return { ok: true, features: { finishProgress: finishY - startY, verticalSpan, lowMiddleCount, isolatedDistance } };
  }
  function compactDynoHolds(holds, placements) {
    const starts = holds.filter(([, role]) => role === roles.start);
    const middleHands = holds.filter(([, role]) => role === roles.hand);
    const finishes = holds.filter(([, role]) => role === roles.finish);
    const feet = holds.filter(([, role]) => role === roles.foot);
    if (middleHands.length <= 3 && feet.length <= 2) return holds;

    const startPoints = starts.map(([id]) => placements.get(String(id))).filter(Boolean);
    const startCenter = {
      x: startPoints.reduce((sum, p) => sum + p.x, 0) / Math.max(1, startPoints.length),
      y: startPoints.reduce((sum, p) => sum + p.y, 0) / Math.max(1, startPoints.length),
    };
    const compactFeet = feet.map((hold) => ({ hold, point: placements.get(String(hold[0])) }))
      .filter((item) => item.point)
      .sort((a, b) => Math.hypot(a.point.x - startCenter.x, a.point.y - startCenter.y) - Math.hypot(b.point.x - startCenter.x, b.point.y - startCenter.y))
      .slice(0, 2).map((item) => item.hold);
    const evaluateSubset = (subset) => {
      const candidate = [...starts, ...subset, ...finishes, ...compactFeet];
      if (!assess(candidate, placements).ok) return null;
      const points = subset.map(([id]) => placements.get(String(id))).filter(Boolean);
      let spread = 0;
      for (let i = 0; i < points.length; i++) for (let j = i + 1; j < points.length; j++) {
        spread += Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y);
      }
      return { candidate, spread };
    };
    let best = null;
    const choose = (from, picked) => {
      if (picked.length === 3) {
        const evaluated = evaluateSubset(picked);
        if (evaluated && (!best || evaluated.spread > best.spread)) best = evaluated;
        return;
      }
      for (let i = from; i <= middleHands.length - (3 - picked.length); i++) choose(i + 1, [...picked, middleHands[i]]);
    };
    choose(0, []);
    return best?.candidate || null;
  }
  function hasProgressingHandSequence(starts, hands, finish, maxReach) {
    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const initialStartY = starts.reduce((n, p) => n + p.y, 0) / starts.length;
    const memo = new Set();
    function visit(left, right, remaining, lastY) {
      if (!remaining.length) return Math.min(distance(left, finish), distance(right, finish)) <= maxReach && finish.y >= initialStartY + 20 && finish.y >= lastY - 20;
      const key = `${left.id},${right.id}|${remaining.map((p) => p.id).sort().join(',')}|${Math.round(lastY / 8)}`;
      if (memo.has(key)) return false;
      memo.add(key);
      for (const target of remaining) {
        if (target.y < lastY - 20) continue;
        const rest = remaining.filter((p) => p !== target);
        if (distance(left, target) <= maxReach && visit(target, right, rest, target.y)) return true;
        if (distance(right, target) <= maxReach && visit(left, target, rest, target.y)) return true;
      }
      return false;
    }
    const left = [...starts].sort((a, b) => a.x - b.x)[0];
    const right = [...starts].sort((a, b) => a.x - b.x).at(-1);
    return visit(left, right, hands, initialStartY);
  }
  function create(data, options = {}) {
    root.ClimbGenHoldSpectrum?.apply(data.placements);
    const placements = new Map(data.placements.map((p) => [String(p.id), p]));
    const coordinates = new Map(data.placements.map(p => [`${p.x},${p.y}`, p.id]));
    const mirror = new Map(data.placements.map(p => [String(p.id), coordinates.get(`${-p.x},${p.y}`)]));
    const corpus = data.layout_id === 10 ? settingData : null;
    const fingerprints = new Set();
    if (corpus?.handSignatures) {
      const bytes = Uint8Array.from(atob(corpus.handSignatures), c => c.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < view.byteLength; i += 4) fingerprints.add(view.getUint32(i, true));
    }
    const evaluatorApi = root.ClimbGenRouteEvaluator || (typeof require === 'function' ? require('./route_evaluator') : null);
    const evaluator = options.evaluator || evaluatorApi?.create?.();
    const frequencyByGrade = new Map();
    const routesByGrade = new Map();
    const communityRoutes = [...data.routes, ...(corpus?.templates || [])];
    for (const route of communityRoutes) {
      if (!/^V(?:[0-9]|10|11)$/.test(route.grade || '') || !Array.isArray(route.holds)) continue;
      if (!routesByGrade.has(route.grade)) routesByGrade.set(route.grade, []);
      if (Number(route.quality || 0) < (options.minCommunityQuality ?? 2.4) || Number(route.ascents || 0) < 3) continue;
      if (!assess(route.holds, placements).ok) continue;
      routesByGrade.get(route.grade).push(route);
      if (!frequencyByGrade.has(route.grade)) {
        frequencyByGrade.set(route.grade, Object.fromEntries(Object.values(roles).map(role => [role, new Map()])));
      }
      const gradeFrequency = frequencyByGrade.get(route.grade);
      for (const [id, role] of route.holds) if (gradeFrequency[role]) gradeFrequency[role].set(String(id), (gradeFrequency[role].get(String(id)) || 0) + 1);
    }
    for (const candidate of data.generated || []) {
      if (candidate.generator !== 'grade-conditional-ddpm' || !/^V(?:[0-9]|10|11)$/.test(candidate.source?.grade || '') || !assess(candidate.holds, placements).ok) continue;
      if (!routesByGrade.has(candidate.source.grade)) routesByGrade.set(candidate.source.grade, []);
      routesByGrade.get(candidate.source.grade).push({ id: `ddpm-${signature(candidate.holds).slice(0, 12)}`, grade: candidate.source.grade, holds: candidate.holds, quality: 2.4, ascents: 3, templateKind: 'ddpm' });
    }
    const grades = [...routesByGrade.keys()].filter((grade) => /^V(?:[0-9]|10|11)$/.test(grade) && routesByGrade.get(grade).length).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    if (!grades.length) throw new Error('No quality-checked TB2 community templates are available');
    for (const grade of grades) routesByGrade.get(grade).sort((a, b) => Number(b.quality || 0) - Number(a.quality || 0) || Number(b.ascents || 0) - Number(a.ascents || 0));
    const sourceHands = new Set(), sourceSubsets = new Set();
    for (const route of [...communityRoutes, ...(data.generated || [])]) {
      if (!Array.isArray(route.holds)) continue;
      sourceHands.add(handSignature(route.holds, mirror));
      const handCount = route.holds.filter(([, role]) => role !== roles.foot).length;
      // Generated routes can use at most eight handholds. Only index
      // templates close enough in size for a single edit to matter.
      if (handCount <= 9) {
        for (const subset of oneHandRemoved(route.holds, mirror)) sourceSubsets.add(subset);
      }
    }
    const holdPools = new Map([...frequencyByGrade].map(([grade, frequencies]) => [grade,
      Object.fromEntries(Object.entries(frequencies).map(([role, counts]) => [
        role, [...counts].map(([id, count]) => ({ point: placements.get(id), count })),
      ])),
    ]));
    const seen = new Set(), seenHands = new Set(), recentRoutes = [];
    const salt = options.salt ?? `${Date.now()}-${Math.random()}`;
    const weightedPick = (items, weight, rng) => {
      const weights = items.map((item) => Math.max(0.0001, weight(item)));
      let n = rng() * weights.reduce((a, b) => a + b, 0);
      for (let i = 0; i < items.length; i++) { n -= weights[i]; if (n <= 0) return items[i]; }
      return items.at(-1);
    };
    function compose(grade, phrase, style, rng) {
      const pool = holdPools.get(grade), pattern = patterns[phrase];
      if (!pool || !pattern) return null;
      const tier = Number(grade.slice(1));
      const picked = new Set();
      function choose(role, target, range, accepts = () => true, preference = () => 1) {
        const candidates = pool[role].filter(({ point }) =>
          !picked.has(point.id) && distance(point, target) <= range && accepts(point));
        if (!candidates.length) return null;
        const sample = weightedPick(candidates, ({ point, count }) =>
          (1 + Math.log1p(count)) * Math.exp(-distance(point, target) / (range * .36)) * preference(point), rng).point;
        picked.add(sample.id);
        return sample;
      }
      const first = choose(roles.start, { x: (rng() - .5) * 92, y: 17 + rng() * 23 }, 44, p => p.y <= 44);
      if (!first) return null;
      const side = Math.abs(first.x) > 22 ? -Math.sign(first.x) : rng() < .5 ? -1 : 1;
      const split = rng() < .48 ? choose(roles.start, { x: first.x - 12 * side, y: first.y + 2 }, 14,
        p => p.y <= 44 && distance(p, first) >= 6) : null;
      const origin = split ? { x: (first.x + split.x) / 2, y: (first.y + split.y) / 2 } : first;
      const hands = [first, split ?? first];
      const width = (style === 'traverse' || style === 'power' ? .96 : .78) + rng() * .44;
      const rise = Math.min((140 - origin.y) / pattern.beats.at(-1)[1], .85 + rng() * .33);
      const sway = (rng() - .5) * 16;
      const finishIndex = pattern.beats.length - 1;
      const indexes = style === 'dynamic' ? [0, 1, 2, finishIndex] : [...pattern.beats.keys()];
      const line = new Map();
      const stepReach = Math.min(36, 31 + tier * .8);
      let lastHand = 1;
      for (const index of indexes) {
        const [dx, dy] = pattern.beats[index];
        const role = index === finishIndex ? roles.finish : roles.hand;
        const target = { x: origin.x + dx * width * side + sway * dy / 72, y: origin.y + dy * rise };
        const point = choose(role, target, 21, p => {
          if (role === roles.finish && p.y < origin.y + 50) return false;
          if (role === roles.hand && p.y < origin.y + 6) return false;
          return hands.some(hand => distance(p, hand) <= stepReach);
        }, p => {
          if (style === 'dynamic' && index === pattern.crux && Number.isInteger(p.difficulty?.handTier)) {
            return 1 + (3 - p.difficulty.handTier) * .35;
          }
          if (phrase === 'compression' && (index === pattern.crux - 1 || index === pattern.crux)) {
            return 1 + 2.5 * inwardPull(p, index === pattern.crux - 1 ? side : -side);
          }
          return 1;
        });
        if (!point) return null;
        lastHand = distance(point, hands[1 - lastHand]) <= stepReach ? 1 - lastHand : lastHand;
        hands[lastHand] = point;
        line.set(index, point);
      }
      const low = choose(roles.foot, { x: origin.x - 9 * side, y: Math.max(4, origin.y - 27) }, 23,
        p => p.y <= Math.max(12, origin.y - 6));
      if (!low) return null;
      const setup = line.get(pattern.crux - 1), crux = line.get(pattern.crux);
      const highTarget = { x: setup.x + (crux.x - setup.x) * .22,
        y: Math.max(low.y + 11, setup.y - (style === 'footwork' ? 18 : 24)) };
      const high = choose(roles.foot, highTarget, 22, p => p.y >= low.y + 6 && p.y <= setup.y - 12, p => {
        if (style !== 'footwork') return 1;
        const approach = root.ClimbGenHoldSpectrum?.footDifficulty(p, { x: setup.x, y: setup.y - 10 });
        return approach?.known ? Math.max(.6, 1.6 - Math.abs(approach.tier - tier / 4) * .35) : 1;
      });
      if (style === 'dynamic' && !high) return null;
      const second = style !== 'dynamic' ? choose(roles.foot, { x: origin.x + 10 * side, y: low.y + 1 }, 18,
        p => p.y <= Math.max(12, origin.y - 5)) : null;
      const exitToes = (style === 'footwork' || style === 'sustained' || (style === 'static' && rng() < .6))
        ? choose(roles.foot, { x: crux.x, y: crux.y - 26 }, 18,
        p => p.y >= low.y + 8 && p.y <= crux.y - 11) : null;
      const holds = [first, split].filter(Boolean).map(point => [point.id, roles.start]);
      for (const [index, point] of line) holds.push([point.id, index === finishIndex ? roles.finish : roles.hand]);
      for (const point of [low, second, high, exitToes].filter(Boolean)) holds.push([point.id, roles.foot]);
      return { holds, ordered: [origin, ...line.values()], crux: [setup.id, crux.id] };
    }
    function styleFit(betaPlan, style, intentFit) {
      if (!style || style === 'any') return 0;
      if (styles[style]?.intent) return intentFit;
      const seen = new Set();
      const reaches = (betaPlan.steps || []).filter(step => {
        if (seen.has(step.id) || !step.limb?.endsWith('Hand') || ![roles.hand, roles.finish].includes(step.role)) return false;
        seen.add(step.id);
        return Number.isFinite(step.movementDistance);
      });
      if (!reaches.length) return 0;
      const lengths = reaches.map(step => step.movementDistance).sort((a, b) => b - a);
      if (style === 'dynamic') return .65 * clamp01((lengths[0] - 23) / 24)
        + .35 * clamp01((lengths[0] - mean(lengths.slice(1))) / 25);
      return .65 * mean(lengths.map(length => clamp01((54 - length) / 35)))
        + .35 * mean(reaches.map(step => clamp01(1 - (step.releaseSupportDistance ?? 12) / 30)));
    }
    function choosePhrase(style, rng) {
      if (styles[style]?.intent) return styles[style].intent;
      const choices = style === 'dynamic' ? phrases.slice(0, 3) : phrases;
      const recent = recentRoutes.slice(-2).map(route => route.intent);
      const fresh = choices.filter(phrase => !recent.includes(phrase));
      return weightedPick(fresh, phrase => {
        if (style === 'dynamic' && phrase === 'setup and reach') return 2;
        if (style === 'static' && ['compression', 'foot-led reach'].includes(phrase)) return 2;
        return 1;
      }, rng);
    }
    function middleHolds(holds) {
      return holds.filter(([, role]) => role === roles.hand).map(([id]) => id);
    }
    function remember(route) {
      recentRoutes.push({ intent: route.source.movementIntent, hands: new Set(middleHolds(route.holds)) });
      if (recentRoutes.length > 8) recentRoutes.shift();
    }
    function generate({ grade = 'any', name = '', sequence = 0, style = 'any', movementIntent } = {},
      { composeLine = true, rememberResult = true } = {}) {
      const seed = hash(`${salt}|${name}|${grade}|${style}|${sequence}`);
      const rng = randomFrom(seed);
      const chosenGrade = grade === 'any' ? grades[Math.floor(rng() * grades.length)] : grade;
      const templates = routesByGrade.get(chosenGrade) || [];
      if (!templates.length) throw new Error(`No quality-checked TB2 templates for ${chosenGrade}`);
      const gradeFrequency = frequencyByGrade.get(chosenGrade) || { 6: new Map(), 8: new Map() };
      const phrase = movementIntent || choosePhrase(style, rng);
      const rankAttempts = Math.max(1, Math.floor(options.rankAttempts ?? 16));
      const ranked = [];
      const rankedSignatures = new Set();
      function rank(holds, source, changed, line) {
        const key = handSignature(holds, mirror);
        if (fingerprints.has(hash(key)) || sourceHands.has(key) || seenHands.has(key) || rankedSignatures.has(key)
          || !assess(holds, placements).ok) return;
        if (sourceSubsets.has(key) || oneHandRemoved(holds, mirror).some(subset =>
          sourceSubsets.has(subset) || sourceHands.has(subset))) return;
        rankedSignatures.add(key);
        const evaluation = evaluator?.score(holds, placements, chosenGrade) || null;
        const middle = middleHolds(holds);
        const repeat = Math.max(0, ...recentRoutes.map(({ hands }) => middle.filter(id => hands.has(id)).length / middle.length));
        const intent = movementFit(line ?? handLine(holds, placements), phrase);
        const setterScore = (evaluation?.rankScore ?? 0) + 1.1 * intent - .85 * repeat;
        ranked.push({ holds, grade: chosenGrade, source, changed, signature: signature(holds), generatedOnDemand: true,
          evaluation, setterScore });
      }
      const conditions = { grade: chosenGrade, style, movementIntent: phrase, gradeConditioned: true };
      if (composeLine) {
        for (let i = 0; i < 220 && ranked.length < rankAttempts; i++) {
          const line = compose(chosenGrade, phrase, style, rng);
          if (!line || movementFit(line.ordered, phrase) < .28) continue;
          rank(line.holds, { ...conditions, templateKind: 'composed', cruxHolds: line.crux }, line.holds.length, line.ordered);
        }
      }
      const community = templates.filter((r) => r.templateKind !== 'ddpm');
      const communityTemplates = community.slice(0, Math.max(30, Math.ceil(community.length * 0.75)));
      const modelTemplates = templates.filter((r) => r.templateKind === 'ddpm');
      for (let attempt = 0; ranked.length < rankAttempts && attempt < (options.attempts ?? 900); attempt++) {
        const useModelSeed = modelTemplates.length > 0 && (communityTemplates.length === 0 || rng() < (options.diffusionSeedRate ?? 0.7));
        const seedPool = useModelSeed ? modelTemplates : communityTemplates;
        const template = weightedPick(seedPool, (r) => (Number(r.quality || 2.4) + 0.25) ** 2 * Math.log2(Number(r.ascents || 3) + 2), rng);
        const holds = template.holds.map(([id, role]) => [Number(id), Number(role)]);
        const mutable = holds.map((pair, index) => ({ pair, index })).filter(({ pair }) => pair[1] === roles.hand || pair[1] === roles.foot);
        if (!mutable.length) continue;
        // Shape an interior hand move first, then vary the holds around it.
        const line = handLine(holds, placements);
        const pivot = 1 + Math.floor(rng() * (line.length - 2));
        const anchor = line[pivot];
        const target = designTarget(line, pivot, phrase, rng() < 0.5 ? -1 : 1, Number(chosenGrade.slice(1)));
        const changeRoll = rng();
        const changeCount = changeRoll < 0.12 ? 1 : changeRoll < 0.62 ? 2 : 3;
        const chosen = [mutable.find(({pair}) => String(pair[0]) === String(anchor.id))];
        while (chosen.length < Math.min(changeCount, mutable.length)) {
          const item = mutable[Math.floor(rng() * mutable.length)];
          if (!chosen.some((x) => x.index === item.index)) chosen.push(item);
        }
        const used = new Set(holds.map(([id]) => String(id)));
        let changed = 0;
        for (const { pair, index } of chosen) {
          const old = placements.get(String(pair[0]));
          const role = pair[1];
          const candidates = [...(gradeFrequency[role] || new Map()).entries()].map(([id, count]) => {
            const p = placements.get(id);
            const d = p ? Math.hypot(p.x - old.x, p.y - old.y) : Infinity;
            return { id: Number(id), count, d, p };
          }).filter((c) => c.p && !used.has(String(c.id)) && c.d >= 4 && c.d <= 25);
          if (!candidates.length) continue;
          const oldTier = old.difficulty?.handTier;
          const replacement = weightedPick(candidates, (c) => {
            const newTier = c.p.difficulty?.handTier;
            const fit = role === roles.hand && Number.isInteger(oldTier) && Number.isInteger(newTier) ? Math.exp(-0.35 * Math.abs(newTier - oldTier)) : 1;
            let intentFit = 1;
            if (old === anchor) {
              intentFit = Math.exp(-Math.hypot(c.p.x - target.x, c.p.y - target.y) / 10);
            } else if (role === roles.foot && Math.hypot(old.x - target.x, old.y - target.y + 24) <= 26) {
              // Give the setter a foothold near the setup for this move.
              intentFit = Math.exp(-Math.hypot(c.p.x - target.x, c.p.y - target.y + 24) / 22);
            }
            return intentFit * fit * Math.sqrt(c.count) / (1 + c.d / 18);
          }, rng);
          used.delete(String(pair[0]));
          used.add(String(replacement.id));
          holds[index] = [replacement.id, role];
          changed++;
        }
        if (!changed) continue;
        const generatedHolds = style === 'dynamic' ? compactDynoHolds(holds, placements) : holds;
        if (!generatedHolds) continue;
        rank(generatedHolds, { ...conditions, templateId: template.id, templateKind: template.templateKind || 'community',
          quality: Number(template.quality || 0) }, changed);
      }
      if (ranked.length) {
        ranked.sort((a, b) => b.setterScore - a.setterScore);
        const chosen = ranked[0];
        seen.add(chosen.signature);
        seenHands.add(handSignature(chosen.holds, mirror));
        if (rememberResult) remember(chosen);
        return chosen;
      }
      throw new Error(`Could not find a new quality-checked ${chosenGrade} variant after ${options.attempts ?? 900} attempts. Generate again.`);
    }
    async function generatePlayable(request, validate, config = {}) {
      const checks = config.maxChecks ?? 6;
      const style = request.style || 'any';
      const rng = randomFrom(hash(`${salt}|${request.name}|${request.grade}|${style}|${request.sequence}|phrase`));
      const movementIntent = request.movementIntent || choosePhrase(style, rng);
      const grade = !request.grade || request.grade === 'any' ? grades[Math.floor(rng() * grades.length)] : request.grade;
      const modelSignatures = new Set();
      const modelCandidates = [];
      for (const record of config.modelCandidates || []) {
        if (!['rnn', 'diffusion'].includes(record.model) || !Array.isArray(record.holds)) continue;
        const holds = record.holds;
        if (holds.some(pair => !Array.isArray(pair) || pair.length !== 2
          || !placements.has(String(pair[0])) || !Object.values(roles).includes(pair[1]))
          || new Set(holds.map(([id]) => String(id))).size !== holds.length || !assess(holds, placements).ok) continue;
        if (style === 'dynamic' && (middleHolds(holds).length > 3 || holds.filter(([, role]) => role === roles.foot).length > 2)) continue;
        const key = handSignature(holds, mirror);
        if (fingerprints.has(hash(key)) || sourceHands.has(key) || seenHands.has(key) || modelSignatures.has(key)
          || sourceSubsets.has(key) || oneHandRemoved(holds, mirror).some(subset =>
            sourceSubsets.has(subset) || sourceHands.has(subset))) continue;
        modelSignatures.add(key);
        modelCandidates.push({
          holds, grade, signature: signature(holds), generatedOnDemand: true,
          evaluation: evaluator?.score(holds, placements, grade) || null,
          source: { grade, style, movementIntent, gradeConditioned: true, templateKind: record.model, model: record.model },
        });
      }
      const modelChecks = modelCandidates.slice(0, checks);
      const localChecks = config.requireModel ? 0 : checks;
      let best = null, playableCount = 0;
      for (let attempt = 0; attempt < modelChecks.length + localChecks; attempt++) {
        const live = attempt < modelChecks.length;
        if (attempt === modelChecks.length && best) break;
        const localAttempt = attempt - modelChecks.length;
        const candidate = live ? modelChecks[attempt] : generate({
          ...request, grade, movementIntent, sequence: Number(request.sequence || 0) * checks + localAttempt,
        }, { composeLine: localAttempt < Math.ceil(checks * .7), rememberResult: false });
        config.onProgress?.(attempt + 1, modelChecks.length + localChecks);
        let betaPlan = await validate(candidate, attempt);
        if (betaPlan?.ok) {
          const betas = betaPlan.alternatives?.length ? betaPlan.alternatives : [betaPlan];
          const ranked = betas.map(plan => {
            const actualFit = betaFit(candidate.holds, placements, plan, movementIntent);
            const motion = config.assessMotion?.(plan) ?? null;
            const fit = styleFit(plan, style, actualFit);
            const crux = usesCrux(plan, candidate.source.cruxHolds);
            return { plan, actualFit, motion, fit, crux, score: 1.5 * actualFit + fit + .45 * Number(crux) - .65 * (motion?.cost ?? 0) };
          }).sort((a, b) => b.score - a.score);
          const selected = ranked[0];
          if (betaPlan.alternatives) betaPlan = { ...selected.plan, alternatives: ranked.map(p => p.plan) };
          const styleMatched = style === 'any' || selected.fit >= (style === 'footwork' ? .3 : .4);
          const result = { ...candidate, betaPlan, checksPerformed: attempt + 1, movementFit: selected.actualFit, styleMatched,
            styleFit: selected.fit, cruxUsed: selected.crux, motionAssessment: selected.motion, selectionScore: selected.score };
          playableCount++;
          const playableScore = r => (r.evaluation?.rankScore ?? 0) + r.selectionScore
            + (r.source.templateKind === 'composed' ? .3 : 0) + (r.styleMatched ? .9 : 0);
          if (!best || playableScore(result) > playableScore(best)) best = result;
          if (selected.actualFit >= .8 && selected.crux && style === 'any' && (selected.motion?.cost ?? 0) < .2) break;
          const reviewCount = config.styleCandidates ?? 3;
          if (playableCount >= reviewCount && best.styleMatched && (best.movementFit >= .52 || playableCount > reviewCount)) break;
          if (!styles[style]?.intent && playableCount > reviewCount) break;
        }
      }
      if (best) {
        if (best.source.model) {
          seen.add(best.signature);
          seenHands.add(handSignature(best.holds, mirror));
        }
        remember(best);
        return best;
      }
      throw new Error(`Could not find a beta-plannable variant after ${checks} quality-checked attempts. Generate again.`);
    }
    return { generate, generatePlayable, grades, countGenerated: () => seen.size, assess: (holds) => assess(holds, placements) };
  }
  return { create, assess, signature, movementFit, betaFit, handSignature, styles };
});

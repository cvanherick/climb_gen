/* Physics-based keyframe poses for a planned beta.

   For every move the solver finds three static poses:
     release  old contacts, the moving limb carries no load
     catch    new contacts, the moving limb has arrived but carries no load
     settled  new contacts, all limbs loaded
   Each pose minimises static effort (IK.contactEffort: equilibrium, joint
   torques over capacity, grip load on each hold's strength, hand forces inside
   each hold's pull cone) plus joint comfort, body/wall clearance and
   continuity with the previous keyframe, over 14 body variables. Hard joint
   limits, reach and foot clearance are compared first (feasibility). The
   search is a deterministic Hooke–Jeeves pattern search with fixed
   evaluation budgets, so results do not depend on machine speed.

   This is a static model: no momentum, so a catch that cannot be held
   statically is reported as "dynamic". Planned dynamic moves (a planner step
   with `dynamic`, see dynamics.js) are solved differently: see
   solveDynamicMove. */
(function (root, factory) {
  const api = factory(root.ClimbGenIK || (typeof require === 'function' ? require('./ik') : null),
    root.ClimbGenDynamics || (typeof require === 'function' ? require('./dynamics') : null));
  root.ClimbGenPosePhysics = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis, (IK, Dynamics) => {
  // flagX/flagY: a flagged foot's toe relative to the pelvis (board plane);
  // searched only while a foot is off its hold.
  const VARIABLES = ['x', 'y', 'depth', 'pitch', 'theta', 'hipTheta', 'hipYaw', 'chestYaw',
    'elbowLeft', 'elbowRight', 'kneeLeft', 'kneeRight', 'shoeLeft', 'shoeRight', 'flagX', 'flagY'];
  const STEPS = [3, 3, 3, .12, .08, .06, .08, .08, .3, .3, .25, .25, .12, .12, 4, 4];
  const LOW = [-75, -10, 2, -1.1, -.48, -.66, -.3, -.55, -2.2, -2.2, -1.4, -1.4, -.1, -.1, -40, -42];
  const HIGH = [75, 150, 40, .3, .48, .66, .3, .55, 2.2, 2.2, 1.4, 1.4, 1.2, 1.2, 40, -3];
  const FLAG = 14;
  const flagging = (contacts) => (contacts.leftFoot == null) !== (contacts.rightFoot == null);
  // Default flag: the free toe out to the far side of the standing foot.
  function flagDefault(contacts) {
    if (contacts.leftFoot == null && contacts.rightFoot != null) return [-16, -24];
    if (contacts.rightFoot == null && contacts.leftFoot != null) return [16, -24];
    return [0, -26];
  }
  // Every state has all variables (older 14-value seeds get a flag).
  const complete = (v, contacts, placements) => (v.length >= VARIABLES.length ? v : [...v, ...flagDefault(contacts, placements)]);
  const BUDGET = { settled: 320, release: 160, catch: 160, rank: 90, trajectory: 80 };
  // Cost per square inch between a dynamic keyframe's CoM and the trajectory's.
  const COM_TRACKING = 1;
  // Ranking effort per unit of a dynamic move's screened demand.
  const DYNAMIC_RANK_WEIGHT = 4;
  // Minimum distance (inches) of body points from the board face.
  const WALL_CLEARANCE = { pelvis: 6, neck: 5, head: 4.5, leftKnee: 2.5, rightKnee: 2.5, leftElbow: 2, rightElbow: 2, leftHip: 4.5, rightHip: 4.5 };
  const CLEARANCE_ENTRIES = Object.entries(WALL_CLEARANCE);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lookup = (placements, id) => IK.lookup(placements, id);

  function inputs(v) {
    return {
      torso: { x: v[0], y: v[1], theta: v[4], hipTheta: v[5] },
      space: { depth: v[2], pitch: v[3], hipYaw: v[6], chestYaw: v[7], shoePitch: { left: v[12], right: v[13] } },
      bendOffsets: { leftHand: v[8], rightHand: v[9], leftFoot: v[10], rightFoot: v[11] },
      flag: Number.isFinite(v[FLAG]) ? { x: v[FLAG], y: v[FLAG + 1] } : null,
    };
  }
  function poseFor(v, contacts, placements, options = {}) {
    const { torso, space, bendOffsets, flag } = inputs(v);
    return IK.poseAt(torso, contacts, placements, { space: { ...space, flag, ...(options.swing || {}) }, bendOffsets, physics: true,
      overhangDeg: options.overhangDeg ?? 40, jointsOnly: options.jointsOnly ?? false, motion: options.motion });
  }
  // The pose solver projects the pelvis into reach and clamps trunk angles;
  // continue the search from the pose that was actually built.
  function projected(v, pose) {
    const out = v.slice();
    out[0] = pose.torso.x; out[1] = pose.torso.y; out[2] = pose.torso.space.depth; out[3] = pose.torso.space.pitch;
    out[4] = pose.torso.theta; out[5] = pose.torso.hipTheta; out[6] = pose.torso.space.hipYaw; out[7] = pose.torso.space.chestYaw;
    return out;
  }
  function worldHeight(point, overhangDeg) {
    const a = overhangDeg * Math.PI / 180;
    return point.y * Math.cos(a) - (point.z || 0) * Math.sin(a);
  }
  function jointLimitResidual(diagnostics) {
    return Math.hypot(...Object.values(diagnostics.jointViolationsDeg).map(degrees => Math.max(0, degrees - .5))) / 10;
  }

  /* Score one candidate. Returns {v, feasibility, cost, pose, effort}. With a
     reference result, a candidate already less feasible than it is rejected
     before the (costlier) force solve: feasibility is compared first anyway. */
  /* The kinematic half of a score: the pose, its wall clearance and its
     feasibility (hard joint limits, segment lengths, feet below the head,
     body clear of the board). No force solve, so about 5× cheaper. */
  function kinematic(v, context) {
    const { contacts, placements, overhangDeg = 40 } = context;
    const pose = poseFor(v, contacts, placements, { overhangDeg, jointsOnly: true });
    const d = pose.diagnostics;
    let wall = 0, deepest = 0;
    for (const [key, minimum] of CLEARANCE_ENTRIES) {
      if (pose.depth[key] == null) continue;
      const gap = minimum - pose.depth[key];
      if (gap > 0) { wall += gap * gap; deepest = Math.max(deepest, gap); }
    }
    const feasibility = 10 * Math.max(0, d.maxSegmentResidual - 0.02) + jointLimitResidual(d)
      + Math.max(0, IK.FOOT_BELOW_HEAD - 0.001 - d.footClearance) + Math.max(0, deepest - 2)
      + Math.max(0, d.footAboveHip ?? -1); // no foot above the hip line
    return { pose, wall, feasibility };
  }
  function evaluate(v, context, reference = null) {
    const { contacts, placements, unloaded, overhangDeg = 40, previous } = context;
    const { pose, wall, feasibility } = kinematic(v, context);
    const d = pose.diagnostics;
    if (reference && feasibility > reference.feasibility + 1e-6) return { v: projected(v, pose), input: v, feasibility, cost: Infinity, pose, effort: null };
    const effort = IK.contactEffort(pose, { unloaded, warm: context.warm, overhangDeg, acceleration: context.acceleration });
    context.warm = effort.coefficients;
    let capPenalty = 0;
    for (const contact of effort.contacts) if (Number.isFinite(contact.cap)) capPenalty += 20 * Math.max(0, contact.magnitude - contact.cap) ** 2;
    const actual = projected(v, pose);
    let continuity = 0;
    if (previous) {
      continuity += 0.02 * ((actual[0] - previous[0]) ** 2 + (actual[1] - previous[1]) ** 2 + (actual[2] - previous[2]) ** 2);
      for (let i = 3; i < 8; i++) continuity += 0.5 * (actual[i] - previous[i]) ** 2;
      for (let i = 8; i < 14; i++) continuity += 0.3 * (actual[i] - previous[i]) ** 2;
      if (context.flagging) for (let i = FLAG; i < FLAG + 2; i++) continuity += 0.003 * ((actual[i] ?? 0) - (previous[i] ?? 0)) ** 2;
    }
    const com = effort.center;
    // A dynamic keyframe holds the CoM where the move's trajectory has it.
    const tracking = context.comTarget ? COM_TRACKING * ((com.x - context.comTarget[0]) ** 2 + (com.y - context.comTarget[1]) ** 2
      + (com.z - context.comTarget[2]) ** 2) : 0;
    const cost = effort.objective + capPenalty + 0.5 * d.articulationCost + 12 * d.bodyCollision + 4 * wall + continuity
      + 0.004 * worldHeight(com, overhangDeg) + tracking;
    return { v: actual, input: v, feasibility, cost, pose, effort };
  }
  const better = (a, b) => {
    if (Math.abs(a.feasibility - b.feasibility) > 1e-6) return a.feasibility < b.feasibility;
    return a.cost < b.cost - 1e-9;
  };
  function clampVector(v) { return v.map((x, i) => clamp(x, LOW[i], HIGH[i])); }

  /* Move a keyframe state to the nearest feasible one (hard joint limits,
     reach, wall), kinematics only: a coordinate search that compares
     feasibility first, then distance from the start plus joint comfort. */
  function repairKeyframe(start, context, budget = 240) {
    const score = (u) => {
      const k = kinematic(u, context), actual = projected(u, k.pose);
      let distance = 0;
      for (let i = 0; i < u.length; i++) distance += (REPAIR_WEIGHTS[i] ?? 0) * (actual[i] - start[i]) ** 2;
      return { v: actual, feasibility: k.feasibility, cost: distance + 0.5 * k.pose.diagnostics.articulationCost + 12 * k.pose.diagnostics.bodyCollision };
    };
    let best = score(clampVector(start)), evaluations = 1, step = STEPS.slice();
    for (let halvings = 0; halvings < 8 && evaluations < budget && best.feasibility >= 1e-6; ) {
      let improved = false;
      for (let i = 0; i < start.length && evaluations < budget; i++) {
        if (i >= FLAG && !context.flagging) continue;
        for (const direction of [1, -1]) {
          const u = best.v.slice();
          u[i] = clamp(u[i] + direction * step[i], LOW[i], HIGH[i]);
          const trial = score(u);
          evaluations++;
          if (better(trial, best)) { best = trial; improved = true; break; }
        }
      }
      if (!improved) { step = step.map((s) => s / 2); halvings++; }
    }
    return { ...best, evaluations };
  }

  /* Deterministic Hooke–Jeeves pattern search from one start. A generator so
     callers can yield to the browser; it yields after each evaluation. */
  function* patternSearch(start, context, budget, steps = STEPS) {
    let evaluations = 0;
    const run = (v, reference = null) => { evaluations++; return evaluate(clampVector(v), context, reference); };
    let base = start.cost != null ? start : run(start.v);
    let step = steps.slice(), halvings = 0;
    const explore = function* (point) {
      let current = point;
      for (let i = 0; i < VARIABLES.length && evaluations < budget; i++) {
        if (i >= FLAG && !context.flagging) continue;
        for (const direction of [1, -1]) {
          if (evaluations >= budget) break;
          const v = current.v.slice();
          v[i] += direction * step[i];
          const trial = run(v, current);
          yield evaluations;
          if (better(trial, current)) { current = trial; break; }
        }
      }
      return current;
    };
    while (evaluations < budget && halvings <= 4) {
      const explored = yield* explore(base);
      if (better(explored, base)) {
        // Pattern move along the improving direction, then explore there.
        let previousBase = base;
        base = explored;
        while (evaluations < budget) {
          const pattern = run(base.v.map((x, i) => 2 * x - previousBase.v[i]));
          yield evaluations;
          const next = yield* explore(pattern);
          if (!better(next, base)) break;
          previousBase = base;
          base = next;
        }
      } else {
        step = step.map((s) => s / 2);
        halvings++;
      }
    }
    return { best: base, evaluations };
  }

  // A seed whose elbows and knees take their own comfortable bend planes
  // for the seed's trunk (the pose solver's local search), as a second start.
  function relaxed(v, contacts, placements, overhangDeg) {
    const { torso, space, bendOffsets, flag } = inputs(v);
    const pose = IK.poseAt(torso, contacts, placements, { space: { ...space, flag }, physics: true, overhangDeg, jointsOnly: true,
      bendOffsets: {}, bendPriors: { leftHand: bendOffsets.leftHand, rightHand: bendOffsets.rightHand } });
    const out = projected(v, pose);
    ['leftHand', 'rightHand', 'leftFoot', 'rightFoot'].forEach((limb, i) => {
      if (Number.isFinite(pose.bendOffsets?.[limb])) out[8 + i] = pose.bendOffsets[limb];
    });
    return out;
  }
  /* Solve one keyframe from several seeds: every seed and its relaxed variant
     is scored once, the two best get a short search, and the better one
     continues with the remaining budget. */
  /* `acceleration` (board coordinates, g) and `comTarget` ([x, y, z]) make
     it a dynamic keyframe: contacts carry gravity minus the inertial load and
     the CoM is held near the trajectory's. */
  function* solveKeyframe(contacts, placements, { unloaded = null, seeds, previous = null, budget = BUDGET.settled, overhangDeg = 40, repair = 1,
    acceleration = null, comTarget = null } = {}) {
    const context = { contacts, placements, unloaded, overhangDeg, previous: previous && complete(previous, contacts, placements), warm: null, flagging: flagging(contacts),
      acceleration, comTarget };
    const unique = [];
    seeds = seeds.filter(Boolean).map((seed) => complete(seed, contacts, placements));
    // A flag gets two starting shapes: out to the far side, and tucked
    // behind toward the standing foot.
    if (context.flagging) seeds = seeds.flatMap((seed) => {
      const [x, y] = flagDefault(contacts, placements);
      const out = seed.slice(); out[FLAG] = x; out[FLAG + 1] = y;
      const behind = seed.slice(); behind[FLAG] = -0.6 * x; behind[FLAG + 1] = -32;
      return [seed, out, behind];
    });
    // An undercling is used standing over it: add a start with the pelvis
    // below the hold by about a hand-to-hip reach, leaning out.
    for (const limb of ['leftHand', 'rightHand']) {
      const hold = contacts[limb] != null && lookup(placements, contacts[limb]);
      const cone = hold && IK.holdCone(hold.profile);
      if (!cone || cone.weight < 1 || !cone.axes.every((axis) => axis.y > 0.3) || !seeds.length) continue;
      const over = seeds[0].slice();
      over[0] = 0.5 * over[0] + 0.5 * hold.x; over[1] = hold.y - 10; over[2] = 18; over[3] = -0.25;
      seeds.push(over);
    }
    // Each seed, its relaxed variant, and one with the knees at rest (the
    // untwisted, slightly turned-out knee for the current hip and foot).
    const atRest = (seed) => { const v = seed.slice(); v[10] = 0; v[11] = 0; return v; };
    const expanded = seeds.filter(Boolean).flatMap((seed) => [seed, relaxed(clampVector(seed), contacts, placements, overhangDeg), atRest(seed)]);
    for (const seed of expanded) if (!unique.some((u) => u.every((x, i) => Math.abs(x - seed[i]) < 1e-9))) unique.push(seed);
    let candidates = [];
    let spent = 0;
    // Yield a cumulative evaluation count across the searches.
    const search = function* (start, size, steps) {
      const iterator = patternSearch(start, context, size, steps);
      let step;
      while (!(step = iterator.next()).done) yield spent + step.value;
      spent += step.value.evaluations;
      return step.value;
    };
    const order = (a, b) => (better(a, b) ? -1 : better(b, a) ? 1 : 0);
    let starts = unique.map((seed) => { spent++; return evaluate(clampVector(seed), context); }).sort(order);
    // Starts outside the hard limits are first moved to the nearest feasible
    // state (kinematics only, cheap), so the force search begins inside.
    const repaired = [];
    for (const start of starts.slice(0, repair >= 1 ? 2 : repair > 0 ? 1 : 0)) {
      if (start.feasibility < 1e-6) continue;
      const fixed = repairKeyframe(start.v, context, Math.round(240 * repair));
      if (fixed.feasibility < start.feasibility - 1e-6) { spent++; repaired.push(evaluate(fixed.v, context)); }
    }
    starts = [...repaired, ...starts].sort(order);
    const screen = starts.length > 1 ? Math.min(60, Math.floor(budget / 5)) : 0;
    if (screen) for (const start of starts.slice(0, 2)) candidates.push((yield* search(start, screen)).best);
    else candidates.push(starts[0]);
    candidates.sort(order);
    const result = yield* search(candidates[0], Math.max(1, budget - spent), screen ? STEPS.map((s) => s / 2) : STEPS);
    let best = result.best;
    // Still outside the limits: repair the result and polish it briefly.
    if (best.feasibility >= 1e-6 && repair > 0) {
      const fixed = repairKeyframe(best.v, context, Math.round(1000 * repair));
      if (fixed.feasibility < best.feasibility - 1e-6) {
        const polished = (yield* search(evaluate(fixed.v, context), 40, STEPS.map((s) => s / 4))).best;
        best = better(polished, best) ? polished : best;
      }
    }
    // Rebuild the full pose (with fingers) from the state that was scored:
    // the projected state `v` the search continues from need not rebuild to
    // exactly the same pose.
    const state = best.input;
    const pose = poseFor(state, contacts, placements, { overhangDeg });
    const effort = IK.contactEffort(pose, { unloaded, overhangDeg, acceleration });
    return { v: state, feasibility: best.feasibility, cost: best.cost, unloaded, report: summary(pose, effort, best) };
  }
  function summary(pose, effort, best) {
    return {
      effort: effort.effort, jointEffort: effort.jointEffort, gripEffort: effort.gripEffort,
      forceResidual: effort.forceResidual, torqueResidual: effort.torqueResidual, peakJoint: effort.peakJoint,
      contacts: effort.contacts.map((c) => ({ limb: c.limb, load: c.magnitude, capacityShare: c.capacityShare })),
      // Torque about each joint over its rough capacity (IK.JOINT_CAPACITY).
      jointShares: effort.jointLoads, centerOfMass: effort.center,
      maxAngleViolationDeg: pose.diagnostics.maxAngleViolationDeg, comfort: pose.diagnostics.articulationCost,
      maxMomentShare: Math.max(0, ...effort.contacts.map((c) => c.momentShare)),
      maxLoadShare: Math.max(0, ...effort.contacts.map((c) => c.capacityShare ?? 0)),
      feasible: best.feasibility < 1e-6,
      // Holdable without momentum: balanced, no contact twisted beyond 1.5×
      // its moment capacity, no hand loaded past its hold's cap.
      balanced: effort.forceResidual <= 0.03 && effort.torqueResidual <= 0.5
        && effort.contacts.every((c) => c.momentShare <= 1.5 && (c.capacityShare ?? 0) <= 1),
    };
  }

  /* Starting points. */
  function stanceSeed(torso, contacts, placements, overhangDeg = 40) {
    if (contacts.leftFoot == null && contacts.rightFoot == null) return hangSeed(contacts, placements, overhangDeg);
    // The legacy hanging stance, used as one seed for the solver.
    const a = overhangDeg * Math.PI / 180, down = Math.cos(a), out = Math.sin(a);
    // With one foot flagged, the standing foot stands in for both.
    const left = lookup(placements, contacts.leftFoot ?? contacts.rightFoot), right = lookup(placements, contacts.rightFoot ?? contacts.leftFoot);
    const leftHand = lookup(placements, contacts.leftHand), rightHand = lookup(placements, contacts.rightHand);
    const footCenter = (left.x + right.x) / 2, spread = Math.max(12, Math.abs(right.x - left.x)), stagger = (right.y - left.y) / spread;
    const feetHeight = Math.max(left.y, right.y);
    const y = torso.y - down * (2 + 4 * clamp((torso.y - feetHeight - 13) / 13, 0, 1));
    const depth = 7 + 17 * out + ((left.z || 0) + (right.z || 0)) / 2;
    const handHeight = (leftHand.y + rightHand.y) / 2;
    const hangDepth = (handHeight - y - IK.DEFAULT_BODY.torsoLength * 0.45) * out / Math.max(0.25, down);
    const resting = depth + clamp(0.32 * (hangDepth - depth), -2, 6);
    const hipYaw = clamp(-0.19 * stagger - (torso.x - footCenter) * 0.004, -0.24, 0.24);
    return [torso.x + clamp((footCenter - torso.x) * 0.23, -7, 7), Math.max(y, (4.5 + resting * out) / Math.max(0.25, down)), resting, -0.45 * out,
      torso.theta || 0, clamp(0.35 * (torso.hipTheta || 0) + 0.11 * stagger, -0.18, 0.18), hipYaw, hipYaw * 0.65, 0, 0, 0, 0, 0.44, 0.44];
  }
  function hangSeed(contacts, placements, overhangDeg = 40) {
    // Pelvis well below the hands, away from the wall: a near-plumb hang.
    const hands = [lookup(placements, contacts.leftHand), lookup(placements, contacts.rightHand)];
    const x = (hands[0].x + hands[1].x) / 2, y = Math.min(hands[0].y, hands[1].y) - 30;
    return [x, y, 16, -0.55, 0, 0, 0, 0, 0, 0, 0, 0, 0.44, 0.44];
  }

  /* Solve all keyframes of one planned beta. A generator yielding progress
     {done, total}; returns {initial, moves, totals}. */
  function* solvePlan(plan, placements, options = {}) {
    const overhangDeg = options.overhangDeg ?? 40;
    const budget = { ...BUDGET, ...(options.budget || {}) };
    const total = budget.settled * (plan.steps.length + 1) + (budget.release + budget.catch) * plan.steps.length
      + plan.steps.filter((step) => step.dynamic).length * (2 * budget.trajectory + budget.catch + 2 * VERIFY_BUDGET.stance);
    let done = 0;
    const tick = function* (generator, size) {
      let last = 0, step;
      while (!(step = generator.next()).done) {
        if (step.value - last >= 50) { done += step.value - last; last = step.value; yield { done, total }; }
      }
      done += Math.max(0, size - last);
      return step.value;
    };
    const initialContacts = plan.initialContacts;
    const initial = yield* tick(solveKeyframe(initialContacts, placements, { overhangDeg, budget: budget.settled,
      seeds: [stanceSeed(plan.initialPose.torso, initialContacts, placements, overhangDeg), hangSeed(initialContacts, placements, overhangDeg)] }), budget.settled);
    const moves = [];
    let before = initial, contacts = initialContacts;
    for (const [index, step] of plan.steps.entries()) {
      if (step.dynamic) {
        const launchTorso = index ? plan.steps[index - 1].pose.torso : plan.initialPose.torso;
        const move = yield* solveDynamicMove(step, contacts, before, launchTorso, placements, overhangDeg, budget, tick);
        moves.push(move);
        before = move.settled;
        contacts = step.contacts;
        continue;
      }
      const planner = stanceSeed(step.pose.torso, step.contacts, placements, overhangDeg);
      // Stepping from a flag: the foot already carries nothing, so the
      // release is the previous stance.
      const release = contacts[step.limb] == null ? (done += budget.release, before)
        : yield* tick(solveKeyframe(contacts, placements, { overhangDeg, unloaded: step.limb, previous: before.v,
          budget: budget.release, seeds: [before.v] }), budget.release);
      let caught, settled;
      if (step.contacts[step.limb] == null) {
        // Flagging: the flagged leg carries nothing either way, so the catch
        // is the settled stance; solve it once with the larger budget.
        settled = yield* tick(solveKeyframe(step.contacts, placements, { overhangDeg, unloaded: step.limb, previous: release.v,
          budget: budget.settled, seeds: [release.v, planner] }), budget.settled);
        done += budget.catch;
        caught = { ...settled };
      } else {
        caught = yield* tick(solveKeyframe(step.contacts, placements, { overhangDeg, unloaded: step.limb, previous: release.v,
          budget: budget.catch, seeds: [release.v, planner] }), budget.catch);
        settled = yield* tick(solveKeyframe(step.contacts, placements, { overhangDeg, previous: caught.v,
          budget: budget.settled, seeds: [caught.v, planner] }), budget.settled);
      }
      caught.dynamic = !caught.report.balanced;
      moves.push({ limb: step.limb, id: step.id, release, catch: caught, settled });
      before = settled;
      contacts = step.contacts;
    }
    return { initial, moves, totals: totals(initial, moves), budget };
  }
  const comOf = (pose) => [pose.diagnostics.centerOfMass.x, pose.diagnostics.centerOfMass.y, pose.diagnostics.centerOfMass.z];
  // Dynamic keyframes count as realisable when the full body can produce the
  // trajectory's acceleration inside its contact cones and caps.
  const realisable = (report) => report.forceResidual <= 0.05 && report.torqueResidual <= 1
    && report.contacts.every((c) => (c.capacityShare ?? 0) <= 1.1);
  // The trajectory problem (dynamics.js) for a dynamic step between solved
  // launch and settled states: contact cones from each stance, with the
  // shoulder (for its torque) and the CoM distance the stance reaches.
  function trajectorySpec(step, contacts, launchState, settledState, placements, overhangDeg) {
    const launchPose = poseFor(launchState, contacts, placements, { overhangDeg, jointsOnly: true });
    const settledPose = poseFor(settledState, step.contacts, placements, { overhangDeg, jointsOnly: true });
    const models = (pose, limbs) => limbs.map((limb) => {
      const model = IK.contactModel(pose, limb), shoulder = limb.replace('Hand', 'Shoulder');
      if (!model) return null;
      if (limb.endsWith('Hand')) model.root = [pose.points[shoulder].x, pose.points[shoulder].y, pose.depth[shoulder]];
      const com = comOf(pose);
      model.reachMax = Math.hypot(com[0] - model.origin[0], com[1] - model.origin[1], com[2] - model.origin[2]) + 1;
      return model;
    }).filter(Boolean);
    const loaded = Object.keys(IK.LIMBS).filter((limb) => contacts[limb] != null);
    const { kept, screen } = step.dynamic;
    const end = comOf(settledPose);
    return { overhangDeg, movingLimb: step.limb, start: comOf(launchPose), end,
      catchGuess: [screen.catchCom[0], screen.catchCom[1], end[2]],
      phases: { drive: models(launchPose, loaded), flight: models(settledPose, kept), catch: models(settledPose, [...kept, step.limb]) },
      durations: { flight: Math.max(0.05, screen.flightTime) } };
  }
  // A stance on `keyContacts` set up afresh from the planner's torso (small
  // budget): a climber may settle differently before a throw than after the
  // previous move.
  const VERIFY_BUDGET = { stance: 120, trajectory: 8 };
  const freshStance = (keyContacts, torso, placements, overhangDeg) => solveKeyframe(keyContacts, placements,
    { overhangDeg, budget: VERIFY_BUDGET.stance, repair: 0.25, seeds: [stanceSeed(torso, keyContacts, placements, overhangDeg)] });
  // Better throw first: valid, then lower optimisation score.
  const betterThrow = (a, b) => (a.ok !== b.ok ? a.ok : a.score < b.score);
  /* A dynamic move: the settled stance on the new holds, the CoM trajectory
     between launch and settled stances (dynamics.js: drive with every launch
     contact, flight on the kept contacts, catch), then full-body keyframes
     along it under the trajectory's acceleration: load (the deepest point of
     any countermovement, else the start of the drive), takeoff and catch
     (the catch interval with the largest contact force). Their joint
     torques over capacity are the move's torque check. */
  function* solveDynamicMove(step, contacts, before, launchTorso, placements, overhangDeg, budget, tick) {
    const seed = stanceSeed(step.pose.torso, step.contacts, placements, overhangDeg);
    const chained = yield* tick(solveKeyframe(step.contacts, placements, { overhangDeg, previous: before.v,
      budget: budget.settled, seeds: [seed, before.v] }), budget.settled);
    // Throw from the stance the previous move left, and from stances set up
    // afresh on the same holds; keep the better.
    const fresh = { launch: yield* tick(freshStance(contacts, launchTorso, placements, overhangDeg), VERIFY_BUDGET.stance),
      settled: yield* tick(freshStance(step.contacts, step.pose.torso, placements, overhangDeg), VERIFY_BUDGET.stance) };
    let best = null;
    for (const option of [{ launch: before, settled: chained }, fresh]) {
      const spec = trajectorySpec(step, contacts, option.launch.v, option.settled.v, placements, overhangDeg);
      const trajectory = yield* tick(Dynamics.optimizeMoveSteps(spec), budget.trajectory);
      if (!best || betterThrow(trajectory, best.trajectory)) best = { ...option, spec, trajectory };
    }
    const { spec, trajectory, settled, launch } = best;
    const { knots, intervals } = trajectory;
    const first = (phase) => intervals.findIndex((iv) => iv.phase === phase);
    const takeoffIndex = first('flight'), catchStart = first('catch');
    // Progress of knot k from the start toward the takeoff point.
    const drive = [0, 1, 2].map((i) => trajectory.takeoff.com[i] - spec.start[i]), driveLength = Math.hypot(...drive) || 1;
    const along = (k) => [0, 1, 2].reduce((sum, i) => sum + (knots[k].com[i] - spec.start[i]) * drive[i] / driveLength, 0);
    let loadIndex = 0;
    for (let k = 1; k < takeoffIndex; k++) if (along(k) < along(loadIndex) - 0.5) loadIndex = k;
    const contactForce = (iv) => Math.hypot(...Object.values(iv.forces).reduce((f, x) => [f[0] + x[0], f[1] + x[1], f[2] + x[2]], [0, 0, 0]));
    let catchIndex = catchStart;
    for (let i = catchStart; i < intervals.length; i++) if (contactForce(intervals[i]) > contactForce(intervals[catchIndex])) catchIndex = i;
    // Seeds: each nearby state, and the same state translated so its CoM
    // starts at the trajectory's.
    const toward = (v, keyContacts, target) => {
      const com = comOf(poseFor(v, keyContacts, placements, { overhangDeg, jointsOnly: true }));
      return [v[0] + target[0] - com[0], v[1] + target[1] - com[1], v[2] + target[2] - com[2], ...v.slice(3)];
    };
    const keyframe = (keyContacts, index, interval, previous, states, size) => {
      const target = knots[index].com;
      return tick(solveKeyframe(keyContacts, placements, { overhangDeg, previous, budget: size, acceleration: intervals[interval].acceleration,
        comTarget: target, seeds: states.flatMap((v) => [v, toward(v, keyContacts, target)]) }), size);
    };
    const load = yield* keyframe(contacts, loadIndex, loadIndex, launch.v, [launch.v], budget.release);
    const takeoff = yield* keyframe(contacts, takeoffIndex, takeoffIndex - 1, load.v, [load.v, launch.v], budget.catch);
    const caught = yield* keyframe(step.contacts, catchIndex, catchIndex, takeoff.v, [settled.v, takeoff.v], budget.catch);
    caught.dynamic = false;
    const keyframes = { load, takeoff, catch: caught };
    let peakJoint = { joint: null, share: 0, keyframe: null };
    for (const [name, frame] of Object.entries(keyframes)) {
      const joint = frame.report.peakJoint;
      if (joint?.load > peakJoint.share) peakJoint = { joint: joint.joint, share: joint.load, keyframe: name };
    }
    const unrealisable = Object.entries(keyframes).filter(([, frame]) => !realisable(frame.report)).map(([name]) => name);
    const reasons = [...trajectory.reasons];
    if (unrealisable.length) reasons.push(`the full body cannot produce the ${unrealisable.join(', ')} forces`);
    // Joint capacities are rough maxima, and static stances can exceed them
    // too, so an overload is reported as strain rather than infeasibility.
    const warnings = Object.entries(keyframes).map(([name, frame]) => [name, frame.report.peakJoint])
      .filter(([, joint]) => joint?.load > 1).map(([name, joint]) => `${joint.joint} at ${(100 * joint.load).toFixed(0)}% of capacity at ${name}`);
    return {
      limb: step.limb, id: step.id, release: load, takeoff, catch: caught, settled,
      dynamic: {
        ok: !reasons.length, reasons, warnings, kept: step.dynamic.kept, released: step.dynamic.released, trajectory, peakJoint,
        times: { load: knots[loadIndex].t, takeoff: knots[takeoffIndex].t, catch: knots[catchStart].t, end: knots.at(-1).t },
      },
    };
  }
  /* Check a plan's dynamic moves without solving the whole beta: for each,
     its launch and landing stances from the planner's poses and the
     trajectory between them, on small budgets. A generator (yields
     progress); returns one verdict per dynamic step: { index, ok, reasons }. */
  // Verification asks for this much strength in reserve: stances solved on
  // small budgets differ a little from the full solve's.
  const VERIFY_MAX_SHARE = 0.9;
  function* verifyDynamics(plan, placements, options = {}) {
    const overhangDeg = options.overhangDeg ?? 40;
    const verdicts = [];
    let contacts = plan.initialContacts, torso = plan.initialPose.torso;
    for (const [index, step] of plan.steps.entries()) {
      if (step.dynamic) {
        const launch = yield* freshStance(contacts, torso, placements, overhangDeg);
        const settled = yield* freshStance(step.contacts, step.pose.torso, placements, overhangDeg);
        const move = yield* Dynamics.optimizeMoveSteps(trajectorySpec(step, contacts, launch.v, settled.v, placements, overhangDeg),
          { budget: VERIFY_BUDGET.trajectory });
        const reserve = move.maxCapacityShare <= VERIFY_MAX_SHARE;
        verdicts.push({ index, ok: move.ok && reserve, reasons: [...move.reasons, ...(reserve ? [] : ['too little grip strength in reserve'])] });
      }
      contacts = step.contacts;
      torso = step.pose.torso;
    }
    return verdicts;
  }
  function totals(initial, moves) {
    const frames = [initial, ...moves.flatMap((m) => [m.release, ...(m.takeoff ? [m.takeoff] : []), m.catch, m.settled])];
    let peak = { effort: 0, move: null, joint: null };
    moves.forEach((m, i) => {
      for (const key of ['release', 'catch', 'settled']) if (m[key].report.effort > peak.effort) peak = { effort: m[key].report.effort, move: i + 1, phase: key, joint: m[key].report.peakJoint?.joint };
    });
    return {
      catchEffort: moves.reduce((s, m) => s + m.catch.report.effort, 0),
      meanEffort: frames.reduce((s, f) => s + f.report.effort, 0) / frames.length,
      peak,
      dynamicMoves: moves.map((m, i) => (m.catch.dynamic ? i + 1 : null)).filter(Boolean),
      dynos: moves.map((m, i) => (m.dynamic ? { move: i + 1, ok: m.dynamic.ok, reasons: m.dynamic.reasons } : null)).filter(Boolean),
      infeasibleKeyframes: frames.filter((f) => !f.report.feasible).length,
      maxForceResidual: Math.max(...frames.map((f) => f.report.forceResidual)),
    };
  }
  function solvePlanSync(plan, placements, options = {}) {
    const iterator = solvePlan(plan, placements, options);
    let step;
    while (!(step = iterator.next()).done) { /* run to completion */ }
    return step.value;
  }
  /* Quick physics score of a plan for ranking alternatives: catch keyframes
     only, each from the planner's torso and the previous catch. */
  function* rankPlan(plan, placements, options = {}) {
    const overhangDeg = options.overhangDeg ?? 40, budget = options.budget ?? BUDGET.rank;
    let previous = null, catchEffort = 0, peak = 0, infeasible = 0, dynamic = 0;
    for (const step of plan.steps) {
      const seeds = [stanceSeed(step.pose.torso, step.contacts, placements, overhangDeg), previous];
      // Ranking needs a rough score: a quarter of the repair budget.
      // A dynamic move's catch is loaded at once; its throw is scored by the
      // planner's dynamic screen.
      let done = 0, result, iterator = solveKeyframe(step.contacts, placements, { overhangDeg, unloaded: step.dynamic ? null : step.limb, previous, budget, seeds, repair: 0.25 });
      while (!(result = iterator.next()).done) if (result.value - done >= 50) { done = result.value; yield 50; }
      const r = result.value.report;
      const effort = r.effort + (step.dynamic ? DYNAMIC_RANK_WEIGHT * step.dynamic.screen.demand : 0);
      catchEffort += effort; peak = Math.max(peak, effort);
      if (!r.feasible) infeasible++;
      if (!r.balanced && !step.dynamic) dynamic++;
      previous = result.value.v;
    }
    return { catchEffort, peak, infeasible, dynamic, score: catchEffort + 3 * peak + 100 * infeasible + 0.3 * (plan.cost || 0) };
  }
  /* Rank up to N alternatives, then solve the winner fully. */
  function* solveBest(alternatives, placements, options = {}) {
    const list = alternatives.slice(0, options.maxAlternatives ?? 6);
    const total = list.length * (options.rankBudget ?? BUDGET.rank) * 10 + 1;
    let done = 0;
    const ranked = [];
    for (const [index, plan] of list.entries()) {
      const iterator = rankPlan(plan, placements, { overhangDeg: options.overhangDeg, budget: options.rankBudget });
      let step;
      while (!(step = iterator.next()).done) { done += step.value; yield { phase: 'rank', done, total, alternative: index + 1, of: list.length }; }
      ranked.push({ index, plan, rank: step.value });
    }
    ranked.sort((a, b) => a.rank.score - b.rank.score || a.index - b.index);
    const winner = ranked[0];
    const solveIterator = solvePlan(winner.plan, placements, options);
    let step;
    while (!(step = solveIterator.next()).done) yield { phase: 'solve', done: step.value.done, total: step.value.total };
    return { ranked: ranked.map((r) => ({ index: r.index, ...r.rank, plannerCost: r.plan.cost })), winner: winner.index, keyframes: step.value };
  }
  function runAsync(iterator, { signal, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const pump = () => {
        try {
          if (signal?.aborted) { iterator.return?.(); resolve(null); return; }
          const started = Date.now();
          let step;
          // Work for ~12 ms between paints.
          do { step = iterator.next(); if (!step.done) onProgress?.(step.value); } while (!step.done && Date.now() - started < 12);
          if (step.done) resolve(step.value); else setTimeout(pump, 0);
        } catch (error) { reject(error); }
      };
      setTimeout(pump, 0);
    });
  }
  const solveAsync = (plan, placements, options = {}) => runAsync(solvePlan(plan, placements, options), options);
  const solveBestAsync = (alternatives, placements, options = {}) => runAsync(solveBest(alternatives, placements, options), options);
  const verifyDynamicsAsync = (plan, placements, options = {}) => runAsync(verifyDynamics(plan, placements, options), options);

  /* Nudge an in-between body state (between two solved keyframes) back inside
     the hard joint limits while staying as close as possible to it. Kinematic
     only, so it is cheap: no force solve. `build(v)` returns the pose. */
  const REPAIR_WEIGHTS = [.05, .05, .05, 2, 2, 2, 2, 2, .5, .5, .5, .5, 1, 1, .02, .02];
  function repairState(v, build, budget = 120) {
    const score = (u) => {
      const pose = build(u), d = pose.diagnostics;
      const feasibility = jointLimitResidual(d) + 10 * Math.max(0, d.maxSegmentResidual - 0.02)
        + Math.max(0, IK.FOOT_BELOW_HEAD - 0.001 - d.footClearance) + Math.max(0, d.footAboveHip ?? -1);
      let distance = 0;
      for (let i = 0; i < u.length; i++) distance += REPAIR_WEIGHTS[i] * (u[i] - v[i]) ** 2;
      return { v: u, feasibility, cost: distance + 0.5 * d.articulationCost };
    };
    let best = score(v), evaluations = 1, step = STEPS.map((s) => s / 2);
    if (best.feasibility < 1e-6) return best;
    for (let halvings = 0; halvings < 4 && evaluations < budget && best.feasibility >= 1e-6; ) {
      let improved = false;
      for (let i = 0; i < v.length && evaluations < budget; i++) {
        for (const direction of [1, -1]) {
          const u = best.v.slice();
          u[i] = clamp(u[i] + direction * step[i], LOW[i], HIGH[i]);
          const trial = score(u);
          evaluations++;
          if (better(trial, best)) { best = trial; improved = true; break; }
        }
      }
      if (!improved) { step = step.map((s) => s / 2); halvings++; }
    }
    return best;
  }

  /* Static effort over sampled playback frames (evaluation helper). */
  function timelineEffort(frames, overhangDeg = 40) {
    let sum = 0, peak = 0, count = 0;
    for (const pose of frames) {
      const effort = IK.contactEffort(pose, { overhangDeg });
      if (!effort) continue;
      sum += effort.effort; peak = Math.max(peak, effort.effort); count++;
    }
    return { mean: count ? sum / count : null, peak };
  }

  /* Where a flagged foot's toe is in state v (board coordinates). */
  function flagPoint(v, limb, contacts, placements, overhangDeg = 40) {
    const pose = poseFor(complete(v, contacts, placements), { ...contacts, [limb]: null }, placements, { overhangDeg, jointsOnly: true });
    return { x: pose.points[limb].x, y: pose.points[limb].y, z: pose.depth[limb] };
  }
  return { VARIABLES, BUDGET, inputs, poseFor, flagPoint, complete, evaluate, solveKeyframe, solvePlan, solvePlanSync, rankPlan, solveBest,
    solveAsync, solveBestAsync, verifyDynamics, verifyDynamicsAsync, stanceSeed, hangSeed, repairState, timelineEffort };
});

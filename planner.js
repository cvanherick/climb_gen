/* Bounded contact planner for the TB2 board. Returns failure explicitly; it
   never substitutes the candidate's precomputed hand plan. */
(function attach(root, factory) {
  const ik = root.ClimbGenIK || (typeof require === 'function' ? require('./ik') : null);
  const dynamics = root.ClimbGenDynamics || (typeof require === 'function' ? require('./dynamics') : null);
  const api = factory(ik, dynamics);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ClimbGenPlanner = api;
})(typeof globalThis === 'object' ? globalThis : this, (IK, Dynamics) => {
  const LIMBS = ['leftHand', 'rightHand', 'leftFoot', 'rightFoot'];
  const oppositeLimb = { leftHand: 'rightHand', rightHand: 'leftHand', leftFoot: 'rightFoot', rightFoot: 'leftFoot' };
  const labels = { leftHand: 'L hand', rightHand: 'R hand', leftFoot: 'L foot', rightFoot: 'R foot' };
  const idOf = (p) => String(p.id);
  // The planner works in the board plane; the dynamic screen needs a CoM
  // depth. A climber on a 40° board with the feet on hangs about this far
  // out (inches).
  const LAUNCH_COM_DEPTH = 14;
  // A dyno's CoM must travel at least this far (inches) beyond the launch
  // stance's reach.
  const MIN_FLIGHT = 2;
  function* search(problem, placements, options = {}) {
    const startedAt = Date.now();
    const maxExpanded = options.maxExpanded ?? 500;
    const beamWidth = options.beamWidth ?? 36;
    const maxDepth = options.maxDepth ?? 30;
    const allowFlags = options.allowFlags ?? true;
    const style = options.style;
    const requireMatch = style === 'match';
    // Dyno: hand moves may also be dynamic (dynamics.js): the moving hand,
    // and optionally one or both feet, leave the wall while the other hand
    // stays on. The catch need not be reachable from the launch stance.
    const dyno = style === 'dyno' && Boolean(Dynamics);
    const staticStyle = style === 'static' || style === 'footwork' || style === 'sustained' || requireMatch;
    const intent = options.movementIntent;
    const weights = {
      reach: 0.28, stability: 0.12, effort: 1, awkwardness: 1 / 90,
      movement: style === 'dynamic' ? 0.36 : staticStyle ? 0.82 : 0.65,
      repeatLimb: style === 'dynamic' ? 0.1 : 0.18,
      crossThrough: style === 'dynamic' || style === 'cross' ? 0.08 : staticStyle ? 0.48 : 0.28,
      highFoot: style === 'dynamic' || style === 'footwork' ? 0.06 : staticStyle ? 0.28 : 0.16,
      flagged: 0.9,
      // Dynamic moves: cost per unit of modelled demand (drive or catch
      // force over capacity), per foot cut loose, and the style's bonus.
      dynamicDemand: 0.6, feetCut: 0.25, dynamicBonus: 0.55,
      // A hand move with a foot off: cost per unit of the load the limbs
      // left on carry, over their capacity.
      holdDemand: 0.6,
      ...(options.weights || {}),
    };
    const lookup = (id) => placements instanceof Map ? placements.get(String(id)) || placements.get(id) : placements[String(id)];
    const holds = problem.holds.map((h) => ({ ...h, position: lookup(h.id) })).filter((h) => h.position);
    const starts = holds.filter((h) => h.role === 5).sort((a, b) => a.position.x - b.position.x);
    const required = holds.filter((h) => h.role === 6 || h.role === 7).sort((a, b) => a.role - b.role || a.position.y - b.position.y || String(a.id).localeCompare(String(b.id)));
    const feet = holds.filter((h) => h.role === 8);
    if (starts.length < 1 || !required.some((h) => h.role === 7) || !required.some((h) => h.role === 6)) return { ok: false, reason: 'Route needs start, hand and finish holds.', expanded: 0 };
    const handholds = [...starts, ...required];
    const matchHolds = required.filter(h => h.role === 6 && h.position.gripPatch?.canMatch !== false);
    if (requireMatch && !matchHolds.length) return { ok: false, reason: 'No mid-route hold has enough space for a hand match.', expanded: 0 };
    const footTargets = holds.filter(h => h.role !== 7);
    const middleIds = required.filter(h => h.role === 6).map(idOf);
    const mustUse = new Set((options.requiredHandIds || []).map(String));
    const skip = options.allowSkipping ? Math.min(2, Math.max(1, Math.floor(middleIds.length / 3))) : 0;
    const minimumUsed = Math.max(1, middleIds.length - skip);
    const finishes = required.filter(h => h.role === 7);
    const finishIds = new Set(finishes.map(idOf));
    const finishY = Math.min(...finishes.map(h => h.position.y));
    const left = starts[0], right = starts.at(-1);
    const startX = (left.position.x + right.position.x) / 2;
    const startY = Math.min(left.position.y, right.position.y);
    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const overhangDeg = options.overhangDeg ?? 40;
    const maxReachViolation = options.maxReachViolation ?? 0.75;
    const feasible = pose => Number.isFinite(pose.diagnostics.estimatedCost)
      && pose.diagnostics.maxReachViolation <= maxReachViolation && pose.diagnostics.maxSegmentResidual <= 0.25
      && pose.diagnostics.maxFootHeightViolation < .05;
    // Rank actual toe placements around a low, uncrossed sit start. Both hands
    // already occupy the start hold(s), so those are unavailable to the feet.
    const stances = [];
    for (const lf of feet) for (const rf of feet) {
      const score = distance(lf.position, { x: startX - 10, y: startY - 30 })
        + distance(rf.position, { x: startX + 10, y: startY - 30 })
        + Math.max(0, lf.position.x - rf.position.x);
      stances.push({ score, leftFoot: idOf(lf), rightFoot: idOf(rf), matched: idOf(lf) === idOf(rf) });
    }
    // A board can have one reachable foothold at the start and another high
    // foothold intended for later. Try a toe match after all split stances.
    stances.sort((a, b) => Number(a.matched) - Number(b.matched) || a.score - b.score);
    const initial = [];
    for (const stance of stances) {
      const contacts = { leftHand: idOf(left), rightHand: idOf(right), leftFoot: stance.leftFoot, rightFoot: stance.rightFoot };
      const pose = IK.solve(contacts, placements, null, { overhangDeg, useGripPatches: requireMatch });
      if (!feasible(pose)) continue;
      initial.push({ contacts, initialContacts: contacts, initialPose: pose, visited: new Set(), pose, g: initial.length * .15, path: [], depth: 0 });
      if (initial.length >= (options.numStartingStances ?? 1)) break;
    }
    if (!initial.length) return { ok: false, reason: 'No contact sequence with a reachable starting stance on the selected feet.', expanded: 0 };
    const keyOf = (s) => `${LIMBS.map(l => s.contacts[l]).join(',')}|${[...s.visited].sort().join(',')}|${requireMatch && !!s.matched}`;
    const seen = new Map(initial.map(state => [keyOf(state), state.g]));
    const missingMiddle = s => Math.max(0, minimumUsed - middleIds.filter(id => s.visited.has(id)).length,
      middleIds.filter(id => mustUse.has(id) && !s.visited.has(id)).length);
    const atFinish = s => missingMiddle(s) === 0 && (!requireMatch || s.matched) && finishIds.has(s.contacts.leftHand) && finishIds.has(s.contacts.rightHand)
      && (finishIds.size === 1 || s.contacts.leftHand !== s.contacts.rightHand);
    const nextTargets = s => missingMiddle(s) ? required.filter(h => h.role === 6 && !s.visited.has(idOf(h))) : finishes;
    const heuristic = s => {
      const hands = [lookup(s.contacts.leftHand), lookup(s.contacts.rightHand)];
      const targets = nextTargets(s);
      const nearest = Math.min(...targets.map(h => Math.min(...hands.map(p => distance(p, h.position)))));
      const planted = ['leftFoot', 'rightFoot'].map((f) => s.contacts[f]).filter((id) => id != null).map(lookup);
      // With the feet cut loose they hang about a body length below the hands.
      const feetY = planted.length ? planted.reduce((sum, p) => sum + p.y, 0) / planted.length
        : Math.min(...hands.map((p) => p.y)) - 45;
      const missingHands = missingMiddle(s)
        + Number(!finishIds.has(s.contacts.leftHand)) + Number(!finishIds.has(s.contacts.rightHand));
      const matchDistance = requireMatch && !s.matched
        ? 1.65 + Math.min(...matchHolds.map(hold => Math.min(...hands.map(hand => distance(hold.position, hand))))) / 20 : 0;
      // Estimate both hand placements and the footwork needed to bring the hips
      // within reaching distance of the finish. This gives a useful step-up a
      // place in the beam even though it does not tick off another handhold.
      return weights.movement * (1.65 * missingHands + Math.max(0, finishY - 60 - feetY) / 18 + nearest / 55 + matchDistance);
    };
    const rank = s => s.g + s.remaining;
    const body = IK.DEFAULT_BODY;
    // Triangle-inequality bounds skip IK only when two contacts cannot be
    // spanned even by fully extended limbs at any torso orientation.
    const arm = body.upperArm + body.lowerArm + body.palmLength;
    const leg = body.upperLeg + body.lowerLeg + body.footLength + 1.5;
    const maxSpan = [
      arm * 2 + body.shoulderWidth + 1,
      arm + leg + Math.hypot(body.torsoLength, body.shoulderWidth / 2) + body.hipWidth / 2 + 1,
      leg * 2 + body.hipWidth + 1,
    ];
    const contactPoses = new Map();
    // A contact configuration recurs along many paths. Reuse a feasible pose
    // only for nearby incoming hips with the same bend branches.
    const poseFor = (contacts, current) => {
      const poseKey = LIMBS.map(l => contacts[l]).join(',');
      let pose = contactPoses.get(poseKey);
      if (!pose || distance(pose.torso, current.pose.torso) > 20
        || LIMBS.some(l => pose.bendDirections[l] !== current.pose.bendDirections[l])) {
        pose = IK.solve(contacts, placements, current.pose.torso, { overhangDeg, iterations: 4, previousPose: current.pose, useGripPatches: requireMatch });
        if (feasible(pose)) contactPoses.set(poseKey, pose);
      }
      return pose;
    };
    const pointOf = (p) => [p.x, p.y, p.z || 0];
    // A hand's strength cap on a hold, with the arm's leverage from a
    // shoulder at the planner's typical depth.
    const handCap = (p, shoulder) => IK.gripCap(p.profile, IK.gripLeverage(IK.holdCone(p.profile),
      { x: p.x, y: p.y, z: p.z || 1 }, { x: shoulder.x, y: shoulder.y, z: IK.PLANNER_SHOULDER_DEPTH }));
    const shoulderOf = (pose, limb) => pose.points[limb.replace('Hand', 'Shoulder')];
    const gravity = Dynamics.gravityVector(overhangDeg), armReach = Dynamics.reachLimits('arm').max;
    const comOf = (pose) => [pose.points.pelvis.x, pose.points.pelvis.y + Dynamics.COM_ABOVE_PELVIS, LAUNCH_COM_DEPTH];
    // The limbs on holds in `contacts`, less `excluded`, as dynamics.js
    // contacts; hand caps use `pose`'s shoulders.
    const stanceOf = (contacts, pose, excluded = []) => LIMBS.filter((l) => contacts[l] != null && !excluded.includes(l)).map((l) => {
      const p = lookup(contacts[l]);
      return { limb: l, point: pointOf(p), cap: l.endsWith('Hand') ? handCap(p, shoulderOf(pose, l)) : null };
    });
    /* Dynamic hand moves from `current` to `target`: the other hand stays
       on and any planted foot may cut loose; from a hang it is a campus
       throw off the hands alone. The catch stance must be
       reachable, the catch must lie outside what the launch stance reaches
       (otherwise it is a static reach, planned as one), and the dynamic
       screen must find a throw within the modelled drive and catch strength. */
    function dynamicTransitions(current, limb, target, depth, repeatsLimb) {
      const id = idOf(target), other = oppositeLimb[limb];
      const planted = ['leftFoot', 'rightFoot'].filter((foot) => current.contacts[foot] != null);
      const oldPosition = lookup(current.contacts[limb]);
      const movement = distance(target.position, oldPosition);
      const launch = { com: comOf(current.pose), contacts: stanceOf(current.contacts, current.pose) };
      const subsets = [...planted.map((foot) => [foot]), []];
      const out = [];
      for (const keptFeet of subsets) {
        const released = planted.filter((foot) => !keptFeet.includes(foot));
        const contacts = { ...current.contacts, [limb]: id };
        for (const foot of released) contacts[foot] = null;
        const pose = poseFor(contacts, current);
        if (!feasible(pose)) { invalidTransitions++; continue; }
        const kept = stanceOf(current.contacts, pose, [limb, ...released]);
        const screen = Dynamics.screen({ overhangDeg, launch, kept,
          target: { limb, point: pointOf(target.position), cap: handCap(target.position, shoulderOf(pose, limb)) } });
        if (!screen.ok || screen.flightDistance < MIN_FLIGHT) { invalidTransitions++; continue; }
        const diag = pose.diagnostics;
        const torsoMove = Math.hypot(pose.torso.x - current.pose.torso.x, pose.torso.y - current.pose.torso.y);
        // The style's bonus is for throws off the feet; a campus throw from
        // a hang is a last resort.
        const bonus = planted.length ? weights.dynamicBonus * Math.min(1, movement / 36) : 0;
        const movementQualityPenalty = weights.dynamicDemand * screen.demand + weights.feetCut * released.length - bonus;
        const visited = new Set(current.visited);
        if (target.role !== 5) visited.add(id);
        out.push({
          contacts, initialContacts: current.initialContacts, initialPose: current.initialPose, visited, pose, depth: depth + 1,
          matched: current.matched,
          // Static support does not apply: the throw and catch are costed
          // by the dynamic screen instead.
          g: current.g + weights.movement * (1 + movement / 52) + weights.effort * torsoMove / 90 + weights.reach * diag.maxReachViolation + weights.awkwardness * diag.maxAngleViolationDeg + .055 * diag.articulationCost + (diag.holdDirectionCost || 0) * 0.5 + (diag.handDifficultyCost || 0) * 0.1 + (diag.handGripCost || 0) * 0.15 + repeatsLimb + movementQualityPenalty,
          path: [...current.path, { limb, label: labels[limb], movementType: !planted.length ? 'campus' : keptFeet.length ? 'dyno, one foot on' : 'dyno, feet cut',
            movementDistance: movement, stepRise: target.position.y - oldPosition.y, releaseSupportDistance: null, dynamicDemand: screen.demand, pullTransition: 0,
            movementQualityPenalty, id: target.id, role: target.role, contacts, pose, diagnostics: diag,
            dynamic: { kept: [other, ...keptFeet], released: [limb, ...released], screen } }],
        });
      }
      return out;
    }
    for (const state of initial) state.remaining = heuristic(state);
    let beam = initial, expanded = 0, invalidTransitions = 0, bestPartial = initial[0];
    // Goals reached so far. With alternativeDepthSlack > 0 the search keeps
    // going for that many more depths to collect distinct sequences (they may
    // be a move or two longer), e.g. for a physics pass to choose between.
    const depthSlack = Math.max(0, options.alternativeDepthSlack ?? 0);
    const wanted = Math.max(1, options.numAlternatives ?? 3);
    const collected = [];
    let firstGoalDepth = null;
    const finish = () => {
      collected.sort((a, b) => a.g - b.g);
      const alternatives = [], signatures = new Set();
      for (const goal of collected) {
        const signature = [...Object.values(goal.initialContacts), ...goal.path.map(step => `${step.limb}:${step.id}`)].join('|');
        if (signatures.has(signature)) continue;
        signatures.add(signature);
        alternatives.push(result(goal, goal.initialPose, expanded, true, { invalidTransitions, elapsedMs: Date.now() - startedAt,
          skippedHandholds: middleIds.filter(id => !goal.visited.has(id)) }));
        if (alternatives.length >= wanted) break;
      }
      return { ...alternatives[0], alternatives };
    };
    for (let depth = 0; depth <= maxDepth; depth++) {
      const goals = beam.filter(atFinish);
      if (goals.length) {
        collected.push(...goals);
        firstGoalDepth ??= depth;
        beam = beam.filter(s => !atFinish(s));
        if (depth - firstGoalDepth >= depthSlack || !beam.length) return finish();
      }
      if (depth === maxDepth || expanded >= maxExpanded) break;
      const nextBeam = new Map();
      const commit = (next) => {
        const key = keyOf(next), previousCost = seen.get(key);
        if (previousCost != null && previousCost <= next.g) return;
        seen.set(key, next.g);
        next.remaining = heuristic(next);
        nextBeam.set(key, next);
        if (next.visited.size > bestPartial.visited.size || (next.visited.size === bestPartial.visited.size && next.g < bestPartial.g)) bestPartial = next;
      };
      for (const current of beam) {
        if (expanded >= maxExpanded) break;
        expanded++;
        yield { expanded };
        const middleComplete = missingMiddle(current) === 0;
        for (let li = 0; li < LIMBS.length; li++) {
          const limb = LIMBS[li], isHand = li < 2;
          const otherLimbs = LIMBS.filter(other => other !== limb);
          const support = otherLimbs.map(other => current.contacts[other] == null ? null : lookup(current.contacts[other]));
          const supportHull = IK.convexHull(support.filter(Boolean));
          // A foot may also flag (leave its hold, the leg a counterweight)
          // while the other foot stays on: the `null` target.
          const otherFoot = oppositeLimb[limb];
          const mayFlag = allowFlags && !isHand && current.contacts[limb] != null && current.contacts[otherFoot] != null;
          // One foot stays on the wall at all times: while a foot is flagged
          // the standing foot may not move (that would be a hop). A flag only
          // carries hand moves, until the flagged foot steps back on.
          if (!isHand && current.contacts[limb] != null && current.contacts[otherFoot] == null) continue;
          const feetOff = current.contacts.leftFoot == null && current.contacts.rightFoot == null;
          for (const target of [...(isHand ? handholds : footTargets), ...(mayFlag ? [null] : [])]) {
            const flag = target == null;
            const id = flag ? null : idOf(target);
            if (current.contacts[limb] === id) continue;
            if (!flag && target.role === 7 && (!middleComplete || (requireMatch && !current.matched))) continue;
            // Feet can use any hold on the route except the finish: footholds
            // and every hand hold (start or middle, used or not yet), as long
            // as no hand is on it at the time.
            const occupiedBy = flag ? [] : LIMBS.filter((other) => other !== limb && current.contacts[other] === id);
            const canMatch = occupiedBy.length > 0 && (isHand
              ? occupiedBy.every((other) => other.endsWith('Hand'))
              : occupiedBy.every((other) => other.endsWith('Foot')));
            if (occupiedBy.length && !canMatch) continue;
            const middleMatch = isHand && canMatch && target.role === 6;
            if (middleMatch && target.position.gripPatch?.canMatch === false) continue;
            const repeatsLimb = current.path.at(-1)?.limb === limb ? weights.repeatLimb : 0;
            if (dyno && isHand && !canMatch) for (const next of dynamicTransitions(current, limb, target, depth, repeatsLimb)) commit(next);
            const contacts = { ...current.contacts, [limb]: id };
            if (!flag && otherLimbs.some((other, i) => support[i] && distance(target.position, support[i]) >
              maxSpan[Number(!isHand) + Number(other.endsWith('Foot'))])) { invalidTransitions++; continue; }
            const pose = poseFor(contacts, current);
            const diag = pose.diagnostics;

            // Filter only grossly unreachable positions; softer elbow and
            // support penalties remain searchable and visible in diagnostics.
            if (!feasible(pose)) { invalidTransitions++; continue; }
            // Short of both feet (a flag, a foot left off by a throw, a hang)
            // the support polygon says little: the limbs left on must hold the
            // body, at rest, from the start of this hand's move to its end.
            // An arm holds the body but cannot pull it up: hanging from one
            // hand, the CoM hangs plumb at full reach below it and the free
            // hand reaches only from there (farther is a campus throw).
            let holdDemand = 0;
            if (isHand && !(current.contacts.leftFoot != null && current.contacts.rightFoot != null)) {
              const release = stanceOf(current.contacts, current.pose, [limb]);
              if (release.length === 1) {
                const hang = release[0].point.map((x, i) => x + armReach * gravity[i]);
                if (Math.hypot(...pointOf(target.position).map((x, i) => x - hang[i])) > armReach + 1) { invalidTransitions++; continue; }
                holdDemand = Dynamics.holdDemand(release, hang, overhangDeg);
              } else {
                holdDemand = Math.max(...[current.pose, pose].map((p) => Dynamics.holdDemand(release, comOf(p), overhangDeg)));
              }
              if (holdDemand > 1) { invalidTransitions++; continue; }
            }
            const visited = new Set(current.visited);
            if (isHand && target.role !== 5) visited.add(id);
            // A flagged foot's position is its hip in the planner's pose.
            const targetPosition = flag ? pose.points[limb] : target.position;
            const oldPosition = current.contacts[limb] == null ? current.pose.points[limb] : lookup(current.contacts[limb]);
            const movement = flag ? 0 : Math.hypot(targetPosition.x - oldPosition.x, targetPosition.y - oldPosition.y);
            const torsoMove = Math.hypot(pose.torso.x - current.pose.torso.x, pose.torso.y - current.pose.torso.y);
            const crossesBody = !flag && ((limb.startsWith('left') && targetPosition.x > pose.torso.x + 8)
              || (limb.startsWith('right') && targetPosition.x < pose.torso.x - 8));
            const oldCom = current.pose.diagnostics.centerOfMass;
            const releaseCom = { x: (oldCom.x + diag.centerOfMass.x) / 2, y: (oldCom.y + diag.centerOfMass.y) / 2 };
            const releaseDistance = IK.outsideHullDistance(releaseCom, supportHull);
            const supportPenalty = (style === 'dynamic' ? 0.28 : 0.60) * Math.min(3, (releaseDistance / 16) ** 2);
            const bothFeet = contacts.leftFoot != null && contacts.rightFoot != null;
            const feetSpan = bothFeet ? distance(lookup(contacts.leftFoot), lookup(contacts.rightFoot)) : 12;
            const handDemand = isHand && !canMatch
              ? Math.min(1, Math.max(0, releaseDistance - 4) / 14) * Math.min(1, torsoMove / 14)
              : 0;
            const plantedHand = isHand ? oppositeLimb[limb] : null;
            let pullTransition = 0;
            if (plantedHand) {
              const point = lookup(current.contacts[plantedHand]);
              const shoulder = plantedHand.replace('Hand', 'Shoulder');
              const a = current.pose.points[shoulder], b = pose.points[shoulder];
              if (a && b) pullTransition = IK.directionPenalty(point, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }).cost;
            }
            const stancePenalty = 0.4 * Math.max(0, 1 - feetSpan / 12);
            // Feet left crossed (left foot right of the right foot) are rare.
            const feetCross = !bothFeet || contacts.leftFoot === contacts.rightFoot ? 0
              : Math.max(0, lookup(contacts.leftFoot).x - lookup(contacts.rightFoot).x + 2);
            const crossedFeetPenalty = 3 * weights.crossThrough * Math.min(1, feetCross / 8);
            const isHighFoot = !flag && !isHand && targetPosition.y > pose.torso.y - 4 && targetPosition.y > oldPosition.y + 8;
            const opposite = contacts[oppositeLimb[limb]] == null ? null : lookup(contacts[oppositeLimb[limb]]);
            const side = limb.startsWith('left') ? -1 : 1;
            const crossesContact = !flag && opposite && side * (oldPosition.x - opposite.x) >= -2 && side * (targetPosition.x - opposite.x) < -4;
            let movementType;
            if (flag) movementType = 'flag';
            else if (!isHand && current.contacts[limb] == null) movementType = feetOff ? 'foot back on' : 'step from flag';
            else if (canMatch) movementType = isHand ? 'hand match' : 'foot match';
            else if (crossesContact) movementType = isHand ? 'cross-through' : 'step through';
            else if (!isHand) movementType = isHighFoot ? 'high foot' : 'foot reposition';
            else if (handDemand >= .36 && movement >= 15) movementType = 'deadpoint-like';
            else if (current.path.at(-1)?.limb === limb) movementType = 'hand bump';
            else if (pose.torso.y > current.pose.torso.y + 5 && current.path.at(-1)?.limb.endsWith('Foot')) movementType = 'stand and reach';
            else movementType = movement > arm ? 'long reach' : 'reach';
            // Prefer movement that keeps limbs on their own side and feet low
            // when alternatives reach the same route holds. These are soft
            // style costs: hard constraints still come from IK reach checks.
            // Crossing a hand over is harder the farther across the body it
            // goes: the position is weak and the arm wraps around the chest.
            const handCross = isHand ? Math.max(0, -side * (targetPosition.x - pose.torso.x)) : 0;
            const crossPenalty = isHand
              ? weights.crossThrough * Math.min(8, (handCross / 9) ** 2)
              : crossesBody ? weights.crossThrough : 0;
            const highFootPenalty = isHighFoot
              ? weights.highFoot * Math.min(2, (targetPosition.y - pose.torso.y + 4) / 20)
              : 0;
            const lungeBias = style === 'dynamic' ? -.55 * handDemand
              : (staticStyle ? .44 * handDemand : 0) - (style === 'power' && isHand ? Math.min(.2, movement / 180) : 0);
            let sequenceBias = 0;
            if (isHand && target.role === 6 && intent === 'foot-led reach') {
              const last = current.path.at(-1);
              if (last?.limb.endsWith('Foot') && last.id != null && last.stepRise > 7) {
                const foot = lookup(last.id);
                sequenceBias -= (style === 'footwork' ? .76 : .48) * Math.max(0, 1 - Math.abs(targetPosition.x - foot.x) / 30)
                  * Math.min(1, movement / 24);
              }
            } else if (isHand && target.role === 6 && intent === 'compression' && !canMatch) {
              const oldSpan = Math.abs(oldPosition.x - opposite.x);
              const newSpan = Math.abs(targetPosition.x - opposite.x);
              if (newSpan >= 6 && newSpan <= 22 && Math.abs(targetPosition.y - opposite.y) <= 16) {
                sequenceBias -= .38 * Math.min(1, Math.max(0, (oldSpan - newSpan) / 12));
              }
            } else if (isHand && target.role === 6 && intent === 'cross-through' && crossesContact) {
              sequenceBias -= .46 * Math.min(1, movement / 30);
            }
            const flaggedPenalty = bothFeet ? 0 : weights.flagged;
            const movementQualityPenalty = crossPenalty + highFootPenalty + lungeBias + supportPenalty + stancePenalty + crossedFeetPenalty + flaggedPenalty + sequenceBias + .36 * pullTransition + weights.holdDemand * holdDemand;
            const next = {
              contacts, initialContacts: current.initialContacts, initialPose: current.initialPose, visited, pose, depth: depth + 1,
              matched: current.matched || middleMatch,
              g: current.g + weights.movement * (1 + movement / 52) + weights.effort * torsoMove / 90 + weights.reach * diag.maxReachViolation + weights.awkwardness * diag.maxAngleViolationDeg + .055 * diag.articulationCost + weights.stability * diag.stabilityCost + (diag.holdDirectionCost || 0) * 0.5 + (diag.footDifficultyCost || 0) * 0.15 + (diag.handDifficultyCost || 0) * 0.1 + (diag.handGripCost || 0) * 0.15 + repeatsLimb + movementQualityPenalty,
              path: [...current.path, { limb, label: labels[limb], movementType, movementDistance: movement,
                stepRise: targetPosition.y - oldPosition.y, releaseSupportDistance: releaseDistance, dynamicDemand: handDemand, pullTransition,
                movementQualityPenalty, id: flag ? null : target.id, role: flag ? null : target.role, contacts, pose, diagnostics: diag }],
            };
            commit(next);
          }
        }
      }
      beam = [...nextBeam.values()].sort((a, b) => Number(atFinish(b)) - Number(atFinish(a)) || rank(a) - rank(b)).slice(0, beamWidth);
      if (!beam.length) break;
    }
    if (collected.length) return finish();
    return { ok: false, reason: `No contact sequence found within ${expanded} evaluated states.`, expanded, invalidTransitions, elapsedMs: Date.now() - startedAt, partial: { visited: bestPartial.visited.size, required: required.length } };
  }
  function result(state, initialPose, expanded, ok, searchStats) {
    return { ok, steps: state.path, initialContacts: state.initialContacts, initialPose, finalContacts: state.contacts, finalPose: state.pose, expanded, ...searchStats, cost: state.g,
      diagnostics: { maxReachViolation: Math.max(0, ...state.path.map((s) => s.diagnostics.maxReachViolation)), maxAngleViolationDeg: Math.max(0, ...state.path.map((s) => s.diagnostics.maxAngleViolationDeg)), maxSegmentResidual: Math.max(0, ...state.path.map((s) => s.diagnostics.maxSegmentResidual || 0)), maxHoldDirectionCost: Math.max(0, ...state.path.map((s) => s.diagnostics.holdDirectionCost || 0)), maxEstimatedStabilityCost: Math.max(0, ...state.path.map((s) => s.diagnostics.stabilityCost)) } };
  }
  // Compare a short, recorded reach with one alternate foot placement. A
  // similar assumed climber and landing hold make the two stances comparable.
  function compareReach({ contacts, hand, target, footholds }, placements, options = {}) {
    const get = id => IK.lookup(placements, id);
    if (!['leftHand', 'rightHand'].includes(hand) || !get(target)
      || !LIMBS.every(limb => get(contacts[limb]))) return null;
    const overhangDeg = options.overhangDeg ?? 40;
    const valid = pose => pose && pose.diagnostics.maxReachViolation <= .75
      && pose.diagnostics.maxFootHeightViolation < .05 && pose.diagnostics.maxSegmentResidual <= .25;
    const scale = Number.isFinite(options.heightCm) ? options.heightCm / 175 : 1;
    const body = Object.fromEntries(Object.entries(IK.DEFAULT_BODY).filter(([key]) => !key.endsWith('Limit'))
      .map(([key, value]) => [key, value * scale]));
    const solve = (anchors, previous) => IK.solve(anchors, placements, previous?.torso,
      { overhangDeg, previousPose: previous, body, iterations: 8 });
    const initial = solve(contacts);
    if (!valid(initial)) return null;
    const observed = solve({ ...contacts, [hand]: target }, initial);
    const score = (setup, catchPose, anchors) => {
      const c = catchPose.diagnostics;
      const held = LIMBS.filter(limb => limb !== hand).map(limb => get(anchors[limb]));
      const from = setup.diagnostics.centerOfMass, to = c.centerOfMass;
      const release = IK.outsideHullDistance({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, IK.convexHull(held));
      return release / 15 + .36 * c.holdDirectionCost + .18 * c.footDifficultyCost + .05 * c.articulationCost;
    };
    const original = valid(observed) ? score(initial, observed, contacts) : null;
    let best = null;
    for (const foot of ['leftFoot', 'rightFoot']) {
      const from = get(contacts[foot]);
      const candidates = footholds.filter(id => get(id) && !Object.values(contacts).includes(id) && id !== target)
        .map(id => ({ id, distance: Math.hypot(from.x - get(id).x, from.y - get(id).y) }))
        .filter(row => row.distance <= 32).sort((a, b) => a.distance - b.distance).slice(0, 8);
      for (const candidate of candidates) {
        const anchors = { ...contacts, [foot]: candidate.id };
        const setup = solve(anchors, initial);
        if (!valid(setup)) continue;
        const catchPose = solve({ ...anchors, [hand]: target }, setup);
        if (!valid(catchPose)) continue;
        const effort = score(setup, catchPose, anchors);
        const rank = effort + candidate.distance / 90;
        if (!best || rank < best.rank) best = { foot, holdId: candidate.id, setupPose: setup, catchPose,
          setupContacts: anchors, catchContacts: { ...anchors, [hand]: target }, rank, effort };
      }
    }
    if (!best || (original != null && best.effort > original + .30)) return null;
    return { ...best, originalEstimate: original, lowerModeledDemand: original != null && best.effort < original - .12 };
  }
  function plan(problem, placements, options = {}) {
    const iterator = search(problem, placements, options);
    while (true) { const step = iterator.next(); if (step.done) return step.value; }
  }
  function planAsync(problem, placements, options = {}) {
    const iterator = search(problem, placements, options);
    return new Promise((resolve) => {
      const pump = () => {
        try {
          const deadline = performance.now() + 10;
          let step;
          do {
            if (options.signal?.aborted) {
              iterator.return();
              resolve({ ok: false, reason: 'Planning cancelled.', expanded: step?.value.expanded ?? 0 });
              return;
            }
            step = iterator.next();
            if (step.done) { resolve(step.value); return; }
          } while (performance.now() < deadline);
          options.onProgress?.(step.value.expanded);
          setTimeout(pump, 0);
        } catch (error) { resolve({ ok: false, reason: error?.message || 'Planner failed.', expanded: 0 }); }
      };
      setTimeout(pump, 0);
    });
  }
  return { plan, planAsync, compareReach, LIMBS };
});

/* Deterministic stratified beta-planner evaluation.

   node scripts/evaluate_planner.js                 contact-planner diagnostics (as before)
   node scripts/evaluate_planner.js --motion        + playback body metrics, using the
                                                    app's data (tiers, direction estimates,
                                                    3D hold depths)
   options with --motion:
     --vectors=none|local   apply the git-ignored local force vectors to the holds
     --legacy               measure the legacy stance-formula playback
     --rank                 mirror the app's Reveal: plan up to 6 alternatives,
                            rank them with the physics pass, play the winner
     --routes=0,11,22       override the route indices
     --fps=15               playback sampling rate
     --summary              print only the aggregate summary

   Hand-force cone checks use the local force-vector file as a reference when it
   exists, whether or not --vectors=local applies it to the model. These are
   heuristic diagnostics, not ground-truth beta labels. */
const fs = require('node:fs');
const vm = require('node:vm');
const Planner = require('../planner');
const IK = require('../ik');
const Fixture = require('./beta_fixture');

const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, value] = arg.replace(/^--/, '').split('=');
  return [key, value ?? true];
}));
const indices = args.routes ? String(args.routes).split(',').map(Number) : Fixture.EVALUATION_INDICES;

function contactPlannerRows() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const placements = new Map(data.placements.map((p) => [String(p.id), p]));
  const rows = [];
  for (const index of indices) {
    const candidate = data.generated[index];
    const problem = { holds: candidate.holds.map(([id, role]) => ({ id, role })) };
    const startHolds = problem.holds.filter((h) => h.role === 5).sort((a, b) => placements.get(String(a.id)).x - placements.get(String(b.id)).x);
    const oldSteps = candidate.plan || [];
    let oldReachViolations = 0;
    const previousHands = {
      'L hand': startHolds.length ? placements.get(String(startHolds[0].id)) : { x: 0, y: 0 },
      'R hand': startHolds.length ? placements.get(String(startHolds.at(-1).id)) : { x: 0, y: 0 },
    };
    for (const step of oldSteps) {
      const target = placements.get(String(step.id));
      if (!target) continue;
      // Existing behavior executed the precomputed hand list without solving
      // support or feet; this records its simple 2D hand reach excursions.
      const limb = step.limb === 'L hand' ? 'L hand' : 'R hand';
      if (Math.hypot(target.x - previousHands[limb].x, target.y - previousHands[limb].y) > 36) oldReachViolations++;
      previousHands[limb] = target;
    }
    const began = performance.now();
    const result = Planner.plan(problem, placements, { maxExpanded: 500, beamWidth: 30, maxDepth: 24 });
    const elapsedMs = performance.now() - began;
    rows.push({ index, grade: candidate.source.grade, routeHolds: candidate.holds.length, baselineMoves: oldSteps.length, baselineHandReachExcursions: oldReachViolations, plannerFound: result.ok, plannerMoves: result.steps?.length ?? null, footMoves: result.steps?.filter((s) => s.limb.endsWith('Foot')).length ?? null, plannerMaxReachViolation: result.diagnostics?.maxReachViolation ?? null, estimatedSupportCost: result.diagnostics?.maxEstimatedStabilityCost ?? null, expanded: result.expanded, elapsedMs: Number(elapsedMs.toFixed(1)), failure: result.reason ?? null });
  }
  return { description: 'Deterministic stratified beta-planner evaluation; heuristic diagnostics, not ground-truth beta labels.', indices, found: rows.filter((r) => r.plannerFound).length, total: rows.length, rows };
}

const mean = (values) => values.length ? values.reduce((s, v) => s + v, 0) / values.length : null;
const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
};
const round = (value, digits = 3) => value == null || !Number.isFinite(value) ? value : Number(value.toFixed(digits));
const share = (count, total) => total ? round(100 * count / total, 1) : null;
const jointType = (name) => name.replace(/^(left|right)/, '').replace(/^Digit\d/, 'finger').replace(/^Thumb(CMC|MCP|IP)$/, 'thumb');

function plannerConeMisses(result, holdMap, cones) {
  // A hanging arm pulls the hold toward the shoulder; a pressing arm (mantle)
  // pushes it away from the shoulder. "wrong" fits neither within the cone.
  let checked = 0, outside = 0, wrong = 0;
  const poses = [{ pose: result.initialPose, contacts: result.initialContacts }, ...result.steps.map((s) => ({ pose: s.pose, contacts: s.contacts }))];
  for (const { pose, contacts } of poses) {
    for (const side of ['left', 'right']) {
      const id = String(contacts[side + 'Hand']), cone = cones?.get(id), hold = holdMap.get(id), shoulder = pose.points[side + 'Shoulder'];
      if (!cone || !hold || !shoulder) continue;
      checked++;
      const toShoulder = { x: shoulder.x - hold.x, y: shoulder.y - hold.y };
      if (Fixture.coneMiss(cone, toShoulder) > 0) {
        outside++;
        if (Fixture.coneMiss(cone, { x: -toShoulder.x, y: -toShoulder.y }) > 0) wrong++;
      }
    }
  }
  return { checked, outside, wrong };
}

function motionRow(index, fixture, Animation, Board3D) {
  const { data, holdMap, geometry, cones } = fixture;
  const candidate = data.generated[index];
  const problem = { holds: candidate.holds.map(([id, role]) => ({ id, role })) };
  const fps = Number(args.fps || 15);
  const began = performance.now();
  const rank = Boolean(args.rank) && !args.legacy;
  const planned = Planner.plan(problem, holdMap, { maxExpanded: 500, beamWidth: 30, maxDepth: 24, allowFlags: !args.legacy, ...(rank ? { numAlternatives: 6, alternativeDepthSlack: 2 } : {}) });
  const planMs = performance.now() - began;
  const row = { index, grade: candidate.source.grade, found: planned.ok, planMs: round(planMs, 0) };
  if (!planned.ok) return { ...row, failure: planned.reason };
  const anchors = Board3D.contactPlacements(holdMap, geometry);
  const createdAt = performance.now();
  let result = planned, options = args.legacy ? { legacy: true } : {};
  if (rank) {
    const iterator = require('../pose_physics').solveBest(planned.alternatives, anchors);
    let step;
    while (!(step = iterator.next()).done) { /* run */ }
    result = planned.alternatives[step.value.winner];
    options = { keyframes: step.value.keyframes };
    row.alternatives = planned.alternatives.length;
    row.chosenPlannerRank = step.value.winner + 1;
  }
  row.moves = result.steps.length;
  const timeline = Animation.create(result, anchors, options);
  const createMs = performance.now() - createdAt;
  const frames = [];
  for (let t = 0; t <= timeline.duration; t += 1000 / fps) frames.push(timeline.sample(t).pose);
  const settled = [timeline.sample(0).pose, ...timeline.segments.map((s) => timeline.sample(s.start + s.duration - 1e-6).pose)];
  const hardByJoint = {}, hardMaxByJoint = {};
  let footAboveHip = 0, comfortFrames = 0, hardFrames = 0, usable = 0, maxHard = 0, handForces = 0, handOutside = 0, balanced = 0;
  const comfortCosts = [], forceResiduals = [], torqueResiduals = [], comDepths = [], physicsResiduals = [], efforts = [];
  // Static balance is measured two ways on every frame: the legacy display
  // solver (supportForces) and the physics model (contactEffort: hand forces
  // inside each hold's cone, toe friction, exact nonnegative least squares).
  const isBalanced = (e) => e && e.forceResidual <= 0.03 && e.torqueResidual <= 0.5;
  for (const pose of frames) {
    const d = pose.diagnostics;
    comfortCosts.push(d.articulationCost);
    if (d.articulationCost > 1e-9) comfortFrames++;
    if (d.maxAngleViolationDeg > 0) hardFrames++;
    maxHard = Math.max(maxHard, d.maxAngleViolationDeg);
    for (const [name, excess] of Object.entries(d.jointViolationsDeg || {})) {
      hardByJoint[jointType(name)] = (hardByJoint[jointType(name)] || 0) + 1;
      hardMaxByJoint[jointType(name)] = Math.max(hardMaxByJoint[jointType(name)] || 0, round(excess, 1));
    }
    comDepths.push(d.centerOfMass.z);
    if ((d.footAboveHip ?? -1) > 0.5) footAboveHip++;
    const effort = IK.contactEffort(pose);
    if (effort) {
      physicsResiduals.push(effort.forceResidual);
      efforts.push(effort.effort);
      if (isBalanced(effort)) balanced++;
    }
    const balance = IK.supportForces(pose);
    if (!balance) continue;
    forceResiduals.push(balance.forceResidual);
    torqueResiduals.push(balance.torqueResidual);
    if (IK.usableBalance(balance)) usable++;
    for (const contact of balance.contacts) {
      if (!contact.limb.endsWith('Hand')) continue;
      const magnitude = Math.hypot(contact.force.x, contact.force.y, contact.force.z);
      const cone = cones?.get(String(pose.contactIds?.[contact.limb]));
      if (magnitude < 0.05 || !cone) continue;
      handForces++;
      // The force is the hold's reaction on the climber; the pull is its opposite.
      if (Fixture.coneMiss(cone, { x: -contact.force.x, y: -contact.force.y }) > 0) handOutside++;
    }
  }
  const settledUsable = settled.filter((pose) => IK.usableBalance(IK.supportForces(pose))).length;
  const settledBalanced = settled.filter((pose) => isBalanced(IK.contactEffort(pose))).length;
  const keyframeReports = timeline.keyframes ? [timeline.keyframes.initial, ...timeline.keyframes.moves.flatMap((m) => [m.release, m.catch, m.settled])].map((k) => k.report) : [];
  const planner = plannerConeMisses(result, holdMap, cones);
  return {
    ...row,
    createMs: round(createMs, 0),
    revealMs: round(planMs + createMs, 0),
    frames: frames.length,
    comfortFramesPct: share(comfortFrames, frames.length),
    meanComfortCost: round(mean(comfortCosts)),
    hardFramesPct: share(hardFrames, frames.length),
    maxHardExcessDeg: round(maxHard, 1),
    hardByJoint,
    hardMaxByJoint,
    balancedFramesPct: share(balanced, frames.length),
    settledBalancedPct: share(settledBalanced, settled.length),
    meanPhysicsResidual: round(mean(physicsResiduals)),
    p95PhysicsResidual: round(percentile(physicsResiduals, 0.95)),
    meanStaticEffort: round(mean(efforts)),
    peakStaticEffort: round(Math.max(0, ...efforts)),
    ...(keyframeReports.length ? {
      keyframesBalancedPct: share(keyframeReports.filter((r) => r.balanced).length, keyframeReports.length),
      keyframesFeasiblePct: share(keyframeReports.filter((r) => r.feasible).length, keyframeReports.length),
      dynamicMoves: timeline.keyframes.totals.dynamicMoves.length,
    } : {}),
    legacySolverUsablePct: share(usable, frames.length),
    legacySolverSettledUsablePct: share(settledUsable, settled.length),
    legacySolverMeanResidual: round(mean(forceResiduals)),
    legacySolverHandOutsideConePct: share(handOutside, handForces),
    plannerHandOutsideConePct: share(planner.outside, planner.checked),
    plannerHandWrongPct: share(planner.wrong, planner.checked),
    meanComDepth: round(mean(comDepths), 1),
    _counts: { frames: frames.length, footAboveHip, comfortFrames, hardFrames, usable, balanced, settled: settled.length, settledUsable, settledBalanced,
      keyframes: keyframeReports.length, keyframesBalanced: keyframeReports.filter((r) => r.balanced).length, keyframesFeasible: keyframeReports.filter((r) => r.feasible).length,
      handForces, handOutside, plannerChecked: planner.checked, plannerOutside: planner.outside, plannerWrong: planner.wrong,
      comfortCosts, forceResiduals, physicsResiduals, efforts, comDepths },
  };
}

function motionReport() {
  const Animation = require('../animation');
  const Board3D = require('../board_3d');
  const fixture = Fixture.load({ vectors: args.vectors || 'none' });
  const rows = indices.map((index) => motionRow(index, fixture, Animation, Board3D));
  const ok = rows.filter((r) => r.found);
  const sum = (key) => ok.reduce((s, r) => s + r._counts[key], 0);
  const all = (key) => ok.flatMap((r) => r._counts[key]);
  const summary = {
    vectors: fixture.vectorSource,
    referenceCones: fixture.cones ? 'local force-vector file' : 'none (cone metrics skipped)',
    playback: args.legacy ? 'legacy' : args.rank ? 'physics, ranked alternatives' : 'physics, planner first choice',
    found: `${ok.length}/${rows.length}`,
    frames: sum('frames'),
    comfortFramesPct: share(sum('comfortFrames'), sum('frames')),
    meanComfortCost: round(mean(all('comfortCosts'))),
    hardFramesPct: share(sum('hardFrames'), sum('frames')),
    maxHardExcessDeg: round(Math.max(0, ...ok.map((r) => r.maxHardExcessDeg)), 1),
    hardByJoint: ok.reduce((acc, r) => { for (const [k, v] of Object.entries(r.hardByJoint)) acc[k] = (acc[k] || 0) + v; return acc; }, {}),
    hardMaxByJoint: ok.reduce((acc, r) => { for (const [k, v] of Object.entries(r.hardMaxByJoint)) acc[k] = Math.max(acc[k] || 0, v); return acc; }, {}),
    balancedFramesPct: share(sum('balanced'), sum('frames')),
    settledBalancedPct: share(sum('settledBalanced'), sum('settled')),
    meanPhysicsResidual: round(mean(all('physicsResiduals'))),
    p95PhysicsResidual: round(percentile(all('physicsResiduals'), 0.95)),
    meanStaticEffort: round(mean(all('efforts'))),
    p95StaticEffort: round(percentile(all('efforts'), 0.95)),
    ...(sum('keyframes') ? { keyframesBalancedPct: share(sum('keyframesBalanced'), sum('keyframes')), keyframesFeasiblePct: share(sum('keyframesFeasible'), sum('keyframes')),
      dynamicMoves: ok.reduce((n, r) => n + (r.dynamicMoves || 0), 0) } : {}),
    legacySolverUsablePct: share(sum('usable'), sum('frames')),
    legacySolverSettledUsablePct: share(sum('settledUsable'), sum('settled')),
    legacySolverHandOutsideConePct: share(sum('handOutside'), sum('handForces')),
    plannerHandOutsideConePct: share(sum('plannerOutside'), sum('plannerChecked')),
    plannerHandWrongPct: share(sum('plannerWrong'), sum('plannerChecked')),
    meanComDepth: round(mean(all('comDepths')), 1),
    footAboveHipFramesPct: share(sum('footAboveHip'), sum('frames')),
    meanRevealMs: round(mean(ok.map((r) => r.revealMs)), 0),
    p90RevealMs: round(percentile(ok.map((r) => r.revealMs), 0.9), 0),
  };
  for (const row of rows) delete row._counts;
  return args.summary ? { summary } : { description: 'Playback body metrics on the stratified routes; heuristic diagnostics, not ground-truth beta.', indices, summary, rows };
}

console.log(JSON.stringify(args.motion ? motionReport() : contactPlannerRows(), null, 2));

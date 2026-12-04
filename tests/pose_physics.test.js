const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const IK = require('../ik');
const PosePhysics = require('../pose_physics');
const Planner = require('../planner');

// Synthetic holds only; no Tension-derived data.
const GRAVITY = [0, -Math.cos(40 * Math.PI / 180), Math.sin(40 * Math.PI / 180)];
const edge = (x, y) => ({ pull: { x, y }, toleranceDeg: 60, gripType: 'edge', strength: 0.9, kind: 'hand', verified: true });
const add = (p, v, t) => [p[0] + v[0] * t, p[1] + v[1] * t, p[2] + v[2] * t];

// A body hanging from its right hand with every segment on one line through
// the hand along `direction` (plumb when direction = gravity).
function hangingFigure({ direction = GRAVITY, elbowOffset = [0, 0, 0], shift = [0, 0, 0] } = {}) {
  const hand = [5, 100, 1];
  const body = add(hand, shift, 1);
  const at = (t) => add(body, direction, t);
  const named = {
    rightHand: hand, rightWrist: at(1.5), rightElbow: add(at(17.5), elbowOffset, 1), rightShoulder: at(34),
    neck: at(34), head: at(30), pelvis: at(53), leftHip: at(53), rightHip: at(53), leftKnee: at(72), rightKnee: at(72),
    leftFoot: at(90), rightFoot: at(90),
  };
  const points = {}, depth = {};
  for (const [key, [x, y, z]] of Object.entries(named)) { points[key] = { x, y }; depth[key] = z; }
  points.rightHand.profile = edge(0, -1);
  return { points, depth, bendVectors: { rightHand: [1, 0, 0] }, freeLimbs: ['leftFoot', 'rightFoot'] };
}

test('a straight arm hanging plumb loads the hold along the arm with no elbow or shoulder torque', () => {
  const straight = IK.contactEffort(hangingFigure());
  assert.ok(straight.forceResidual < 1e-3 && straight.torqueResidual < 0.05, `residual ${straight.forceResidual}`);
  const [hand] = straight.contacts;
  assert.equal(hand.limb, 'rightHand');
  assert.ok(Math.abs(hand.magnitude - 1) < 0.01, 'one hand carries body weight');
  assert.ok(straight.jointLoads.rightElbow < 0.01, `elbow ${straight.jointLoads.rightElbow}`);
  assert.ok(straight.jointLoads.rightShoulder < 0.01, `shoulder ${straight.jointLoads.rightShoulder}`);
  const bent = IK.contactEffort(hangingFigure({ elbowOffset: [6, 0, 0] }));
  assert.ok(bent.jointLoads.rightElbow > 0.5, `a bent arm works at the elbow: ${bent.jointLoads.rightElbow}`);
});

test('hand forces stay inside the hold pull cone, so an impossible hang is reported unbalanced', () => {
  // The body hangs 20 inches to the side of a hold that can only be pulled down (±60°).
  const result = IK.contactEffort(hangingFigure({ shift: [20, 0, 0] }));
  const [hand] = result.contacts;
  const pull = { x: -hand.force.x, y: -hand.force.y };
  const angle = Math.acos(-pull.y / Math.hypot(pull.x, pull.y)) * 180 / Math.PI;
  assert.ok(angle <= 60.5, `pull ${angle.toFixed(1)}° from straight down`);
  assert.ok(result.torqueResidual > 1, `torque residual ${result.torqueResidual}`);
});

function solve(contacts, holds, options = {}) {
  const iterator = PosePhysics.solveKeyframe(contacts, holds, {
    seeds: [[0, 50, 14, -0.3, 0, 0, 0, 0, 0, 0, 0, 0, 0.44, 0.44], [0, 50, 22, -0.7, 0, 0, 0, 0, 0, 0, 0, 0, 0.44, 0.44]], budget: 400, ...options });
  let step;
  while (!(step = iterator.next()).done) { /* run */ }
  return step.value;
}
const worldHeight = (p) => p.y * Math.cos(40 * Math.PI / 180) - p.z * Math.sin(40 * Math.PI / 180);

test('with the feet off the wall the body hangs plumb under the hands and its centre of mass drops', () => {
  const jug = { ...edge(0, -1), gripType: 'jug' };
  const holds = new Map([['lh', { x: -10, y: 90, z: 1, profile: jug }], ['rh', { x: 10, y: 90, z: 1, profile: jug }],
    ['lf', { x: -10, y: 30, z: 1 }], ['rf', { x: 10, y: 30, z: 1 }]]);
  const feetOn = { leftHand: 'lh', rightHand: 'rh', leftFoot: 'lf', rightFoot: 'rf' };
  const feetOff = { ...feetOn, leftFoot: null, rightFoot: null };
  const on = solve(feetOn, holds), off = solve(feetOff, holds);
  assert.ok(on.report.balanced && off.report.balanced);
  const center = (k, c) => IK.contactEffort(PosePhysics.poseFor(k.v, c, holds)).center;
  const a = center(on, feetOn), b = center(off, feetOff);
  assert.ok(worldHeight(a) - worldHeight(b) > 2, `CoM drop ${worldHeight(a) - worldHeight(b)}`);
  const v = [b.x, b.y - 90, b.z - 1], n = Math.hypot(...v);
  const angle = Math.acos((v[0] * GRAVITY[0] + v[1] * GRAVITY[1] + v[2] * GRAVITY[2]) / n) * 180 / Math.PI;
  assert.ok(angle < 8, `hang direction ${angle.toFixed(1)}° from gravity`);
  assert.deepEqual(off.report.contacts.map((c) => c.limb), ['leftHand', 'rightHand']);
});

test('an overhead edge is held pronated and an undercling supinated', () => {
  const contacts = { leftHand: 'lh', rightHand: 'rh', leftFoot: 'lf', rightFoot: 'rf' };
  const feet = [['lf', { x: -10, y: 35, z: 1 }], ['rf', { x: 10, y: 35, z: 1 }]];
  const rolls = (holds) => {
    const k = solve(contacts, holds);
    const angles = PosePhysics.poseFor(k.v, contacts, holds).diagnostics.jointAnglesDeg;
    return { left: angles.leftForearmRoll, right: angles.rightForearmRoll, feasible: k.report.feasible };
  };
  const overhead = rolls(new Map([['lh', { x: -12, y: 95, z: 1, profile: edge(0, -1) }], ['rh', { x: 12, y: 95, z: 1, profile: edge(0, -1) }], ...feet]));
  assert.ok(overhead.feasible && overhead.left < -20 && overhead.right < -20, JSON.stringify(overhead));
  const under = rolls(new Map([['lh', { x: -12, y: 95, z: 1, profile: edge(0, -1) }], ['rh', { x: 12, y: 62, z: 1, profile: edge(0, 1) }], ...feet]));
  assert.ok(under.feasible && under.right > 30, JSON.stringify(under));
});

function routeFixture() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const placements = new Map(data.placements.map((p) => [String(p.id), { ...p, z: 1 }]));
  const problem = { holds: data.generated[0].holds.map(([id, role]) => ({ id, role })) };
  return { placements, problem };
}

test('a bundled climb solves deterministically with every keyframe inside the hard joint limits', () => {
  const { placements, problem } = routeFixture();
  const plan = Planner.plan(problem, placements, { maxExpanded: 500, beamWidth: 30, maxDepth: 24 });
  assert.ok(plan.ok, plan.reason);
  const a = PosePhysics.solvePlanSync(plan, placements), b = PosePhysics.solvePlanSync(plan, placements);
  assert.deepEqual(a, b, 'same plan, same keyframes');
  assert.equal(a.moves.length, plan.steps.length);
  const frames = [a.initial, ...a.moves.flatMap((m) => [m.release, m.catch, m.settled])];
  for (const frame of frames) assert.ok(frame.report.maxAngleViolationDeg <= 0.5, `hard limit exceeded by ${frame.report.maxAngleViolationDeg}°`);
  assert.ok(frames.filter((f) => f.report.balanced).length >= 0.6 * frames.length, 'most keyframes hold statically');
});

test('ranking alternatives never prefers a beta that scores worse than the planner\'s first choice', () => {
  const { placements, problem } = routeFixture();
  const plan = Planner.plan(problem, placements, { maxExpanded: 500, beamWidth: 30, maxDepth: 24, numAlternatives: 3, alternativeDepthSlack: 1 });
  const iterator = PosePhysics.solveBest(plan.alternatives, placements, { maxAlternatives: 3, rankBudget: 40, budget: { settled: 60, release: 30, catch: 30 } });
  let step;
  while (!(step = iterator.next()).done) { /* run */ }
  const { ranked, winner, keyframes } = step.value;
  assert.equal(ranked[0].index, winner);
  assert.ok(ranked[0].score <= ranked.find((r) => r.index === 0).score);
  assert.equal(keyframes.moves.length, plan.alternatives[winner].steps.length);
});

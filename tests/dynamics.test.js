const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const IK = require('../ik');
const Dynamics = require('../dynamics');
const Planner = require('../planner');
const PosePhysics = require('../pose_physics');
const Animation = require('../animation');
const Generator = require('../route_generator');

// Synthetic holds only; no Tension-derived data.
const unit = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };
const norm = (v) => Math.hypot(...v);
const GRAVITY = Dynamics.gravityVector(40);
// Force on the climber: up the board, toward the wall and ±40° sideways for
// a hand; out from the wall and up for a foot.
const handRays = [[0, 1, 0], [0, 1, -1], [0.64, 0.77, 0], [-0.64, 0.77, 0], [0.64, 0.77, -0.8], [-0.64, 0.77, -0.8]].map(unit);
const footRays = [[0, 0, 1], [0, 0.6, 1], [0.5, 0.5, 1], [-0.5, 0.5, 1], [0, -0.3, 1]].map(unit);
const hand = (limb, origin, cap = 1.2) => ({ limb, origin, rays: handRays, weight: 1, cap });
const foot = (limb, origin) => ({ limb, origin, rays: footRays, weight: 0.05, cap: Infinity });
const launch = [hand('leftHand', [-8, 70, 1]), hand('rightHand', [8, 72, 1]), foot('leftFoot', [-10, 20, 1]), foot('rightFoot', [10, 22, 1])];
const target = hand('rightHand', [6, 115, 1]);
const cutFeet = (catchHand = target) => ({ overhangDeg: 40, start: [0, 50, 14], end: [2, 75, 18], catchGuess: [3, 80, 10], movingLimb: 'rightHand',
  phases: { drive: launch, flight: [launch[0]], catch: [launch[0], catchHand] } });

const bigGap = () => {
  const specs = [['ls', 5, -6, 36], ['rs', 5, 6, 36], ['lf', 8, -10, 6], ['rf', 8, 10, 6], ['middle', 6, 0, 104], ['finish', 7, -2, 124]];
  return { placements: new Map(specs.map(([id, , x, y]) => [id, { id, x, y, z: 1 }])), route: { holds: specs.map(([id, role]) => ({ id, role })) } };
};

test('body segment masses sum to body weight', () => {
  const total = Object.values(IK.BODY_SEGMENTS).reduce((sum, segment) => sum + (segment.limb ? 2 : 1) * segment.mass, 0);
  assert.ok(Math.abs(total - 1) < 1e-9, `total ${total}`);
});

test('contact loads follow the body\'s acceleration: none in free fall, static loads at rest', () => {
  const { placements, route } = bigGap();
  const plan = Planner.plan(route, placements, {});
  assert.ok(plan.ok, plan.reason);
  const keyframes = PosePhysics.solvePlanSync({ ...plan, steps: [] }, placements, { budget: { settled: 60 } });
  const pose = PosePhysics.poseFor(keyframes.initial.v, plan.initialContacts, placements);
  const still = IK.contactEffort(pose), resting = IK.contactEffort(pose, { acceleration: [0, 0, 0] });
  assert.deepEqual(resting.contacts.map((c) => c.magnitude), still.contacts.map((c) => c.magnitude));
  const falling = IK.contactEffort(pose, { acceleration: GRAVITY });
  assert.ok(falling.contacts.every((c) => c.magnitude < 1e-6), 'free fall needs no contact force');
  assert.ok(falling.forceResidual < 1e-6);
});

test('the screen separates a static reach, a throw and an impossible gap', () => {
  const contacts = launch.map((c) => ({ limb: c.limb, point: c.origin, cap: c.cap }));
  const screen = (point) => Dynamics.screen({ overhangDeg: 40, launch: { com: [0, 50, 14], contacts },
    kept: [{ limb: 'leftHand', point: [-8, 70, 1], cap: 1.2 }], target: { limb: 'rightHand', point, cap: 1.2 } });
  const reach = screen([6, 90, 1]);
  assert.ok(reach.ok && reach.flightDistance < 1, 'a hold the launch stance reaches needs no throw');
  const thrown = screen([6, 112, 1]);
  assert.ok(thrown.ok, thrown.reason);
  assert.ok(thrown.flightDistance > 2 && thrown.takeoffSpeed > 20, 'a hold beyond the stance needs a throw');
  assert.ok(thrown.takeoffVelocity[2] < 0, 'on the overhang the throw carries the body toward the wall');
  assert.equal(screen([6, 190, 1]).reason, 'catch out of reach');
});

test('an optimised throw stays physical: ballistic without contacts, at rest at the end, inside contact caps', () => {
  const move = Dynamics.optimizeMove({ ...cutFeet(), phases: { ...cutFeet().phases, flight: [] } });
  assert.ok(move.ok, move.reasons.join('; '));
  assert.ok(move.airborne);
  for (const interval of move.intervals.filter((iv) => iv.phase === 'flight')) {
    assert.deepEqual(interval.forces, {});
    assert.ok(norm(interval.acceleration.map((a, i) => a - GRAVITY[i])) < 1e-12, 'free flight is ballistic');
  }
  assert.ok(move.endError < 2 && move.endSpeed < 20);
  assert.ok(move.maxCapacityShare <= 1.1);
  assert.ok(move.takeoff.speed > 20, 'the body leaves with speed');
  const end = Dynamics.sample(move, move.knots.at(-1).t);
  assert.ok(norm(end.com.map((x, i) => x - move.knots.at(-1).com[i])) < 1e-9);
});

test('a catch beyond the new hold\'s strength is reported, not hidden', () => {
  const move = Dynamics.optimizeMove(cutFeet(hand('rightHand', [6, 115, 1], 0.15)));
  assert.equal(move.ok, false);
  assert.ok(move.reasons.length);
});

test('dyno planning throws past the launch stance\'s reach and keeps the other hand on', () => {
  const { placements, route } = bigGap();
  const plan = Planner.plan(route, placements, { style: 'dyno' });
  assert.ok(plan.ok, plan.reason);
  const throwIndex = plan.steps.findIndex((step) => step.dynamic);
  assert.ok(throwIndex >= 0, 'the dyno style plans a dynamic move');
  const step = plan.steps[throwIndex];
  assert.ok(step.limb.endsWith('Hand') && step.dynamic.released.includes(step.limb));
  const other = step.limb === 'leftHand' ? 'rightHand' : 'leftHand';
  assert.ok(step.dynamic.kept.includes(other));
  assert.ok(step.dynamic.screen.flightDistance >= 2, 'the catch lies beyond what the launch stance reaches');
  for (const limb of step.dynamic.released.filter((l) => l !== step.limb)) assert.equal(step.contacts[limb], null);
  // An arm cannot pull the body up statically: hanging from `middle`, the
  // finish 20 in above it needs a foot back on or another throw.
  for (const [index, later] of plan.steps.entries()) {
    const before = plan.steps[index - 1]?.contacts ?? plan.initialContacts;
    if (before.leftFoot == null && before.rightFoot == null && later.role === 7 && later.movementType !== 'hand match') assert.ok(later.dynamic, later.movementType);
  }
  assert.ok(!Planner.plan(route, placements, {}).steps.some((s) => s.dynamic), 'other styles stay static');
});

test('a dyno solves to load, takeoff, catch and settled keyframes and plays its throw in real time', () => {
  const { placements, route } = bigGap();
  const plan = Planner.plan(route, placements, { style: 'dyno' });
  const keyframes = PosePhysics.solvePlanSync(plan, placements, { budget: { settled: 120, release: 60, catch: 60 } });
  const index = plan.steps.findIndex((step) => step.dynamic);
  const move = keyframes.moves[index];
  assert.ok(move.takeoff && move.dynamic, 'a dynamic move has a takeoff keyframe and a trajectory');
  const { trajectory, times } = move.dynamic;
  assert.ok(times.load <= times.takeoff && times.takeoff < times.catch && times.catch < times.end);
  // Keyframes are solved under the trajectory's acceleration near its CoM.
  const at = (frame, t) => norm(['x', 'y', 'z'].map((k, i) => frame.report.centerOfMass[k] - Dynamics.sample(trajectory, t).com[i]));
  assert.ok(at(move.takeoff, times.takeoff) < 6, `takeoff CoM off by ${at(move.takeoff, times.takeoff)}`);
  assert.ok(trajectory.endError < 2);
  assert.equal(keyframes.totals.dynos.length, 1);

  const timeline = Animation.create(plan, placements, { keyframes });
  const segment = timeline.segments[index];
  assert.ok(Math.abs(segment.duration - 1000 * segment.thrown.length) < 1e-6, 'the throw plays in real time');
  const released = move.dynamic.released.filter((limb) => limb !== plan.steps[index].limb);
  const flightTime = segment.start + segment.duration * (segment.release + segment.catch) / 2;
  const frame = timeline.sample(flightTime);
  assert.equal(frame.phase, 'flight');
  assert.ok(frame.pose.dynamicLoads, 'the throw shows its trajectory loads');
  for (const limb of released) assert.ok(frame.pose.freeLimbs?.includes(limb), `${limb} leaves its hold at takeoff`);
});

test('dyno generation counts only throws that pass verification', async () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const request = { grade: 'V5', name: 'Launch', style: 'dyno' };
  const { holds } = Generator.create(data, { salt: 'dyno-fixture' }).generate(request);
  const middle = holds.find(([, role]) => role === 6)[0], finish = holds.find(([, role]) => role === 7)[0];
  // A stand-in beta whose first move is a screened throw.
  const plan = () => ({ ok: true, initialContacts: {}, steps: [
    { limb: 'rightHand', id: middle, role: 6, movementDistance: 54, contacts: {}, dynamic: { screen: { demand: 0.7 } } },
    { limb: 'leftHand', id: finish, role: 7, movementDistance: 20, contacts: {} }] });
  const run = (ok) => Generator.create(data, { salt: 'dyno-verify' }).generatePlayable(request, plan,
    { maxChecks: 1, modelCandidates: [{ model: 'template', holds }], requireModel: true, verifyPlan: async () => [{ index: 0, ok }] });
  assert.equal((await run(true)).styleMatched, true);
  assert.equal((await run(false)).styleMatched, false);
});

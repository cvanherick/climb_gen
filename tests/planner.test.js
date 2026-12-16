const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const IK = require('../ik');
const Planner = require('../planner');
const RouteGenerator = require('../route_generator');

function loadData() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  return { data, placements: new Map(data.placements.map((p) => [String(p.id), p])) };
}

test('IK preserves reachable contact anchors and segment lengths', () => {
  const placements = new Map([
    ['lh', { id: 'lh', x: -15, y: 28 }], ['rh', { id: 'rh', x: 15, y: 28 }],
    ['lf', { id: 'lf', x: -10, y: 0 }], ['rf', { id: 'rf', x: 10, y: 0 }],
  ]);
  const pose = IK.solve({ leftHand: 'lh', rightHand: 'rh', leftFoot: 'lf', rightFoot: 'rf' }, placements);
  assert.ok(pose.diagnostics.maxReachViolation < 0.01);
  assert.ok(pose.diagnostics.maxSegmentResidual < 0.01);
  for (const limb of Object.keys(IK.LIMBS)) {
    const target = placements.get(limb === 'leftHand' ? 'lh' : limb === 'rightHand' ? 'rh' : limb === 'leftFoot' ? 'lf' : 'rf');
    assert.ok(Math.hypot(pose.points[limb].x - target.x, pose.points[limb].y - target.y) < 1e-9);
  }
});

test('Hand match style requires a mid-route match and excludes narrow holds', () => {
  const specs = [['start', 5, 0, 32], ['lf', 8, -10, 8], ['rf', 8, 10, 8],
    ['middle', 6, -8, 48], ['finish', 7, 3, 64]];
  const placements = new Map(specs.map(([id, , x, y]) => [id, { id, x, y }]));
  const route = { holds: specs.map(([id, role]) => ({ id, role })) };
  const options = { style: 'match', numAlternatives: 3, alternativeDepthSlack: 1 };
  const plan = Planner.plan(route, placements, options);
  assert.ok(plan.ok, plan.reason);
  for (const alternate of plan.alternatives) {
    const match = alternate.steps.find(step => step.role === 6 && step.movementType === 'hand match');
    assert.equal(match?.contacts.leftHand, 'middle');
    assert.equal(match.contacts.rightHand, 'middle');
  }
  placements.get('middle').gripPatch = { canMatch: false };
  assert.match(Planner.plan(route, placements, options).reason, /enough space/);
});

test('planner is deterministic on a bundled TB2 community route', () => {
  const { data, placements } = loadData();
  const candidate = data.generated[0];
  const problem = { holds: candidate.holds.map(([id, role]) => ({ id, role })) };
  const options = { maxExpanded: 500, beamWidth: 30, maxDepth: 24 };
  const a = Planner.plan(problem, placements, options);
  const b = Planner.plan(problem, placements, options);
  assert.equal(a.ok, true, a.reason);
  assert.deepEqual(a.steps.map((s) => [s.limb, s.id]), b.steps.map((s) => [s.limb, s.id]));
  assert.ok(a.initialContacts.leftHand && a.initialContacts.rightHand && a.initialContacts.leftFoot && a.initialContacts.rightFoot);
  assert.ok(a.steps.every((step) => step.pose?.points && (step.id == null
    ? step.movementType === 'flag' && step.contacts[step.limb] == null
    : step.contacts?.[step.limb] === String(step.id))));
  assert.ok(a.expanded <= options.maxExpanded);
  assert.ok(a.steps.some((s) => s.limb.endsWith('Foot')));
  const finish = String(problem.holds.find(h => h.role === 7).id);
  assert.equal(a.finalContacts.leftHand, finish);
  assert.equal(a.finalContacts.rightHand, finish);
});

test('a nearby high step is saved for later when there is room to start lower', () => {
  const specs = [['start',5,0,40],['lf',8,-10,8],['rf',8,34,8],['high',8,10,33],
    ['middle',6,-8,55],['finish',7,0,78]];
  const placements=new Map(specs.map(([id,,x,y])=>[id,{id,x,y}]));
  const plan=Planner.plan({holds:specs.map(([id,role])=>({id,role}))},placements);
  assert.ok(plan.ok,plan.reason);
  assert.equal(plan.initialContacts.leftFoot,'lf');
  assert.equal(plan.initialContacts.rightFoot,'rf');
});

test('beta starts on marked toes, covers each hand move, and controls both finish holds', () => {
  const specs = [
    ['start', 5, 0, 32], ['lf', 8, -10, 8], ['rf', 8, 10, 8],
    ['middle', 6, -8, 48], ['finishL', 7, -14, 60], ['finishR', 7, 14, 60],
  ];
  const placements = new Map(specs.map(([id, , x, y]) => [id, { id, x, y }]));
  const route = { holds: specs.map(([id, role]) => ({ id, role })) };
  const plan = Planner.plan(route, placements);
  assert.ok(plan.ok, plan.reason);
  assert.equal(plan.initialContacts.leftFoot, 'lf');
  assert.equal(plan.initialContacts.rightFoot, 'rf');
  const middle = plan.steps.findIndex(s => s.id === 'middle' && s.limb.endsWith('Hand'));
  const firstFinish = plan.steps.findIndex(s => s.role === 7);
  assert.ok(middle >= 0 && middle < firstFinish);
  assert.deepEqual(new Set([plan.finalContacts.leftHand, plan.finalContacts.rightHand]), new Set(['finishL', 'finishR']));
  let contacts = plan.initialContacts;
  for (const step of plan.steps) {
    assert.equal(Object.keys(contacts).filter(l => contacts[l] !== step.contacts[l]).length, 1);
    assert.ok(Number.isFinite(step.releaseSupportDistance));
    contacts = step.contacts;
  }
});

test('planner reports impossible route instead of substituting candidate plan', () => {
  const placements = new Map([
    ['s', { id: 's', x: 0, y: 24 }], ['h', { id: 'h', x: 0, y: 40 }], ['f', { id: 'f', x: 60, y: 140 }],
    ['foot', { id: 'foot', x: 2, y: 4 }],
  ]);
  const result = Planner.plan({ holds: [{ id: 's', role: 5 }, { id: 'foot', role: 8 }, { id: 'h', role: 6 }, { id: 'f', role: 7 }], plan: [{ id: 'f', limb: 'R hand', role: 7 }] }, placements, { maxExpanded: 80, beamWidth: 12 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /No contact sequence/);
  assert.equal(result.steps, undefined);
});

test('a foothold that requires placing the feet at head height cannot start beta',()=>{
  const placements=new Map([
    ['s',{x:-1,y:25}],['m',{x:10,y:53}],['f',{x:8,y:85}],['high',{x:2,y:110}],
  ]);
  const plan=Planner.plan({holds:[
    {id:'s',role:5},{id:'m',role:6},{id:'f',role:7},{id:'high',role:8},
  ]},placements);
  assert.equal(plan.ok,false);
  assert.match(plan.reason,/starting stance/);
});

test('on-demand generator produces fresh quality-checked variants beyond the bundled pool', () => {
  const { data, placements } = loadData();
  const generator = RouteGenerator.create(data, { salt: 'route-generator-regression' });
  const signatures = new Set();
  for (let sequence = 0; sequence < 100; sequence++) {
    const route = generator.generate({ grade: 'V5', name: 'Long Run', sequence });
    assert.equal(route.source.grade, 'V5');
    assert.ok(route.changed > 0);
    assert.ok(RouteGenerator.assess(route.holds, placements).ok);
    for (const [id, role] of route.holds) if (role === 5) assert.ok(placements.get(String(id)).y <= 44, 'start must be in the lower third of the board');
    assert.ok(!signatures.has(route.signature), `Repeated variant at ${sequence}`);
    signatures.add(route.signature);
  }
  assert.equal(generator.countGenerated(), 100);
});

test('a named climb is the same in every session for the same grade and style', async () => {
  const { data, placements } = loadData();
  const plan = (candidate) => Planner.planAsync({ holds: candidate.holds.map(([id, role]) => ({ id, role })) }, placements, { maxExpanded: 500, beamWidth: 24, maxDepth: 24 });
  const make = async (generator, request) => (await generator.generatePlayable({ named: true, ...request }, plan, { maxChecks: 8 })).signature;
  const first = RouteGenerator.create(data, { salt: 'session-a' });
  const second = RouteGenerator.create(data, { salt: 'session-b' });
  // History in the second session must not change the result.
  for (let sequence = 0; sequence < 3; sequence++) second.generate({ grade: 'V4', name: 'Other', sequence });
  for (const style of ['any', 'dynamic']) {
    const original = await make(first, { grade: 'V4', name: 'Moonrise', style, sequence: 0 });
    assert.equal(await make(second, { grade: 'V4', name: '  moonrise ', style, sequence: 7 }), original, style);
    assert.equal(await make(first, { grade: 'V4', name: 'Moonrise', style, sequence: 3 }), original, `${style} repeat`);
    assert.notEqual(await make(first, { grade: 'V4', name: 'Sunset', style }), original, `${style} other name`);
  }
});

test('one generated variant per selectable grade has low starts and a beta plan', async () => {
  const { data, placements } = loadData();
  const generator = RouteGenerator.create(data, { salt: 'grade-feasibility-regression' });
  for (let grade = 0; grade <= 11; grade++) {
    const route = await generator.generatePlayable(
      { grade: `V${grade}`, name: 'Grade check', sequence: grade },
      (candidate) => Planner.planAsync({ holds: candidate.holds.map(([id, role]) => ({ id, role })) }, placements, { maxExpanded: 500, beamWidth: 24, maxDepth: 24 }),
      { maxChecks: 8 },
    );
    assert.ok(route.holds.filter(([, role]) => role === 5).every(([id]) => placements.get(String(id)).y <= 44));
    assert.equal(route.betaPlan.ok, true, `V${grade}`);
    assert.ok(route.checksPerformed >= 1 && route.checksPerformed <= 8);
  }
});

test('opt-in beta can skip an unreachable intermediary while preserving a required crux', () => {
  const specs = [
    ['s', 5, 0, 30], ['lf', 8, -10, 7], ['rf', 8, 10, 7],
    ['crux', 6, -8, 44], ['decoy', 6, 67, 132], ['f', 7, 3, 61],
  ];
  const placements = new Map(specs.map(([id, , x, y]) => [id, { id, x, y }]));
  const route = { holds: specs.map(([id, role]) => ({ id, role })) };
  const options = { beamWidth: 14, maxExpanded: 160 };
  assert.equal(Planner.plan(route, placements, options).ok, false);
  const optional = Planner.plan(route, placements, { ...options, allowSkipping: true, requiredHandIds: ['crux'] });
  assert.ok(optional.ok, optional.reason);
  assert.deepEqual(optional.skippedHandholds, ['decoy']);
  assert.deepEqual([optional.finalContacts.leftHand, optional.finalContacts.rightHand], ['f', 'f']);
});


test('asynchronous planning yields progress and respects cancellation between slices', async () => {
  const { data, placements } = loadData();
  const controller = new AbortController();
  const problem = { holds: data.generated[0].holds.map(([id,role]) => ({id,role})) };
  let progress = 0;
  const stopped = await Planner.planAsync(problem,placements,{
    signal:controller.signal,
    onProgress(expanded) { progress=expanded; controller.abort(); },
  });
  assert.ok(progress > 0);
  assert.equal(stopped.ok,false);
  assert.match(stopped.reason,/cancelled/);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Generator = require('../route_generator');

test('next-move model matches the offline network and uses the requested style and grade', () => {
  const predict=Generator.movePredictor(globalThis.CLIMBGEN_MOVE_PRIOR);
  const path=[{x:0,y:24},{x:-8,y:40},{x:8,y:52}];
  const distribution=(style,grade='V5')=>predict(path,2,5,16,grade,style);
  const steady=distribution('static'),launch=distribution('dynamic');
  const long={x:16,y:84};
  // Log probabilities calculated separately with NumPy on the exported weights.
  assert.ok(Math.abs(steady(long)+5.863984566)<1e-6);
  assert.ok(Math.abs(launch(long)+4.104436448)<1e-6);
  assert.ok(steady(long)<launch(long));
  assert.notEqual(steady(long),distribution('static','V9')(long));
  let mass=0;
  for(let dx=-5;dx<=5;dx++)for(let dy=-1;dy<=6;dy++){
    mass+=Math.exp(steady({x:8+dx*8,y:52+dy*8}));
  }
  assert.ok(Math.abs(mass-1)<1e-8);
  assert.equal(Generator.movePredictor(null),null);
  assert.equal(Generator.movePredictor({version:1,layers:[]}),null);
});

test('the movement model uses board-relative displacements independent of horizontal offset',()=>{
  const predict=Generator.movePredictor(globalThis.CLIMBGEN_MOVE_PRIOR);
  const at=x=>predict([{x,y:28},{x:x+8,y:44}],1,4,0,'V4','cross')({x:x+24,y:52});
  assert.equal(at(-30),at(30));
});

test('movement phrases distinguish a turn, a traverse and a reach with a recovery', () => {
  const line = coordinates => coordinates.map(([x, y]) => ({ x, y }));
  const turn = line([[0, 8], [16, 18], [0, 30], [2, 42]]);
  const traverse = line([[0, 8], [16, 16], [32, 28], [32, 36]]);
  const reach = line([[0, 8], [0, 16], [0, 48], [0, 56]]);
  const compression = line([[0, 8], [26, 16], [18, 16], [18, 36]]);
  const ladder = line([[0, 8], [0, 24], [0, 40], [0, 56]]);
  for (const [phrase, points] of [['change of direction', turn], ['rising traverse', traverse], ['setup and reach', reach]]) {
    assert.equal(Generator.movementFit(points, phrase), 1);
    assert.equal(Generator.movementFit(points.map(p => ({ x: -p.x, y: p.y })), phrase), 1);
    assert.equal(Generator.movementFit(ladder, phrase), 0);
  }
  assert.equal(Generator.movementFit(compression, 'compression'), 1);
  assert.equal(Generator.movementFit(reach, 'foot-led reach'), 1);
});

test('mirrored hand paths and changes only to feet share a novelty signature', () => {
  const mirror = new Map([['1', 6], ['6', 1], ['2', 5], ['5', 2], ['3', 4], ['4', 3]]);
  const original = [[1, 5], [2, 6], [3, 7], [7, 8]];
  const reflected = [[6, 5], [5, 6], [4, 7], [8, 8]];
  const signature = Generator.handSignature(original, mirror);
  assert.equal(Generator.handSignature(reflected, mirror), signature);
  assert.notEqual(Generator.handSignature([[6, 5], [4, 6], [5, 7], [8, 8]], mirror), signature);
});

test('routesetting styles distinguish repeated power moves from a single long reach and a sustained line', () => {
  const beta = lengths => ({ steps: lengths.map((movementDistance, index) => ({
    limb: index % 2 ? 'leftHand' : 'rightHand', id: String(index), role: 6, movementDistance,
  })) });
  const easyToOneCrux = beta([15, 64, 19, 16, 19, 18]);
  const powerful = beta([38, 52, 42, 29]);
  const even = beta([26, 30, 28, 31, 29, 28]);
  const fit = (plan, style) => Generator.betaFit([], new Map(), plan, Generator.styles[style].intent);
  assert.ok(fit(powerful, 'power') > fit(easyToOneCrux, 'power'));
  assert.ok(fit(even, 'sustained') > fit(easyToOneCrux, 'sustained'));
  assert.ok(fit(even, 'sustained') > fit(powerful, 'sustained'));
  powerful.steps[0].movementType = 'cross-through';
  assert.ok(fit(powerful, 'cross') > 0);
  assert.equal(fit(even, 'cross'), 0);
});

test('compression rewards opposing pull directions and footwork requires a preceding foot placement', () => {
  const placements = new Map([
    ['wide', { x: -21, y: 43 }],
    ['right', { x: 16, y: 45, profile: { verified: true, pull: { x: -.8 } } }],
    ['left', { x: 1, y: 42, profile: { verified: true, pull: { x: .8 } } }],
    ['low', { x: 4, y: 8 }], ['high', { x: 5, y: 27 }],
  ]);
  const initialContacts = { leftHand: 'wide', rightHand: 'right', leftFoot: 'low' };
  const foot = { id: 'high', limb: 'leftFoot', role: 8, pose: {}, contacts: { ...initialContacts, leftFoot: 'high' } };
  const reach = { id: 'left', limb: 'leftHand', role: 6, pose: {}, movementDistance: 30,
    contacts: { ...foot.contacts, leftHand: 'left' } };
  const plan = { initialContacts, steps: [foot, reach] };
  const calculate = (plan, style) => Generator.betaFit([], placements, plan, Generator.styles[style].intent);
  const withOpposition = calculate(plan, 'compression');
  placements.get('left').profile.pull.x = -.8;
  assert.ok(withOpposition > calculate(plan, 'compression'));
  assert.ok(calculate(plan, 'footwork') > .7);
  assert.equal(calculate({ initialContacts, steps: [reach] }, 'footwork'), 0);
});

test('generated problems are new and keep a single setting intent and grade through planner retries', async () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const generator = Generator.create(data, { salt: 'routesetter-fixture' });
  const library = new Set([...data.routes, ...data.generated].map(route => Generator.signature(route.holds)));
  const requests = [];
  const route = await generator.generatePlayable({ grade: 'any', name: 'Pivot', style: 'dynamic' }, (candidate, attempt) => {
    requests.push(candidate.source);
    assert.ok(!library.has(candidate.signature));
    assert.ok(candidate.holds.length>=5 && candidate.holds.length<=7);
    assert.ok(candidate.holds.filter(([, role]) => role === 6).length <= 3);
    assert.ok(candidate.holds.filter(([, role]) => role === 8).length <= 2);
    return { ok: attempt > 0, steps: [] };
  }, { maxChecks: 3, styleCandidates: 2 });
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map(r => r.grade)).size, 1);
  assert.equal(new Set(requests.map(r => r.movementIntent)).size, 1);
  assert.equal(route.movementFit, 0);
});

test('a composed problem has its own setup and avoids one-hand edits of reference lines', () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const generator = Generator.create(data, { salt: 'compose-new-crux' });
  const route = generator.generate({ grade: 'V5', style: 'static', movementIntent: 'compression' });
  assert.equal(route.source.templateKind, 'composed');
  assert.equal(route.source.templateId, undefined);
  assert.equal(route.source.cruxHolds.length, 2);
  assert.ok(route.source.cruxHolds.every(id => route.holds.some(([hold, role]) => hold === id && role === 6)));

  const coordinates = new Map(data.placements.map(p => [`${p.x},${p.y}`, p.id]));
  const mirror = new Map(data.placements.map(p => [p.id, coordinates.get(`${-p.x},${p.y}`) ?? p.id]));
  const handKeys = holds => new Set(holds.filter(([, role]) => role !== 8).map(([id, role]) => `${id}r${role}`));
  const composed = handKeys(route.holds);
  for (const reference of [...data.routes, ...data.generated, ...globalThis.CLIMBGEN_SETTING_DATA.templates]) {
    for (const holds of [reference.holds, reference.holds.map(([id, role]) => [mirror.get(id), role])]) {
      const existing = handKeys(holds);
      const added = [...composed].filter(key => !existing.has(key)).length;
      const removed = [...existing].filter(key => !composed.has(key)).length;
      assert.ok(Math.max(added, removed) >= 2, 'route repeats a reference after one handhold change');
    }
  }
});

test('a better spatial probe can select a different beta for the same climb', async () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const generator = Generator.create(context.window.CLIMBGEN_DATA, { salt: 'spatial-alternative' });
  const bent = { ok: true, steps: [], label: 'clearance risk' };
  const clear = { ok: true, steps: [], label: 'clearance preferred' };
  const route = await generator.generatePlayable({ grade: 'V4', name: 'Probe fixture' },
    () => ({ ...bent, alternatives: [bent, clear] }), {
      maxChecks: 1, assessMotion: plan => ({ cost: plan === clear ? .1 : 1 }),
    });
  assert.equal(route.betaPlan.label, clear.label);
  assert.equal(route.betaPlan.alternatives[0], clear);
  assert.equal(route.motionAssessment.cost, .1);
});

test('live candidates still pass novelty and beta checks and retain their model provenance', async () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const generator = Generator.create(data, { salt: 'live-model-consumer' });
  const request = { grade: 'V5', name: 'Switchback', style: 'static' };
  const sample = Generator.create(data, { salt: 'live-model-fixture' });
  const rnn = sample.generate(request);
  const diffusion = sample.generate({ ...request, sequence: 1 });
  const checked = [];
  const modelCandidates = [
    { model: 'rnn', holds: data.routes[0].holds },
    { model: 'rnn', holds: rnn.holds },
    { model: 'diffusion', holds: diffusion.holds },
  ];
  const result = await generator.generatePlayable(request, candidate => {
    checked.push(candidate.source.model);
    if (candidate.source.model === 'rnn') throw new Error('One candidate failed');
    return { ok: true, steps: [] };
  }, { modelCandidates, requireModel: true, maxChecks: 4 });
  assert.deepEqual(checked.sort(), ['diffusion', 'rnn']);
  assert.equal(result.source.model, 'diffusion');
  assert.equal(result.grade, 'V5');
  await assert.rejects(generator.generatePlayable(request, () => ({ ok: false }), {
    modelCandidates, requireModel: true, maxChecks: 4,
  }), /Could not find a beta-plannable variant/);
});

test('forerunning rewards a controlled setup and finish and accounts for unused feet', () => {
  const holds = [[13, 6], [14, 6], [15, 6], [16, 7], [17, 8], [18, 8]];
  const placements = new Map([['16', { difficulty: { handTier: 0 } }]]);
  const handSteps = (distances, finalRelease) => distances.map((movementDistance, i) => ({
    id: 13 + i, role: i < 3 ? 6 : 7, limb: 'rightHand', movementDistance,
    releaseSupportDistance: i < 3 ? 2 : finalRelease,
  }));
  const score = (steps, initialContacts, style = 'static') => Generator.forerun(holds, placements,
    { steps, initialContacts }, style, 'V4');
  const controlled = score(handSteps([16, 31, 24, 14], 2), { leftFoot: 17, rightFoot: 18 });
  const awkward = score(handSteps([16, 24, 17, 42], 18), { leftFoot: 17, rightFoot: 17 });
  assert.equal(controlled.cruxId, 14);
  assert.equal(awkward.cruxId, 16);
  assert.equal(controlled.footUse, 1);
  assert.equal(awkward.footUse, .5);
  assert.ok(controlled.arc > awkward.arc);
  assert.ok(controlled.finish > awkward.finish);
  assert.ok(controlled.score > awkward.score);
  assert.ok(score(handSteps([24, 24, 24, 24], 3), {}, 'sustained').arc
    > score(handSteps([16, 24, 17, 42], 18), {}, 'sustained').arc);
});

test('the static Transformer pool covers every grade and seed style at multiple lengths', () => {
  require('../data/tb2-transformer-pool');
  const pool = globalThis.CLIMBGEN_TRANSFORMER_POOL;
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const ids = new Set(data.placements.map(hold => hold.id));
  const lengths = new Set();
  assert.equal(pool.angle, 40);
  const seedStyles = new Set(Object.entries(Generator.styles).flatMap(([style, setting]) => setting.seedStyles ?? [style]));
  for (let grade = 0; grade <= 11; grade++) for (const style of seedStyles) {
    const candidates = pool.routes['V'+grade][style];
    assert.ok(candidates.length >= 10, 'sparse pool for V'+grade+' '+style);
    for (const holds of candidates) {
      assert.ok(holds.every(([id,role]) => ids.has(id) && [5,6,7,8].includes(role)));
      assert.equal(new Set(holds.map(([id])=>id)).size,holds.length);
      const count=holds.filter(([,role])=>role===6).length;
      lengths.add(count);
      if (style==='dynamic') assert.ok(count<=3 && holds.filter(([,role])=>role===8).length<=2);
    }
  }
  assert.ok([...lengths].some(length=>length<3));
  assert.ok([...lengths].some(length=>length>5));
});

test('named model routes ignore session history and normalize the climb name', async () => {
  require('../data/tb2-transformer-pool');
  require('../data/tb2-hold-spectrum');
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const options = {
    modelCandidates: globalThis.CLIMBGEN_TRANSFORMER_POOL.routes.V5.static
      .map(holds => ({ model: 'transformer', holds, ordered: true })),
    requireModel: true, maxChecks: 3,
  };
  const validate = () => ({ ok: true, steps: [] });
  const first = Generator.create(data, { salt: 'first-session' });
  const second = Generator.create(data, { salt: 'second-session' });
  const request = { grade: 'V5', style: 'static', name: ' One  Line ', named: true };
  const a = await first.generatePlayable(request, validate, options);
  await second.generatePlayable({ ...request, named: false, sequence: 5 }, validate, options);
  const b = await second.generatePlayable({ ...request, name: 'one line', sequence: 40 }, validate, options);
  const c = await first.generatePlayable({ ...request, sequence: 12 }, validate, options);
  assert.equal(b.signature, a.signature);
  assert.equal(c.signature, a.signature);
  assert.equal(a.source.model, 'transformer');
});

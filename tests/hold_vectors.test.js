const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Vectors = require('../hold_vectors');
const Profiles = require('../hold_profiles');

const ROOT = path.resolve(__dirname, '..');
// Synthetic vectors on real board coordinates. Tests never read the local,
// git-ignored force-vector file.
function load() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data/tb2-mirror-40.js'), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data/tb2-hold-profiles.js'), 'utf8'), context);
  const placements = context.window.CLIMBGEN_DATA.placements.map((p) => ({ ...p }));
  return { placements, map: new Map(placements.map((p) => [String(p.id), p])), profiles: context.CLIMBGEN_HOLD_PROFILES };
}
function syntheticDoc(placements) {
  const [a, b, c] = placements;
  return { _meta: { labels: { shapes_reviewed: 2, base_shapes: 3 } }, holds: {
    [a.id]: { x: a.x, y: a.y, pull_x: 0, pull_y: -1, pull_angle_2: 90, grip_type: 'pinch', tolerance_deg: 90, strength: 0.8, kind: 'hand', labelled: true },
    [b.id]: { x: b.x, y: b.y, pull_x: 0, pull_y: 2, grip_type: 'edge', tolerance_deg: 60, strength: 0.3, kind: 'hand', labelled: false },
    [c.id]: { x: c.x, y: c.y, pull_x: 0, pull_y: -1, grip_type: 'foot', tolerance_deg: 60, strength: null, kind: 'foot', labelled: true },
  } };
}

test('force vectors keep board-y pull directions, read the second direction and report counts', () => {
  const { placements, map } = load();
  const v = Vectors.normalize(syntheticDoc(placements), map, 'vectors-local');
  const [a, b, c] = placements.map((p) => v.byId[String(p.id)]);
  assert.deepEqual(a.pull, { x: 0, y: -1 }, 'pull_y -1 (straight down) stays -1: no image-y flip');
  assert.ok(Math.abs(a.pull2.x - 1) < 1e-12 && Math.abs(a.pull2.y) < 1e-12, 'pull_angle_2 = 90 is east');
  assert.deepEqual(b.pull, { x: 0, y: 1 }, 'pull is re-unitised');
  assert.equal(b.pull2, null);
  assert.equal(c.strength, null);
  assert.equal(c.kind, 'foot');
  assert.deepEqual(v.counts, { holds: 3, hand: 2, foot: 1, labelled: 2, secondDirection: 1 });
  assert.deepEqual(v.labels, { reviewed: 2, shapes: 3, updated: null });
});

test('force vectors reject unknown holds, moved coordinates and invalid values', () => {
  const { placements, map } = load();
  const doc = () => syntheticDoc(placements);
  const id = String(placements[0].id);
  assert.throws(() => Vectors.normalize({ holds: { 999999: { x: 0, y: 0, pull_x: 0, pull_y: -1, kind: 'hand' } } }, map), /unknown hold/);
  const moved = doc(); moved.holds[id].x += 1;
  assert.throws(() => Vectors.normalize(moved, map), /coordinates differ/);
  const badKind = doc(); badKind.holds[id].kind = 'knee';
  assert.throws(() => Vectors.normalize(badKind, map), /kind/);
  const badStrength = doc(); badStrength.holds[id].strength = 1.5;
  assert.throws(() => Vectors.normalize(badStrength, map), /strength/);
  const zero = doc(); zero.holds[id].pull_x = 0; zero.holds[id].pull_y = 0;
  assert.throws(() => Vectors.normalize(zero, map), /pull direction/);
  assert.throws(() => Vectors.normalize({ layout_id: 10, reviewed_annotations: {} }, map), /force-vector file/);
  assert.equal(Vectors.isVectorDocument({ layout_id: 10, reviewed_annotations: {} }), false);
});

test('precedence: screenshot estimate, then force vectors, then a reviewed annotation', () => {
  const { placements, profiles } = load();
  const [a, b] = placements;
  const v = Vectors.normalize(syntheticDoc(placements), placements, 'vectors-local');
  const annotations = Profiles.parseAnnotations({ layout_id: 10, reviewed_annotations: { [b.id]: { dx: 0, dy: 1, unknown: false, verified: true } } }, profiles);
  Profiles.apply(placements, profiles, annotations, v);
  assert.deepEqual(a.profile.pull, { x: 0, y: -1 });
  assert.equal(a.profile.gripType, 'pinch');
  assert.equal(a.profile.verified, true);
  assert.equal(a.profile.source, 'vectors-local');
  // The annotation replaces the direction (image-down dy=1 is board-down) but keeps grip data.
  assert.deepEqual(b.profile.pull, { x: 0, y: -1 });
  assert.equal(b.profile.pull2, null);
  assert.equal(b.profile.strength, 0.3);
  assert.equal(b.profile.source, 'annotation');
  // Holds without vectors keep the bundled screenshot estimate.
  const other = placements[10];
  assert.equal(other.profile.source, 'screenshot-estimate');
  assert.equal(other.profile.pull.x, profiles.holds[other.id].pull.x);
  assert.equal(other.profile.pull.y, profiles.holds[other.id].pull.y);
  Profiles.apply(placements, profiles);
  assert.equal(a.profile.source, 'screenshot-estimate');
  assert.equal(a.profile.gripType, undefined);
});

test('saved force vectors round-trip and stay small for a full board', () => {
  const { placements, map } = load();
  const holds = Object.fromEntries(placements.map((p, i) => [p.id, { x: p.x, y: p.y, pull_x: Math.sin(i), pull_y: -Math.cos(i), pull_angle_2: i % 7 ? null : 90,
    grip_type: 'edge', tolerance_deg: 60, strength: (i % 10) / 10, kind: i % 6 ? 'hand' : 'foot', labelled: true }]));
  const v = Vectors.normalize({ holds }, map, 'vectors-imported');
  const text = Vectors.toStorage(v);
  assert.ok(text.length < 150000, `stored size ${text.length}`);
  const back = Vectors.fromStorage(text, map);
  assert.deepEqual(back.byId, v.byId);
  assert.equal(back.source, 'vectors-imported');
  assert.throws(() => Vectors.fromStorage(JSON.stringify({ version: 2, byId: {} }), map));
});

test('the local file is fetched only from this machine and failures resolve to null', async () => {
  const doc = { holds: { 1: { x: 0, y: 0, pull_x: 0, pull_y: -1, kind: 'hand' } } };
  let calls = 0;
  const ok = async (url) => { calls++; assert.equal(url, Vectors.VECTOR_URL); return { ok: true, json: async () => doc }; };
  assert.equal(await Vectors.fetchLocal({ fetchImpl: ok, location: { protocol: 'file:', hostname: '' } }), null);
  assert.equal(await Vectors.fetchLocal({ fetchImpl: ok, location: { protocol: 'https:', hostname: 'someone.github.io' } }), null);
  assert.equal(calls, 0, 'no request off this machine');
  assert.deepEqual(await Vectors.fetchLocal({ fetchImpl: ok, location: { protocol: 'http:', hostname: '127.0.0.1' } }), doc);
  assert.equal(await Vectors.fetchLocal({ fetchImpl: async () => ({ ok: false, status: 404 }), location: { protocol: 'http:', hostname: 'localhost' } }), null);
  assert.equal(await Vectors.fetchLocal({ fetchImpl: async () => { throw new Error('offline'); }, location: { protocol: 'http:', hostname: 'localhost' } }), null);
  assert.equal(await Vectors.fetchLocal({ fetchImpl: async () => ({ ok: true, json: async () => ({ nope: 1 }) }), location: { protocol: 'http:', hostname: 'localhost' } }), null);
});

test('only the chosen force-vector file ships; the raw local/ pipeline data stays out', () => {
  // The tagged TB2 Mirror vectors ship on purpose (data/tb2-hold-vectors.js, from
  // scripts/export_hold_vectors.js). Everything else under local/ (source
  // screenshots, tables, intermediate files) stays out of builds and the repo.
  for (const script of ['scripts/build_pages.py', 'scripts/build_standalone.py']) {
    assert.ok(!/local[\\/]/.test(fs.readFileSync(path.join(ROOT, script), 'utf8')), `${script} must not reference local/`);
  }
  const ignored = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  assert.ok(ignored.includes('local/'), '.gitignore must ignore local/');
  for (const entry of fs.readdirSync(path.join(ROOT, 'data'), { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === 'tb2-hold-vectors.js') continue;
    const text = fs.readFileSync(path.join(ROOT, 'data', entry.name), 'utf8');
    assert.ok(!text.includes('"route_score"') && !text.includes('"pull_basis"'), `data/${entry.name} contains force-vector pipeline output`);
  }
});

test('the bundled force vectors match every installed TB2 Mirror hold', () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data/tb2-mirror-40.js'), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data/tb2-hold-vectors.js'), 'utf8'), context);
  const placements = new Map(context.window.CLIMBGEN_DATA.placements.map((p) => [String(p.id), p]));
  const { counts } = Vectors.normalize(context.window.CLIMBGEN_HOLD_VECTORS, placements, 'vectors-bundled');
  assert.equal(counts.holds, placements.size);
  assert.equal(counts.labelled, counts.holds, 'every hold has a reviewed vector');
});

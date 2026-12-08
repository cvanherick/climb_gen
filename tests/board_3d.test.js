const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Board = require('../board_3d');
const IK = require('../ik');
require('../data/tb2-hold-geometry');

test('the 3D panel rotates 40 degrees from vertical and preserves physical scale', () => {
  const top = Board.toWorld([0, 144, 0]);
  assert.ok(Math.abs(Math.hypot(...top) - 144) < 1e-9);
  assert.ok(Math.abs(Math.atan2(top[2], top[1]) * 180 / Math.PI - 40) < 1e-9);
  assert.deepEqual(Board.toWorld([72, 0, 0]), [72, 0, 0]);
});

test('two hands use fixed, separate grip anchors on the same wide hold', () => {
  const point = { x: 12, y: 35, profile: { kind: 'hand', gripType: 'jug' } };
  const spec = { depth: 1.5, outline: [[-3, -1], [3, -1], [3, 1], [-3, 1]] };
  point.gripPatch = Board.gripPatch(point, spec);
  const left = IK.contactAnchor('leftHand', point), right = IK.contactAnchor('rightHand', point);
  assert.equal(point.gripPatch.canMatch, true);
  assert.ok(right.x - left.x > 2);
  assert.equal(left.y, right.y);
  assert.equal(right.z, spec.depth);
  assert.deepEqual(IK.contactAnchor('rightHand', right), right, 'a resolved playback contact keeps its position');
  assert.equal(IK.contactAnchor('leftFoot', point), point);
  const single = IK.poseAt({ x: 10, y: 5, theta: 0 }, { leftHand: 'hold' }, { hold: point }, { useGripPatches: true });
  const matched = IK.poseAt(single.torso, { leftHand: 'hold', rightHand: 'hold' }, { hold: point }, { useGripPatches: true });
  assert.deepEqual(single.points.leftHand, matched.points.leftHand, 'the planted hand stays put when the other joins');
  assert.ok(matched.points.rightHand.x > matched.points.leftHand.x);
});

test('every Mirror hold has a footprint and a corresponding raised playback anchor', () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const holds = context.window.CLIMBGEN_DATA.placements;
  const geometry = globalThis.CLIMBGEN_HOLD_GEOMETRY;
  const original = new Map(holds.map(hold => [String(hold.id), hold]));
  const anchors = Board.contactPlacements(original, geometry);
  assert.equal(anchors.size, 498);
  assert.equal(Object.keys(geometry.holds).length, 498);
  assert.equal(geometry.depthsEstimated, true);
  for (const [id, anchor] of anchors) {
    const { depth, outline } = geometry.holds[id];
    assert.ok(depth > 0 && depth < 4);
    assert.ok(outline.length >= 3 && outline.every(pair => pair.length === 2 && pair.every(Number.isFinite)));
    const {gripPatch,...mount}=anchor;
    assert.deepEqual(mount, { ...original.get(id), z: depth });
    assert.equal(gripPatch.z,depth);
    assert.ok(gripPatch.width>0);
    assert.ok(Math.hypot(gripPatch.x-anchor.x,gripPatch.y-anchor.y) <= .49*Math.max(...outline.map(p=>Math.hypot(...p))));
  }
});

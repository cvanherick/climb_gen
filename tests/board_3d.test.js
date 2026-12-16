const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Board = require('../board_3d');
const IK = require('../ik');
require('../data/tb2-hold-geometry');

test('camera stays above the mats and tracks the torso from sit start to finish', () => {
  for (const height of [19, 30, 54, 115]) {
    const target = Board.toWorld([-18, height, 16]);
    for (const pitch of [-.62, -.31, -.12, .21]) {
      const { eye, forward, right, up } = Board.orbitCamera(target, { yaw: .42, pitch, distance: 128 });
      assert.ok(eye[1] > 0);
      const distance = Math.hypot(...target.map((v,i) => v - eye[i]));
      for (const axis of [forward, right, up]) assert.ok(Math.abs(Math.hypot(...axis) - 1) < 1e-8);
      target.forEach((v,i) => assert.ok(Math.abs(eye[i] + distance * forward[i] - v) < 1e-8));
    }
  }
});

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
  assert.match(geometry.mirrorArt.url, /12x12TB2MirrorLayout/);
  assert.match(geometry.hardwareSource, /MIRROR_2024_TensionBoard2/);
  assert.ok(Object.values(geometry.holds).some(hold=>hold.silhouette));
  for (const [id, anchor] of anchors) {
    const { depth, outline, silhouette, lightPipeMm, screwCount } = geometry.holds[id];
    assert.ok(depth > 0 && depth < 4);
    assert.ok(lightPipeMm === 5 || lightPipeMm === 10);
    assert.ok([2, 3, 4].includes(screwCount));
    assert.ok(outline.length >= 3 && outline.every(pair => pair.length === 2 && pair.every(Number.isFinite)));
    if(silhouette) {
      assert.ok(silhouette.length>=3 && silhouette.every(pair=>pair.length===2 && pair.every(Number.isFinite)));
      const edges=silhouette.map(([x,y],i)=>{
        const [a,b]=silhouette[(i+1)%silhouette.length];
        return x*b-a*y;
      });
      assert.ok(edges.every(edge=>edge>0)||edges.every(edge=>edge<0),'every edge is visible from the rendering anchor');
    }
    const {gripPatch,...mount}=anchor;
    assert.deepEqual(mount, { ...original.get(id), z: depth });
    assert.equal(gripPatch.z,depth);
    assert.ok(gripPatch.width>0);
    assert.ok(Math.hypot(gripPatch.x-anchor.x,gripPatch.y-anchor.y) <= .49*Math.max(...outline.map(p=>Math.hypot(...p))));
  }
});

test('annotated grip types expose estimated recesses at the original scaled hold depth',()=>{
  const outline=[[-3,-1],[3,-1],[3,1],[-3,1]], spec={outline,depth:1.75};
  const hold=gripType=>({x:12,y:45,profile:{kind:'hand',gripType,verified:true,pull:{x:0,y:-1}}});
  const bowl=Board.gripPatch(hold('pocket'),spec), edge=Board.gripPatch(hold('edge'),spec);
  assert.equal(bowl.z,1.75);
  assert.ok(bowl.surface.recess>edge.surface.recess);
  assert.ok(bowl.surface.heightAt(12,45)<edge.surface.heightAt(12,45));
  assert.equal(edge.surface.heightAt(17,45),0);
  assert.ok(edge.surface.heightAt(13,45)>.9*spec.depth);
  assert.equal(bowl.surface.source,'estimated-relief');
  assert.equal(bowl.canMatch,false);
  const photographed=Board.gripPatch({x:12,y:45,difficulty:{shape:'24S'}},spec);
  assert.equal(photographed.surface.kind,'jug');
  assert.ok(photographed.surface.recess>0);
});

test('an incut leaves space under the lip on the pulling side only', () => {
  const hold = { x: 0, y: 10, profile: { kind: 'hand', gripType: 'jug', verified: true, pull: { x: 0, y: -1 } } };
  const spec = { depth: 2, outline: [[-3, -2], [3, -2], [3, 2], [-3, 2]] };
  const surface = Board.gripPatch(hold, spec).surface;
  assert.ok(surface.heightAt(0, 11.65) > 1.8);
  assert.equal(surface.occupiedAt(0, 11.65, 1.15, .08), false);
  assert.equal(surface.occupiedAt(0, 11.65, 1.7), true);
  assert.equal(surface.occupiedAt(0, 8.35, 1.15), true);
});

test('both hands fit independent finger chains around the bundled Mirror surfaces', () => {
  const {holdMap, geometry, profiles} = require('../scripts/beta_fixture').load();
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-hold-vectors'), 'utf8'), context);
  const vectors = require('../hold_vectors').normalize(context.window.CLIMBGEN_HOLD_VECTORS, holdMap);
  require('../hold_profiles').apply(holdMap, profiles, {}, vectors);
  const mounts = Board.contactPlacements(holdMap, geometry);
  const kinds = new Set();
  for (const [id, hold] of mounts) {
    const { surface } = hold.gripPatch;
    if (surface.kind === 'foot') continue;
    kinds.add(surface.kind);
    for (const side of ['left','right']) {
      const pose = IK.poseAt({x:hold.x, y:hold.y-37, theta:0}, {[side+'Hand']:id}, mounts,
        {physics:true, space:{depth:13, pitch:-.2, hipYaw:0, chestYaw:0}});
      const digits = pose.hands[side].digits;
      assert.equal(digits.length, 5);
      for (const digit of digits) {
        for (let j = 1; j < digit.joints.length; j++) {
          const a = digit.joints[j-1], b = digit.joints[j];
          for (const t of [.25, .5, .75, 1]) {
            const x=a.x+t*(b.x-a.x), y=a.y+t*(b.y-a.y), z=a.z+t*(b.z-a.z);
            assert.ok(Number.isFinite(x+y+z) && z>0 && !surface.occupiedAt(x,y,z),
              `#${id} ${side} ${digit.name} segment ${j} crosses the reconstructed surface`);
          }
        }
      }
    }
  }
  assert.ok(kinds.has('edge') && kinds.has('sloper') && kinds.has('pinch'));
});

test('a supplied scan overrides estimated relief and determines both grip and toe depth', () => {
  const spec = {
    depth: 2.1,
    outline: [[-3, -2], [3, -2], [3, 2], [-3, 2]],
    scan: {
      source: 'test fixture',
      vertices: [[-3, -2, 0], [3, -2, 0], [3, 2, 0], [-3, 2, 0],
        [-3, -2, 1.5], [3, -2, 1.5], [3, 2, 2.1], [-3, 2, 2.1]],
      triangles: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
        [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
    },
  };
  const location = { x: 5, y: 20, set: 'Wood' };
  const board = Board.contactPlacements(new Map([['1', location]]), { holds: { 1: spec } });
  const mount = board.get('1');
  const hand = IK.contactAnchor('rightHand', mount);
  assert.equal(mount.gripPatch.surface.source, 'supplied-scan');
  assert.ok(Math.abs(mount.z - 1.8) < 1e-8);
  assert.equal(hand.z, hand.gripPatch.surface.heightAt(hand.x, hand.y));
  assert.ok(hand.z < spec.depth);
});

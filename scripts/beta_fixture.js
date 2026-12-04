/* Shared Node fixture for beta evaluation scripts: loads the bundled TB2 data
   the same way the app does (spectrum tiers, screenshot direction estimates,
   reconstructed hold geometry) and, on request, the git-ignored local force
   vectors. Nothing here writes files. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Spectrum = require('../hold_spectrum');
const Profiles = require('../hold_profiles');

const ROOT = path.resolve(__dirname, '..');
const LOCAL_VECTORS = path.join(ROOT, 'local', 'hold_vectors', 'tb2_mirror_force_vectors.json');

function runDataScript(relative) {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, relative), 'utf8'), context);
  return context;
}

function readLocalVectors() {
  if (!fs.existsSync(LOCAL_VECTORS)) return null;
  return JSON.parse(fs.readFileSync(LOCAL_VECTORS, 'utf8'));
}

/* Reference cones used only to measure behaviour: [{axes:[{x,y}], halfAngleDeg}]
   per hand-hold id. They come from the local vector file when it exists. */
function referenceCones(doc) {
  if (!doc?.holds) return null;
  const cones = new Map();
  for (const [id, hold] of Object.entries(doc.holds)) {
    if (hold.kind !== 'hand') continue;
    const axes = [{ x: hold.pull_x, y: hold.pull_y }];
    if (Number.isFinite(hold.pull_angle_2)) {
      const a = hold.pull_angle_2 * Math.PI / 180;
      axes.push({ x: Math.sin(a), y: Math.cos(a) });
    }
    cones.set(String(id), { axes, halfAngleDeg: hold.tolerance_deg || 60 });
  }
  return cones;
}

function coneMiss(cone, direction) {
  // Angle (deg) by which an in-plane direction falls outside the nearest axis's cone.
  const length = Math.hypot(direction.x, direction.y);
  if (!cone || length < 1e-6) return 0;
  let best = Infinity;
  for (const axis of cone.axes) {
    const cosine = Math.max(-1, Math.min(1, (axis.x * direction.x + axis.y * direction.y) / length));
    best = Math.min(best, Math.acos(cosine) * 180 / Math.PI);
  }
  return Math.max(0, best - cone.halfAngleDeg);
}

function load({ vectors = 'none' } = {}) {
  const data = runDataScript('data/tb2-mirror-40.js').window.CLIMBGEN_DATA;
  const spectrum = runDataScript('data/tb2-hold-spectrum.js').CLIMBGEN_HOLD_SPECTRUM;
  const profiles = runDataScript('data/tb2-hold-profiles.js').CLIMBGEN_HOLD_PROFILES;
  const geometry = runDataScript('data/tb2-hold-geometry.js').CLIMBGEN_HOLD_GEOMETRY;
  const holdMap = new Map(data.placements.map((p) => [String(p.id), { ...p }]));
  Spectrum.apply(holdMap, spectrum);
  const vectorDoc = readLocalVectors();
  let vectorSource = 'none';
  if (vectors === 'local') {
    if (!vectorDoc) throw new Error(`--vectors=local: ${path.relative(ROOT, LOCAL_VECTORS)} not found`);
    let HoldVectors;
    try { HoldVectors = require('../hold_vectors'); } catch (_) { HoldVectors = null; }
    if (!HoldVectors) throw new Error('--vectors=local needs hold_vectors.js (Phase 1).');
    Profiles.apply(holdMap, profiles, {}, HoldVectors.normalize(vectorDoc, holdMap, 'vectors-local'));
    vectorSource = 'local file';
  } else {
    Profiles.apply(holdMap, profiles);
  }
  return { data, holdMap, profiles, spectrum, geometry, vectorDoc, vectorSource, cones: referenceCones(vectorDoc) };
}

// Fixed stratified indices cover V0-V11 while producing a repeatable corpus.
const EVALUATION_INDICES = [...Array(12)].map((_, grade) => grade * 10 + (grade % 3));

module.exports = { ROOT, LOCAL_VECTORS, load, referenceCones, coneMiss, EVALUATION_INDICES };

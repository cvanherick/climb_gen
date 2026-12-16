/* Draw solved beta poses as side and front views, to check gravity and joints by eye.

   node scripts/render_beta_poses.js --label=before [--legacy] [--vectors=local]
        [--routes=0,41,90] [--procedural] [--no-references] [--png]

   Writes local/beta_renders/<label>/route_<index>.svg (git-ignored). With --png
   it also rasterises each SVG with headless Edge. For every move it shows the
   mid-move pose (dark) and the settled pose after the move (light):
     side view   world height vs distance from the wall's base (gravity points down)
     front view  across the board vs height, as seen from behind the climber
   --keyframes draws the physics solver's catch (dark) and settled (light) poses.
   Hand-force arrows show the pull on each hold from the static force estimate. */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const Planner = require('../planner');
const IK = require('../ik');
const Animation = require('../animation');
const Board3D = require('../board_3d');
const Fixture = require('./beta_fixture');

const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, value] = arg.replace(/^--/, '').split('=');
  return [key, value ?? true];
}));
const label = String(args.label || (args.legacy ? 'legacy' : 'current'));
const routes = String(args.routes || '0,41,90').split(',').map(Number);
const outDir = path.join(Fixture.ROOT, 'local', 'beta_renders', label);
const browser = args.browser || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(file=>fs.existsSync(file)) || 'google-chrome';
let PosePhysics = null;
try { PosePhysics = require('../pose_physics'); } catch (_) { PosePhysics = null; }

const BONES = [
  ['pelvis', 'neck'], ['neck', 'head'], ['leftShoulder', 'rightShoulder'], ['leftHip', 'rightHip'],
  ...['left', 'right'].flatMap((s) => [
    [s + 'Shoulder', s + 'Elbow'], [s + 'Elbow', s + 'Wrist'], [s + 'Wrist', s + 'Hand'],
    [s + 'Hip', s + 'Knee'], [s + 'Knee', s + 'Ankle'], [s + 'Ankle', s + 'Heel'], [s + 'Heel', s + 'Foot'],
  ]),
];
const COLOURS = { arm: '#2f6fd6', leg: '#c0582a', trunk: '#333' };
const boneColour = ([a]) => /Shoulder$|Elbow$|Wrist$/.test(a) && !a.startsWith('pelvis') && a !== 'leftShoulder' ? COLOURS.arm
  : /Hip$|Knee$|Ankle$|Heel$/.test(a) && a !== 'leftHip' ? COLOURS.leg : COLOURS.trunk;

function world(pose, key) {
  const p = pose.points[key];
  if (!p) return null;
  return Board3D.toWorld([p.x, p.y, pose.depth?.[key] || 0]);
}

function panel(pose, settledPose, holdMap, view, left, top, w, h, title) {
  // Nested <svg> clips the drawing to the panel.
  return `<svg x="${left}" y="${top}" width="${w}" height="${h}" overflow="hidden">${panelBody(pose, settledPose, holdMap, view, w, h, title)}</svg>`;
}

function panelBody(pose, settledPose, holdMap, view, w, h, title) {
  const x0 = 0, y0 = 0;
  // view: 'side' plots (world z, world y); 'front' plots (world x, world y).
  const project = (v) => view === 'side' ? [v[2], v[1]] : [v[0], v[1]];
  const keys = Object.keys(pose.points).filter((k) => pose.points[k] && typeof pose.points[k].x === 'number');
  const pts = [...keys.map((k) => project(world(pose, k))), ...Object.keys(settledPose.points).map((k) => project(world(settledPose, k)))];
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const span = Math.max(70, Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 1.15;
  const s = Math.min(w, h - 16) / span;
  const map = ([u, v]) => [x0 + w / 2 + (u - cx) * s, y0 + 16 + (h - 16) / 2 - (v - cy) * s];
  const out = [`<rect x="${x0}" y="${y0}" width="${w}" height="${h}" fill="#fbfbf8" stroke="#ddd"/>`,
    `<text x="${x0 + 4}" y="${y0 + 12}" font-size="10" fill="#555">${title}</text>`];
  if (view === 'side') {
    // The wall face: board y from 0 to 144 at z = 0.
    const a = map(project(Board3D.toWorld([0, 0, 0]))), b = map(project(Board3D.toWorld([0, 144, 0])));
    out.push(`<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="#999" stroke-width="3"/>`);
    const floor = map([0, 0]);
    out.push(`<line x1="${x0}" y1="${floor[1]}" x2="${x0 + w}" y2="${floor[1]}" stroke="#bbb" stroke-dasharray="4 3"/>`);
  } else {
    const ids = new Set(Object.values(pose.contactIds || {}).map(String));
    for (const id of ids) {
      const hold = holdMap.get(id);
      if (!hold) continue;
      const p = map(project(Board3D.toWorld([hold.x, hold.y, 0])));
      out.push(`<circle cx="${p[0]}" cy="${p[1]}" r="4" fill="none" stroke="#888"/>`);
    }
  }
  const drawFigure = (figure, opacity, width) => {
    for (const bone of BONES) {
      const a = world(figure, bone[0]), b = world(figure, bone[1]);
      if (!a || !b) continue;
      const [x1, y1] = map(project(a)), [x2, y2] = map(project(b));
      out.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${boneColour(bone)}" stroke-width="${width}" stroke-linecap="round" opacity="${opacity}"/>`);
    }
    const head = world(figure, 'head');
    if (head) { const [hx, hy] = map(project(head)); out.push(`<circle cx="${hx}" cy="${hy}" r="${3.2 * s}" fill="none" stroke="#333" stroke-width="${width * 0.6}" opacity="${opacity}"/>`); }
    const com = figure.diagnostics?.centerOfMass;
    if (com && Number.isFinite(com.z)) {
      const [mx, my] = map(project(Board3D.toWorld([com.x, com.y, com.z])));
      out.push(`<circle cx="${mx}" cy="${my}" r="3" fill="#111" opacity="${opacity}"/>`);
      out.push(`<line x1="${mx}" y1="${my}" x2="${mx}" y2="${my + 22}" stroke="#111" stroke-width="1" stroke-dasharray="2 2" opacity="${opacity}"/>`);
    }
  };
  drawFigure(settledPose, 0.25, 2.5);
  drawFigure(pose, 1, 3);
  // Hand and foot loads (reaction on the climber reversed = load on the hold).
  const balance = pose.physics ? IK.contactEffort(pose, { unloaded: pose.unloadedLimb }) : IK.supportForces(pose);
  for (const contact of balance?.contacts || []) {
    const f = contact.force, m = Math.hypot(f.x, f.y, f.z);
    if (m < 0.03) continue;
    const start = Board3D.toWorld([contact.origin.x, contact.origin.y, contact.origin.z]);
    const load = Board3D.toWorld([-f.x, -f.y, -f.z]);
    const end = start.map((v, i) => v + load[i] * 18);
    const [x1, y1] = map(project(start)), [x2, y2] = map(project(end));
    out.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${contact.limb.endsWith('Hand') ? '#0a9396' : '#9b5de5'}" stroke-width="2" marker-end="url(#arrow)"/>`);
  }
  return out.join('\n');
}

function renderRoute(index, fixture) {
  const { data, holdMap, geometry } = fixture;
  const candidate = data.generated[index];
  if(!candidate)throw new Error(`Unknown bundled route ${index}`);
  const problem = { holds: candidate.holds.map(([id, role]) => ({ id, role })) };
  const plan = Planner.plan(problem, holdMap, { maxExpanded: 500, beamWidth: 30, maxDepth: 24 });
  if (!plan.ok) return { index, ok: false, reason: plan.reason };
  const anchors = Board3D.contactPlacements(holdMap, geometry);
  const panelW = 210, panelH = 230, columns = 6;
  let moves;
  if (args.keyframes) {
    // Solved physics keyframes directly: catch (dark) and settled (light).
    const keyframes = PosePhysics.solvePlanSync(plan, anchors);
    moves = keyframes.moves.map((m, i) => {
      const step = plan.steps[i];
      const mid = PosePhysics.poseFor(m.catch.v, step.contacts, anchors);
      mid.unloadedLimb = step.limb; mid.contactIds = step.contacts;
      const settled = PosePhysics.poseFor(m.settled.v, step.contacts, anchors);
      settled.contactIds = step.contacts;
      return { segment: { step: { ...step, movementType: `${step.movementType}${m.catch.dynamic ? ', dynamic' : ''}` } }, mid, settled };
    });
  } else {
    const timeline = Animation.create(plan, anchors, {legacy:Boolean(args.legacy),procedural:Boolean(args.procedural),references:!args['no-references']});
    moves = timeline.segments.map((segment) => {
      const mid = timeline.sample(segment.start + segment.duration * ((segment.release + segment.catch) / 2)).pose;
      const settled = timeline.sample(segment.start + segment.duration - 1e-6).pose;
      return { segment, mid, settled };
    });
  }
  const rows = Math.ceil(moves.length / columns);
  const width = columns * panelW + 20, height = rows * panelH * 2 + 60;
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Segoe UI, Arial">`,
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke"/></marker></defs>',
    `<rect width="${width}" height="${height}" fill="#fff"/>`,
    `<text x="10" y="22" font-size="15" font-weight="600">Route ${index} (${String(candidate.source.grade).startsWith('V')?'':'V'}${candidate.source.grade}) · ${label} · ${moves.length} moves</text>`,
    `<text x="10" y="40" font-size="11" fill="#555">Each move: side view (wall grey, gravity straight down, dot = centre of mass) above front view. Dark = mid-move, light = settled after the move. Teal arrows = hand load on the hold, purple = foot load.</text>`];
  moves.forEach(({ segment, mid, settled }, i) => {
    const col = i % columns, row = Math.floor(i / columns);
    const x0 = 10 + col * panelW, y0 = 50 + row * panelH * 2;
    const title = `${i + 1}. ${segment.step.label} → #${segment.step.id} (${segment.step.movementType})`;
    parts.push(panel(mid, settled, holdMap, 'side', x0, y0, panelW - 6, panelH - 6, title + ' · side'));
    parts.push(panel(mid, settled, holdMap, 'front', x0, y0 + panelH, panelW - 6, panelH - 6, 'front'));
  });
  parts.push('</svg>');
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `route_${index}.svg`);
  fs.writeFileSync(file, parts.join('\n'));
  let png = null;
  if (args.png) {
    png = file.replace(/\.svg$/, '.png');
    const profile=fs.mkdtempSync(path.join(os.tmpdir(),'climbgen-motion-'));
    try {
      execFileSync(browser,['--headless=new','--disable-gpu','--hide-scrollbars','--no-first-run',
        `--user-data-dir=${profile}`,`--screenshot=${png}`,`--window-size=${width},${height}`,pathToFileURL(file).href],{stdio:'ignore',timeout:60000});
    } finally { fs.rmSync(profile,{recursive:true,force:true,maxRetries:4}); }
  }
  return { index, ok: true, moves: moves.length, svg: path.relative(Fixture.ROOT, file), png: png && path.relative(Fixture.ROOT, png) };
}

const fixture = Fixture.load({ vectors: args.vectors || 'none' });
console.log(JSON.stringify(routes.map((index) => renderRoute(index, fixture)), null, 2));

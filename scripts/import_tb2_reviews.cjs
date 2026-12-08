/* Convert owner-permitted 40° TB2 review files into canonical motion annotations. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Model = require('../analysis/analysis_model');
const Session = require('../analysis/session');
const Calibration = require('../analysis/calibration');
const Reconstruction = require('../analysis/reconstruction');
const Board = require('../board_3d');

const METERS_PER_INCH = .0254;
const CONTACT_NAMES = {
  leftHand: 'left_hand', rightHand: 'right_hand', leftFoot: 'left_foot', rightFoot: 'right_foot',
};

function boardPlacements() {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), sandbox);
  require('../data/tb2-hold-geometry');
  const holds = new Map(sandbox.window.CLIMBGEN_DATA.placements.map(hold => [String(hold.id), hold]));
  return Board.contactPlacements(holds, globalThis.CLIMBGEN_HOLD_GEOMETRY);
}

function prepareReview(entry, saved, holds) {
  const { sequence_id, source } = entry;
  if (!sequence_id || !source?.dataset || !source.license || !source.participant_group ||
      source.rights?.training_permitted !== true) {
    throw new Error('Provide a sequence ID, dataset, license, participant group and explicit training permission.');
  }
  const { session, corners } = Session.restore(saved, saved.video, holds);
  if (!corners) throw new Error('Mark the four board corners and save the review before importing it.');
  const calibration = Calibration.calibrate(corners, session.video.width / session.video.height);
  const reviewed = session.edits.reduce((intervals, edit) => Model.editContacts(intervals, edit), []);
  if (!reviewed.length) throw new Error('Add at least one manually confirmed hold interval.');
  const frames = [];
  let priorDepth;
  let priorTime = -Infinity;
  for (const frame of session.frames) {
    const active = Model.contactAt(reviewed, frame.t);
    const pose = Reconstruction.fit(frame, calibration, active, holds, session.climber.heightCm,
      frame.t - priorTime <= .21 ? priorDepth : undefined);
    if (!pose || pose.quality < .51 || pose.boneError > 4.5) continue;
    priorDepth = pose.depthHint;
    priorTime = frame.t;
    frames.push({
      t_sec: frame.t,
      joints_world_m: Object.fromEntries(Object.entries(pose.points).map(([key, point]) =>
        [key, [point.x, point.y, pose.depth[key]].map(value => value * METERS_PER_INCH)])),
      contacts: Object.fromEntries(active.filter(c => pose.contactLimbIds.includes(c.limb)).map(c => [
        CONTACT_NAMES[c.limb], { hold_id: c.id },
      ])),
    });
  }
  if (!frames.length || !frames.some(frame => Object.keys(frame.contacts).length)) {
    throw new Error('No usable pose frames overlap a confirmed contact.');
  }
  return {
    sequence_id,
    source: { ...source, board: session.board, pose_method: 'ClimbGen calibrated single-camera fit' },
    body_scale_m: session.climber.heightCm / 100,
    wall_frame: {
      origin_world_m: [0, 0, 0], horizontal_axis_world: [1, 0, 0],
      vertical_axis_world: [0, 1, 0], board_units_per_meter: 1 / METERS_PER_INCH,
    },
    frames,
  };
}

function run(manifestFile, output) {
  const inputs = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (inputs.schema_version !== 1 || !Array.isArray(inputs.reviews) || !inputs.reviews.length) {
    throw new Error('Expected a version-1 manifest with at least one review.');
  }
  const holds = boardPlacements();
  const ids = new Set();
  const sequences = inputs.reviews.map(entry => {
    if (ids.has(entry.sequence_id)) throw new Error('Duplicate sequence ID: ' + entry.sequence_id);
    ids.add(entry.sequence_id);
    const file = path.resolve(path.dirname(manifestFile), entry.review);
    try {
      return prepareReview(entry, JSON.parse(fs.readFileSync(file, 'utf8')), holds);
    } catch (error) {
      throw new Error(path.basename(file) + ': ' + error.message);
    }
  });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temporary = output + '.part';
  fs.writeFileSync(temporary, JSON.stringify({ schema_version: 1, sequences }));
  fs.renameSync(temporary, output);
  console.log('Imported ' + sequences.length + ' reviews with ' +
    sequences.reduce((sum, { frames }) => sum + frames.length, 0) + ' usable frames.');
}

if (require.main === module) {
  if (process.argv.length !== 4) {
    console.error('Usage: node scripts/import_tb2_reviews.cjs <review-manifest.json> <annotations.json>');
    process.exitCode = 2;
  } else {
    try {
      run(process.argv[2], process.argv[3]);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
module.exports = { prepareReview };

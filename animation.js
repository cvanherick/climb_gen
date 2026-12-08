/* Deterministic contact animation with continuous, contact-constrained poses.
   By default the body follows physics keyframes (pose_physics.js): for each
   move a release, catch and settled pose solved for static balance and joint
   effort. `{ legacy: true }` keeps the earlier scripted stance for comparison. */
(function (root, factory) {
  if (!root.CLIMBGEN_SETTING_DATA && typeof require === 'function') require('./data/tb2-setting-data');
  const api = factory(root.ClimbGenIK || (typeof require === 'function' ? require('./ik') : null),
    root.ClimbGenPosePhysics || (typeof require === 'function' ? require('./pose_physics') : null),
    root.ClimbGenDynamics || (typeof require === 'function' ? require('./dynamics') : null));
  root.ClimbGenAnimation = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis, (IK, PosePhysics, Dynamics) => {
  const clamp = (x) => Math.max(0, Math.min(1, x));
  const ease = (x) => { x = clamp(x); return x * x * x * (10 + x * (-15 + x * 6)); };
  const mix = (a, b, t) => a + (b - a) * t;
  const signed = (value, limit) => Math.max(-limit, Math.min(limit, value));
  const wave = (t, start, peak, end) => t < peak
    ? ease((t - start) / (peak - start)) : 1 - ease((t - peak) / (end - peak));
  const trackedJoints = ['leftElbow', 'rightElbow', 'leftKnee', 'rightKnee', 'leftWrist', 'rightWrist',
    'leftAnkle', 'rightAnkle', 'leftHand', 'rightHand', 'leftFoot', 'rightFoot', 'pelvis', 'neck', 'head'];
  function jointTravel(a, b, key) {
    return Math.hypot(a.points[key].x - b.points[key].x, a.points[key].y - b.points[key].y, a.depth[key] - b.depth[key]);
  }
  function supportFootFor(segment, placements) {
    const limb = segment.step.limb;
    const otherFoot = limb.startsWith('left') ? 'rightFoot' : 'leftFoot';
    if (limb.endsWith('Foot')) return otherFoot;
    // With a foot flagged, the planted foot is the support.
    if (segment.contacts.leftFoot == null) return 'rightFoot';
    if (segment.contacts.rightFoot == null) return 'leftFoot';
    // Prefer the foothold underneath the intended weight transfer. At similar
    // distances, reaching off the same-side foot leaves a diagonal hand/foot base.
    const desiredX = mix(segment.startTorso.x, segment.to.x, 0.30);
    const footScore = key => {
      const foot = IK.lookup(placements, segment.contacts[key]);
      return Math.abs(foot.x - desiredX) + Math.max(0, foot.y - segment.startTorso.y) +
        (key === otherFoot ? 3 : 0);
    };
    return footScore('leftFoot') < footScore('rightFoot') ? 'leftFoot' : 'rightFoot';
  }
  function create(plan, placements, options = {}) {
    if (!plan?.ok || !plan.initialPose || !plan.initialContacts) throw new Error('A contact plan is required for playback.');
    if (options.probe || options.legacy || !PosePhysics) return createLegacy(plan, placements, options);
    return createPhysics(plan, placements, options);
  }
  function createLegacy(plan, placements, { overhangDeg = 40, probe = false, pacing = globalThis.CLIMBGEN_SETTING_DATA?.pacing } = {}) {
    const segments = [];
    // Only one virtual endpoint changes per frame. Keep the installed board
    // immutable and avoid copying all of its placements for every joint sample.
    const frameMap = new Map(placements instanceof Map ? placements : Object.entries(placements));
    const wallAngle = overhangDeg * Math.PI / 180;
    const gravityDown = Math.cos(wallAngle), gravityOut = Math.sin(wallAngle);
    let checked = 0, outside = 0, risk = 0;
    function hangingStance(body, stance) {
      const left = IK.lookup(placements, stance.leftFoot), right = IK.lookup(placements, stance.rightFoot);
      const leftHand = IK.lookup(placements, stance.leftHand), rightHand = IK.lookup(placements, stance.rightHand);
      const footCenter = (left.x + right.x) / 2;
      const spread = Math.max(12, Math.abs(right.x - left.x));
      const stagger = (right.y - left.y) / spread;
      // Stay low under the grips, but avoid collapsing into a deep sit
      // when the footholds already leave enough room to bend the knees.
      const feetHeight = Math.max(left.y, right.y);
      const y = body.y - gravityDown * (2 + 4 * clamp((body.y - feetHeight - 13) / 13));
      const depth = 7 + 17 * gravityOut + ((left.z || 0) + (right.z || 0)) / 2;
      const handHeight = (leftHand.y + rightHand.y) / 2;
      const hangDepth = (handHeight - y - IK.DEFAULT_BODY.torsoLength * 0.45) * gravityOut / Math.max(0.25, gravityDown);
      const restingDepth = depth + Math.max(-2, Math.min(6, 0.32 * (hangDepth - depth)));
      return {
        // In board coordinates gravity points down the wall and away from it.
        // Let the pelvis follow that direction, with the chest nearer the holds.
        y: Math.max(y, (4.5 + restingDepth * gravityOut) / Math.max(0.25, gravityDown)),
        x: body.x + signed((footCenter-body.x)*.23,7),
        depth: restingDepth,
        pitch: -0.45 * gravityOut,
        hipYaw: signed(-0.19 * stagger - (body.x - footCenter) * 0.004, 0.24),
        hipRoll: signed(0.35 * (body.hipTheta || 0) + 0.11 * stagger, 0.18),
      };
    }
    let contacts = { ...plan.initialContacts }, previous = plan.initialPose, total = 0;
    // Retain the contact plan's bend directions. Spatial playback keys the
    // actual elbow and knee planes along each move.
    const bends = { ...previous.bendDirections };
    for (const [index, step] of plan.steps.entries()) {
      const from = IK.contactAnchor(step.limb,IK.lookup(placements,contacts[step.limb]));
      const to = IK.contactAnchor(step.limb,IK.lookup(placements,step.id));
      const distance = Math.hypot(to.x - from.x, to.y - from.y);
      const bodyDistance = Math.hypot(step.pose.torso.x - previous.torso.x, step.pose.torso.y - previous.torso.y);
      const duration = Math.max(1250, Math.min(2800, 1000 + distance * 22 + bodyDistance * 15));
      const segment = { index, step, from, to, contacts: { ...contacts }, startTorso: { ...previous.torso }, endTorso: { ...step.pose.torso }, start: total, duration, arc: 0 };
      segment.supportFoot = supportFootFor(segment, placements);
      const stance = IK.lookup(placements, contacts[segment.supportFoot]);
      segment.weightShift = signed((stance.x - previous.torso.x) * 0.38, 5);
      segment.isHand = step.limb.endsWith('Hand');
      segment.side = step.limb.startsWith('left') ? -1 : 1;
      segment.stride = Math.min(1, distance / 26);
      segment.highStep = segment.isHand ? 0 : clamp((to.y - from.y) / 20);
      segment.before = hangingStance(segment.startTorso, contacts);
      segment.after = hangingStance(segment.endTorso, step.contacts);
      segment.rockOver = segment.highStep * signed((to.x - step.pose.torso.x) * 0.28, 3.5);
      segment.release = segment.isHand ? 0.24 : 0.27 + segment.highStep * 0.05;
      const reference = pacing?.[segment.isHand ? 'hand' : 'foot']?.medianMs;
      const defaultCatch = segment.isHand ? 0.81 : 0.76;
      // The labeled transfer gap supplies a weak timing prior. Keep the
      // board-specific preparation and let the actual joint path limit speed.
      const tempo = (reference ?? 0) * (0.72 + .28 * distance / 23) / duration;
      segment.catch = reference ? Math.max(segment.release + .3, Math.min(.88,
        mix(defaultCatch, segment.release + tempo, .65))) : defaultCatch;
      segment.wallClearance = segment.isHand ? 2.4 : 2.4 + 1.2 * segment.highStep;
      if (probe) {
        segment.strength = .5;
        segment.handDetour = 0;
        // Score a cheap path through the raised holds. The full replay still
        // searches elbow bends and swing arcs after the route is selected.
        const keyframes = index === 0 ? [0, .35, .65, 1] : [.35, .65, 1];
        for (const t of keyframes) {
          const diag = framePose(segment, t, true).diagnostics;
          const clipped = diag.minArmClearance < -.15;
          outside += Number(clipped);
          risk += Math.min(3, diag.bodyCollision * .8 + 2 * diag.maxSegmentResidual
            + Math.max(0, diag.maxAngleViolationDeg - 10) / 35);
          checked++;
        }
        contacts = { ...step.contacts };
        previous = step.pose;
        continue;
      }
      // Straight contact interpolation can pass through a hip or shoulder,
      // folding the limb nearly to zero and spinning the joint. Search gentle
      // side arcs once, penalizing joint-limit violations and abrupt rotation.
      let bestCost = Infinity,bestCollision=Infinity, bestResidual=Infinity;
      // Reduce body travel on tightly stretched stances. Keep the unshifted
      // trajectory available when any extra loading would overextend a limb.
      const jointKey = step.limb.replace('Hand', 'Elbow').replace('Foot', 'Knee');
      function pathCost(strength, amplitude, handDetour=0) {
        segment.strength = strength;
        segment.arc = segment.side * amplitude;
        segment.handDetour=handDetour;
        let cost = Math.abs(amplitude) * 0.12 + (amplitude < 0 ? 1 : 0) + (1 - strength) * 45 + Math.abs(handDetour)*.75;
        let peakResidual = 0, peakJointTravel = 0, peakCollision=0, prior = null;
        for (let i = 0; i <= 24; i++) {
          if (cost + peakResidual * 1500 >= bestCost) return {cost:Infinity};
          const pose = framePose(segment, i / 24, true);
          cost += pose.diagnostics.maxAngleViolationDeg ** 2 * 0.02 + pose.diagnostics.articulationCost * 1.2 + pose.diagnostics.maxSegmentResidual ** 2 * 100
            + pose.diagnostics.torsoCorrection ** 2 * 0.24 + 12*pose.diagnostics.bodyCollision;
          peakCollision=Math.max(peakCollision,pose.diagnostics.bodyCollision);
          if (i % 6 === 0) {
            const forces = IK.supportForces(pose, overhangDeg);
            cost += 18 * forces.forceResidual ** 2 + 0.03 * forces.torqueResidual ** 2;
          }
          peakResidual = Math.max(peakResidual, pose.diagnostics.maxSegmentResidual);
          if (prior) {
            cost += jointTravel(pose, prior, jointKey) ** 2 * 0.8;
            for (const key of trackedJoints) peakJointTravel = Math.max(peakJointTravel, jointTravel(pose, prior, key));
          }
          prior = pose;
        }
        return {cost:cost + peakResidual * 1500 + peakJointTravel ** 2 * 2,peakCollision,peakResidual};
      }
      let bestArc = 0, bestStrength = 0, bestDetour=0, bestClearance=segment.wallClearance;
      function consider(strength,amplitude,detour) {
        const result=pathCost(strength,amplitude,detour);
        if(result.cost<bestCost) {
          bestCost=result.cost;bestCollision=result.peakCollision;bestResidual=result.peakResidual;
          bestArc=segment.arc;bestStrength=strength;bestDetour=detour;
          bestClearance=segment.wallClearance;
        }
      }
      for (const strength of [1, 0.5, 0]) {
        for (const amplitude of [0, 6, -6, 14, -14, 24, -24]) consider(strength,amplitude,0);
      }
      if(segment.isHand && bestCollision>.35) {
        const currentArc=bestArc/segment.side,currentStrength=bestStrength;
        for(const detour of [-5,5,-9,9]) for(const arc of [currentArc,0]) consider(currentStrength,arc,detour);
      }
      if(bestCollision>.22 || bestResidual>.12) {
        const arc=bestArc/segment.side, strength=bestStrength, detour=bestDetour;
        // More clearance is useful around a protruding hold, but it can
        // also pull the limb toward the face or fold it back into the hip.
        for(const depth of [1.1, 3.8]) {
          segment.wallClearance=depth;
          for(const amplitude of [arc, 0]) consider(strength,amplitude,detour);
        }
      }
      segment.arc = bestArc;
      segment.strength = bestStrength;
      segment.handDetour=bestDetour;
      segment.wallClearance=bestClearance;
      // Key the bend planes separately from the contact path. Smooth
      // the bend angle rather than the joint positions to preserve links.
      const bendsAt = Array.from({length:65},(_,i)=>framePose(segment,i/64,true).bendOffsets);
      segment.bendOffsets=bendsAt.map((entry,i)=>{
        if(!i || i===64)return entry;
        const first=Math.max(0,i-3),last=Math.min(64,i+3);
        return Object.fromEntries(Object.keys(IK.LIMBS).map(limb=>{
          let total=0,weight=0;
          for(let j=first;j<=last;j++) {
            const w=4-Math.abs(j-i);
            total+=bendsAt[j][limb]*w;weight+=w;
          }
          return [limb,total/weight];
        }));
      });
      let priorPose = framePose(segment, 0, true);
      const intervals = [];
      for (let i = 1; i <= 128; i++) {
        const nextPose = framePose(segment, i / 128, true);
        let interval = duration / 128;
        for (const key of trackedJoints) {
          const speedLimit = key === 'pelvis' ? 40 : key.endsWith('Foot') || key.endsWith('Knee') ? 60 : 75;
          interval = Math.max(interval, jointTravel(nextPose, priorPose, key) * 1000 / speedLimit);
        }
        intervals.push(interval);
        priorPose = nextPose;
      }
      // Slow the fast part of a move locally. Spread the added time over
      // adjacent intervals so one tight turn doesn't slow the entire reach.
      for (let i = 1; i < intervals.length; i++) intervals[i] = Math.max(intervals[i], intervals[i - 1] * .89);
      for (let i = intervals.length - 2; i >= 0; i--) intervals[i] = Math.max(intervals[i], intervals[i + 1] * .89);
      segment.frameTimes = [0];
      for (const interval of intervals) segment.frameTimes.push(segment.frameTimes.at(-1) + interval);
      segment.duration = segment.frameTimes.at(-1);
      segments.push(segment);
      total += segment.duration;
      contacts = { ...step.contacts };
      previous = step.pose;
    }
    function framePose(segment, t, jointsOnly = false) {
      const bodyT = ease(t), reachT = ease((t - segment.release) / (segment.catch - segment.release));
      const load = wave(t, 0, segment.release, segment.isHand ? 0.69 : 0.94);
      const drive = wave(t, segment.release * 0.6, segment.catch - 0.12, 1);
      const airborne = t > segment.release && t < segment.catch;
      const clearance = Math.sin(Math.PI * reachT) ** 2;
      const torso = {
        x: mix(segment.before.x,segment.after.x,bodyT),
        y: mix(segment.before.y,segment.after.y,bodyT),
        theta: mix(segment.startTorso.theta || 0,segment.endTorso.theta || 0,bodyT),
      };
      // Pelvis angles come from the two foot placements, including when a
      // hand moves. During a foot move turn into the new stance as it lands.
      const stanceT = segment.isHand ? bodyT : ease((t - segment.release) / (1 - segment.release));
      torso.hipTheta = mix(segment.before.hipRoll, segment.after.hipRoll, stanceT);
      const amount = segment.strength * segment.stride, side = segment.side;
      const rise = Math.tanh((segment.to.y - segment.from.y) / 12);
      torso.x += amount * segment.weightShift * (load + drive * 0.25);
      if (segment.isHand) {
        // Compress over the supporting shoe, then drive the reach from it.
        torso.y += amount * (-2.5 * load + 2 * drive * rise);
        torso.theta += amount * side * (0.06 * load + 0.17 * drive);
      } else {
        // Keep weight on the standing leg while the lifted hip and knee
        // rise. Only rock toward the higher toe after it makes contact.
        const transfer = wave(t, segment.catch, 0.89, 1);
        torso.x += amount * segment.rockOver * transfer;
        torso.y += amount * (0.9 * load + (1.2 + segment.highStep) * drive);
        torso.theta -= amount * side * 0.10 * load;
      }
      torso.theta = signed(torso.theta, IK.DEFAULT_BODY.torsoAngleLimit);
      torso.hipTheta = signed(torso.hipTheta, IK.DEFAULT_BODY.hipAngleLimit);
      const moving = airborne ? {
        x: mix(segment.from.x, segment.to.x, reachT) + segment.arc * clearance,
        y: mix(segment.from.y, segment.to.y, reachT) + clearance*(segment.isHand ? segment.handDetour : 3.2 * amount),
        z: mix(segment.from.z || 0, segment.to.z || 0, reachT) + segment.wallClearance * segment.stride * clearance,
      } : t <= segment.release ? segment.from : segment.to;
      if(airborne && segment.isHand && segment.from.gripPatch && segment.to.gripPatch) {
        moving.gripPatch={...moving,width:mix(segment.from.gripPatch.width,segment.to.gripPatch.width,reachT)};
      }
      frameMap.set('__moving_contact__', moving);
      const frameContacts = { ...segment.contacts, [segment.step.limb]: '__moving_contact__' };
      const motion = { movingLimb: segment.step.limb, supportFoot: segment.supportFoot, load, drive, airborne,
        grip: 1 - wave(t, segment.release - 0.07, segment.release + 0.12, segment.catch + 0.05),
        gazeTarget: segment.to, attention: wave(t, 0, segment.release, 1) };
      const sag = segment.isHand ? 0 : 4 * amount * clearance;
      torso.y -= gravityDown * sag;
      const hipYaw = mix(segment.before.hipYaw, segment.after.hipYaw, stanceT);
      const space = {
        depth: mix(segment.before.depth, segment.after.depth, bodyT)
          + gravityOut * sag - amount * (3.2 * load + 2.1 * drive * Math.max(0, rise)),
        pitch: mix(segment.before.pitch, segment.after.pitch, bodyT) - amount * 0.07 * drive,
        hipYaw,
        chestYaw: hipYaw * 0.65 - (segment.isHand ? side : 0) * 0.19 * amount * drive,
        swingSide: segment.isHand ? 0 : side,
        swing: clearance * segment.stride,
      };
      let bendOffsets;
      if(segment.bendOffsets) {
        const i=Math.min(63,Math.floor(t*64));
        const a=segment.bendOffsets[i],b=segment.bendOffsets[i+1],fraction=t*64-i;
        bendOffsets=Object.fromEntries(Object.keys(a).map(limb=>[limb,mix(a[limb],b[limb],fraction)]));
      }
      const pose=IK.poseAt(torso, frameContacts, frameMap, { bendDirections: bends, motion, jointsOnly, space, overhangDeg, bendOffsets });
      pose.contactIds=t<segment.catch?segment.contacts:segment.step.contacts;
      return pose;
    }
    function sample(elapsed = 0) {
      const time = Math.max(0, Math.min(total, elapsed));
      const segment = segments.find(s => time < s.start + s.duration) || segments.at(-1);
      if (!segment) return { pose: plan.initialPose, stepIndex: 0, done: true, phase: 'settle' };
      const localTime = time - segment.start;
      const times = segment.frameTimes;
      let low = 0, high = times.length - 1;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (times[mid] > localTime) high = mid;
        else low = mid;
      }
      const t = clamp((low + (localTime - times[low]) / (times[high] - times[low])) / (times.length - 1));
      const pose = framePose(segment, t);
      const phase = t < segment.release ? 'shift weight' : t < segment.catch
        ? segment.isHand ? 'reach' : 'place foot' : 'settle';
      return { pose, stepIndex: segment.index, done: time >= total, phase, elapsed: time };
    }
    if (probe) return { cost: risk / Math.max(1, checked), frames: checked, clippingShare: outside / Math.max(1, checked) };
    return { sample, duration: total, segments };
  }
  // Cubic Hermite through keyframes (times ts, values vs per component), with
  // zero velocity at the first and last key and monotone tangents inside.
  function hermite(ts, vs, t) {
    let i = 0;
    while (i < ts.length - 2 && t > ts[i + 1]) i++;
    const t0 = ts[i], t1 = ts[i + 1], h = Math.max(1e-9, t1 - t0), u = clamp((t - t0) / h);
    const out = new Array(vs[0].length);
    const h00 = 2 * u ** 3 - 3 * u ** 2 + 1, h10 = u ** 3 - 2 * u ** 2 + u, h01 = -2 * u ** 3 + 3 * u ** 2, h11 = u ** 3 - u ** 2;
    // Monotone (Fritsch–Carlson) tangents: no overshoot past a keyframe.
    const slope = (k, c) => (vs[k + 1][c] - vs[k][c]) / Math.max(1e-9, ts[k + 1] - ts[k]);
    const tangentAt = (k, c) => {
      if (k === 0 || k === ts.length - 1) return 0;
      const a = slope(k - 1, c), b = slope(k, c);
      if (a * b <= 0) return 0;
      const wa = 2 * (ts[k + 1] - ts[k]) + (ts[k] - ts[k - 1]), wb = (ts[k + 1] - ts[k]) + 2 * (ts[k] - ts[k - 1]);
      return (wa + wb) / (wa / a + wb / b);
    };
    for (let c = 0; c < out.length; c++) {
      out[c] = h00 * vs[i][c] + h10 * h * tangentAt(i, c) + h01 * vs[i + 1][c] + h11 * h * tangentAt(i + 1, c);
    }
    return out;
  }
  const TRACK = 32, TIMING = 256, BEND_LIMBS = ['leftHand', 'rightHand', 'leftFoot', 'rightFoot'];
  // A dynamic move plays its drive, flight and catch in real time (seconds),
  // after a set-up into the load position and before a pause on the holds.
  const DYNAMIC_SETUP = 0.7, DYNAMIC_SETTLE = 0.6, DYNAMIC_TRACK = 64;
  function createPhysics(plan, placements, { overhangDeg = 40, keyframes = null } = {}) {
    const solved = keyframes || PosePhysics.solvePlanSync(plan, placements, { overhangDeg });
    if (solved.moves.length !== plan.steps.length) throw new Error('Physics keyframes do not match the plan.');
    const segments = [];
    const frameMap = new Map(placements instanceof Map ? placements : Object.entries(placements));
    let contacts = { ...plan.initialContacts }, previous = solved.initial, total = 0;
    for (const [index, step] of plan.steps.entries()) {
      const keys = solved.moves[index];
      // A flagged foot's end of the move is its toe in that keyframe.
      const flagFrom = contacts[step.limb] == null, flagTo = step.id == null;
      const from = flagFrom ? PosePhysics.flagPoint(previous.v, step.limb, contacts, placements, overhangDeg)
        : IK.contactAnchor(step.limb, IK.lookup(placements, contacts[step.limb]));
      const to = flagTo ? PosePhysics.flagPoint(keys.settled.v, step.limb, step.contacts, placements, overhangDeg)
        : IK.contactAnchor(step.limb, IK.lookup(placements, step.id));
      const fromHold = flagFrom ? null : IK.lookup(placements, contacts[step.limb]), toHold = flagTo ? null : IK.lookup(placements, step.id);
      const distance = Math.hypot(to.x - from.x, to.y - from.y);
      const states = [previous.v, keys.release.v, keys.catch.v, keys.settled.v];
      const bodyDistance = Math.max(...states.slice(1).map((v, i) => Math.hypot(v[0] - states[i][0], v[1] - states[i][1], v[2] - states[i][2])));
      const duration = Math.max(1250, Math.min(2800, 1000 + distance * 22 + bodyDistance * 15));
      const isHand = step.limb.endsWith('Hand');
      const segment = { index, step, from, to, fromProfile: fromHold?.profile, toProfile: toHold?.profile, contacts: { ...contacts },
        start: total, duration, isHand, side: step.limb.startsWith('left') ? -1 : 1, stride: Math.min(1, distance / 26),
        highStep: isHand ? 0 : clamp((to.y - from.y) / 20), release: isHand ? 0.24 : 0.27, catch: isHand ? 0.81 : 0.76,
        states, keyframes: keys, arc: 0, handDetour: 0, dynamic: Boolean(keys.catch.dynamic), flagFrom, flagTo };
      segment.release += segment.highStep * (isHand ? 0 : 0.05);
      segment.times = [0, segment.release, segment.catch, 1];
      if (keys.dynamic) {
        // Real-time keys: set-up, load → takeoff → catch → at rest, pause.
        const { times } = keys.dynamic;
        const at = [0, DYNAMIC_SETUP, DYNAMIC_SETUP + times.takeoff - times.load, DYNAMIC_SETUP + times.catch - times.load,
          DYNAMIC_SETUP + times.end - times.load];
        const length = at[4] + DYNAMIC_SETTLE;
        segment.thrown = { ...keys.dynamic, setup: DYNAMIC_SETUP, length, released: keys.dynamic.released.filter((limb) => limb !== step.limb) };
        segment.times = [...at.map((x) => x / length), 1];
        segment.states = [previous.v, keys.release.v, keys.takeoff.v, keys.catch.v, keys.settled.v, keys.settled.v];
        segment.release = segment.times[2];
        segment.catch = segment.times[3];
      }
      segment.supportFoot = supportFootFor({ step, startTorso: { x: previous.v[0], y: previous.v[1] }, to, contacts: segment.contacts }, placements);
      // Choose a side arc (and a detour for a hand) for the moving limb only.
      const jointKey = step.limb.replace('Hand', 'Elbow').replace('Foot', 'Knee');
      let best = { cost: Infinity };
      const pathCost = (amplitude, detour) => {
        segment.arc = segment.side * amplitude; segment.handDetour = detour;
        let cost = Math.abs(amplitude) * 0.12 + (amplitude < 0 ? 1 : 0) + Math.abs(detour) * 0.75, peakTravel = 0, peakCollision = 0, prior = null;
        for (let i = 0; i <= 16; i++) {
          const t = segment.release + (segment.catch - segment.release) * i / 16;
          const pose = framePose(segment, t, true);
          const d = pose.diagnostics;
          cost += d.maxAngleViolationDeg ** 2 * 0.02 + d.articulationCost * 1.2 + d.maxSegmentResidual ** 2 * 100 + 12 * d.bodyCollision;
          peakCollision = Math.max(peakCollision, d.bodyCollision);
          if (prior) { const travel = jointTravel(pose, prior, jointKey); cost += travel ** 2 * 0.8; peakTravel = Math.max(peakTravel, travel); }
          prior = pose;
          if (cost >= best.cost) return { cost: Infinity };
        }
        return { cost: cost + peakTravel ** 2 * 2, peakCollision };
      };
      const consider = (amplitude, detour) => {
        const result = pathCost(amplitude, detour);
        if (result.cost < best.cost) best = { ...result, amplitude, detour };
      };
      for (const amplitude of [0, 6, -6, 14, -14, 24, -24]) consider(amplitude, 0);
      if (isHand && best.peakCollision > 0.35) for (const detour of [-5, 5, -9, 9]) consider(best.amplitude, detour);
      segment.arc = segment.side * (best.amplitude ?? 0);
      segment.handDetour = best.detour ?? 0;
      // Body track between the keyframes, sampled every 1/TRACK of the move:
      // interpolate the solved states, let each elbow (and a swinging knee)
      // pick its bend plane, nudge any sample that breaks a hard joint limit
      // back inside, then smooth lightly.
      const samples = segment.thrown ? DYNAMIC_TRACK : TRACK;
      const raw = [];
      for (let i = 0; i <= samples; i++) {
        const t = i / samples, v = hermite(segment.times, segment.states, t);
        const searched = framePose(segment, t, true, v, false).bendOffsets || {};
        BEND_LIMBS.forEach((limb, k) => { if (Number.isFinite(searched[limb])) v[8 + k] = searched[limb]; });
        // Through a dynamic move the body follows the optimised CoM path.
        const thrown = segment.thrown && trajectoryAt(segment, t);
        if (thrown) for (let pass = 0; pass < 2; pass++) {
          const com = framePose(segment, t, true, v, true).diagnostics.centerOfMass;
          v[0] += thrown.com[0] - com.x; v[1] += thrown.com[1] - com.y; v[2] += thrown.com[2] - com.z;
        }
        raw.push(v);
      }
      const repaired = raw.map((v, i) => PosePhysics.repairState(v, (u) => framePose(segment, i / samples, true, u, true)).v);
      // A throw keeps its CoM path unsmoothed.
      segment.track = repaired.map((v, i) => (i === 0 || i === samples || segment.thrown) ? v
        : v.map((x, c) => (repaired[i - 1][c] + 2 * x + repaired[i + 1][c]) / 4));
      if (segment.thrown) {
        // Real time throughout (ms): no joint speed limits on a throw.
        segment.frameTimes = Array.from({ length: TIMING + 1 }, (_, i) => 1000 * segment.thrown.length * i / TIMING);
        segment.duration = segment.frameTimes.at(-1);
        segments.push(segment);
        total += segment.duration;
        contacts = { ...step.contacts };
        previous = keys.settled;
        continue;
      }
      // Slow fast joints down: per-interval speed limits, spread to neighbours.
      // Sampled finely, since a repaired track can change quickly in places.
      let priorPose = framePose(segment, 0, true);
      const intervals = [];
      for (let i = 1; i <= TIMING; i++) {
        const nextPose = framePose(segment, i / TIMING, true);
        let interval = duration / TIMING;
        for (const key of trackedJoints) {
          const speedLimit = key === 'pelvis' ? 42 : key.endsWith('Foot') || key.endsWith('Knee') ? 66 : 84;
          interval = Math.max(interval, jointTravel(nextPose, priorPose, key) * 1000 / speedLimit);
        }
        intervals.push(interval);
        priorPose = nextPose;
      }
      for (let i = 1; i < intervals.length; i++) intervals[i] = Math.max(intervals[i], intervals[i - 1] * .945);
      for (let i = intervals.length - 2; i >= 0; i--) intervals[i] = Math.max(intervals[i], intervals[i + 1] * .945);
      segment.frameTimes = [0];
      for (const interval of intervals) segment.frameTimes.push(segment.frameTimes.at(-1) + interval);
      segment.duration = segment.frameTimes.at(-1);
      segments.push(segment);
      total += segment.duration;
      contacts = { ...step.contacts };
      previous = keys.settled;
    }
    // The optimised CoM state and contact forces at segment time t, while the
    // throw is under way (load to rest); null outside it.
    function trajectoryAt(segment, t) {
      const { thrown } = segment, seconds = t * thrown.length;
      if (seconds < thrown.setup || seconds > thrown.setup + thrown.times.end - thrown.times.load) return null;
      return Dynamics.sample(thrown.trajectory, thrown.times.load + seconds - thrown.setup);
    }
    function trackAt(segment, t) {
      const samples = segment.track.length - 1;
      const position = clamp(t) * samples, i = Math.min(samples - 1, Math.floor(position)), f = position - i;
      const a = segment.track[i], b = segment.track[i + 1];
      return a.map((x, c) => x + (b[c] - x) * f);
    }
    // `state` overrides the body state; `fixedBends` uses its bend offsets as
    // given (otherwise elbows search near them for a comfortable plane).
    function framePose(segment, t, jointsOnly = false, state = null, fixedBends = Boolean(segment.track)) {
      const v = state || (segment.track ? trackAt(segment, t) : hermite(segment.times, segment.states, t));
      const reachT = ease((t - segment.release) / (segment.catch - segment.release));
      const airborne = t > segment.release && t < segment.catch;
      const clearance = Math.sin(Math.PI * reachT) ** 2;
      let moving;
      if (airborne) {
        moving = {
          x: mix(segment.from.x, segment.to.x, reachT) + segment.arc * clearance,
          y: mix(segment.from.y, segment.to.y, reachT) + clearance * (segment.isHand ? segment.handDetour : 3.2 * segment.stride),
          z: mix(segment.from.z || 0, segment.to.z || 0, reachT)
            + (segment.isHand ? 2.4 : 2.4 + 1.2 * segment.highStep) * segment.stride * clearance,
          reachProfiles: [segment.fromProfile, segment.toProfile, reachT],
        };
        if (segment.isHand && segment.from.gripPatch && segment.to.gripPatch) moving.gripPatch = { ...moving, width: mix(segment.from.gripPatch.width, segment.to.gripPatch.width, reachT) };
      } else moving = t <= segment.release ? segment.from : segment.to;
      frameMap.set('__moving_contact__', moving);
      const frameContacts = { ...segment.contacts, [segment.step.limb]: '__moving_contact__' };
      // Feet released by a throw leave their holds at takeoff.
      if (segment.thrown && t > segment.release) for (const limb of segment.thrown.released) frameContacts[limb] = null;
      const motion = { movingLimb: segment.step.limb, supportFoot: segment.supportFoot, load: 0, drive: 0, airborne,
        grip: 1 - wave(t, segment.release - 0.07, segment.release + 0.12, segment.catch + 0.05),
        gazeTarget: segment.to, attention: wave(t, 0, segment.release, 1) };
      const { torso, space, bendOffsets: keyedBends } = PosePhysics.inputs(v);
      space.swingSide = segment.isHand ? 0 : segment.side;
      space.swing = clearance * segment.stride;
      let bendOffsets, bendPriors;
      if (fixedBends) {
        bendOffsets = { ...keyedBends };
      } else {
        // Knees follow the keyframes. Each elbow searches near its keyframe
        // bend for a plane that keeps the forearm and wrist within range (and,
        // while a hand travels, clear of the head and chest).
        bendOffsets = { leftFoot: keyedBends.leftFoot, rightFoot: keyedBends.rightFoot };
        bendPriors = { leftHand: keyedBends.leftHand, rightHand: keyedBends.rightHand };
        if (airborne && !segment.isHand) delete bendOffsets[segment.step.limb];
      }
      const { flag } = PosePhysics.inputs(v);
      const pose = IK.poseAt(torso, frameContacts, frameMap, { motion, jointsOnly, space: { ...space, flag }, overhangDeg, bendOffsets, bendPriors, physics: true });
      // A flagged foot carries no load at either end of its move.
      if ((segment.flagFrom && t <= segment.release) || (segment.flagTo && t >= segment.catch)) {
        pose.freeLimbs = [...(pose.freeLimbs || []), segment.step.limb];
      }
      pose.contactIds = t < segment.catch ? segment.contacts : segment.step.contacts;
      // During a throw, the trajectory's contact forces (a momentum model,
      // not static balance) for the load display.
      const thrown = segment.thrown && !jointsOnly && trajectoryAt(segment, t);
      if (thrown) {
        const loads = Object.entries(thrown.forces).filter(([limb]) => pose.points[limb]).map(([limb, f]) => ({
          limb, origin: { x: pose.points[limb].x, y: pose.points[limb].y, z: pose.depth[limb] }, force: { x: f[0], y: f[1], z: f[2] }, magnitude: Math.hypot(...f) }));
        const [x, y, z] = thrown.com, gravity = Dynamics.gravityVector(segment.thrown.trajectory.overhangDeg);
        pose.dynamicLoads = { center: { x, y, z }, gravity: { x: gravity[0], y: gravity[1], z: gravity[2] }, contacts: loads,
          phase: thrown.phase, speed: Math.hypot(...thrown.velocity) };
      }
      return pose;
    }
    function sample(elapsed = 0) {
      const time = Math.max(0, Math.min(total, elapsed));
      const segment = segments.find((s) => time < s.start + s.duration) || segments.at(-1);
      if (!segment) return { pose: plan.initialPose, stepIndex: 0, done: true, phase: 'settle' };
      const localTime = time - segment.start;
      const times = segment.frameTimes;
      let low = 0, high = times.length - 1;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (times[mid] > localTime) high = mid;
        else low = mid;
      }
      const t = clamp((low + (localTime - times[low]) / (times[high] - times[low])) / (times.length - 1));
      const pose = framePose(segment, t);
      const phase = segment.thrown
        ? (t < segment.times[1] ? 'set up' : t < segment.release ? 'drive' : t < segment.catch ? 'flight' : t < segment.times[4] ? 'catch' : 'settle')
        : t < segment.release ? 'shift weight' : t < segment.catch
          ? segment.isHand ? (segment.dynamic ? 'dynamic reach' : 'reach') : 'place foot' : 'settle';
      return { pose, stepIndex: segment.index, done: time >= total, phase, elapsed: time };
    }
    return { sample, duration: total, segments, keyframes: solved };
  }
  // Playback time is independent of render frequency and survives pause/speed
  // changes without reconstructing the pose from the start of a contact move.
  function clock() {
    let elapsed = 0, last = null;
    return {
      reset(value = 0) { elapsed = value; last = null; },
      pause() { last = null; },
      tick(now, speed = 1) {
        if (last != null) elapsed += Math.min(100, Math.max(0, now - last)) * speed;
        last = now;
        return elapsed;
      },
      get elapsed() { return elapsed; },
    };
  }
  return { create, clock };
});

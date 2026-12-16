/* Deterministic contact animation with continuous, contact-constrained poses.
   By default the body follows physics keyframes (pose_physics.js): for each
   move a release, catch and settled pose solved for static balance and joint
   effort. `{ legacy: true }` keeps the earlier scripted stance for comparison. */
(function (root, factory) {
  if (!root.CLIMBGEN_SETTING_DATA && typeof require === 'function') require('./data/tb2-setting-data');
  const api = factory(root.ClimbGenIK || (typeof require === 'function' ? require('./ik') : null),
    root.ClimbGenPosePhysics || (typeof require === 'function' ? require('./pose_physics') : null),
    root.ClimbGenMotion || (typeof require === 'function' ? require('./motion') : null));
  root.ClimbGenAnimation = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis, (IK, PosePhysics, Motion) => {
  const clamp = (x) => Math.max(0, Math.min(1, x));
  const ease = (x) => { x = clamp(x); return x * x * x * (10 + x * (-15 + x * 6)); };
  const mix = (a, b, t) => a + (b - a) * t;
  const signed = (value, limit) => Math.max(-limit, Math.min(limit, value));
  const wave = (t, start, peak, end) => t < peak
    ? ease((t - start) / (peak - start)) : 1 - ease((t - peak) / (end - peak));
  // The palm can align with a landing before the pads close on the lip.
  // Keep sampling the nearby surface on both sides of the contact event.
  function travellingGrip(segment, moving, reach) {
    const from = segment.from.gripPatch, to = segment.to.gripPatch;
    if (!segment.isHand || !(from || to)) return;
    moving.gripPatch = {
      ...moving, width: mix(from?.width ?? 4, to?.width ?? 4, reach),
      surface: (reach < .5 ? from : to)?.surface,
      proximity: 1 - ease(Math.min(reach, 1 - reach) / .36),
    };
  }
  function fingerClosure(segment, t) {
    const release = 1 - ease((t - segment.release + .09) / .15);
    const catchGrip = ease((t - segment.catch + .085) / .21);
    return Math.max(release, catchGrip);
  }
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
    const iterator=buildPhysics(plan,placements,options);
    let next=iterator.next();
    while(!next.done)next=iterator.next();
    return next.value;
  }
  async function createAsync(plan, placements, options = {}) {
    if(!plan?.ok || !plan.initialPose || !plan.initialContacts || options.legacy || options.probe || !PosePhysics) {
      return create(plan,placements,options);
    }
    const keyframes=options.keyframes || await PosePhysics.solveAsync(plan,placements,options);
    if(!keyframes || options.signal?.aborted)return null;
    const iterator=buildPhysics(plan,placements,{...options,keyframes});
    let next=iterator.next();
    while(!next.done) {
      options.onProgress?.({done:next.value,total:plan.steps.length});
      await new Promise(resolve=>setTimeout(resolve,0));
      if(options.signal?.aborted){iterator.return();return null;}
      next=iterator.next();
    }
    return next.value;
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
      if (airborne) travellingGrip(segment, moving, reachT);
      frameMap.set('__moving_contact__', moving);
      const frameContacts = { ...segment.contacts, [segment.step.limb]: '__moving_contact__' };
      const motion = { movingLimb: segment.step.limb, supportFoot: segment.supportFoot, load, drive, airborne,
        grip: 1 - wave(t, segment.release - 0.07, segment.release + 0.12, segment.catch + 0.05),
        fingerClosure: fingerClosure(segment, t), gazeTarget: segment.to, attention: wave(t, 0, segment.release, 1) };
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
      if (airborne) pose.contactIds = {...pose.contactIds, [segment.step.limb]:null};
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
  // A hand moving at steady speed can still whip the elbow around a
  // tight bend. Give those turns more time without changing the path,
  // speeding through a planted stance or retiming a ballistic jump.
  function paceTurns(samples, intervals, dt) {
    const radius=Math.max(2,Math.round(35/dt));
    const weights=new Float64Array(intervals.length);
    for(let i=radius;i<samples.length-radius;i++) {
      let peak=0;
      const a=samples[i-radius], b=samples[i], c=samples[i+radius];
      for(let k=0;k<b.length;k+=3) {
        const d=j=>a[j]-2*b[j]+c[j];
        peak=Math.max(peak,Math.hypot(d(k),d(k+1),d(k+2)));
      }
      // Soft pacing target in m/s², not a physiological limit.
      const acceleration=peak*.0254/(radius*dt*.001)**2;
      const extra=Math.min(.5,Math.sqrt(acceleration/7)-1);
      if(extra<=0)continue;
      const width=5*radius;
      for(let j=Math.max(0,i-width);j<Math.min(weights.length,i+width);j++) {
        const falloff=Math.cos((j+.5-i)*Math.PI/(2*width))**2;
        weights[j]=Math.max(weights[j],extra*falloff);
      }
    }
    for(let i=0;i<intervals.length;i++)intervals[i]=Math.max(intervals[i],dt*(1+weights[i]));
  }
  function* buildPhysics(plan, placements, { overhangDeg = 40, keyframes = null, procedural = false, references = true,
    footCuts = false, staticReplay = false } = {}) {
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
      let duration = Math.max(1250, Math.min(2800, 1000 + distance * 22 + bodyDistance * 15));
      const isHand = step.limb.endsWith('Hand');
      const segment = { index, step, from, to, fromProfile: fromHold?.profile, toProfile: toHold?.profile, contacts: { ...contacts },
        start: total, duration, isHand, side: step.limb.startsWith('left') ? -1 : 1, stride: Math.min(1, distance / 26),
        highStep: isHand ? 0 : clamp((to.y - from.y) / 20), release: isHand ? 0.24 : 0.27, catch: isHand ? 0.81 : 0.76,
        states, keyframes: keys, arc: 0, handDetour: 0, dynamic: Boolean(keys.catch.dynamic), flagFrom, flagTo };
      segment.release += segment.highStep * (isHand ? 0 : 0.05);
      if(Motion && !procedural) {
        const supports=Object.entries(segment.contacts).filter(([limb,id])=>limb!==step.limb && id!=null)
          .map(([limb,id])=>IK.contactAnchor(limb,IK.lookup(placements,id))).filter(Boolean);
        segment.intent=Motion.describe(segment,supports,IK.DEFAULT_BODY.torsoLength);
        if(staticReplay && segment.intent.technique.includes('(approximate)')) segment.intent.technique='controlled reach';
        segment.reference=references ? Motion.prior(segment.intent,references) : null;
        if(footCuts && !staticReplay) {
          const feet=['leftFoot','rightFoot'].map(limb=>segment.contacts[limb]!=null && segment.contacts[limb]===step.contacts[limb]
            ? IK.lookup(placements,segment.contacts[limb]) : null);
          const supportLimb=segment.side<0?'rightHand':'leftHand';
          const supportHold=IK.lookup(placements,segment.contacts[supportLimb]);
          segment.swing=Motion.swingPlan(segment,feet,IK.contactAnchor(supportLimb,supportHold));
        }
        if(references && !segment.swing)segment.intent.transfer=Motion.transferProfile(segment.intent);
        const timing=Motion.timing(segment.intent,duration,segment.intent.transfer);
        duration=timing.duration*(staticReplay ? 1.15 : 1);
        Object.assign(segment,timing,{duration});
        const next=plan.steps[index+1];
        if(next?.id!=null && !flagTo) {
          const target=IK.lookup(placements,next.id);
          if(target)segment.preview=IK.contactAnchor(next.limb,target);
        }
      }
      segment.supportFoot = supportFootFor({ step, startTorso: { x: previous.v[0], y: previous.v[1] }, to, contacts: segment.contacts }, placements);
      const supportId = contacts[segment.supportFoot];
      const support = supportId != null && IK.lookup(placements, supportId);
      if (segment.intent && support) {
        segment.intent.weightShift = signed((support.x - previous.v[0]) / 16, 1);
      }
      const controlledCatch = segment.catch;
      segment.jumpDuration = Math.max(duration,2050);
      if (segment.swing) segment.catch = .66;
      fitTrack(segment);
      if (segment.swing?.flight && !swingFits(segment)) {
        segment.swing.flight=null;
        fitTrack(segment);
      }
      if (segment.swing && !swingFits(segment)) {
        segment.swing = null;
        segment.catch = controlledCatch;
        fitTrack(segment);
      }
      if (segment.swing) duration = segment.jumpDuration;
      // Slow fast joints down: per-interval speed limits, spread to neighbours.
      // Sampled finely, since a repaired track can change quickly in places.
      let priorPose = framePose(segment, 0, true);
      // Keep the knuckles planted as the wrist rotates. Use the previous
      // landing so seeking to another move gives the same grip as playback.
      segment.startGrips = segments.at(-1)?.endGrips ?? {
        leftHand: priorPose.handFrames.leftHand.u, rightHand: priorPose.handFrames.rightHand.u,
      };
      const intervals = [], centers=[priorPose.diagnostics.centerOfMass];
      const joints=pose=>['leftElbow','rightElbow','leftKnee','rightKnee'].flatMap(k=>
        [pose.points[k].x,pose.points[k].y,pose.depth[k]]);
      const turns=segment.intent?.transfer && !segment.swing ? [joints(priorPose)] : null;
      segment.warningSamples=0;
      for (let i = 1; i <= TIMING; i++) {
        const nextPose = framePose(segment, i / TIMING, true);
        let interval = duration / TIMING;
        for (const key of trackedJoints) {
          const speedLimit = key === 'pelvis' ? 42 : key.endsWith('Foot') || key.endsWith('Knee') ? 66 : 84;
          interval = Math.max(interval, jointTravel(nextPose, priorPose, key) * 1000 / speedLimit);
        }
        intervals.push(interval);
        if(turns)turns.push(joints(nextPose));
        centers.push(nextPose.diagnostics.centerOfMass);
        const diagnostics=nextPose.diagnostics;
        if(diagnostics.maxSegmentResidual>.15 || diagnostics.maxAngleViolationDeg>3 || diagnostics.minArmClearance<-.25)segment.warningSamples++;
        priorPose = nextPose;
      }
      segment.endGrips = {...segment.startGrips};
      if (isHand) segment.endGrips[step.limb] = priorPose.handFrames[step.limb].u;
      if(turns)paceTurns(turns,intervals,duration/TIMING);
      for (let i = 1; i < intervals.length; i++) intervals[i] = Math.max(intervals[i], intervals[i - 1] * .945);
      for (let i = intervals.length - 2; i >= 0; i--) intervals[i] = Math.max(intervals[i], intervals[i + 1] * .945);
      segment.frameTimes = [0];
      for (const interval of intervals) segment.frameTimes.push(segment.frameTimes.at(-1) + interval);
      if(segment.intent)segment.centers=centers;
      segment.duration = segment.frameTimes.at(-1);
      if(segment.swing?.flight) {
        const releaseIndex=Math.round(segment.swing.flight.release*TIMING),catchIndex=Math.round(segment.catch*TIMING);
        const seconds=(segment.frameTimes[catchIndex]-segment.frameTimes[releaseIndex])/1000;
        const demand=Motion.flightDemand(centers[releaseIndex],centers[catchIndex],seconds,overhangDeg);
        if(demand) {
          const push=framePose(segment,segment.swing.off[0]-.025,true);
          const catchPose=framePose(segment,segment.catch+.018,true);
          catchPose.motion={...catchPose.motion,activation:1};
          const check=(pose,vectors)=>vectors.some(requiredReaction=>{
            const result=IK.contactEffort(pose,{overhangDeg,requiredReaction});
            return result.forceResidual<.15 && result.torqueResidual<2 &&
              result.contacts.every(contact=>contact.capacityShare==null || contact.capacityShare<1.25);
          });
          segment.dynoDemand={...demand,pushSupported:check(push,demand.takeoff),catchSupported:check(catchPose,demand.catchForces)};
        }
      }
      segments.push(segment);
      total += segment.duration;
      contacts = { ...step.contacts };
      previous = keys.settled;
      yield index+1;
    }
    function swingFits(segment) {
      for (let i = 1; i < TRACK * 2; i++) {
        const t = i / (TRACK * 2);
        if (t < .12 || t >= segment.swing.on[1]) continue;
        const { diagnostics: d } = framePose(segment, t, true);
        if (d.maxAngleViolationDeg > 6 || d.maxSegmentResidual > .15 || d.footClearance < IK.FOOT_BELOW_HEAD - .05) return false;
      }
      return true;
    }
    function fitTrack(segment) {
      segment.track = null;
      segment.interpolate = null;
      segment.times = [0, segment.release, segment.catch, 1];
      // Choose a side arc (and a detour for a hand) for the moving limb only.
      const jointKey = segment.step.limb.replace('Hand', 'Elbow').replace('Foot', 'Knee');
      let best = { cost: Infinity };
      const pathCost = (amplitude, detour) => {
        segment.arc = segment.side * amplitude; segment.handDetour = detour;
        let cost = Math.abs(amplitude) * (segment.intent ? .27 : .12) + (amplitude < 0 ? 1 : 0)
          + Math.abs(detour) * (segment.intent ? 1.1 : .75), peakTravel = 0, peakCollision = 0, prior = null;
        for (let i = 0; i <= 16; i++) {
          const t = segment.release + (segment.catch - segment.release) * i / 16;
          const pose = framePose(segment, t, true);
          const d = pose.diagnostics;
          cost += d.maxAngleViolationDeg ** 2 * 0.02 + d.articulationCost * 1.2 + d.maxSegmentResidual ** 2 * 100 + (segment.intent?40:12) * d.bodyCollision;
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
      if (segment.isHand && best.peakCollision > (segment.intent ? .18 : .35)) {
        for (const detour of [-5,5,-9,9])consider(best.amplitude,detour);
      }
      segment.arc = segment.side * (best.amplitude ?? 0);
      segment.handDetour = best.detour ?? 0;
      // Body track between the keyframes, sampled every 1/TRACK of the move:
      // interpolate the solved states, let each elbow (and a swinging knee)
      // pick its bend plane, nudge any sample that breaks a hard joint limit
      // back inside, then smooth lightly.
      const raw = [];
      for (let i = 0; i <= TRACK; i++) {
        const t = i / TRACK, v = hermite(segment.times, segment.states, t);
        const endpoint=segment.intent && (i===0 || i===TRACK);
        const incoming=segment.intent && i>0 ? raw[i-1] : null;
        const searched = endpoint ? {} : framePose(segment, t, true, v, false,incoming).bendOffsets || {};
        BEND_LIMBS.forEach((limb, k) => { if (Number.isFinite(searched[limb])) v[8 + k] = searched[limb]; });
        raw.push(v);
      }
      const repaired = raw.map((v, i) => segment.intent && (i===0 || i===TRACK) ? v
        : PosePhysics.repairState(v, (u) => framePose(segment, i / TRACK, true, u, true),120,Boolean(segment.intent)).v);
      segment.track = repaired.map((v, i) => (i === 0 || i === TRACK) ? v
        : v.map((x, c) => (repaired[i - 1][c] + 2 * x + repaired[i + 1][c]) / 4));
      if(segment.intent) {
        segment.track=optimizeWindow(segment,repaired,segment.track);
      }
    }
    function optimizeWindow(segment,repaired,smoothed) {
      // Keep the solved stances shared by adjacent moves. Penalize change in
      // joint velocity across the whole window using the actual IK positions.
      const weights={leftElbow:1,rightElbow:1,leftKnee:1,rightKnee:1,pelvis:.6,neck:.6};
      const tilt=overhangDeg*Math.PI/180, cos=Math.cos(tilt), sin=Math.sin(tilt);
      const height=(pose,key)=>pose.points[key].y*cos-pose.depth[key]*sin;
      function score(interpolate) {
        let cost=0,older=null,prior=null,previousAcceleration=null;
        const collisions=[];
        for(let i=0;i<=TRACK;i++) {
          const t=i/TRACK;
          const pose=framePose(segment,t,true,interpolate(t),true),d=pose.diagnostics;
          if (i>0 && i<TRACK && d.bodyCollision>.06) collisions.push(i);
          cost+=9*d.maxAngleViolationDeg**2+650*d.maxSegmentResidual**2+75*d.bodyCollision
            +500*Math.max(0,IK.FOOT_BELOW_HEAD-d.footClearance)**2+12*PosePhysics.wallPenalty(pose);
          if (segment.swing && prior && t>=.34 && t<segment.catch) {
            // Score the launch in the gravity frame, not along the wall.
            // Reward getting under the target while driving up, and avoid
            // shortcuts that pass through the mats to gain momentum.
            const up=(height(pose,'pelvis')-height(prior,'pelvis'))*25.4*TRACK/segment.jumpDuration;
            const lean=Math.atan2(pose.depth.neck-pose.depth.pelvis,pose.points.neck.y-pose.points.pelvis.y);
            const gap=.0254*Math.hypot(pose.points.neck.x-segment.to.x,pose.points.neck.y-segment.to.y,
              pose.depth.neck-(segment.to.z || 0));
            const grounded=Math.min(height(pose,'leftFoot'),height(pose,'rightFoot'))<0;
            cost-=Motion.launchReward(gap,up,lean,grounded);
          }
          if(older) {
            const acceleration={};
            for(const [key,weight] of Object.entries(weights)) {
              const a=older.points[key],b=prior.points[key],c=pose.points[key];
              const next=[c.x-2*b.x+a.x,c.y-2*b.y+a.y,pose.depth[key]-2*prior.depth[key]+older.depth[key]];
              acceleration[key]=next;
              cost+=weight*(next.reduce((sum,n)=>sum+2*n*n,0)+(previousAcceleration?
                next.reduce((sum,n,k)=>sum+2*(n-previousAcceleration[key][k])**2,0):0));
            }
            previousAcceleration=acceleration;
          }
          older=prior;prior=pose;
        }
        return {cost,collisions};
      }
      // Restrict optimization to blends of already solved nearby states;
      // checking whole-window curvature avoids frame-to-frame branch swaps.
      const twice=smoothed.map((v,i)=>i===0 || i===TRACK ? v
        : v.map((x,k)=>(smoothed[i-1][k]+2*x+smoothed[i+1][k])/4));
      const bendSmoothed=twice.map((v,i)=>i<2 || i>TRACK-2 ? v : v.map((x,k)=>{
        if(k<8 || k>=12)return x;
        return (twice[i-2][k]+4*twice[i-1][k]+6*x+4*twice[i+1][k]+twice[i+2][k])/16;
      }));
      const spring=Motion.springTrack(repaired, segment.swing ? segment.jumpDuration : segment.duration);
      const evaluate=track=>{
        const interpolate=Motion.bodySpline(track);
        return {track,interpolate,...score(interpolate)};
      };
      let best=[smoothed,repaired,twice,bendSmoothed,spring].map(evaluate)
        .reduce((best,next)=>next.cost<best.cost?next:best);
      // A smooth path can still sweep the forearm into the face or cross
      // the shins. Search alternate bend planes only at affected samples,
      // spread the correction over time, then rescore the complete move.
      if (best.collisions.length) {
        const changes=best.track.map(()=>[0,0,0,0]);
        for (const i of best.collisions) {
          const t=i/TRACK, v=best.interpolate(t);
          const penalty=pose=>{
            const d=pose.diagnostics;
            return 75*d.bodyCollision+9*d.maxAngleViolationDeg**2+650*d.maxSegmentResidual**2
              +12*PosePhysics.wallPenalty(pose)+d.articulationCost;
          };
          const base=framePose(segment,t,true,v,true);
          let lowest=penalty(base);
          const first=base.diagnostics.minArmClearance<0 ? 0 : 2;
          for(let k=first;k<first+2;k++) for(const delta of [-.32,.32,-.65,.65]) {
            const trial=v.slice();
            trial[8+k]+=delta;
            if(Math.abs(trial[8+k])>(first===0?2.2:1.4))continue;
            const cost=penalty(framePose(segment,t,true,trial,true))+delta**2;
            if(cost<lowest) {
              lowest=cost;
              changes[i].fill(0);
              changes[i][k]=delta;
            }
          }
        }
        const adjusted=best.track.map((v,i)=>{
          if(i===0 || i===TRACK)return v;
          const next=v.slice();
          for(let j=Math.max(1,i-2);j<=Math.min(TRACK-1,i+2);j++) {
            const weight=[6,4,1][Math.abs(j-i)]/16;
            for(let k=0;k<4;k++)next[8+k]+=changes[j][k]*weight;
          }
          return next;
        });
        const candidate=evaluate(adjusted);
        if(candidate.cost<best.cost && candidate.collisions.length<=best.collisions.length)best=candidate;
      }
      segment.interpolate=best.interpolate;
      return best.track;
    }
    function trackAt(segment, t) {
      if(segment.interpolate)return segment.interpolate(t);
      const position = clamp(t) * TRACK, i = Math.min(TRACK - 1, Math.floor(position)), f = position - i;
      const a = segment.track[i], b = segment.track[i + 1];
      return a.map((x, c) => x + (b[c] - x) * f);
    }
    // `state` overrides the body state; `fixedBends` uses its bend offsets as
    // given (otherwise elbows search near them for a comfortable plane).
    function framePose(segment, t, jointsOnly = false, state = null, fixedBends = Boolean(segment.track), incoming = null) {
      const v = state || (segment.track ? trackAt(segment, t) : hermite(segment.times, segment.states, t));
      const movement=segment.intent ? Motion.frame(segment.intent,segment.reference,t,segment.release,segment.catch) : null;
      const reachT = movement?.reach ?? ease((t - segment.release) / (segment.catch - segment.release));
      const airborne = t > segment.release && t < segment.catch;
      const clearance = Math.sin(Math.PI * (movement?.clearancePhase ?? reachT)) ** 2;
      let moving;
      if (airborne) {
        moving = {
          x: mix(segment.from.x, segment.to.x, reachT) + segment.arc * clearance,
          y: mix(segment.from.y, segment.to.y, reachT) + clearance * (segment.isHand ? segment.handDetour : 3.2 * segment.stride),
          z: mix(segment.from.z || 0, segment.to.z || 0, reachT)
            + (segment.isHand ? 2.4 : 2.4 + 1.2 * segment.highStep) * segment.stride * clearance,
          reachProfiles: [segment.fromProfile, segment.toProfile, reachT],
        };
        travellingGrip(segment, moving, reachT);
      } else moving = t <= segment.release ? segment.from : segment.to;
      frameMap.set('__moving_contact__', moving);
      const frameContacts = { ...segment.contacts, [segment.step.limb]: '__moving_contact__' };
      // Check the toe until it lands, then start locating the next hold
      // while weight is still transferring. Share the look across the seam.
      const previousMove=segments[segment.index - 1];
      const lastTarget=previousMove?.to ?? segment.from;
      const look=ease(t/Math.max(.12,segment.release*.88));
      const preview=segment.preview ?? segment.to;
      const startLook=previousMove?.preview ? .5 : 0;
      const nextLook=.5*ease((t-segment.catch)/(1-segment.catch));
      const aim=axis=>mix(mix(lastTarget[axis],segment.to[axis],mix(startLook,1,look)),preview[axis],nextLook);
      const gazeTarget={x:aim('x'),y:aim('y')};
      const motion = { movingLimb: segment.step.limb, supportFoot: segment.supportFoot, load: movement?.load??0, drive: movement?.drive??0, airborne,
        grip: 1 - wave(t, segment.release - 0.07, segment.release + 0.12, segment.catch + 0.05),
        fingerClosure: fingerClosure(segment, t), gazeTarget, attention: .52 + .48 * (movement?.attention ?? wave(t, 0, segment.release, 1)) };
      const { torso, space, bendOffsets: keyedBends } = PosePhysics.inputs(v);
      if (!jointsOnly) motion.gripAxes = reachT < .5 ? segment.startGrips : segment.endGrips;
      if(movement) {
        torso.x+=movement.x;torso.y+=movement.y;torso.theta+=movement.shoulderRoll;
        torso.hipTheta+=movement.hipRoll;
        space.depth+=movement.depth;space.hipYaw+=movement.hipYaw;space.chestYaw+=movement.chestYaw;
        space.activeRotation=Math.max(movement.load,movement.drive);
        motion.technique=segment.intent.technique;
        motion.activation=movement.activation;
        motion.spineFlex=movement.spineFlex;
        motion.spineSide=movement.spineSide;
      }
      if(segment.swing) {
        const swing=Motion.swingFrame(segment.swing,t,overhangDeg,segment.catch,segment.jumpDuration);
        motion.freeLimbs=Object.keys(swing.targets);
        motion.takeoff=swing.crouch>0 && t<segment.swing.off[0];
        motion.unsupported=swing.airborne;
        torso.x+=swing.x;torso.y+=swing.y;space.depth+=swing.depth;
        motion.spineFlex+=swing.bend;
        if (segment.swing.flight) motion.handGrip={ [segment.swing.flight.limb]:1-swing.open };
        if(motion.freeLimbs.length) {
          motion.swinging=true;
          motion.technique=segment.swing.flight ? 'dyno (approximate)' : 'jump and swing (approximate)';
          motion.supportFoot=motion.freeLimbs.includes(segment.supportFoot) ? null : segment.supportFoot;
          for(const [limb,target] of Object.entries(swing.targets)) {
            const key='__swing_'+limb;
            const anchor = segment.swing.flight?.anchor;
            if (limb === segment.swing.flight?.limb && anchor?.gripPatch) {
              target.gripPatch = { ...target, width: anchor.gripPatch.width, surface: anchor.gripPatch.surface, proximity: 1 - swing.open };
            }
            frameMap.set(key,target);
            frameContacts[limb]=key;
          }
        }
      }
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
        if(incoming)for(const [i,limb] of BEND_LIMBS.slice(0,2).entries()) {
          bendPriors[limb]=mix(keyedBends[limb],incoming[8+i],.55*Math.sin(Math.PI*t));
        }
        if (airborne && !segment.isHand) delete bendOffsets[segment.step.limb];
      }
      const { flag } = PosePhysics.inputs(v);
      const pose = IK.poseAt(torso, frameContacts, frameMap, { motion, jointsOnly, space: { ...space, flag }, overhangDeg, bendOffsets, bendPriors, physics: true });
      // A flagged foot carries no load at either end of its move.
      if ((segment.flagFrom && t <= segment.release) || (segment.flagTo && t >= segment.catch)) {
        pose.freeLimbs = [...(pose.freeLimbs || []), segment.step.limb];
      }
      pose.contactIds = t < segment.catch ? segment.contacts : segment.step.contacts;
      if(motion.swinging || airborne) {
        pose.contactIds={...pose.contactIds};
        for(const limb of motion.freeLimbs || [])pose.contactIds[limb]=null;
        if(airborne)pose.contactIds[segment.step.limb]=null;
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
      const t = phaseAtTime(times,low,high,localTime,Boolean(segment.intent));
      const pose = framePose(segment, t);
      if(segment.centers) {
        const first=Math.max(0,low-6),mid=low,last=Math.min(TIMING,low+6);
        const a=segment.centers[first],b=segment.centers[mid],c=segment.centers[last];
        const dt1=(times[mid]-times[first])/1000,dt2=(times[last]-times[mid])/1000;
        if(dt1>.018 && dt2>.018) {
          pose.motion.comVelocity=Object.fromEntries(['x','y','z'].map(axis=>[axis,.0254*(c[axis]-a[axis])/(dt1+dt2)]));
          pose.motion.comAcceleration=Object.fromEntries(['x','y','z'].map(axis=>[axis,.0508*((c[axis]-b[axis])/dt2-(b[axis]-a[axis])/dt1)/(dt1+dt2)]));
          pose.motion.rapid=Math.hypot(...Object.values(pose.motion.comAcceleration))>2.5;
        }
      }
      const phase = pose.motion?.unsupported ? 'all limbs airborne'
        : pose.motion?.swinging ? (t<segment.catch?'push and reach':t<.82?'swing':'return feet')
        : pose.motion?.takeoff && t<segment.release ? 'load for takeoff'
        : t < segment.release ? 'shift weight' : t < segment.catch
        ? segment.isHand ? (segment.dynamic && !staticReplay ? 'dynamic reach' : 'reach') : 'place foot' : 'settle';
      return { pose, stepIndex: segment.index, done: time >= total, phase, elapsed: time };
    }
    return { sample, duration: total, segments, keyframes: solved,
      warningMoves:segments.filter(segment=>segment.warningSamples>4).length };
  }
  function phaseAtTime(times,low,high,time,continuous) {
    const dt=times[high]-times[low],u=clamp((time-times[low])/dt);
    if(!continuous)return (low+u)/(times.length-1);
    const a=low>0 ? 2*dt/(times[high]-times[low-1]) : 1;
    const b=high<times.length-1 ? 2*dt/(times[high+1]-times[low]) : 1;
    const phase=low+(u**3-2*u*u+u)*a+(-2*u**3+3*u*u)+(u**3-u*u)*b;
    return clamp(phase/(times.length-1));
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
  return { create, createAsync, clock };
});

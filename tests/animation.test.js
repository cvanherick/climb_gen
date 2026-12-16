const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const Planner = require('../planner');
const Animation = require('../animation');
const Motion = require('../motion');
const IK = require('../ik');
const Board = require('../board_3d');

test('supported transfers follow the measured cadence with smooth release and placement',()=>{
  const move={technique:'foot placement',kind:'foot',geometry:[.7,.7],side:1,stride:.8,highStep:0};
  const hand={...move,kind:'hand',technique:'controlled reach'};
  assert.equal(Motion.transferProfile(move,{}),null);
  for(const technique of ['flag','foot recovery','deadpoint (approximate)']){
    assert.equal(Motion.transferProfile({...move,technique}),null);
  }
  move.transfer=Motion.transferProfile(move);
  assert.ok(move.transfer.ms>Motion.transferProfile(hand).ms);
  const {release,catch:end,duration}=Motion.timing(move,1400,move.transfer);
  assert.ok(0<release && release<end && end<1 && duration>0);
  const sample=t=>Motion.frame(move,null,t,release,end);
  assert.equal(sample(release).reach,0);
  assert.equal(sample(end).reach,1);
  assert.ok(sample(release+.0001).reach<1e-7 && 1-sample(end-.0001).reach<1e-7);
  const mid=sample((release+end)/2);
  assert.ok(mid.reach>.5 && mid.reach<.57 && mid.clearancePhase<mid.reach);
  for(let i=1;i<=100;i++)assert.ok(sample(i/100).reach>=sample((i-1)/100).reach);
});

test('damped body interpolation smooths a bend reversal and preserves both stances',()=>{
  const raw=Array.from({length:33},(_,i)=>[i/32, i===17 ? 1 : 0]);
  const filtered=Motion.springTrack(raw,1650);
  assert.ok(filtered[17][1]>0 && filtered[17][1]<.7);
  const sample=Motion.bodySpline(filtered);
  assert.deepEqual(sample(0),raw[0]);
  assert.deepEqual(sample(1),raw.at(-1));
  assert.ok(Math.abs(sample(.00001)[0])<1e-9);
  assert.ok(Math.abs(sample(.99999)[0]-1)<1e-9);
  const initial=sample(.42);
  sample(.97);
  assert.deepEqual(sample(.42),initial);
  const [x,v]=Motion.springStep(0,0,1,50,40);
  const steps=Motion.springStep(x,v,1,50,40);
  Motion.springStep(0,0,1,50,80).forEach((value,i)=>assert.ok(Math.abs(value-steps[i])<1e-10));
});

test('measured trunk and pelvis rotation follow the stepping side and disappear at contact boundaries',()=>{
  const move={kind:'foot',category:'high',technique:'high step',stride:.9,side:1};
  const prior=Motion.prior(move,true);
  const sample=(side,t)=>Motion.frame({...move,side},prior,t,.28,.78);
  assert.ok(prior.row.observations>=8);
  assert.ok(sample(1,.55).hipRoll>.01);
  assert.equal(sample(1,.55).hipRoll,-sample(-1,.55).hipRoll);
  assert.equal(sample(1,.55).shoulderRoll,-sample(-1,.55).shoulderRoll);
  for(const t of [0,1])assert.ok(Math.abs(sample(1,t).hipRoll)<1e-10);
});

test('launch scoring discourages pushing off the mat and caps the speed bonus',()=>{
  const score=(speed,onFloor)=>Motion.launchReward(.55,speed,-.4,onFloor);
  assert.ok(score(1,false)>score(0,false));
  assert.ok(score(2,true)<score(0,false));
  assert.equal(score(2,false),score(99,false));
});

test('a hand match lands on its own part of the hold and replay preparation can be cancelled', async () => {
  const placements = new Map([
    ['match', { x: -6, y: 67, z: 1.5, gripPatch: { x: -6, y: 67, z: 1.5, width: 6,
      hands: { leftHand: { x: -7.35 }, rightHand: { x: -4.65 } } } }],
    ['right', { x: 13, y: 63, z: 1 }], ['lf', { x: -9, y: 14, z: 1 }], ['rf', { x: 10, y: 17, z: 1 }],
  ]);
  const initialContacts = { leftHand: 'match', rightHand: 'right', leftFoot: 'lf', rightFoot: 'rf' };
  const contacts = { ...initialContacts, rightHand: 'match' };
  const initialPose = IK.solve(initialContacts, placements);
  const plan = { ok: true, initialContacts, initialPose, steps: [
    { id: 'match', limb: 'rightHand', contacts, pose: IK.solve(contacts, placements, initialPose.torso) },
  ] };
  const timeline = Animation.create(plan, placements);
  const expected = { x: -7.35, y: 67 };
  for (const progress of [0, .2, .5, .8, 1]) {
    assert.deepEqual(timeline.sample(timeline.duration * progress).pose.points.leftHand, expected);
  }
  assert.deepEqual(timeline.sample(timeline.duration).pose.points.rightHand, { x: -4.65, y: 67 });
  const job=new AbortController();
  const cancelled=await Animation.createAsync(plan,placements,{keyframes:timeline.keyframes,signal:job.signal,
    onProgress:()=>job.abort()});
  assert.equal(cancelled,null);
});

function fixture() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const data = context.window.CLIMBGEN_DATA;
  const placements = new Map(data.placements.map(p => [String(p.id), p]));
  const plan = Planner.plan({ holds: data.generated[0].holds.map(([id, role]) => ({ id, role })) }, placements, { maxExpanded: 500, beamWidth: 30, maxDepth: 24 });
  assert.ok(plan.ok, plan.reason);
  return { timeline: Animation.create(plan, placements), plan, placements };
}
test('sampled playback retains planted anchors, stable bend directions and fixed limb lengths without joint spikes', () => {
  const { timeline, plan, placements } = fixture();
  const probe = Animation.create(plan, placements, { probe: true });
  assert.equal(probe.frames, plan.steps.length * 3 + 1);
  assert.ok(Number.isFinite(probe.cost) && probe.clippingShare >= 0 && probe.clippingShare <= 1);
  let previous = null;
  let maxJointStep = 0;
  for (let t = 0; t < timeline.duration; t += 1000 / 60) {
    const frame = timeline.sample(t), pose = frame.pose, segment = timeline.segments[frame.stepIndex];
    const pelvis = Board.toWorld([pose.torso.x, pose.torso.y, pose.depth.pelvis]);
    assert.ok(pelvis[1] >= 4.499);
    assert.ok(pose.diagnostics.footClearance>=IK.FOOT_BELOW_HEAD-1e-6);
    const height=key=>Board.toWorld([pose.points[key].x,pose.points[key].y,pose.depth[key]])[1];
    for(const part of ['leftFoot','rightFoot','leftHeel','rightHeel','leftAnkle','rightAnkle']) {
      assert.ok(height('head')-height(part)>=IK.FOOT_BELOW_HEAD-1e-6);
    }
    for (const limb of Object.keys(segment.contacts)) {
      if (limb === segment.step.limb || segment.contacts[limb] == null) continue; // flagged foot
      const expected = placements.get(segment.contacts[limb]);
      assert.ok(Math.hypot(pose.points[limb].x - expected.x, pose.points[limb].y - expected.y) < 1e-9, `contact drift: ${limb}`);
      assert.equal(pose.depth[limb], 0, `planted contact lifted: ${limb}`);
    }
    assert.deepEqual(pose.bendDirections, plan.initialPose.bendDirections);
    assert.ok(pose.diagnostics.maxSegmentResidual < 0.01);
    const length = (a, b) => Math.hypot(pose.points[b].x - pose.points[a].x,
      pose.points[b].y - pose.points[a].y, pose.depth[b] - pose.depth[a]);
    for (const side of ['left', 'right']) {
      assert.ok(Math.abs(length(side + 'Shoulder', side + 'Elbow') - IK.DEFAULT_BODY.upperArm) < 0.01);
      assert.ok(Math.abs(length(side + 'Elbow', side + 'Wrist') - IK.DEFAULT_BODY.lowerArm) < 0.01);
      assert.ok(Math.abs(length(side + 'Hip', side + 'Knee') - IK.DEFAULT_BODY.upperLeg) < 0.01);
      assert.ok(Math.abs(length(side + 'Knee', side + 'Ankle') - IK.DEFAULT_BODY.lowerLeg) < 0.01);
      assert.ok(Math.abs(length(side + 'Foot', side + 'Heel') - IK.DEFAULT_BODY.footLength) < 0.01);
    }
    assert.ok(Math.abs(length('leftShoulder', 'rightShoulder') - IK.DEFAULT_BODY.shoulderWidth) < 0.01);
    if (previous) for (const key of Object.keys(pose.points)) {
      const a = pose.points[key], b = previous.points[key];
      maxJointStep = Math.max(maxJointStep, Math.hypot(a.x - b.x, a.y - b.y,
        (pose.depth[key] || 0) - (previous.depth[key] || 0)));
    }
    previous = pose;
  }
  assert.ok(maxJointStep < 1.55, `joint jump at 60fps: ${maxJointStep}`);
  for (const segment of timeline.segments.slice(1)) {
    const a = timeline.sample(segment.start - 0.01).pose;
    const b = timeline.sample(segment.start + 0.01).pose;
    for (const key of Object.keys(a.points)) assert.ok(Math.hypot(a.points[key].x - b.points[key].x, a.points[key].y - b.points[key].y) < 0.01, `move boundary snap: ${key}`);
  }
  const last = timeline.sample(timeline.duration);
  assert.ok(last.done);
  for (const [limb, id] of Object.entries(plan.finalContacts)) {
    if (id == null) continue; // flagged foot
    const expected = placements.get(id);
    assert.ok(Math.hypot(last.pose.points[limb].x - expected.x, last.pose.points[limb].y - expected.y) < 1e-9);
  }
  assert.deepEqual(timeline.sample(350).pose, timeline.sample(350).pose, 'seeking is deterministic');
});
test('pause, speed changes and background delays preserve playback time', () => {
  const clock = Animation.clock();
  clock.tick(0); clock.tick(50);
  assert.equal(clock.elapsed, 50);
  clock.pause();
  assert.equal(clock.tick(5000), 50, 'resume must retain the current move position');
  assert.equal(clock.tick(5050, 0.7), 85);
  assert.equal(clock.tick(5100, 1.4), 155);
  assert.equal(clock.tick(20000), 255, 'background tabs must not jump ahead seconds');
});

test('deadpoint preparation and hand acceleration differ from a controlled reach',()=>{
  const segment={step:{movementType:'reach'},isHand:true,flagFrom:false,flagTo:false,side:1,
    from:{x:0,y:60},to:{x:16,y:76},stride:.86,highStep:0};
  const supports=[{x:-12,y:57},{x:6,y:24}];
  const reach=Motion.describe(segment,supports,IK.DEFAULT_BODY.torsoLength);
  const deadpoint=Motion.describe({...segment,step:{movementType:'deadpoint-like'}},supports,IK.DEFAULT_BODY.torsoLength);
  assert.equal(deadpoint.technique,'deadpoint (approximate)');
  const timing=Motion.timing(deadpoint,1400);
  const early=Motion.frame(deadpoint,null,timing.release*.7,timing.release,timing.catch);
  assert.ok(early.load>.75 && early.attention>.8 && early.activation<.5);
  const mid=Motion.frame(deadpoint,null,.5,timing.release,timing.catch);
  assert.ok(mid.reach>Motion.frame(reach,null,.5,timing.release,timing.catch).reach);
  assert.equal(Motion.frame(deadpoint,null,timing.catch,timing.release,timing.catch).activation,0);
  assert.equal(Motion.frame(deadpoint,null,1,timing.release,timing.catch).activation,1);
  assert.ok(Motion.prior(reach,true));
  assert.equal(Motion.prior(reach,true,{schemaVersion:1}),null);
});

test('mirrored crossover uses the same normalized geometry with opposite torso turns',()=>{
  const right={step:{movementType:'cross-through'},isHand:true,side:1,stride:1,highStep:0,
    from:{x:14,y:55},to:{x:-8,y:68}};
  const left={...right,side:-1,from:{x:-14,y:55},to:{x:8,y:68}};
  const a=Motion.describe(right,[{x:12,y:23}],20),b=Motion.describe(left,[{x:-12,y:23}],20);
  assert.equal(a.technique,'crossover');
  assert.deepEqual(a.geometry,b.geometry);
  const ma=Motion.frame(a,null,.5,.24,.81),mb=Motion.frame(b,null,.5,.24,.81);
  assert.equal(ma.chestYaw,-mb.chestYaw);
  assert.equal(ma.shoulderRoll,-mb.shoulderRoll);
});

test('a jumping reach releases both feet, keeps the supporting hand, and returns to the same footholds',()=>{
  const placements={lh:{x:-10,y:61,z:1},rh:{x:9,y:57,z:1},
    target:{x:15,y:80,z:1},lf:{x:-10,y:23,z:1},rf:{x:12,y:22,z:1}};
  const initialContacts={leftHand:'lh',rightHand:'rh',leftFoot:'lf',rightFoot:'rf'};
  const landed={...initialContacts,rightHand:'target'};
  const initialPose=IK.solve(initialContacts,placements);
  const plan={ok:true,initialPose,initialContacts,steps:[{id:'target',limb:'rightHand',contacts:landed,
    movementType:'deadpoint-like',pose:IK.solve(landed,placements,initialPose.torso)}]};
  const timeline=Animation.create(plan,placements,{footCuts:true});
  const [segment]=timeline.segments;
  assert.ok(segment.swing);
  const samples=Array.from({length:90},(_,i)=>timeline.sample(timeline.duration*i/89));
  const flight=samples.find(frame=>frame.pose.freeLimbs?.includes('leftFoot')&&frame.pose.freeLimbs.includes('rightFoot')&&frame.pose.motion.airborne);
  assert.ok(flight,'both feet leave before the reaching hand catches');
  const {pose}=flight;
  assert.equal(pose.contactIds.leftFoot,null);
  assert.equal(pose.contactIds.rightFoot,null);
  assert.equal(pose.contactIds.rightHand,null);
  assert.deepEqual(pose.points.leftHand,{x:-10,y:61});
  assert.ok(flight.pose.depth.leftFoot>placements.lf.z);
  assert.ok(Math.max(...samples.map(frame=>frame.pose.depth.leftFoot))>placements.lf.z+3);
  assert.deepEqual(IK.contactEffort(pose).contacts.map(c=>c.limb),['leftHand']);
  for(const {pose:frame} of samples) {
    assert.ok(frame.diagnostics.footClearance>=IK.FOOT_BELOW_HEAD-.01);
    for(const limb of ['leftFoot','rightFoot']) {
      const toe=frame.points[limb];
      assert.ok(Board.toWorld([toe.x,toe.y,frame.depth[limb]])[1]>=0);
    }
  }
  assert.deepEqual(timeline.sample(timeline.duration).pose.contactIds,landed);
  assert.equal(timeline.sample(timeline.duration).pose.depth.rightFoot,placements.rf.z);
  const grounded=Animation.create(plan,placements,{keyframes:timeline.keyframes});
  assert.equal(grounded.segments[0].swing,undefined);
});

test('dynamic beta can leave all four holds and catch again, while static beta stays controlled',()=>{
  const {data,holdMap,geometry}=require('../scripts/beta_fixture').load();
  const route={holds:data.generated[44].holds.map(([id,role])=>({id,role}))};
  const plan=Planner.plan(route,holdMap,{maxExpanded:500,beamWidth:30,maxDepth:24});
  assert.ok(plan.ok,plan.reason);
  const mounts=Board.contactPlacements(holdMap,geometry);
  const dynamic=Animation.create(plan,mounts,{footCuts:true});
  const jump=dynamic.segments.find(segment=>segment.swing?.flight);
  assert.ok(jump,'a steep upward move has a feasible all-limb release');
  assert.ok(jump.dynoDemand.seconds>0 && jump.dynoDemand.catchBW[1]>=jump.dynoDemand.catchBW[0]);
  assert.ok(jump.dynoDemand.catchBW.every(Number.isFinite));
  assert.equal(typeof jump.dynoDemand.catchSupported,'boolean');
  const frames=Array.from({length:100},(_,i)=>dynamic.sample(jump.start+jump.duration*i/100));
  const airborne=frames.find(frame=>frame.phase==='all limbs airborne');
  const loading=frames.find(frame=>frame.phase==='load for takeoff');
  assert.ok(airborne && loading);
  assert.ok(Object.values(airborne.pose.contactIds).every(id=>id===null));
  assert.deepEqual(IK.contactEffort(airborne.pose).contacts,[]);
  assert.ok(Math.abs(airborne.pose.diagnostics.jointAnglesDeg.lumbar-loading.pose.diagnostics.jointAnglesDeg.lumbar)>1);
  assert.ok(airborne.pose.diagnostics.footClearance>=IK.FOOT_BELOW_HEAD-.05);
  const caught=frames.find(frame=>frame.elapsed>airborne.elapsed && frame.pose.contactIds[jump.step.limb]===jump.step.contacts[jump.step.limb]);
  assert.ok(caught,'the reaching hand catches the planned hold');
  const approach = frames.filter(frame => frame.elapsed < caught.elapsed).at(-1).pose;
  const limb = jump.step.limb;
  assert.equal(approach.contactIds[limb], null);
  assert.equal(approach.gripPatches[limb].surface, mounts.get(String(jump.step.id)).gripPatch.surface);
  assert.ok(approach.motion.fingerClosure < 1, 'pads are still opening around the lip on approach');
  const settled=dynamic.sample(jump.start+jump.duration-.01).pose;
  assert.equal(settled.motion.fingerClosure, 1);
  for(const side of ['left','right']) {
    const foot=settled.feet[side],limb=side+'Foot';
    const toe=Board.toWorld([foot.toe.x,foot.toe.y,settled.depth[limb]]);
    const ball=Board.toWorld([foot.ball.x,foot.ball.y,foot.ball.z]);
    assert.ok(ball[1]>=toe[1]+.59,'the downturned toe is below the ball of the shoe');
    const hold=mounts.get(String(settled.contactIds[limb]));
    if(hold) assert.deepEqual([foot.toe.x,foot.toe.y,settled.depth[limb]],[hold.x,hold.y,hold.z]);
  }
  const controlled=Animation.create(plan,mounts,{keyframes:dynamic.keyframes,footCuts:true,staticReplay:true});
  assert.ok(controlled.segments.every(segment=>!segment.swing));
  assert.equal(controlled.segments[jump.index].intent.technique,'controlled reach');
});

test('a hand reach shifts weight off the hand before release, and a foot lifts between raised hold surfaces', () => {
  const wall = {
    lh: { x: -14, y: 75 }, rh: { x: 12, y: 74 }, lf: { x: -12, y: 10 },
    rf: { x: 13, y: 12 }, nextHand: { x: 21, y: 82 }, nextFoot: { x: -5, y: 23 },
  };
  const initial = { leftHand: 'lh', rightHand: 'rh', leftFoot: 'lf', rightFoot: 'rf' };
  const hand = { ...initial, rightHand: 'nextHand' }, foot = { ...hand, leftFoot: 'nextFoot' };
  const depths = { lh: 1.2, rh: 1.8, lf: 0.8, rf: 0.9, nextHand: 2.4, nextFoot: 1.4 };
  const stance = { x: 0, y: 38, theta: 0, hipTheta: 0 };
  const pose = contacts => IK.poseAt(stance, contacts, wall);
  const raised = Object.fromEntries(Object.entries(wall).map(([key, p]) => [key, { ...p, z: depths[key] }]));
  const plan = {
    ok: true, initialPose: pose(initial), initialContacts: initial,
    steps: [{ limb: 'rightHand', id: 'nextHand', contacts: hand, pose: pose(hand) },
      { limb: 'leftFoot', id: 'nextFoot', contacts: foot, pose: pose(foot) }],
  };
  const timeline = Animation.create(plan, raised);
  const [reach, step] = timeline.segments;
  const sample = (segment, t) => timeline.sample(segment.start + t * segment.duration).pose;
  const before=sample(reach,1-1e-6).motion.gazeTarget;
  const after=sample(step,1e-6).motion.gazeTarget;
  assert.ok(Math.hypot(before.x-after.x,before.y-after.y)<.001);
  assert.ok(before.y<reach.to.y && before.y>step.to.y);
  assert.ok(Math.abs(sample(step,step.release).motion.gazeTarget.y-step.to.y)<.001);
  const loaded = sample(reach, reach.release - 0.01), airborne = sample(reach, 0.5);
  assert.deepEqual(loaded.points.rightHand, wall.rh);
  assert.equal(loaded.depth.rightHand, depths.rh);
  // Physics keyframes: before letting go, the body balances on the other three
  // contacts (the moving hand carries no load); the next stance holds as well.
  const release = timeline.keyframes.moves[0].release.report;
  assert.ok(release.forceResidual < 0.03 && release.torqueResidual < 0.5, `release balance ${release.forceResidual}`);
  assert.deepEqual(release.contacts.map(c => c.limb).sort(), ['leftFoot', 'leftHand', 'rightFoot']);
  assert.ok(timeline.keyframes.moves.every(m => m.settled.report.balanced), 'settled stances hold statically');
  assert.ok(airborne.motion.airborne && airborne.motion.grip < 0.5);
  assert.equal(airborne.contactIds.rightHand, null, 'a moving hand has released its old hold');
  assert.ok(airborne.depth.rightHand > depths.nextHand);
  const closed=sample(reach,1).hands.right.digits;
  const open=airborne.hands.right.digits;
  assert.equal(closed.length,5);
  for(const [i,digit] of closed.entries()) {
    assert.ok(digit.angles.some((angle,j)=>angle>open[i].angles[j]+3),`${digit.name} actively curls after the catch`);
    for(let j=1;j<digit.joints.length;j++) {
      const length=chain=>Math.hypot(...['x','y','z'].map(axis=>chain[j][axis]-chain[j-1][axis]));
      assert.ok(Math.abs(length(digit.joints)-length(open[i].joints))<1e-6);
    }
  }
  // The planted shoe keeps its toe on the hold while the hand moves.
  assert.deepEqual(airborne.points.rightFoot, wall.rf);
  assert.equal(airborne.depth.rightFoot, depths.rf);
  const stepping = sample(step, (step.release + step.catch) / 2);
  assert.equal(stepping.motion.supportFoot, 'rightFoot');
  assert.deepEqual(stepping.points.rightFoot, wall.rf);
  assert.equal(stepping.depth.rightFoot, depths.rf);
  assert.ok(stepping.depth.leftFoot > depths.nextFoot);
  assert.ok(stepping.points.leftFoot.y > (wall.lf.y + wall.nextFoot.y) / 2 + 1);
  assert.deepEqual(sample(step, 1).points.leftFoot, wall.nextFoot);
  assert.equal(sample(step, 1).depth.leftFoot, depths.nextFoot);
  const balance = IK.supportForces(stepping);
  const gravity = Board.toWorld(Object.values(balance.gravity));
  assert.ok(Math.abs(gravity[2]) < 1e-9 && Math.abs(gravity[1] + 1) < 1e-9);
  assert.deepEqual(balance.contacts.map(c => c.limb), ['leftHand', 'rightHand', 'rightFoot']);
  assert.ok(balance.contacts.every(({ limb, force }) => limb.endsWith('Foot') ? force.z >= 0 : force.z <= 0));
  assert.ok(Number.isFinite(balance.forceResidual) && Number.isFinite(balance.torqueResidual));
  const effort = IK.contactEffort(stepping);
  assert.deepEqual(effort.contacts.map(c => c.limb), ['leftHand', 'rightHand', 'rightFoot'], 'the swinging foot carries no load');
});

test('the legacy scripted stance stays available for comparison', () => {
  const { placements } = fixture();
  // The scripted stance needs both feet on holds: plan without flags.
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-mirror-40.js'), 'utf8'), context);
  const plan = Planner.plan({ holds: context.window.CLIMBGEN_DATA.generated[0].holds.map(([id, role]) => ({ id, role })) }, placements,
    { maxExpanded: 500, beamWidth: 30, maxDepth: 24, allowFlags: false });
  const legacy = Animation.create(plan, placements, { legacy: true });
  assert.equal(legacy.keyframes, undefined);
  const frame = legacy.sample(legacy.duration / 2).pose;
  assert.ok(!frame.physics && frame.diagnostics.maxSegmentResidual < 0.01);
});

test('hold forces oppose gravity and its turning moment in a supported hang', () => {
  const pose = {
    diagnostics: { centerOfMass: { x: 0, y: 45, z: 17.5 } },
    points: { leftHand: { x: -12, y: 55 }, rightHand: { x: 12, y: 55 },
      leftFoot: { x: -12, y: 25 }, rightFoot: { x: 12, y: 25 } },
    depth: { leftHand: 1, rightHand: 1, leftFoot: 1, rightFoot: 1 },
  };
  const balance = IK.supportForces(pose);
  assert.ok(balance.forceResidual < 0.06);
  assert.ok(balance.torqueResidual < 1);
  assert.ok(balance.contacts.filter(c => c.limb.endsWith('Foot')).every(c => c.force.y > 0.06));
  const range=IK.forceRanges(pose,balance);
  assert.ok(range.scenarios>1);
  assert.ok(range.rows.some(row=>row.max-row.min>1));
  assert.ok(range.rows.every(row=>row.min<=row.percent && row.percent<=row.max && row.max<=200));
  assert.equal(IK.forceRanges(pose,{...balance,forceResidual:.8}),null);
});

test('a mapped grip anchors the hand and force at the same hold patch',()=>{
  const placements=new Map([
    ['lh',{x:-12,y:57,z:1,gripPatch:{x:-11.3,y:57.7,z:1,width:2}}],
    ['rh',{x:12,y:56,z:1,gripPatch:{x:12.2,y:57,z:1,width:4}}],
    ['lf',{x:-11,y:12,z:1}],['rf',{x:12,y:12,z:1}],
  ]);
  const contacts={leftHand:'lh',rightHand:'rh',leftFoot:'lf',rightFoot:'rf'};
  const pose=IK.poseAt({x:0,y:37,theta:0},contacts,placements,
    {space:{depth:15,pitch:-.24,hipYaw:0,chestYaw:0}});
  assert.deepEqual(pose.points.leftHand,{x:-11.3,y:57.7});
  const reactions=IK.supportForces(pose);
  assert.deepEqual(reactions.contacts[0].origin,{x:-11.3,y:57.7,z:1});
  assert.ok(pose.diagnostics.jointAnglesDeg.leftDigit2PIP>pose.diagnostics.jointAnglesDeg.rightDigit2PIP);
  assert.ok(pose.diagnostics.jointAnglesDeg.leftWrist>1);
  assert.ok(pose.hands.left.fingers.every(chain=>chain.every(point=>Number.isFinite(point.z))));
  const digits=pose.hands.left.digits;
  assert.deepEqual(digits.map(digit=>digit.name),['thumb','index','middle','ring','little']);
  assert.ok(digits.every(digit=>Math.abs(Math.hypot(...digit.dorsal)-1)<1e-8));
  const lengths=digits.map(digit=>digit.joints.slice(1).reduce((sum,p,index)=>{
    const q=digit.joints[index];
    return sum+Math.hypot(p.x-q.x,p.y-q.y,p.z-q.z);
  },0));
  assert.ok(lengths[2]>lengths[1] && lengths[1]>lengths[4] && lengths[4]>lengths[0]);
  assert.notDeepEqual(digits[1].angles,digits[2].angles);
});

test('a cross-body grip clears the head and neck without moving the hand', () => {
  const placements = {
    lh: { x: 2, y: 57, z: 1 }, rh: { x: 14, y: 66, z: 1 },
    lf: { x: -8, y: 15, z: 1 }, rf: { x: 11, y: 16, z: 1 },
  };
  const contacts = { leftHand: 'lh', rightHand: 'rh', leftFoot: 'lf', rightFoot: 'rf' };
  const pose = IK.poseAt({ x: 0, y: 38, theta: -0.23 }, contacts, placements,
    { space: { depth: 8, pitch: -0.24, hipYaw: 0, chestYaw: 0 } });
  assert.ok(pose.diagnostics.minArmClearance > 1);
  assert.ok(pose.diagnostics.maxSegmentResidual < 0.01);
  assert.deepEqual(pose.points.leftHand, { x: 2, y: 57 });
  assert.equal(pose.depth.leftHand, 1);
});

test('a high toe near the pelvis is stepped onto like a steep stair: knee above the foot, thigh untwisted', () => {
  const placements = {
    lh: { x: -10, y: 59, z: 1 }, rh: { x: 12, y: 64, z: 1 },
    lf: { x: -1, y: 40, z: 1 }, rf: { x: -10, y: 18, z: 1 },
  };
  const contacts = { leftHand: 'lh', rightHand: 'rh', leftFoot: 'lf', rightFoot: 'rf' };
  const pose = IK.poseAt({ x: 0, y: 38, theta: -0.2 }, contacts, placements,
    { space: { depth: 9, pitch: -0.24, hipYaw: 0.16, chestYaw: 0 }, physics: true, bendOffsets: { leftFoot: 0, rightFoot: 0 } });
  const height = key => Board.toWorld([pose.points[key].x, pose.points[key].y, pose.depth[key]])[1];
  assert.ok(height('leftKnee') > height('leftFoot') + 2, 'the knee rises above the high foot');
  assert.equal(pose.diagnostics.highFootViolation,0,'a viable high step can pass above the hip line');
  const rotation = pose.diagnostics.jointAnglesDeg.leftHipRotation;
  assert.ok(rotation > -50 && rotation < 75, `hip rotation ${rotation}`);
  assert.ok(pose.diagnostics.maxSegmentResidual < 0.01);
  assert.deepEqual(pose.points.leftFoot, { x: -1, y: 40 });
  assert.equal(pose.depth.leftFoot, 1);
});

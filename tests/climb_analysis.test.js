const test = require('node:test');
const assert = require('node:assert/strict');
const Calibration = require('../analysis/calibration');
const Video = require('../analysis/video_player');
const Model = require('../analysis/analysis_model');
const PoseSource = require('../analysis/pose_source');
const WholeBodyPose = require('../analysis/whole_body_pose');
const Reconstruction = require('../analysis/reconstruction');
const Physics = require('../pose_physics');
const { prepareReview } = require('../scripts/import_tb2_reviews.cjs');
const Feedback = require('../analysis/feedback_engine');
const IK = require('../ik');
const Board = require('../board_3d');

const square=[{x:.1,y:.1},{x:.9,y:.1},{x:.9,y:.9},{x:.1,y:.9}];
const projectCorners=[[.12,.05],[.9,.18],[.78,.8],[.16,.91]].map(([x,y])=>({x,y}));
const point=(x,y,z=0)=>({x,y,z,confidence:.98});
const close=(actual,expected,epsilon=1e-7)=>assert.ok(Math.abs(actual-expected)<epsilon,`${actual} != ${expected}`);

test('Cruxes caches restore matching image and world samples and reject another clip',()=>{
  const pose=Array.from({length:33},()=>({x:.5,y:.5,z:0,visibility:.9,presence:.8}));
  const clip={name:'tb2.mp4',size:914,width:640,height:480,duration:1};
  const cache={cache_version:1,video:{file_name:clip.name,file_size_bytes:clip.size,width:clip.width,height:clip.height,fps:12,frame_count:12},
    frames:Array(12).fill(pose),world_frames:Array(12).fill(pose)};
  cache.frames[5]=null;cache.world_frames[5]=null;
  const rows=PoseSource.importCruxes(cache,clip,{start:.25,end:.75});
  assert.equal(rows[0].t,.25);
  assert.equal(rows.at(-1).t,.75);
  assert.equal(rows[2].image,null);
  assert.equal(rows[0].world[0].confidence,.8);
  assert.throws(()=>PoseSource.importCruxes(cache,{...clip,size:915},{start:0,end:1}),/does not match/);
});

test('pose association survives detector reordering and leaves a gap instead of switching people',()=>{
  function person(x) {
    const image=Array.from({length:33},()=>({x,y:.5,visibility:.94,presence:.95}));
    for(const k of [11,12])image[k].y=.36;
    for(const k of [23,24])image[k].y=.58;
    return image;
  }
  const follow=PoseSource.selectClimber(), climber=person(.42), bystander=person(.88);
  assert.equal(follow({landmarks:[climber,bystander]},0).image,climber);
  const next=person(.44);
  assert.equal(follow({landmarks:[bystander,next]},.08).image,next);
  assert.equal(follow({landmarks:[bystander]},.16).image,null);
  assert.equal(follow({landmarks:[next,bystander]},.24).image,next);
});

test('visible limb trajectories skip occlusions and report tracking coverage separately',()=>{
  const frames=[0,.1,.2,.3,.4,.5,.6].map((t,i)=>({t,image:i>=2&&i<=5?null:{
    pelvis:point(.3,.5),neck:point(.3,.4),leftHand:point(.3+t,.3),rightHand:point(.4,.3),
  }}));
  const segments=PoseSource.trail(frames,'leftHand',.6,1);
  assert.equal(segments.length,1);
  close(segments[0].speed,1);
  assert.deepEqual(PoseSource.coverage(frames,{end:.7}),{torso:43,hands:43,feet:0,gap:{start:.2,end:.6}});
});

test('whole-body SimCC bins map through a padded crop into the original video',()=>{
  const image=Array.from({length:33},()=>point(.08,.42));
  image[11]=point(.04,.3); image[24]=point(.16,.62);
  const crop=WholeBodyPose.cropFor(image,720,1280);
  assert.ok(crop.x<0);
  close(crop.width/crop.height,192/256);
  const x=new Float32Array(133*384),y=new Float32Array(133*512);
  x[99*384+192]=.8; y[99*512+384]=.7;
  const tip=WholeBodyPose.decode(x,y,crop)[99];
  close(tip.x,(crop.x+crop.width*.5)/720);
  close(tip.y,(crop.y+crop.height*.75)/1280);
  close(tip.score,.7);
  assert.throws(()=>WholeBodyPose.decode(x,new Float32Array(64),crop),/Unexpected/);
});

test('whole-body tracking refines visible contacts only when it matches the tracked torso',()=>{
  const image=Array.from({length:33},()=>point(.5,.5));
  for(const [index,x,y] of [[11,.43,.3],[12,.57,.3],[23,.45,.55],[24,.55,.55],[15,.4,.31]])image[index]=point(x,y);
  const body=Array(133).fill(null);
  for(const [a,b] of [[11,5],[12,6],[23,11],[24,12],[15,9]])body[b]={...image[a],score:.8};
  body[99]={x:.38,y:.27,score:.8};body[103]={x:.39,y:.26,score:.8};
  body[107]={x:.8,y:.4,score:.22};
  const ends=WholeBodyPose.contactPoints(image,body,720/1280);
  assert.deepEqual(Object.keys(ends),['leftHand']);
  close(ends.leftHand.x,.385);
  const smoothed=Model.smooth([{t:0,image,world:image,contactPoints:ends}])[0];
  close(smoothed.image.leftHand.x,.385);
  close(smoothed.world.leftHand.x,.472);
  assert.equal(WholeBodyPose.contactPoints(image,body.map(p=>p && {...p,x:p.x+.32}),720/1280),null);
  body[15]={...image[27],score:.8};body[17]={x:.52,y:.53,score:.7};
  assert.equal(WholeBodyPose.contactPoints(image,body,720/1280).leftFoot,undefined);
  image[31]={...image[31],confidence:.3};
  close(WholeBodyPose.contactPoints(image,body,720/1280).leftFoot.x,.52);
});

test('four board corners define a reversible projective calibration',()=>{
  const calibration=Calibration.calibrate(projectCorners,1.33);
  const projected=calibration.project(-72,144);
  close(projected.x,.12);close(projected.y,.05);
  const image=calibration.project(13,93);
  const board=calibration.unproject(image.x,image.y);
  close(board.x,13);close(board.y,93);
  assert.deepEqual(calibration.lift(image.x,image.y,0),[board.x,board.y,0]);
  assert.ok(calibration.lift(image.x,image.y,18).every(Number.isFinite));
  const raised=calibration.project(13,93,18);
  const [x,y]=calibration.lift(raised.x,raised.y,18);
  close(x,13); close(y,93);
  assert.throws(()=>Calibration.calibrate([square[0],square[2],square[1],square[3]]),/clockwise/);
});

test('corner marks can be entered in either row or perimeter order after the upper left',()=>{
  const [upperLeft,upperRight,lowerRight,lowerLeft]=projectCorners;
  for (const marks of [[upperLeft,upperRight,lowerLeft,lowerRight],[upperLeft,lowerLeft,lowerRight,upperRight]]) {
    const ordered=Calibration.orderCorners(marks);
    assert.deepEqual(ordered,projectCorners);
    assert.deepEqual(Calibration.calibrate(ordered).project(72,144),Calibration.calibrate(projectCorners).project(72,144));
  }
  assert.throws(()=>Calibration.orderCorners([upperLeft,upperRight,lowerLeft,upperRight]),/distinct outside corners/);
  assert.throws(()=>Calibration.orderCorners([upperLeft,upperRight,lowerLeft]),/all four corners/);
});

test('timestamps, smoothing, visibility, and missing observations survive pose sampling',()=>{
  const raw=(t,x,visibility=.98)=>({t,image:Array.from({length:33},()=>({x,y:.4,z:0,visibility})),world:null});
  const frames=Model.smooth([raw(0,.1),raw(.086,.37,.4),raw(.17,.31),{t:.255,image:null,world:null},raw(.345,.44)]);
  assert.equal(frames[1].t,.086);
  assert.equal(frames[1].image.head.confidence,.4);
  assert.ok(frames[1].image.head.x<.37);
  assert.equal(Model.sample(frames,.086).kind,'observed');
  const between=Model.sample(frames,.128);
  assert.equal(between.kind,'interpolated');
  close(between.image.head.x,(frames[1].image.head.x+frames[2].image.head.x)/2);
  assert.equal(Model.sample(frames,.22),null);
});

test('stationary confident end effectors attach to the calibrated board, and edits replace only the chosen interval',()=>{
  const calibration=Calibration.calibrate(square);
  const holds=new Map([['11',{x:-16,y:48}],['22',{x:8,y:60}]]);
  const pin=(id)=>({...calibration.project(holds.get(id).x,holds.get(id).y),confidence:.96});
  const frames=Array.from({length:24},(_,i)=>({t:i/12,image:i===10 ? null : {
    leftHand:i<9?pin('11'):pin('22'),rightFoot:{...pin('11'),confidence:.2},
  }}));
  const contacts=Model.detectContacts(frames,calibration,holds,{},2);
  assert.deepEqual(contacts.map(c=>[c.id,c.limb]),[['11','leftHand'],['22','leftHand']]);
  const changed=Model.editContacts(contacts,{limb:'leftHand',id:'22',start:.25,end:.5});
  assert.equal(Model.contactAt(changed,.35)[0].source,'manual');
  assert.equal(Model.contactAt(changed,.15)[0].id,'11');
  assert.equal(Model.contactAt(changed,.6)[0].id,'11');
  const removed=Model.editContacts(changed,{limb:'leftHand',id:null,start:.25,end:.5});
  assert.equal(Model.contactAt(removed,.3).length,0);
  const stances=Model.contactStances(removed,2);
  assert.deepEqual(stances.find(row=>row.start===.25),{start:.25,end:.5,contacts:{}});
  assert.throws(()=>Model.editContacts(contacts,{limb:'leftHand',start:1,end:.5}));
});

test('mass weighting and time derivatives follow the observed trajectories',()=>{
  const base={head:point(4,1),pelvis:point(4,2),neck:point(4,2)};
  for(const side of ['left','right']) for(const key of ['Shoulder','Elbow','Wrist','Hand','Hip','Knee','Ankle','Heel','Foot'])base[side+key]=point(4,2);
  const center=Model.centerOfMass(base);
  close(center.x,4); assert.ok(center.y<2 && center.y>1.9);
  const frames=[0,.08,.17,.25,.34,.42,.5].map(t=>({t,image:Object.fromEntries(Object.entries(base).map(([key,p])=>[key,{...p,x:p.x+.35*t}]))}));
  const metrics=Model.motion(frames);
  close(metrics[3].velocity.x,.35);
  close(metrics[3].acceleration.x,0);
  assert.equal(Model.centerOfMass({head:point(0,0)}),null);
});

test('a fitted body retains confirmed contacts and uses the supplied height',()=>{
  const calibration=Calibration.calibrate(square);
  const world={pelvis:point(0,0),neck:point(0,-.42),head:point(0,-.65)};
  for(const [side,sign] of [['left',-1],['right',1]]) {
    for(const [key,x,y,z] of [['Shoulder',.19,-.42,0],['Elbow',.32,-.5,-.05],['Wrist',.24,-.69,-.13],['Hand',.23,-.76,-.15],
      ['Hip',.13,0,0],['Knee',.27,.29,-.24],['Ankle',.23,.61,-.16],['Heel',.23,.67,-.16],['Foot',.22,.68,-.29]]) {
      world[side+key]=point(x*sign,y,z);
    }
  }
  const image=Object.fromEntries(Object.entries(world).map(([key,p])=>[key,point(.5+p.x*.28,.56+p.y*.28)]));
  const holds=new Map([['1',{x:-11,y:102,z:1.7}],['2',{x:11,y:102,z:1.7}]]);
  const contacts=[{limb:'leftHand',id:'1',confidence:1},{limb:'rightHand',id:'2',confidence:1}];
  const pose=Reconstruction.fit({image,world},calibration,contacts,holds,174);
  assert.deepEqual(pose.points.leftHand,{x:-11,y:102});
  assert.equal(pose.depth.leftHand,1.7);
  assert.ok(pose.diagnostics.centerOfMass.z>0);
  assert.ok(pose.boneError<1.6);
  const shorter=Reconstruction.fit({image,world},calibration,contacts,holds,150);
  assert.ok(Math.abs(pose.points.leftHip.x-pose.points.rightHip.x)>Math.abs(shorter.points.leftHip.x-shorter.points.rightHip.x)+.7);

  const saved = {
    schemaVersion: 1, board: { layout: 'TB2 Mirror', sizeInches: [144, 144], angleDeg: 40 },
    video: { name: 'fixture.mp4', width: 720, height: 720, duration: 2 },
    climber: { heightCm: 174 }, calibration: { corners: square },
    frames: [{ t: 0.2, image, world }, { t: 0.6, image: null, world: null }, { t: 1.1, image, world }],
    edits: [{ limb: 'leftHand', id: '1', start: 0, end: 1 }],
    contacts,
  };
  const source = { dataset: 'Fixture', license: 'fixture permission', participant_group: 'test',
    rights: { training_permitted: true } };
  const reviewed = prepareReview({ sequence_id: 'review-test', source }, saved, holds);
  assert.equal(reviewed.source.board.angleDeg, 40);
  assert.deepEqual(reviewed.frames.map(f => f.t_sec), [0.2, 1.1]);
  assert.deepEqual(reviewed.frames[0].contacts, { left_hand: { hold_id: '1' } });
  close(reviewed.frames[0].joints_world_m.leftHand[2], 1.7 * 0.0254);
  assert.deepEqual(reviewed.frames[1].contacts, {});
  assert.throws(() => prepareReview({ sequence_id: 'review-test', source: { ...source, rights: {} } }, saved, holds),
    /training permission/);
});

test('static forces balance gravity, retain bounded loads, and suppress unreliable frames',()=>{
  const profile={pull:{x:0,y:-1},toleranceDeg:65,gripType:'jug',strength:.9,kind:'hand',verified:true};
  const holds=new Map([['lh',{x:-12,y:90,z:1,profile}],['rh',{x:12,y:90,z:1,profile}],['lf',{x:-10,y:30,z:1}],['rf',{x:10,y:30,z:1}]]);
  const stance={leftHand:'lh',rightHand:'rh',leftFoot:'lf',rightFoot:'rf'};
  const fitted=Physics.poseFor([0,56,25,-.35,0,0,0,0,0,0,0,0,.44,.44],stance,holds);
  const center={...IK.spatialCenterOfMass(fitted.points,fitted.depth),confidence:.98};
  const pose={...fitted,diagnostics:{centerOfMass:center},quality:.88,boneError:.1,contactLimbIds:Object.keys(stance)};
  const contacts=Object.entries(stance).map(([limb,id])=>({limb,id,start:0,end:1,confidence:.9}));
  const motion={center,speed:.01,acceleration:{x:0,y:0}};
  const estimate=Reconstruction.estimate(pose,contacts,holds,motion);
  assert.equal(estimate.status,'Estimated static balance');
  close(Board.toWorld(Object.values(estimate.balance.gravity))[1],-1);
  assert.ok(estimate.balance.forceResidual<.065);
  assert.ok(estimate.balance.torqueResidual<1);
  for(const c of estimate.balance.contacts) assert.ok(Math.hypot(...Object.values(c.force))<1.8);
  assert.ok(estimate.balance.contacts.filter(c=>c.limb.endsWith('Hand')).every(c=>c.force.y>0));
  assert.equal(Reconstruction.estimate(pose,contacts,holds,{...motion,speed:.25}).balance,undefined);
  assert.equal(Reconstruction.estimate(pose,contacts,holds,null).balance,undefined);
  assert.equal(Reconstruction.estimate(pose,contacts,holds,motion,null,.02).status,'Contact transition');
  assert.equal(Reconstruction.estimate(pose,[contacts[0]],holds,motion).balance,undefined);
  const misplaced={...pose,diagnostics:{centerOfMass:{...center,x:140}}};
  assert.equal(Reconstruction.estimate(misplaced,contacts,holds,motion).balance,undefined);
  const samples=[.1,.2,.3,.4].map(t=>({t,key:'stance',pose,forces:estimate}));
  const report=Reconstruction.summarize(samples,contacts,holds);
  assert.equal(report.rows.length,4);
  assert.equal(report.supported,4);
  assert.ok(report.hand.limb.endsWith('Hand') && report.hand.low<report.hand.load && report.hand.load<report.hand.high);
  assert.ok(report.hand.sustained>=.29);
  assert.match(report.hand.direction,/Down/);
  assert.deepEqual(Reconstruction.summarize([samples[0],samples[1],{...samples[3],key:'new stance'}],contacts,holds).rows,[]);
});

test('rule-based review reports a timestamped probable hand regrip',()=>{
  const contacts=[
    {limb:'rightHand',id:'21',start:.0,end:.6,confidence:.8},
    {limb:'rightHand',id:'21',start:.9,end:1.5,confidence:.7},
  ];
  const events=Feedback.analyze([],[],contacts,true);
  assert.equal(events[0].category,'Possible regrip');
  assert.equal(events[0].start,.6);
  assert.equal(events[0].end,.9);
  assert.equal(events[0].confidence,.7);
});

class FixtureVideo extends EventTarget {
  constructor(pts) { super(); this.pts=pts; this.callbacks=new Map(); this.last=0; this.clock=0; this.readyState=2; this.duration=1; }
  pause() {}
  requestVideoFrameCallback(fn) { this.callbacks.set(++this.last,fn); return this.last; }
  cancelVideoFrameCallback(id) { this.callbacks.delete(id); }
  get currentTime() { return this.clock; }
  set currentTime(t) {
    this.clock=t;this.seeking=true;
    queueMicrotask(()=>{
      this.seeking=false;
      this.dispatchEvent(new Event('seeked'));
      const mediaTime=this.pts.filter(p=>p<=t).at(-1)??0;
      const pending=[...this.callbacks.values()]; this.callbacks.clear();
      for(const callback of pending)callback(0,{mediaTime});
    });
  }
}
test('analysis can prepare a video when only metadata arrives until the first seek',async()=>{
  const video=new EventTarget();
  video.currentTime=0; video.readyState=0;
  Object.defineProperty(video,'src',{set(){
    video.readyState=1;
    video.dispatchEvent(new Event('loadedmetadata'));
  }});
  const signal=new AbortController().signal;
  await Video.loadMetadata(video,'blob:fixture',signal);
  const decoded=Video.seekDecoded(video,0,signal);
  video.readyState=2;
  video.dispatchEvent(new Event('loadeddata'));
  assert.deepEqual(await decoded,{time:0,presented:false});
});

test('cancelling metadata preparation releases its listeners',async()=>{
  const video=new EventTarget(), controller=new AbortController();
  const pending=Video.loadMetadata(video,'blob:fixture',controller.signal);
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
});

test('frame navigation and all dependent views use presented timestamps on variable frame rate footage',async()=>{
  const video=new FixtureVideo([0,.027,.091,.145,.244,.342]);
  const seen=[];
  const player=Video.attach(video,(t,meta)=>seen.push({t,...meta}));
  player.seek(.12);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(seen.at(-1),{t:.091,presented:true,sampled:false});
  await player.step(1,[0,.08,.16,.24]);
  close(player.time,.145);
  assert.equal(seen.at(-1).presented,true);
  await player.step(-1,[0,.08,.16,.24]);
  close(player.time,.091);
});

test('motion metrics do not cross missing or low-confidence frames',()=>{
  const raw=(t,x,visibility=.98)=>({t,image:Array.from({length:33},()=>({x,y:.4,z:0,visibility})),world:null});
  const frames=Model.smooth([raw(0,.1),raw(.08,.2),{t:.16,image:null},raw(.24,.6),raw(.32,.7)]);
  const rows=Model.motion(frames);
  assert.equal(Model.motionAt(rows,Model.sample(frames,.15),.15),null);
  assert.equal(rows[2].speed,null);
  assert.equal(rows[1].acceleration,null);
  assert.equal(rows[3].acceleration,null);
  const weak=Model.smooth([raw(0,.1,.4),raw(.08,.2,.4),raw(.16,.3,.4)]);
  assert.equal(Model.motion(weak)[1].velocity,null);
});

test('stepping without presented frame metadata reports use of a sample timestamp',async()=>{
  const video=new FixtureVideo([]);
  video.requestVideoFrameCallback=undefined;
  const seen=[];
  const player=Video.attach(video,(t,meta)=>seen.push({t,...meta}));
  player.seek(.2);
  await new Promise(resolve=>setImmediate(resolve));
  await player.step(1,[.13,.25,.37]);
  assert.deepEqual(seen.at(-1),{t:.25,presented:false,sampled:true});
});

const Saved = require('../analysis/session');

test('review files restore trusted inputs, including legacy full-clip exports',()=>{
  const points=Object.fromEntries(Model.poseKeys.map(key=>[key,{x:.5,y:.5,z:0,confidence:.9}]));
  const video={name:'climb.mp4',width:1080,height:1920,duration:12.5,size:60000,fingerprint:'clip-a'};
  const holds=new Map([['304',{}]]);
  const input={
    schemaVersion:1, board:Saved.board, video, climber:{heightCm:183}, range:{start:4,end:8},
    sampling:{targetFps:12,tracker:'Cruxes landmark cache',execution:'import'},
    frames:[{t:4.04,image:points,world:null},{t:4.13,image:null,world:null}],
    calibration:{corners:square}, edits:[{limb:'leftHand',id:'304',start:4,end:5}],
    reconstruction:[{forces:{confidence:1}}], poseCoverage:1,reviewTime:5.5,
  };
  const result=Saved.restore(input,{...video,name:'renamed.mp4'},holds);
  assert.deepEqual(result.session.range,{start:4,end:8});
  assert.deepEqual(result.session.edits,input.edits);
  assert.deepEqual(result.session.frames,input.frames);
  assert.deepEqual(result.corners,square);
  assert.equal(result.resumeTime,5.5);
  assert.equal(result.session.reconstruction,undefined);
  assert.equal(result.session.poseCoverage,.5);
  assert.equal(result.session.sampling.tracker,'Cruxes landmark cache');
  assert.throws(()=>Saved.restore(input,{...video,fingerprint:'clip-b'},holds),/different video/);
  assert.throws(()=>Saved.restore({...input,range:{start:5,end:8}},video,holds),/timestamps/);
  assert.throws(()=>Saved.restore({...input,frames:input.frames.toReversed()},video,holds),/timestamps/);
  assert.throws(()=>Saved.restore({...input,edits:[{...input.edits[0],id:'invalid'}]},video,holds),/correction/);
  assert.throws(()=>Saved.restore({...input,frames:[{...input.frames[0],image:{}}]},video,holds),/landmarks/);
  const legacy={...input,range:undefined,video:{name:video.name,width:video.width,height:video.height,duration:video.duration}};
  assert.deepEqual(Saved.restore(legacy,video,holds).session.range,{start:0,end:video.duration});
});

test('analysis bounds reject reversed and tiny segments and accept short full clips',()=>{
  assert.throws(()=>Saved.range(8,4,10),/range/);
  assert.throws(()=>Saved.range(4,4.1,10),/range/);
  assert.deepEqual(Saved.range(0,.14,.14),{start:0,end:.14});
  assert.deepEqual(Saved.range(4.01,8.27,10),{start:4.01,end:8.27});
});

test('review navigation includes uncertain automatic contacts and excludes confirmed corrections',()=>{
  const uncertain={limb:'leftHand',id:'30',confidence:.58,source:'automatic'};
  assert.deepEqual(Model.contactsToReview([uncertain,{...uncertain,confidence:.9},{...uncertain,source:'manual'}]),[uncertain]);
});

test('move review connects a selected reach, its coaching note, and a grounded comparison', () => {
  const Review = require('../analysis/move_review');
  const Planner = require('../planner');
  const coordinates = { s:[-10,36], r:[10,39], l:[-12,8], f:[11,12], n:[-12,54], b:[3,21] };
  const holds = new Map(Object.entries(coordinates).map(([id,[x,y]]) => [id,{id,x,y}]));
  const contact = (limb,id,start,end,confidence=.9,source='automatic') => ({limb,id,start,end,confidence,source});
  const contacts = [contact('leftHand','s',.3,1),contact('leftHand','n',1.15,2.1),
    contact('rightHand','r',.2,2.2),contact('leftFoot','l',.2,2.2),contact('rightFoot','f',.2,2.2),
    contact('rightFoot','b',2.3,3),contact('leftHand','r',4.5,5)];
  const note = {category:'Lateral hip swing',start:.87,end:1.2,confidence:.7};
  const moments = Review.moments({contacts,events:[note],start:.2,end:5});
  assert.equal(moments.length,1);
  const move = moments[0];
  assert.equal(move.arrival,1.15);
  assert.deepEqual(move.notes,[note]);
  assert.ok(move.start>=.2 && move.end>move.arrival);
  const request = Review.comparisonRequest(move,contacts);
  assert.equal(request.target,'n');
  const option = Planner.compareReach(request,holds,{heightCm:175});
  assert.equal(option.holdId,'b');
  assert.equal(option.catchContacts.leftHand,'n');
  assert.equal(option.catchContacts.rightHand,'r');
  const uncertain=Review.moments({contacts:contacts.map(c=>c.id==='n'?{...c,confidence:.42}:c),start:0,end:5})[0];
  assert.equal(uncertain.confidence,'uncertain');
  assert.equal(Review.comparisonRequest(uncertain,contacts),null);
});

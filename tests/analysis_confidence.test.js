const test=require('node:test');
const assert=require('node:assert/strict');
const Model=require('../analysis/analysis_model');
const Feedback=require('../analysis/feedback_engine');
const Review=require('../analysis/move_review');
const Reconstruction=require('../analysis/reconstruction');

const pin={x:0,y:0,confidence:1};
const calibration={project:(x,y)=>({x,y}),unproject:(x,y)=>({x,y})};
const frames=times=>times.map(t=>({t,image:{leftHand:pin}}));
const contact=(limb,id,start,end)=>({limb,id,start,end,confidence:.9,source:'automatic'});

test('reacquisition after dropped frames does not imply continuous support or a regrip',()=>{
  const holds=new Map([['1',pin]]);
  for(const clip of [frames([0,.1,.2,.6,.7,.8]),[...frames([0,.1,.2]),{t:.3,image:null},...frames([.4,.5,.6])]]){
    const contacts=Model.detectContacts(clip,calibration,holds);
    assert.equal(contacts.length,2);
    assert.equal(Model.contactAt(contacts,.3).length,0);
    assert.deepEqual(Feedback.analyze(clip,[],contacts,true),[]);
    const moments=Review.moments({contacts:[contacts[0],{...contacts[1],id:'2'},contact('rightHand','3',0,1)],
      frames:clip,start:0,end:1});
    assert.equal(moments[0].confidence,'uncertain');
  }
});

test('equally plausible holds stay in the review queue',()=>{
  const holds=new Map([['1',pin],['2',pin]]);
  const contacts=Model.detectContacts(frames([0,.1,.2,.3]),calibration,holds);
  assert.equal(Model.contactsToReview(contacts).length,1);
});

test('only continuous steady samples contribute to a load peak',()=>{
  const contacts=[contact('leftHand','1',0,1)];
  const forces={balance:{contacts:[{limb:'leftHand',force:{x:.1,y:.3,z:0}}]}};
  const samples=[.10,.18,.26,.34].map((t,i)=>({t,key:'stance',forces:i===2?{status:'Motion unclear'}:forces}));
  const report=Reconstruction.summarize(samples,contacts,new Map());
  assert.equal(report.supported,3);
  assert.equal(report.hand,null);
  const pose={quality:.8,boneError:1,diagnostics:{unseenLimbs:['leftFoot']}};
  const motion={center:pin,speed:0,acceleration:{x:0,y:0}};
  assert.equal(Reconstruction.estimate(pose,[...contacts,contact('rightHand','2',0,1)],new Map(),motion).status,
    'Contact confidence too low');
});

test('a pause reaching the clip end is reported with its duration, without bridging gaps',()=>{
  const clip=frames(Array.from({length:41},(_,i)=>i/10));
  const motion=clip.map(({t})=>({t,center:pin,speed:0}));
  const contacts=[contact('leftHand','1',0,5),contact('rightHand','2',0,5)];
  const [pause]=Feedback.analyze(clip,motion,contacts,true);
  assert.equal(pause.end,4);
  assert.match(pause.observation,/4.0 seconds/);
  clip[20].image=null;
  assert.deepEqual(Feedback.analyze(clip,motion,contacts,true),[]);
});

test('a swinging free foot alone is not evidence of a foot cut',()=>{
  const clip=frames([0,.1,.2,.3,.4,.5,.6]);
  for(const frame of clip)Object.assign(frame.image,{leftFoot:pin,rightFoot:{...pin,x:frame.t}});
  const motion=clip.map(({t})=>({t,center:pin,speed:.03}));
  const contacts=[contact('leftHand','1',0,1),contact('leftFoot','2',0,.2),contact('leftFoot','3',.6,1)];
  assert.deepEqual(Feedback.analyze(clip,motion,contacts,true),[]);
  clip[3].image.leftFoot={...pin,x:.1};
  assert.equal(Feedback.analyze(clip,motion,contacts,true)[0].category,'Possible foot cut');
});

test('editing a rounded time range leaves no sub-frame contact or reverse move',()=>{
  const original=contact('leftHand','102',1/12,7/12);
  const edit={limb:'leftHand',id:'108',start:.083,end:.583};
  const updated=Model.editContacts([original],Model.preciseEdit(edit,original));
  assert.equal(updated.length,1);
  assert.equal(updated[0].start,original.start);
  assert.equal(updated[0].end,original.end);
  assert.equal(updated[0].id,'108');
  assert.deepEqual(Review.moments({contacts:updated,start:0,end:1}),[]);
  assert.equal(Model.preciseEdit({...edit,end:.482},original).end,.482);
  assert.equal(Model.preciseEdit({...edit,limb:'rightHand'},original).start,.083);
});

test('on-video contact correction picks the displayed hold with depth and ignores distant taps',()=>{
  const map=new Map([['front',{x:.3,y:.4,z:.1}],['back',{x:.41,y:.4,z:0}]]);
  const camera={project:(x,y,z)=>({x:x+z,y})};
  assert.equal(Model.projectedHold({x:.4,y:.4},camera,map,330,600),'front');
  assert.equal(Model.projectedHold({x:.41,y:.4},camera,map,330,600),'back');
  assert.equal(Model.projectedHold({x:.9,y:.4},camera,map,330,600),null);
});

test('tracking review exposes missing timestamps even when every available sample looks clear',()=>{
  const source=require('../analysis/pose_source');
  const poses=[0,.1,2,2.1].map(t=>({t,image:{neck:pin,pelvis:pin}}));
  assert.deepEqual(source.coverage(poses,{start:0,end:2.1}).gap,{start:.1,end:2});
  assert.deepEqual(source.coverage(poses.slice(2),{start:0,end:2.1}).gap,{start:0,end:2});
  assert.deepEqual(source.coverage(poses.slice(0,2),{start:0,end:2.1}).gap,{start:.1,end:2.1});
});

test('before and after hip review uses a continuous visible rise without board calibration',()=>{
  const frames=Array.from({length:13},(_,i)=>({t:i/10,image:{pelvis:{...pin,y:.8-i*.012},neck:{...pin,y:.6-i*.012}}}));
  const options={frames,start:0,end:1.2};
  const [rise]=Review.moments(options);
  assert.equal(rise.type,'rise');
  assert.equal(rise.path.length,11);
  assert.ok(rise.arrival-rise.time>=.78);
  assert.equal(Review.comparisonRequest(rise,[]),null);
  frames[6].image.neck.confidence=.1;
  assert.deepEqual(Review.moments(options),[]);
  frames.splice(5,3);
  assert.deepEqual(Review.moments(options),[]);
});

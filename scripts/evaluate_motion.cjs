/* Paired TB2 replay benchmark. The three modes share one plan and keyframes. */
const {performance}=require('node:perf_hooks');
const {writeFileSync}=require('node:fs');
const Fixture=require('./beta_fixture');
const Planner=require('../planner');
const Board=require('../board_3d');
const Physics=require('../pose_physics');
const Animation=require('../animation');
const IK=require('../ik');

const flags=Object.fromEntries(process.argv.slice(2).map(arg=>arg.replace(/^--/,'').split('=')));
const N=flags.routes?flags.routes.split(',').map(Number):Array.from({length:36},(_,i)=>10*Math.floor(i/3)+[0,4,8][i%3]);
const fps=30,period=1000/fps;
const jointNames=['leftElbow','rightElbow','leftKnee','rightKnee','pelvis','neck'];
const percentile=(values,fraction)=>{
  if(!values.length)return null;
  values.sort((a,b)=>a-b);
  return values[Math.floor(fraction*(values.length-1))];
};
const distance=(a,b)=>Math.hypot(...a.map((x,i)=>x-b[i]));
const vector=(pose,key)=>[pose.points[key].x,pose.points[key].y,pose.depth[key]];
const inchToMm=25.4;
const pack=(n,digits=4)=>n==null?null:Number(n.toFixed(digits));
function measure(timeline,anchors) {
  let contacts=0,maxDrift=0,maxBone=0,wallFrames=0,collisionFrames=0,limitFrames=0,aboveHead=0;
  const changes=[], accelerations=[], jerks=[];
  let prior=null,oldVelocity=null,oldAcceleration=null,count=0,sampleTime=0;
  for(let t=0;t<=timeline.duration;t+=period) {
    const started=performance.now();
    const frame=timeline.sample(t),pose=frame.pose,d=pose.diagnostics;
    sampleTime+=performance.now()-started;
    const limbs=pose.contactIds??{};
    for(const [limb,id] of Object.entries(limbs)) {
      if(id==null || (pose.motion?.airborne&&limb===pose.motion.movingLimb))continue;
      const h=IK.contactAnchor(limb,anchors.get(String(id)));
      if(h) { maxDrift=Math.max(maxDrift,distance([h.x,h.y,h.z],vector(pose,limb))*inchToMm);contacts++; }
    }
    maxBone=Math.max(maxBone,d.maxSegmentResidual*inchToMm);
    if(d.footClearance<IK.FOOT_BELOW_HEAD-.05)aboveHead++;
    if(d.maxAngleViolationDeg>1)limitFrames++;
    if(d.bodyCollision>.1)collisionFrames++;
    if(jointNames.some(k=>pose.depth[k]<0))wallFrames++;
    const now=jointNames.map(k=>vector(pose,k));
    if(prior) {
      const velocity=now.map((row,i)=>row.map((x,j)=>(x-prior[i][j])*.0254*fps));
      changes.push(...velocity.map(v=>Math.hypot(...v)));
      if(oldVelocity) {
        const acc=velocity.map((row,i)=>row.map((x,j)=>(x-oldVelocity[i][j])*fps));
        accelerations.push(...acc.map(v=>Math.hypot(...v)));
        if(oldAcceleration)jerks.push(...acc.map((row,i)=>distance(row,oldAcceleration[i])*fps));
        oldAcceleration=acc;
      }
      oldVelocity=velocity;
    }
    prior=now;
    count++;
  }
  return {frames:count,contacts,maxContactDriftMm:pack(maxDrift),maxBoneErrorMm:pack(maxBone),
    limitFrames,wallFrames,collisionFrames,aboveHead,
    jointSpeed95Mps:pack(percentile(changes,.95)),jointAcceleration95Mps2:pack(percentile(accelerations,.95)),
    jointJerk95Mps3:pack(percentile(jerks,.95)),sampleMs:pack(sampleTime/count),
    match:timeline.segments.filter(segment=>segment.reference).length,durationSec:pack(timeline.duration/1000,2)};
}
const {data,holdMap,geometry}=Fixture.load();
const anchors=Board.contactPlacements(holdMap,geometry);
const modes={baseline:{procedural:true},primitives:{references:false},references:{}};
if(flags.nearest!==undefined || process.argv.includes('--nearest'))modes.nearest={references:'nearest'};
const rows=[];
let peakRss=process.memoryUsage.rss();
for(const index of N) {
  const candidate=data.generated[index];
  if(!candidate)throw new Error(`No bundled route ${index}`);
  const problem={holds:candidate.holds.map(([id,role])=>({id,role}))};
  const plan=Planner.plan(problem,holdMap,{maxExpanded:500,beamWidth:30,maxDepth:24});
  if(!plan.ok) {rows.push({index,grade:candidate.source.grade,reason:plan.reason});continue;}
  const keyframes=Physics.solvePlanSync(plan,anchors);
  const row={index,grade:candidate.source.grade,moves:plan.steps.length,
    techniques:[...new Set(plan.steps.map(s=>s.movementType))],modes:{}};
  for(const [name,options] of Object.entries(modes)) {
    const started=performance.now();
    const timeline=Animation.create(plan,anchors,{keyframes,...options});
    row.modes[name]={compileMs:pack(performance.now()-started,1),...measure(timeline,anchors)};
    peakRss=Math.max(peakRss,process.memoryUsage.rss());
  }
  rows.push(row);
  console.error(`Route ${index} analyzed (${rows.length} of ${N.length})`);
}
const complete=rows.filter(row=>row.modes);
const metrics=Object.fromEntries(Object.keys(modes).map(name=>{
  const selected=complete.map(row=>row.modes[name]);
  const max=key=>Math.max(0,...selected.map(row=>row[key]));
  const sum=key=>selected.reduce((n,row)=>n+row[key],0);
  const median=key=>pack(percentile(selected.map(row=>row[key]),.5));
  return [name,{frames:sum('frames'),contacts:sum('contacts'),limitFrames:sum('limitFrames'),wallFrames:sum('wallFrames'),
    collisionFrames:sum('collisionFrames'),aboveHead:sum('aboveHead'),references:sum('match'),
    maxDriftMm:max('maxContactDriftMm'),maxBoneErrorMm:max('maxBoneErrorMm'),medianRouteJerk95:median('jointJerk95Mps3'),
    medianRouteAcceleration95:median('jointAcceleration95Mps2'),medianRouteSpeed95:median('jointSpeed95Mps'),
    medianCompileMs:median('compileMs'),medianSampleMs:median('sampleMs'),medianDurationSec:median('durationSec')}];
}));
const report={requested:N.length,completed:complete.length,fps,peakNodeRssMiB:pack(peakRss/1024**2,1),metrics,rows};
if(flags.out)writeFileSync(flags.out,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({requested:report.requested,completed:report.completed,peakNodeRssMiB:report.peakNodeRssMiB,metrics},null,2));

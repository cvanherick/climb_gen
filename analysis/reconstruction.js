/* Single-camera body fitting against video landmarks and board anchors. */
(function (root) {
  const M = root.ClimbGenAnalysisModel || require('./analysis_model');
  const IK = root.ClimbGenIK || require('../ik');
  const magnitude = f => Math.hypot(f.x,f.y,f.z);
  const delta = (a,b) => a.map((x,i)=>x-b[i]);
  function fit(frame, calibration, contacts, holds, height, depthHint) {
    if (!frame?.image || !frame.world || !calibration) return null;
    const p=frame.image, w=frame.world;
    if (Math.min(M.confidence(p.pelvis),M.confidence(p.neck))<.33) return null;
    const quality = Object.values(p).reduce((sum,q)=>sum+M.confidence(q),0)/Object.keys(p).length;
    const size=height/2.54;
    // Normalize the model's metric skeleton to the user's height using
    // stable segment lengths. Outlier frames stay close to the metric prior.
    const dist=(a,b)=>magnitude({ x:w[a].x-w[b].x,y:w[a].y-w[b].y,z:w[a].z-w[b].z });
    const proportion=[['neck','pelvis',.288],['leftHip','leftKnee',.248],['rightHip','rightKnee',.248],
      ['leftKnee','leftAnkle',.246],['rightKnee','rightAnkle',.246]];
    const factors=proportion.map(([a,b,f])=>size*f/Math.max(.01,dist(a,b))).sort((a,b)=>a-b);
    const scale=M.clamp(factors[2],29,52);
    const relative = Object.fromEntries(Object.keys(w).map(key=>[key,
      calibration.relative(w[key].x-w.pelvis.x,w[key].y-w.pelvis.y,w[key].z-w.pelvis.z).map(x=>x*scale)]));
    const locks = new Map();
    const depthVotes=[];
    for (const c of contacts) {
      const h=IK.contactAnchor(c.limb,holds.get(c.id));
      if (!h || !relative[c.limb] || !M.reliableContact(c) || (c.source!=='manual' && M.confidence(p[c.limb])<.55)) continue;
      locks.set(c.limb,[h.x,h.y,h.z??0]);
      depthVotes.push((h.z??0)-relative[c.limb][2]);
    }
    depthVotes.sort((a,b)=>a-b);
    const inferredDepth=depthVotes.length ? depthVotes[Math.floor(depthVotes.length/2)] : 13;
    const depth=M.clamp(depthHint==null ? inferredDepth : M.lerp(depthHint,inferredDepth,.45),4,36);
    const center=calibration.lift(p.pelvis.x,p.pelvis.y,depth);
    const goals={};
    const positions={};
    for (const [key,q] of Object.entries(p)) {
      const offset=relative[key];
      const predicted=center.map((x,i)=>x+offset[i]);
      const ray=calibration.lift(q.x,q.y,Math.max(1,predicted[2]));
      goals[key]=predicted.map((x,i)=>M.lerp(x,ray[i],.68*M.confidence(q)));
      positions[key]=locks.get(key)?.slice() ?? goals[key].slice();
    }
    const bones=[['leftHip','rightHip',.16],['leftShoulder','rightShoulder',.22]];
    for (const side of ['left','right']) for (const [a,b,length] of [
      ['Shoulder','Elbow',.183],['Elbow','Wrist',.154],['Wrist','Hand',.057],
      ['Shoulder','Hip',.29],['Hip','Knee',.248],['Knee','Ankle',.246],
      ['Ankle','Foot',.082],['Heel','Foot',.108],['Ankle','Heel',.043],
    ]) bones.push([side+a,side+b,length]);
    for (let pass=0;pass<30;pass++) {
      if (pass<16) for (const [key,target] of Object.entries(goals)) if (!locks.has(key)) {
        positions[key]=positions[key].map((x,i)=>M.lerp(x,target[i],.13*M.confidence(p[key])));
      }
      for (const [a,b,length] of bones) {
        const u=positions[a],v=positions[b],axis=delta(v,u),d=Math.hypot(...axis);
        const wa=locks.has(a)?0:1,wb=locks.has(b)?0:1;
        if (d<1e-5 || wa+wb===0) continue;
        const correction=(d-length*size)/(d*(wa+wb));
        for (let i=0;i<3;i++) { u[i]+=wa*axis[i]*correction; v[i]-=wb*axis[i]*correction; }
        u[2]=Math.max(.6,u[2]); v[2]=Math.max(.6,v[2]);
        // Planted contacts stay fixed, including on shallow holds.
        if (!wa) u[2]=locks.get(a)[2];
        if (!wb) v[2]=locks.get(b)[2];
      }
    }
    positions.pelvis=positions.leftHip.map((x,i)=>(x+positions.rightHip[i])/2);
    positions.neck=positions.leftShoulder.map((x,i)=>(x+positions.rightShoulder[i])/2);
    const landmarks=Object.fromEntries(Object.entries(positions).map(([key,[x,y,z]])=>
      [key,{x,y,z,confidence:M.confidence(p[key])}]));
    const centerOfMass=M.centerOfMass(landmarks);
    if (!centerOfMass) return null;
    const fitError=Math.sqrt(Object.keys(goals).reduce((sum,key)=>sum+Math.hypot(...delta(positions[key],goals[key]))**2,0)/Object.keys(goals).length);
    const boneError=Math.max(...bones.map(([a,b,length])=>Math.abs(Math.hypot(...delta(positions[a],positions[b]))-length*size)));
    const points=Object.fromEntries(Object.entries(landmarks).map(([key,{x,y}])=>[key,{x,y}]));
    const jointDepth=Object.fromEntries(Object.entries(landmarks).map(([key,{z}])=>[key,z]));
    const unseenLimbs=M.limbs.filter(limb=>!locks.has(limb) && M.confidence(p[limb])<.55);
    return {points,depth:jointDepth,depthHint:depth,quality:M.clamp(quality-fitError/size*1.6,.05,.88),fitError,boneError,
      diagnostics:{centerOfMass,unseenLimbs}, contactLimbIds:[...locks.keys()]};
  }
  function forcePose(pose,active,holds) {
    const points={...pose.points};
    for (const c of active) {
      const profile=holds.get(c.id)?.profile;
      points[c.limb]={...points[c.limb],profile:profile?.verified && !profile.unknown ? profile : null};
    }
    return {...pose,points,freeLimbs:M.limbs.filter(limb=>!active.some(c=>c.limb===limb))};
  }
  function supportsLoad(balance,active) {
    return Boolean(balance && balance.contacts.length===active.length && balance.forceResidual<=.08
      && balance.torqueResidual<=2.2 && balance.contacts.every(c=>c.magnitude<=1.8));
  }
  function estimate(pose, active, holds, motion, previous, time, aspect=1) {
    if (!(pose?.quality>=.51) || !(pose.boneError<=4.5) || !(motion?.center?.confidence>=.59)) {
      return {status:'Pose confidence too low'};
    }
    if (![motion.speed,motion.acceleration?.x,motion.acceleration?.y].every(Number.isFinite)) return {status:'Motion unclear'};
    if (motion.speed>.15 || Math.hypot(motion.acceleration.x*aspect,motion.acceleration.y)>.8) return {status:'Moving too quickly for static forces'};
    // An unseen limb may still be supporting weight outside the inferred stance.
    if (pose.diagnostics.unseenLimbs?.length || active.length<2 || active.some(c=>!M.reliableContact(c) || !pose.contactLimbIds.includes(c.limb))) {
      return {status:'Contact confidence too low'};
    }
    const wallAngle=40*Math.PI/180;
    if (['leftFoot','rightFoot'].some(limb=>!active.some(c=>c.limb===limb) && pose.points[limb]
      && pose.points[limb].y*Math.cos(wallAngle)-pose.depth[limb]*Math.sin(wallAngle)<3)) {
      return {status:'Possible support off the board'};
    }
    if (Number.isFinite(time) && active.some(c=>time-c.start<.07 || c.end-time<.07)) {
      return {status:'Contact transition'};
    }
    const balance=IK.contactEffort(forcePose(pose,active,holds),{warm:previous,centerOfMass:pose.diagnostics.centerOfMass});
    if (!balance) return {status:'No usable body fit'};
    const residual='Force '+balance.forceResidual.toFixed(2)+' BW · Torque '+balance.torqueResidual.toFixed(1)+' BW·in';
    if (!supportsLoad(balance,active)) return {status:'No reliable static balance',residual};
    return { status:'Estimated static balance', residual, balance,
    };
  }
  function build(frames,motion,calibration,contacts,holds,height,aspect=1) {
    let prior, depth;
    return frames.map((frame,i)=>{
      if (i && frame.t-frames[i-1].t>.21) prior=depth=undefined;
      const active=M.contactAt(contacts,frame.t);
      const pose=fit(frame,calibration,active,holds,height,depth);
      depth=pose?.depthHint;
      const key=active.map(c=>c.limb+':'+c.id).sort().join(',');
      const forces=estimate(pose,active,holds,motion[i],prior?.key===key ? prior.coefficients : null,frame.t,aspect);
      if (forces.balance) {
        const {coefficients,...balance}=forces.balance;
        prior={key,coefficients}; forces.balance=balance;
      } else prior=null;
      return {t:frame.t,key,pose,forces};
    });
  }

  function direction(force) {
    const threshold=.32*magnitude(force);
    if (threshold<.02) return 'Light contact';
    const axes=[[force.x,'Left','Right'],[force.y,'Down','Up'],[force.z,'Into wall','Away from wall']];
    return axes.sort((a,b)=>Math.abs(b[0])-Math.abs(a[0])).filter(([v])=>Math.abs(v)>=threshold)
      .map(([v,negative,positive])=>v<0?positive:negative).join(' · ');
  }

  function loadRange(sample,contact,contacts,holds,focalKnown) {
    const {pose,forces,t}=sample;
    const base=forces.balance.contacts.find(c=>c.limb===contact.limb);
    const active=M.contactAt(contacts,t), input=forcePose(pose,active,holds);
    const center=pose.diagnostics.centerOfMass;
    const depthError=focalKnown ? 2 : 4;
    const cases=[{loadPreference:{limb:contact.limb,weight:.35}},{loadPreference:{limb:contact.limb,weight:3}},
      {centerOfMass:{...center,z:center.z-depthError}},{centerOfMass:{...center,z:center.z+depthError}}];
    const readings=[magnitude(base.force)];
    for (const scenario of cases) {
      const estimate=IK.contactEffort(input,{centerOfMass:center,...scenario});
      if (supportsLoad(estimate,active)) readings.push(magnitude(estimate.contacts.find(c=>c.limb===contact.limb).force));
    }
    return {load:readings[0],low:Math.min(...readings),high:Math.max(...readings),scenarios:readings.length,
      direction:direction(base.force)};
  }

  function summarize(samples,contacts,holds,focalKnown=false) {
    const series=new Map(), limits=new Map();
    let supported=0;
    for (const [index,sample] of samples.entries()) {
      if (!sample.forces.balance) {
        const reason=sample.forces.status;
        limits.set(reason,(limits.get(reason)??0)+1);
        continue;
      }
      supported++;
      for (const contact of M.contactAt(contacts,sample.t)) {
        const force=sample.forces.balance.contacts.find(c=>c.limb===contact.limb);
        if (!force) continue;
        const key=contact.limb+':'+contact.id;
        if (!series.has(key)) series.set(key,[]);
        series.get(key).push({index,sample,contact,load:magnitude(force.force)});
      }
    }
    const continuous=(a,b)=>b.index===a.index+1 && a.contact===b.contact && a.sample.key===b.sample.key
      && b.sample.t>a.sample.t && b.sample.t-a.sample.t<=.18;
    const rows=[];
    for (const entries of series.values()) {
      let peak=null, index=-1;
      for (let i=1;i<entries.length-1;i++) {
        const three=entries.slice(i-1,i+2);
        if (!continuous(three[0],three[1]) || !continuous(three[1],three[2]) || three[2].sample.t-three[0].sample.t<.12) continue;
        const median=three.sort((a,b)=>a.load-b.load)[1];
        if (!peak || median.load>peak.load) { peak=median; index=entries.indexOf(median,i-1); }
      }
      if (!peak) continue;
      const {sample,contact}=peak;
      const minLoad=.8*peak.load;
      let first=index,last=index;
      while (first>0 && entries[first-1].load>=minLoad && continuous(entries[first-1],entries[first])) first--;
      while (last+1<entries.length && entries[last+1].load>=minLoad && continuous(entries[last],entries[last+1])) last++;
      rows.push({id:contact.id,limb:contact.limb,time:sample.t,sustained:entries[last].sample.t-entries[first].sample.t,
        reviewed:contact.source==='manual',...loadRange(sample,contact,contacts,holds,focalKnown)});
    }
    rows.sort((a,b)=>b.load-a.load);
    const mainLimit=[...limits].sort((a,b)=>b[1]-a[1])[0]?.[0]??null;
    return {rows,supported,sampled:samples.length,mainLimit,hand:rows.find(row=>row.limb.endsWith('Hand'))??null};
  }
  const api={fit,estimate,build,summarize};
  root.ClimbGenReconstruction=api;
  if (typeof module==='object' && module.exports) module.exports=api;
})(globalThis);

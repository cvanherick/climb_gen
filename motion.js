/* Contact-conditioned climbing motion for the browser. Positions at this
   interface are board inches, angles are radians, and replay time is ms. */
(function(root,factory) {
  if(!root.CLIMBGEN_MOTION_LIBRARY && typeof require==='function')require('./data/tb2-motion-library');
  const api=factory();
  root.ClimbGenMotion=api;
  if(typeof module==='object' && module.exports)module.exports=api;
})(globalThis,()=>{
  const clamp=(x,a=0,b=1)=>Math.max(a,Math.min(b,x));
  const smooth=x=>{x=clamp(x);return x*x*x*(10+x*(-15+6*x));};
  const window=(t,start,end)=>smooth((t-start)/(end-start));
  const pulse=(t,start,peak,end)=>window(t,start,peak)*(1-window(t,peak,end));

  function intent(segment) {
    const {step,isHand,flagFrom,flagTo,highStep,side,from,to}=segment;
    const type=step.movementType;
    if(flagTo)return 'flag';
    if(flagFrom)return 'foot recovery';
    if(type==='hand match')return 'hand match';
    if(type==='foot match')return 'foot match';
    if(type==='cross-through' || (isHand && side*(to.x-from.x)<-14))return 'crossover';
    if(!isHand && (type==='high foot' || highStep>=.65))return 'high step';
    if(type==='step through')return 'drop-knee setup';
    if(isHand && segment.dynamic)return 'dynamic reach (approximate)';
    if(isHand && type==='deadpoint-like' && to.y-from.y>4)return 'deadpoint (approximate)';
    if(type==='hand bump')return 'hand bump';
    return isHand ? 'controlled reach' : 'foot placement';
  }

  function describe(segment,supports,bodyScale) {
    const {side,from,to,isHand,stride,highStep}=segment;
    const technique=intent(segment);
    const support=supports.length ? supports.reduce(([x,y],p)=>[x+p.x/supports.length,y+p.y/supports.length],[0,0]) : [from.x,from.y];
    const geometry=[(to.x-from.x)*side,(to.y-from.y),(support[0]-from.x)*side,support[1]-from.y].map(v=>v/bodyScale);
    const category=technique.endsWith('match')?'match':technique==='crossover'||technique==='drop-knee setup'?'cross'
      :technique==='high step'?'high':Math.hypot(...geometry.slice(0,2))>1.08?'long':'controlled';
    return {kind:isHand?'hand':'foot',technique,category,geometry,side,stride,highStep};
  }

  // Source is a vertical wall, so the selected reference is a weak prior
  // for timing and in-plane coordination on a 40-degree board.
  function retrieve(descriptor,library=globalThis.CLIMBGEN_MOTION_LIBRARY) {
    if(library?.schemaVersion!==1 || !Array.isArray(library.references))return null;
    const weights=[1.1,1.25,.45,.65];
    let best=null,bestCost=Infinity;
    for(const row of library.references) {
      if(row.kind!==descriptor.kind || row.quality<.7 || row.geometry?.length!==4 || row.phase?.length!==3 ||
        row.root_residual?.length!==9 || !row.geometry.every(Number.isFinite) || !row.phase.every(x=>Number.isFinite(x) && x>0) ||
        !row.root_residual.every(p=>p.length===3 && p.every(Number.isFinite)))continue;
      const cost=Math.sqrt(row.geometry.reduce((sum,x,i)=>sum+weights[i]*(x-descriptor.geometry[i])**2,0))
        + (row.category===descriptor.category?0:.45)+(1-row.quality)*.3;
      if(cost<bestCost){bestCost=cost;best=row;}
    }
    if(!best || bestCost>1.8)return null;
    return {row:best,weight:clamp(1-bestCost/2,.12,.7),sample:track(best.root_residual)};
  }

  function prior(descriptor,mode,library=globalThis.CLIMBGEN_MOTION_LIBRARY) {
    if(mode==='nearest')return retrieve(descriptor,library);
    const row=library?.schemaVersion===1 && library.median?.[descriptor.kind];
    if(!row?.root_residual?.length || row.root_residual.some(point=>point.length!==3 || !point.every(Number.isFinite)))return null;
    return {row,weight:.56,sample:track(row.root_residual)};
  }

  function timing(descriptor,baseMs) {
    const dynamic=descriptor.technique.includes('(approximate)');
    const foot=descriptor.kind==='foot';
    const release=foot ? .27+descriptor.highStep*.045 : dynamic ? .31 : .23;
    const catchAt=dynamic ? .74 : foot ? .78 : .82;
    const duration=baseMs;
    return {release,catch:catchAt,duration};
  }

  function launchOpportunity(plan,step) {
    const i=plan.steps.indexOf(step);
    const contacts=i>0 ? plan.steps[i-1].contacts : plan.initialContacts;
    const other=step.limb==='leftHand'?'rightHand':'leftHand';
    return Boolean(contacts?.[other]!=null && [contacts.leftFoot,contacts.rightFoot].some(id=>id!=null)
      && step.stepRise>=12 && step.movementDistance>=21 &&
      (step.movementType==='deadpoint-like' || step.dynamicDemand>=.36 || step.movementDistance>=26));
  }

  function swingPlan(segment,feet,supportingAnchor) {
    if(!segment.isHand || !feet.some(Boolean) || segment.intent.category==='match')return null;
    const supportingHand=segment.side<0?'rightHand':'leftHand';
    if(segment.contacts[supportingHand]==null || segment.contacts[supportingHand]!==segment.step.contacts[supportingHand])return null;
    const dx=segment.to.x-segment.from.x,dy=segment.to.y-segment.from.y;
    if(dy<3 || Math.hypot(dx,dy)<18 || Math.min(...feet.filter(Boolean).map(foot=>foot.y))<9)return null;
    if(!segment.dynamic && segment.step.movementType!=='deadpoint-like' && Math.hypot(dx,dy)<25)return null;
    const flight=supportingAnchor && segment.dynamic && dy>=24 && Math.abs(dx)<=28
      ? {limb:supportingHand,anchor:supportingAnchor,release:.53,regrip:.83} : null;
    return {feet,dx,strength:clamp(Math.hypot(dx,dy)/45,.42,.9),flight,
      off:[.46,.49],on:[.89,.96]};
  }

  // Feet leave with a stagger, swing outward under the hands, then the toes
  // re-enter their original anchors at zero endpoint speed. This is a
  // gravity-oriented replay approximation. A short straight-up dyno can
  // release the stabilizing hand briefly and regrip after the catch.
  function swingFrame(plan,t,overhangDeg,catchAt,duration) {
    const angle=overhangDeg*Math.PI/180;
    const targets={};
    let body=0;
    const flight=plan.flight;
    const crouch=pulse(t,.12,.34,.50);
    // A short rise driven through the toes. During full flight, use the
    // vertical component of a ballistic arc in the world gravity frame.
    const airborne=Boolean(flight && t>flight.release && t<catchAt);
    let lift=3.1*plan.strength*pulse(t,.30,plan.off[1]+.035,catchAt+.18);
    if(flight) {
      const seconds=(catchAt-flight.release)*duration/1000;
      const arcHeight=Math.min(6, .5*386.1*seconds**2/4);
      const phase=(t-flight.release)/(catchAt-flight.release);
      const followThrough=window(t,flight.release-.035,flight.release)*(1-window(t,catchAt,catchAt+.05));
      lift=4*arcHeight*phase*(1-phase)*followThrough;
    }
    for(const [i,name] of ['leftFoot','rightFoot'].entries()) {
      if(!plan.feet[i] || t<=plan.off[i] || t>=plan.on[i])continue;
      const u=(t-plan.off[i])/(plan.on[i]-plan.off[i]);
      const envelope=Math.sin(Math.PI*u)**2;
      const foot=plan.feet[i], depth=foot.z||0;
      const outward=10+8*Math.sin(angle);
      const height=foot.y*Math.cos(angle)-depth*Math.sin(angle);
      const drop=8*Math.cos(angle)**2+outward*Math.sin(angle);
      // Scale the complete arc near the floor so it keeps a continuous speed.
      const swing=envelope*Math.exp(-.65*u)*Math.min(plan.strength,Math.max(0,height-.3)/drop);
      const z=depth+swing*outward;
      const y=foot.y-8*swing*Math.cos(angle)+3*envelope*u;
      targets[name]={...foot,x:foot.x+clamp(plan.dx*.14,-3.5,3.5)*swing,
        y,z};
      body+=swing*.5;
    }
    let open=0;
    if(flight && t>flight.release && t<flight.regrip) {
      const roll=pulse(t,flight.release,catchAt,flight.regrip);
      const hand=flight.anchor;
      targets[flight.limb]={x:hand.x+clamp(plan.dx*.06,-1.2,1.2)*roll,y:hand.y+3.3*roll,z:(hand.z||0)+3.2*roll,profile:hand.profile};
      open=roll;
    }
    const rise=lift-2.4*plan.strength*crouch;
    return {targets,body,x:clamp(plan.dx*.14,-3.5,3.5)*body,
      y:Math.cos(angle)*(rise-4.4*body),depth:(4.6+4.4*Math.sin(angle))*body-Math.sin(angle)*rise,
      bend:.14*crouch-.15*lift/5+.12*body,airborne,open,crouch};
  }

  // A centroidal flight estimate. The two endpoints are modeled COM poses;
  // gravity determines the velocity change while no contacts carry load.
  // Arrest time represents the unknown compliance of the catch, so the
  // reported demand is a range of average net reactions in body weights.
  function flightDemand(start,end,seconds,overhangDeg) {
    if(seconds<.05)return null;
    const angle=overhangDeg*Math.PI/180;
    const gravity=[0,-9.80665*Math.cos(angle),9.80665*Math.sin(angle)];
    const velocity=['x','y','z'].map((key,i)=>.0254*(end[key]-start[key])/seconds-.5*gravity[i]*seconds);
    const arrival=velocity.map((v,i)=>v+gravity[i]*seconds);
    const forces=(v,times,sign)=>times.map(time=>v.map((speed,i)=>(sign*speed/time-gravity[i])/9.80665));
    const takeoff=forces(velocity,[.16,.30],1), catchForces=forces(arrival,[.12,.25],-1);
    const range=vectors=>vectors.map(v=>Math.hypot(...v)).sort((a,b)=>a-b);
    return {seconds,velocity,arrival,takeoff,catchForces,takeoffBW:range(takeoff),catchBW:range(catchForces)};
  }

  function frame(descriptor,reference,t,release,catchAt) {
    const dynamic=descriptor.technique.includes('(approximate)');
    const foot=descriptor.kind==='foot',cross=descriptor.category==='cross';
    const load=pulse(t,0,release*.78,catchAt-.02);
    const drive=pulse(t,release*.74,release+(catchAt-release)*(dynamic ? .43 : .60),1);
    const s=clamp((t-release)/(catchAt-release));
    const reach=smooth(dynamic ? s+.20*Math.sin(Math.PI*s) : s);
    const extension=pulse(t,release*.52,release+(catchAt-release)*.52,1);
    const turn=(cross ? .21 : foot ? .10 : .085)*descriptor.side*descriptor.stride;
    const hip=(descriptor.technique==='drop-knee setup' || foot)?turn:turn*.48;
    const measured=reference ? reference.sample(t) : [0,0,0];
    const measure=reference ? reference.weight*.020 : 0;
    return {load,drive,reach, x:measured[0]*measure*descriptor.side,
      y:measured[1]*measure + (dynamic ? 1.0*drive-1.15*load : -.32*load),
      depth: (foot ? .7 : -.50)*load+(dynamic ? .7 : 0)*drive,
      hipYaw:hip*pulse(t,0,release*.95,1),chestYaw:turn*extension,
      shoulderRoll:-descriptor.side*(foot ? .009 : .032)*extension,
      spineFlex:.06*load-.052*drive,spineSide:-turn*.36*extension,
      activation: t<release ? 1-window(t,.04,release) : window(t,catchAt,catchAt+(1-catchAt)*.76),
      attention:pulse(t,0,Math.max(.07,release*.74),Math.min(1,catchAt+.10))};
  }

  // A monotone C1 component track. Exact sample values are retained and zero
  // endpoint tangents prevent a branch discontinuity at contact boundaries.
  function track(states) {
    const tangents=states.map((state,i)=>state.map((x,k)=>{
      if(i===0 || i===states.length-1)return 0;
      const a=x-states[i-1][k],b=states[i+1][k]-x;
      return a*b>0 ? 2*a*b/(a+b) : 0;
    }));
    return t=>{
      const pos=clamp(t)*(states.length-1),i=Math.min(states.length-2,Math.floor(pos)),f=pos-i;
      const a=states[i],b=states[i+1],u=tangents[i],v=tangents[i+1];
      return a.map((x,k)=>(2*f**3-3*f**2+1)*x+(f**3-2*f**2+f)*u[k]+(-2*f**3+3*f**2)*b[k]+(f**3-f**2)*v[k]);
    };
  }

  return {describe,prior,retrieve,timing,frame,track,swingPlan,swingFrame,launchOpportunity,flightDemand};
});

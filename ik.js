/* Board-plane contact search and optional spatial pose solving for playback. */
(function attach(root, factory) {
  const spectrum = root.ClimbGenHoldSpectrum || (typeof require === 'function' ? require('./hold_spectrum') : null);
  const api = factory(spectrum);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ClimbGenIK = api;
})(typeof globalThis === 'object' ? globalThis : this, (spectrum) => {
  const DEFAULT_BODY = Object.freeze({
    upperArm: 16.5, lowerArm: 16,
    upperLeg: 19, lowerLeg: 18,
    torsoLength: 19, shoulderWidth: 13, hipWidth: 10,
    headRadius: 3.2,
    torsoAngleLimit: 0.48, hipAngleLimit: 0.40,
    pelvisTorsoAngleLimit: 0.18,
    palmLength: 1.5, fingerLength: 2.62, footLength: 3.4,

  });

  const LIMBS = Object.freeze({
    leftHand: { kind: 'arm', side: -1 }, rightHand: { kind: 'arm', side: 1 },
    leftFoot: { kind: 'leg', side: -1 }, rightFoot: { kind: 'leg', side: 1 },
  });
  const DEG = 180 / Math.PI;
  const RAD = Math.PI / 180;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const vector = (a, b) => [b.x-a.x, b.y-a.y, (b.z||0)-(a.z||0)];
  const dot = (a, b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const cross = ([x,y,z],[a,b,c]) => [y*c-z*b,z*a-x*c,x*b-y*a];
  const unit = v => {const length=Math.hypot(...v)||1; return v.map(x=>x/length);};
  const angleBetween = (u,v) => Math.atan2(Math.hypot(...cross(u,v)),dot(u,v))*DEG;
  const addScaled = (p, v, t) => ({x:p.x+v[0]*t,y:p.y+v[1]*t,z:(p.z||0)+v[2]*t});
  // Comfortable ranges for this avatar, with wider anatomical envelopes
  // for unusual moves. Angles at the elbow and knee are included angles.
  const JOINT_LIMITS = Object.freeze({
    shoulderElevation:[0,170,0,180], shoulderCross:[-37,32,-75,65],
    elbow:[66,162,35,180], wrist:[0,30,0,66],
    hipElevation:[0,105,0,129], hipExtension:[0,23,0,35], hipSide:[-25,40,-48,65],
    // Thigh twist, + external (knee turned out): frogging needs a lot of it.
    hipRotation:[-25,40,-50,75],
    knee:[57,156,38,180], ankle:[-24,28,-55,42],
    spine:[0,28,0,46], neck:[0,18,0,45],
    fingerMCP:[-15,71,-26,90], fingerPIP:[0,92,0,108], fingerDIP:[-8,65,-18,80],
    // Forearm rotation from thumb-up neutral: + supination (palm toward the
    // biceps side), − pronation. Measured only by the physics pose solver.
    forearmRoll:[-60,70,-85,90],
  });
  // Segment masses as fractions of body weight; they sum to 1.
  const SEGMENT_MASSES = Object.freeze({ pelvis:.14, trunk:.36, head:.08, thigh:.10, shank:.06, upperArm:.03, forearm:.02 });
  // Rough joint torque capacities in body-weight·inches (1 BW·in ≈ 17 N·m for
  // a 70 kg climber). They normalise effort; they are not measured strengths.
  const JOINT_CAPACITY = Object.freeze({ elbow:4, shoulder:5.5, spine:11, hip:11, knee:12, ankle:7 });
  // How far a hand may pull a hold out from the wall relative to its in-plane
  // pull, and the palm's tilt into the wall (radians) by grip type.
  const GRIP = Object.freeze({
    edge:{outward:1.0,tilt:[.35,.85]}, jug:{outward:2.5,tilt:[.6,1.2]}, pinch:{outward:1.2,tilt:[.15,.7]},
    sloper:{outward:.5,tilt:[0,.45]}, pocket:{outward:1.2,tilt:[.3,.9]}, foot:{outward:.6,tilt:[.3,.9]},
  });
  // Shoe-rubber friction on the surface a foot stands on, by grip type: how
  // far the reaction may tilt toward or away from the wall (a worse foothold
  // allows less).
  // Pulling a hold away from the body's midline (a gaston) loads the weak
  // shoulder abductors and rotators: a full gaston carrying this much force
  // (BW) costs one extra unit of effort, about a heavily loaded shoulder.
  const GASTON_SOFT = 0.35;
  const FOOT_FRICTION = Object.freeze({ jug:.8, edge:.6, pinch:.5, pocket:.6, foot:.55, sloper:.3 });
  const FOOT_BELOW_HEAD = 5; // inches of clearance to any part of the shoe
  const PLANNING_HEADROOM = 11; // room for the pelvis to hang and toes to lift
  const PLANNER_SHOULDER_DEPTH = 12; // inches from the board, for grip leverage

  function lookup(placements, id) {
    return placements instanceof Map ? placements.get(String(id)) || placements.get(id) : placements[String(id)];
  }
  function contactAnchor(limb,point) {
    const patch=limb.endsWith('Hand') && point?.gripPatch;
    if (!patch) return point;
    const { hands, ...surface } = patch;
    const gripPatch = { ...surface, ...hands?.[limb] };
    return { ...point, x:gripPatch.x, y:gripPatch.y, z:gripPatch.z, gripPatch };
  }
  function rootFor(limb, torso, body) {
    const spec = LIMBS[limb];
    const offset = spec.kind === 'arm'
      ? [spec.side * body.shoulderWidth / 2, body.torsoLength]
      : [spec.side * body.hipWidth / 2, 0];
    const rotation = spec.kind === 'leg' ? (torso.hipTheta || 0) : torso.theta;
    if (torso.space) {
      const { depth, pitch, hipYaw, chestYaw } = torso.space;
      const yaw = spec.kind === 'leg' ? hipYaw : chestYaw;
      const width = offset[0] * Math.cos(yaw);
      const height = offset[1] * Math.cos(pitch) - offset[0] * Math.sin(yaw) * Math.sin(pitch);
      return {
        x: torso.x + width * Math.cos(rotation) - height * Math.sin(rotation),
        y: torso.y + width * Math.sin(rotation) + height * Math.cos(rotation),
        z: depth + offset[1] * Math.sin(pitch) + offset[0] * Math.sin(yaw) * Math.cos(pitch),
      };
    }
    const c = Math.cos(rotation), s = Math.sin(rotation);
    return { x: torso.x + offset[0] * c - offset[1] * s, y: torso.y + offset[0] * s + offset[1] * c };
  }
  function wristFlex(limb, contact, motion) {
    const open = 1-motionGrip(motion,limb);
    const profile=contact?.profile;
    const sidePull=profile?.verified && !profile.unknown ? Math.abs(profile.pull?.x??0) : 0;
    return 11+sidePull*11+open*9;
  }
  function motionGrip(motion,limb) {
    return clamp(motion?.handGrip?.[limb] ?? (motion?.movingLimb===limb ? motion.grip??1 : 1),0,1);
  }
  function lengths(limb, body, contact, motion) {
    const wrist= LIMBS[limb].kind==='arm' ? wristFlex(limb,contact,motion) : 0;
    return LIMBS[limb].kind === 'arm'
      ? [body.upperArm, Math.hypot(body.lowerArm+body.palmLength*Math.cos(wrist*RAD),body.palmLength*Math.sin(wrist*RAD))]
      : [body.upperLeg, body.lowerLeg];
  }
  function limbTarget(limb, contact, torso, body) {
    if (LIMBS[limb].kind === 'arm') return contact;
    const sign = LIMBS[limb].side;
    if (torso.space) return shoeAt(contact, torso, body, sign).ankle;
    return { x: contact.x - sign * Math.cos(torso.hipTheta || 0) * body.footLength * 0.6, y: contact.y + 1.5 };
  }
  const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, (b.z || 0) - (a.z || 0));
  function shoeAt(toe, torso, body, side) {
    const { swingSide, swing, shoePitch } = torso.space || {};
    // A planted shoe retains its orientation as the pelvis moves. Rotate
    // the shoe during the swing, with a fixed toe and heel at either end.
    // The physics pose solver sets each shoe's pitch (heel off the wall).
    const roll = side * (0.22 + (side === swingSide ? 0.12 * swing : 0));
    const basePitch = shoePitch?.[side < 0 ? 'left' : 'right'] ?? 0.44;
    const pitch = basePitch + (side === swingSide ? 0.27 * swing : 0);
    const cosRoll = Math.cos(roll), sinRoll = Math.sin(roll);
    const cosPitch = Math.cos(pitch), sinPitch = Math.sin(pitch);
    const offset = (along, up, normal) => {
      const x = -side * (along * cosPitch - normal * sinPitch);
      return {
        x: toe.x + x * cosRoll - up * sinRoll,
        y: toe.y + x * sinRoll + up * cosRoll,
        z: (toe.z || 0) + along * sinPitch + normal * cosPitch,
      };
    };
    const ball = offset(body.footLength*.26,.43,.20);
    const angle=(torso.space?.overhangDeg??40)*RAD;
    const up=[0,Math.cos(angle),-Math.sin(angle)];
    const drop=dot(vector(toe,ball),up);
    return { ankle: offset(body.footLength * 0.6, 1.5, 0.8), heel: offset(body.footLength, 0, 0),
      ball:addScaled(ball,up,Math.max(0,.60-drop)) };
  }
  function bodyHead(torso,body,motion) {
    const pitch=torso.space?.pitch||0;
    const left=rootFor('leftHand',torso,body),right=rootFor('rightHand',torso,body);
    const neck={x:(left.x+right.x)/2,y:(left.y+right.y)/2,z:((left.z||0)+(right.z||0))/2};
    const gaze=motion?.gazeTarget;
    const tilt=gaze ? clamp(Math.atan2(gaze.x-neck.x,Math.max(12,gaze.y-neck.y)),-.32,.32)*(motion.attention??0) : 0;
    const offset=body.headRadius*1.65;
    const direction=torso.theta-tilt;
    const head=addScaled(neck,[-Math.sin(direction)*Math.cos(pitch),Math.cos(direction)*Math.cos(pitch),Math.sin(pitch)],offset);
    return {neck,head,tilt};
  }
  function spineJoints(pelvis,neck,hipRight,chestRight,motion) {
    const up=unit(vector(pelvis,neck));
    const transverse=hipRight.map((v,i)=>v+chestRight[i]);
    const right=unit(transverse.map((v,i)=>v-up[i]*dot(transverse,up)));
    const back=unit(cross(right,up));
    const length=distance(pelvis,neck);
    const flex=clamp(motion.spineFlex,-.25,.25);
    const bend=clamp(motion.spineSide??0,-.15,.15);
    const joint=(height,sagittal,lateral)=>addScaled(addScaled(addScaled(pelvis,up,height*length),back,sagittal*length),right,lateral*length);
    return {
      lumbar:joint(.31,.024+flex*.36,bend*.28),
      thoracic:joint(.67,-.016+flex*.18,bend*.42),
    };
  }
  function jointAngleDeg(a, b, d) {
    const cosine = Math.max(-1, Math.min(1, (a * a + b * b - d * d) / (2 * a * b)));
    return Math.acos(cosine) * 180 / Math.PI;
  }
  function segmentViolation(a, b, d) {
    return Math.max(0, Math.abs(a - b) + 1.5 - d, d - (a + b - 1.5));
  }
  function spatialSegmentDistance(point,a,b) {
    const ray=vector(a,b),offset=vector(a,point);
    const along=clamp(dot(ray,offset)/(dot(ray,ray)||1),0,1);
    return Math.hypot(...offset.map((value,i)=>value-ray[i]*along));
  }
  function armClearance(shoulder,elbow,hand,body) {
    // The shoulder is attached to the chest. Exclude that short attached
    // segment when checking whether the upper arm cuts through the torso.
    const sleeve=addScaled(shoulder,vector(shoulder,elbow),.30);
    const headGap=Math.min(spatialSegmentDistance(body.head,shoulder,elbow),
      spatialSegmentDistance(body.head,elbow,hand)) - 4.1;
    const neckGap=Math.min(spatialSegmentDistance(body.neck,sleeve,elbow),
      spatialSegmentDistance(body.neck,elbow,hand)) - 3.35;
    const chestGap=Math.min(spatialSegmentDistance(body.chest,sleeve,elbow),
      spatialSegmentDistance(body.chest,elbow,hand)) - 4.2;
    const gap=Math.min(headGap,neckGap,chestGap);
    return {gap,cost:Math.max(0,-headGap)**2+Math.max(0,-neckGap)**2+.7*Math.max(0,-chestGap)**2};
  }
  // Closest distance between segments ab and cd in 3D.
  function segmentGap(a,b,c,d) {
    const u=vector(a,b),v=vector(c,d),w=vector(c,a);
    const uu=dot(u,u),uv=dot(u,v),vv=dot(v,v),uw=dot(u,w),vw=dot(v,w),den=uu*vv-uv*uv;
    let s=den>1e-9?clamp((uv*vw-vv*uw)/den,0,1):0;
    let t=vv>1e-9?clamp((uv*s+vw)/vv,0,1):0;
    s=uu>1e-9?clamp((uv*t-uw)/uu,0,1):0;
    return Math.hypot(...w.map((x,i)=>x+u[i]*s-v[i]*t));
  }
  // Legs passing through each other, or crossed at the knees (left knee
  // right of the right knee across the pelvis), which is rarely how a body
  // stands: a cost in squared inches, like the arms' clearance.
  const LEG_GAPS = [['Hip','Knee','Hip','Knee',5],['Hip','Knee','Knee','Ankle',4],['Knee','Ankle','Hip','Knee',4],['Knee','Ankle','Knee','Ankle',3.5]];
  function legCrossing(pose) {
    const p=key=>pose.points[key]&&{...pose.points[key],z:pose.depth[key]??0};
    if(!p('leftKnee')||!p('rightKnee')||!p('leftAnkle')||!p('rightAnkle')) return 0;
    let cost=0;
    for(const [a,b,c,d,gap] of LEG_GAPS) {
      const g=segmentGap(p('left'+a),p('left'+b),p('right'+c),p('right'+d));
      if(g<gap) cost+=(gap-g)**2;
    }
    const right=unit(vector(p('leftHip'),p('rightHip')));
    const knees=dot(vector(p('leftKnee'),p('rightKnee')),right);
    if(knees<2) cost+=((2-knees)/3)**2;
    return cost;
  }
  function bendCircleAxes(x,y,z) {
    // Transport the wall axes from a limb pointing into the wall. Use an
    // orthonormal fallback if the limb points straight away from it.
    const denominator=1-z;
    if(denominator<1e-8) {
      const side=unit([1-x*x,-x*y,-x*z]);
      return [side,cross([x,y,z],side)];
    }
    return [[1-x*x/denominator,-x*y/denominator,x],
      [-x*y/denominator,1-y*y/denominator,y]];
  }
  function hipAngles(thigh,down,right,forward,side) {
    const vertical=dot(thigh,down),ahead=dot(thigh,forward);
    const extension=Math.asin(Math.max(0,-ahead))*DEG;
    // Measure elevation in 3D. A wide lateral stance can make the
    // sagittal projection vanish and suggest a false 180-degree fold.
    const elevation=Math.acos(clamp(vertical,-1,1))*DEG;
    return {elevation,extension,side:Math.asin(clamp(side*dot(thigh,right),-1,1))*DEG};
  }
  const KNEE_TURNOUT = 30; // resting hip rotation (deg, external): knees turned out off a steep wall
  // Hip rotation (deg, + external), in the clinical (Grood–Suntay) sense:
  // the twist of the kneecap about the thigh, from the reference that is
  // perpendicular to both the thigh and the pelvis's side-to-side axis
  // (pointing forward, into the wall, for a hanging leg). It reads 0 for a
  // standing leg, a high step with the knee up, or a frog, and 180 for a knee
  // folded under. Undefined for a straight knee, or for a thigh lying along
  // the pelvis axis (pure sideways splits), where the reference vanishes.
  function hipRotationDeg(hip,knee,ankle,right,side) {
    const t=unit(vector(hip,knee)),shank=vector(ankle,knee);
    const along=dot(shank,t),cap=shank.map((v,i)=>v-along*t[i]);
    if(Math.hypot(...cap)<.15*Math.hypot(...shank)) return null;
    const reference=cross(right,t);
    if(Math.hypot(...reference)<.2) return null;
    const r=unit(reference),a=unit(cap);
    return side*Math.atan2(dot(cross(r,a),t),dot(r,a))*DEG;
  }
  // Resting bend direction of a knee for the hip→ankle line u: the same
  // reference about u, turned out by KNEE_TURNOUT. A little of the pelvis's
  // forward direction keeps it defined (and continuous) when u lies along
  // the pelvis axis.
  function kneeRestDirection(u,right,forward,side) {
    const r=cross(right,u),f=dot(forward,u);
    const d=unit(r.map((v,i)=>v+.15*(forward[i]-f*u[i])));
    const turned=cross(u,d),angle=KNEE_TURNOUT*RAD*side;
    return d.map((v,i)=>v*Math.cos(angle)+turned[i]*Math.sin(angle));
  }
  // Forearm roll (deg) of a palm normal n: 0 thumb-up neutral, + supination
  // (palm toward the flexion side), − pronation. With a straight arm the
  // flexion side is opposite the elbow's bend direction. The medial side
  // follows from handedness: the climber faces −z (the wall), so in board
  // coordinates medial = −side·(forearm × flexion), side −1 left, +1 right.
  function forearmRollDeg(shoulder, elbow, wrist, n, side, bendDirection) {
    const forearm = unit(vector(elbow, wrist));
    const perp = v => { const d = dot(v, forearm); return v.map((x, i) => x - d * forearm[i]); };
    let flexion = perp(vector(elbow, shoulder));
    if (Math.hypot(...flexion) < .05 * distance(elbow, shoulder)) flexion = perp((bendDirection || [0, 0, 1]).map(x => -x));
    flexion = unit(flexion);
    const medial = unit(cross(forearm, flexion)).map(x => -side * x);
    const palm = perp(n);
    return Math.atan2(dot(palm, flexion), dot(palm, medial)) * DEG;
  }
  // Palm normal of a relaxed, open hand for the current arm: thumb-up
  // neutral (the forearm's medial side), blended toward the grip by `grip`.
  function relaxedPalm(shoulder, elbow, wrist, closedNormal, grip, side, bendDirection, palmAxis) {
    const forearm = unit(vector(elbow, wrist));
    const perp = (v, axis) => { const d = dot(v, axis); return v.map((x, i) => x - d * axis[i]); };
    let flexion = perp(vector(elbow, shoulder), forearm);
    if (Math.hypot(...flexion) < .05 * distance(elbow, shoulder)) flexion = perp((bendDirection || [0, 0, 1]).map(x => -x), forearm);
    const neutral = perp(unit(cross(forearm, unit(flexion))).map(x => -side * x), palmAxis);
    const closed = perp(closedNormal, palmAxis);
    if (Math.hypot(...neutral) < 1e-6 || Math.hypot(...closed) < 1e-6) return closedNormal;
    const a = unit(neutral), b = unit(closed);
    // Turn about the palm axis (the forearm's roll) at an even rate.
    const angle = Math.atan2(dot(cross(a, b), palmAxis), dot(a, b)) * grip;
    const turned = cross(palmAxis, a);
    return unit(a.map((v, i) => v * Math.cos(angle) + turned[i] * Math.sin(angle)));
  }
  // Squared comfort excess (and a steep hard-limit term) for one joint angle.
  function limitCost(type, value) {
    const [min, max, hardMin, hardMax] = JOINT_LIMITS[type];
    return (Math.max(0, min - value, value - max) / 25) ** 2 + 4 * (Math.max(0, hardMin - value, value - hardMax) / 10) ** 2;
  }
  function gripRollCost(preference, roll) {
    if (!preference) return 0;
    // Overhead edges and underclings have opposite comfortable roll. Keep
    // this a preference so unusual grips can still use a legal joint angle.
    const mismatch = Math.max(0, 35 - Math.sign(preference) * roll);
    return Math.abs(preference) * (mismatch / 35) ** 2;
  }
  function twoBone(root, target, upper, lower, bendSide, outward = 0, knee = null, arm = null) {
    const dx = target.x - root.x, dy = target.y - root.y, dz = (target.z || 0) - (root.z || 0);
    const raw = Math.hypot(dx, dy, dz);
    const d = Math.max(Math.abs(upper - lower) + 0.001, Math.min(upper + lower - 0.001, raw));
    const ux = raw ? dx / raw : 0, uy = raw ? dy / raw : -1, uz = raw ? dz / raw : 0;
    const along = (upper * upper + d * d - lower * lower) / (2 * d);
    const across = Math.sqrt(Math.max(0, upper * upper - along * along));
    if (root.z != null) {
      if (knee) {
        const center = addScaled(root,[ux,uy,uz],along);
        // Transport the wall axes to the leg chord. This stays continuous
        // when a planted toe passes directly below its hip in the board view.
        const [sideAxis,upAxis]=bendCircleAxes(ux,uy,uz);
        const onCircle=phase=>addScaled(center,
          sideAxis.map((v,i)=>v*Math.cos(phase)+upAxis[i]*Math.sin(phase)),across);
        const {down,right,forward}=knee.frame;
        // The knee rests where the thigh is untwisted apart from a slight
        // turn-out. A low foot then has the knee forward and out; a high foot
        // is a step up a steep stair, hip flexed and the knee above the foot.
        const cap=kneeRestDirection([ux,uy,uz],right,forward,knee.side);
        const restPhase=Math.atan2(dot(cap,upAxis),dot(cap,sideAxis));
        const toeSide=dot(unit(vector(root,target)),right)*knee.side;
        const loss=phase=>{
          const point=onCircle(phase);
          const thigh=unit(vector(root,point));
          const ahead=dot(thigh,forward),vertical=dot(thigh,down),lateral=knee.side*dot(thigh,right);
          const ankle=90-angleBetween(vector(target,point),knee.shoeAxis);
          const behind=Math.max(0,-ahead-.43);
          const folded=Math.max(0,-vertical-.36);
          const spread=Math.max(0,-lateral-.36,lateral-.65);
          const tuck=Math.max(0,.32-vertical)*Math.max(0,.8-toeSide);
          const ankleExcess=Math.max(0,-37-ankle,ankle-35)/30;
          const closeToWall=Math.max(0,2.2-point.z);
          const lowKnee=Math.max(0,1.6-(point.y*knee.upY-point.z*knee.upZ));
          return 6*behind**2+14*folded**2+9*spread**2+8*tuck**2+ankleExcess**2+.24*(phase-restPhase)**2
            +.25*closeToWall**2+.25*lowKnee**2;
        };
        // Slide the kneecap along its analytic joint circle, preserving
        // both bone lengths and the planted shoe.
        let phase=restPhase+(knee.offset??0);
        if(knee.offset==null) {
          for(let i=0;i<8;i++) {
            const slope=(loss(phase+.025)-loss(phase-.025))/.05;
            phase=clamp(phase-clamp(slope*.04,-.10,.10),restPhase-1.25,restPhase+1.25);
          }
        }
        return {...onCircle(phase),bendOffset:phase-restPhase,
          bendDirection:sideAxis.map((v,i)=>v*Math.cos(phase)+upAxis[i]*Math.sin(phase))};
      }
      if(arm) {
        const center=addScaled(root,[ux,uy,uz],along);
        const [sideAxis,upAxis]=bendCircleAxes(ux,uy,uz);
        const restPhase=Math.atan2(-.55,arm.side*.84)+arm.yaw*.45;
        const onCircle=offset=>{
          const angle=restPhase+offset;
          const tangent=sideAxis.map((value,i)=>value*Math.cos(angle)+upAxis[i]*Math.sin(angle));
          return addScaled(center,tangent,across);
        };
        const prior=arm.prior??0;
        const loss=offset=>{
          const elbow=onCircle(offset);
          const clearance=armClearance(root,elbow,target,arm.body);
          const elbowIn=Math.max(0,-arm.side*dot(vector(root,elbow),arm.right)-2.5);
          let wrist=0;
          if(arm.frame) {
            // Turn the elbow so the forearm and wrist can hold the grip.
            const angle=restPhase+offset;
            const bend=sideAxis.map((v,i)=>v*Math.cos(angle)+upAxis[i]*Math.sin(angle));
            const n=arm.frame.grip<1 ? relaxedPalm(root,elbow,target,arm.frame.n,arm.frame.grip,arm.side,bend,arm.frame.u) : arm.frame.n;
            const roll = forearmRollDeg(root, elbow, target, n, arm.side, bend);
            wrist=3*(limitCost('forearmRoll',roll) + gripRollCost(arm.frame.rollPreference * (arm.frame.grip ?? 1), roll)
              +limitCost('wrist',angleBetween(vector(elbow,target),arm.frame.u)));
          }
          return 5.5*clearance.cost+.42*elbowIn**2+2*Math.max(0,1.3-elbow.z)**2+2.5*(offset-prior)**2+wrist;
        };
        let offset=arm.offset??prior;
        if(arm.offset==null) {
          // Keep a neutral bend when clear. If an occluded grip needs a
          // different bend plane, choose the least conflicting local pose.
          let best=loss(offset);
          if(best>.03) {
            const center=offset;
            for(const step of [-.5,.5,-1,1,-1.5,1.5,-2,2]) {
              const candidate=clamp(center+step,-2.2,2.2),score=loss(candidate);
              if(score<best) {best=score;offset=candidate;}
            }
            for(let i=0;i<4;i++) {
              for(const next of [offset-.12,offset+.12]) {
                const candidate=clamp(next,-2.2,2.2),score=loss(candidate);
                if(score<best) {best=score;offset=candidate;}
              }
            }
          }
        }
        const angle=restPhase+offset;
        return {...onCircle(offset),bendOffset:offset,
          bendDirection:sideAxis.map((v,i)=>v*Math.cos(angle)+upAxis[i]*Math.sin(angle))};
      }
      // Rotate the bend plane out of the wall for the elbows, retaining
      // the path's selected left/right branch.
      const planar = Math.hypot(ux, uy);
      const nx = planar > 0.00001 ? ux / planar : 1;
      const ny = planar > 0.00001 ? uy / planar : 0;
      const sideways = Math.cos(outward) * bendSide, away = Math.sin(outward);
      return {
        x: root.x + ux * along + across * (-ny * sideways - nx * uz * away),
        y: root.y + uy * along + across * (nx * sideways - ny * uz * away),
        z: root.z + uz * along + across * planar * away,
      };
    }
    return { x: root.x + ux * along - uy * across * bendSide, y: root.y + uy * along + ux * across * bendSide };
  }
  function pointSegmentDistance(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const den = dx * dx + dy * dy;
    const t = den ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / den)) : 0;
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }
  function convexHull(points) {
    const unique = [...new Map(points.map((p) => [`${p.x.toFixed(3)},${p.y.toFixed(3)}`, p])).values()]
      .sort((a, b) => a.x - b.x || a.y - b.y);
    if (unique.length <= 2) return unique;
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower = [];
    for (const p of unique) { while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), p) <= 0) lower.pop(); lower.push(p); }
    const upper = [];
    for (const p of [...unique].reverse()) { while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), p) <= 0) upper.pop(); upper.push(p); }
    lower.pop(); upper.pop(); return lower.concat(upper);
  }
  function outsideHullDistance(point, hull) {
    if (!hull.length) return Infinity;
    if (hull.length === 1) return Math.hypot(point.x - hull[0].x, point.y - hull[0].y);
    if (hull.length === 2) return pointSegmentDistance(point, hull[0], hull[1]);
    let inside = true, minDistance = Infinity;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i], b = hull[(i + 1) % hull.length];
      if ((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x) < -1e-6) inside = false;
      minDistance = Math.min(minDistance, pointSegmentDistance(point, a, b));
    }
    return inside ? 0 : minDistance;
  }
  // The usable pull directions of a hand hold: one or two in-plane axes (board
  // coordinates, the way the climber pulls the hold) and a half-angle. Force
  // vectors supply their own tolerance; otherwise reviewed directions get 55°
  // and screenshot estimates 80°. Shared by the planner and the pose solver.
  function holdCone(profile) {
    if (!profile || profile.unknown) return null;
    const axes = [profile.pull, profile.pull2].filter(axis => axis && Math.hypot(axis.x || 0, axis.y || 0) > 1e-5)
      .map(axis => { const n = Math.hypot(axis.x, axis.y); return { x: axis.x / n, y: axis.y / n }; });
    if (!axes.length) return null;
    return {
      axes,
      halfAngleDeg: Number.isFinite(profile.toleranceDeg) ? profile.toleranceDeg : profile.verified ? 55 : 80,
      weight: profile.verified ? 1 : 0.08,
      gripType: profile.gripType || null,
      strength: Number.isFinite(profile.strength) ? profile.strength : null,
      kind: profile.kind || null,
    };
  }
  // The directions a shoe pushes a foothold (in-plane, the way the foot
  // presses the hold). A shoe stands on a hold's top or side: a labelled hold
  // pushed down or sideways keeps its own cone; one whose vector points up
  // (an undercling) or has no label is stood on from the top.
  const STAND_ON_TOP = Object.freeze({ axes: [{ x: 0, y: -1 }], halfAngleDeg: 55, weight: 0, gripType: null });
  function footCone(profile) {
    const cone = holdCone(profile);
    if (!cone || cone.weight < 1) return { ...STAND_ON_TOP, gripType: cone?.gripType || null };
    const axes = cone.axes.filter(axis => axis.y <= 0.3);
    return axes.length ? { ...cone, axes } : { ...STAND_ON_TOP, gripType: cone.gripType };
  }
  // The part of a ray cone on the side n·r ≥ 0 of a plane: the rays already
  // inside, plus, where the plane cuts the cone, the combination of each cut
  // ray with its nearest kept ray that lies on the plane (and the reverse).
  // Every generated ray is a valid force direction; using nearest pairs
  // instead of all pairs keeps the column count small and may leave a sliver
  // of the exact intersection out (conservative).
  function clipToHalfSpace(rays, normal) {
    const side = rays.map(ray => dot(ray, normal));
    const inside = [], outside = [];
    side.forEach((s, i) => (s >= -1e-9 ? inside : outside).push(i));
    if (!outside.length) return rays;
    const out = inside.map(i => rays[i]);
    const nearest = (i, pool) => pool.reduce((best, j) => (side[j] > 1e-9 || side[j] < -1e-9) && (best < 0 || dot(rays[i], rays[j]) > dot(rays[i], rays[best])) ? j : best, -1);
    const pairs = new Set();
    for (const j of outside) { const i = nearest(j, inside.filter(k => side[k] > 1e-9)); if (i >= 0) pairs.add(i * 64 + j); }
    for (const i of inside) if (side[i] > 1e-9) { const j = nearest(i, outside); if (j >= 0) pairs.add(i * 64 + j); }
    for (const key of pairs) {
      const i = Math.floor(key / 64), j = key % 64;
      const r = rays[i].map((v, k) => -side[j] * v + side[i] * rays[j][k]);
      if (Math.hypot(...r) > 1e-9) out.push(unit(r));
    }
    return out;
  }
  // How much of a hold's grip the hand can use from where the arm is: the
  // arm pulls best along itself, so the grip is scaled by how close the
  // hand→shoulder line (in 3D) comes to a direction the hold can be pulled
  // (inside its cone, out from the wall up to the grip's ratio). A sidepull
  // leaned off is at full strength; with the body under or past it the arm
  // runs across the pull and little force is usable. A jug can be pulled
  // straight out, so it still works close in. Returns 0.1…1.
  function gripLeverage(cone, hand, shoulder) {
    if (!cone) return 1;
    // The force the hold puts on a pulling hand points away from the shoulder.
    const t = unit(vector(shoulder, hand));
    const inPlane = Math.hypot(t[0], t[1]), half = Math.min(170, cone.halfAngleDeg) * RAD;
    const outward = (GRIP[cone.gripType] || GRIP.edge).outward;
    let best = -1;
    for (const axis of cone.axes) {
      const back = [-axis.x, -axis.y];
      const phi = inPlane > 1e-6 ? clamp(Math.atan2(back[0] * t[1] - back[1] * t[0], back[0] * t[0] + back[1] * t[1]), -half, half) : 0;
      const c = Math.cos(phi), s = Math.sin(phi);
      const ratio = inPlane > 1e-6 ? clamp(-t[2] / inPlane, 0, outward) : outward;
      best = Math.max(best, dot(unit([back[0] * c - back[1] * s, back[0] * s + back[1] * c, -ratio]), t));
    }
    return 0.1 + 0.9 * Math.max(0, best) ** 2;
  }
  // Angle (radians) from an in-plane direction to the nearest cone axis.
  function coneAngle(cone, dx, dy) {
    const length = Math.hypot(dx, dy);
    if (!cone || length < 1e-5) return 0;
    let best = Math.PI;
    for (const axis of cone.axes) best = Math.min(best, Math.acos(clamp((dx * axis.x + dy * axis.y) / length, -1, 1)));
    return best;
  }
  function directionPenalty(target, root) {
    const cone = holdCone(target.profile);
    if (!cone) return { cost: 0, weight: 0, mismatch: 0 };
    if (Math.hypot(root.x - target.x, root.y - target.y) < 1e-5) return { cost: 0, weight: 0, mismatch: 0 };
    // A hold can be useful from a broad cone of body positions; the hand pulls
    // from the hold toward the shoulder. Soft cost, not a constraint.
    const angle = coneAngle(cone, root.x - target.x, root.y - target.y);
    const freeAngle = Math.min(179, cone.halfAngleDeg) * RAD;
    const mismatch = Math.max(0, angle - freeAngle) / (Math.PI - freeAngle);
    return { cost: cone.weight * mismatch * mismatch, weight: cone.weight, mismatch };
  }
  // Grip cost of hanging on a hand hold: weaker holds cost more, more so when
  // the body sits outside the hold's pull cone. A hold tagged as a foothold
  // can still be used as a hand, at a high cost.
  function gripCost(target, mismatch) {
    const profile = target.profile;
    if (!profile || !(Number.isFinite(profile.strength) || profile.kind === 'foot')) return null;
    if (profile.kind === 'foot') return 1 + 0.9 * (0.5 + 0.5 * mismatch);
    return (1 - profile.strength) * (0.5 + 0.5 * mismatch);
  }
  // Hand orientation on a hold. The fingers point away from the pull (they
  // hook the far side of the grip), turned toward the arm's approach within
  // the hold's tolerance, and tilt into the wall by a grip-dependent angle.
  // Returns the palm axis u (wrist→knuckles) and palm normal n (the side the
  // palm and finger pads face), both in board coordinates.
  function handFrame(contact, shoulder, profile, open = false) {
    const approach = unit(vector(shoulder, contact));
    const inPlaneLength = Math.hypot(approach[0], approach[1]);
    const toward = inPlaneLength > 1e-4 ? [approach[0] / inPlaneLength, approach[1] / inPlaneLength] : [0, 1];
    const cone = open ? null : holdCone(profile);
    // With no known grip direction, aim along the reach. As the reach becomes
    // perpendicular to the wall, the palm axis naturally loses in-plane tilt.
    let fingers = toward, rollPreference = 0;
    if (cone) {
      let best = null;
      for (const axis of cone.axes) {
        const back = [-axis.x, -axis.y];
        const angle = Math.atan2(back[0] * toward[1] - back[1] * toward[0], back[0] * toward[0] + back[1] * toward[1]);
        if (!best || Math.abs(angle) < Math.abs(best.angle)) best = { back, angle };
      }
      // Rotate from −pull toward the approach, at most 75% of the tolerance.
      // Fade the turn out as the approach nears the opposite direction, where
      // its sign is ambiguous, so the hand never flips between frames.
      const limit = 0.75 * Math.min(179, cone.halfAngleDeg) * RAD;
      const fade = clamp((Math.PI - Math.abs(best.angle)) / (Math.PI / 3), 0, 1);
      const turn = clamp(best.angle, -limit, limit) * fade * Math.min(1, inPlaneLength / 0.2);
      const c = Math.cos(turn), s = Math.sin(turn);
      fingers = [best.back[0] * c - best.back[1] * s, best.back[0] * s + best.back[1] * c];
      if (cone.weight === 1) rollPreference = -best.back[1] * Math.max(0, (Math.abs(best.back[1]) - .45) / .55);
    }
    const [low, high] = cone ? (GRIP[profile?.gripType] || GRIP.edge).tilt : [0, Math.PI / 2];
    const along = fingers[0] * approach[0] + fingers[1] * approach[1], into = -approach[2];
    // No palm-over press: nothing is mantled on a 40° overhang.
    const beta = clamp(Math.atan2(into, along), low, high);
    const u = [fingers[0] * Math.cos(beta), fingers[1] * Math.cos(beta), -Math.sin(beta)];
    const n = [-fingers[0] * Math.sin(beta), -fingers[1] * Math.sin(beta), -Math.cos(beta)];
    return { u, n, rollPreference, wristFreedom: cone ? 0 : 1 };
  }
  // Rotate unit vector a toward unit vector b by fraction t along the arc.
  function slerp(a, b, t) {
    const cosine = clamp(dot(a, b), -1, 1);
    if (cosine > 0.9995) return unit(a.map((v, i) => v + (b[i] - v) * t));
    let axis = cross(a, b);
    if (Math.hypot(...axis) < 1e-6) axis = cross(a, Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
    axis = unit(axis);
    const angle = Math.acos(cosine) * t, ortho = cross(axis, a);
    return unit(a.map((v, i) => v * Math.cos(angle) + ortho[i] * Math.sin(angle)));
  }
  // Interpolate two hand frames (t = 0 gives a, 1 gives b), kept orthonormal.
  function blendFrames(a, b, t) {
    const u = slerp(a.u, b.u, t);
    let n = a.n.map((v, i) => v + (b.n[i] - v) * t);
    const along = dot(n, u);
    n = n.map((v, i) => v - along * u[i]);
    if (Math.hypot(...n) < 1e-6) n = b.n;
    return { u, n: unit(n), rollPreference: (a.rollPreference ?? 0) * (1 - t) + (b.rollPreference ?? 0) * t,
      wristFreedom: (a.wristFreedom ?? 0) * (1 - t) + (b.wristFreedom ?? 0) * t };
  }
  // A torso search can examine hundreds of poses on exactly the same holds.
  // Resolve those contacts and their support polygon once per stance.
  function contactGeometry(contacts, placements, airborneLimb = null, spatial = false, freeLimbs = []) {
    const targets = [], anchors = [];
    for (const [limb, id] of Object.entries(contacts)) {
      if (id == null) continue;
      const point=lookup(placements,id);
      const target=spatial ? contactAnchor(limb,point) : point;
      targets.push({ limb, target });
      if (target && limb !== airborneLimb && !freeLimbs.includes(limb)) anchors.push({ x: target.x, y: target.y });
    }
    return { targets, hull: convexHull(anchors), count: anchors.length };
  }
  function scoreTorso(torso, geometry, previous, body, overhangDeg) {
    let reachSquared = 0, angleSquared = 0, maxReachViolation = 0, maxAngleViolation = 0;
    let directionCost = 0, directionContacts = 0, reviewedContacts = 0, footDifficultyCost = 0, handDifficultyCost = 0, handGripCost = 0;
    let maxFootHeightViolation = 0;
    // Leave room for the hips to hang farther out in spatial playback.
    const headY=torso.y+(body.torsoLength+body.headRadius*1.65)*Math.cos(torso.theta);
    for (const { limb, target } of geometry.targets) {
      if (!target) return { cost: Infinity, maxReachViolation: Infinity, maxAngleViolation: Infinity };
      const root = rootFor(limb, torso, body), [a, b] = lengths(limb, body, target);
      const boneTarget = limbTarget(limb, target, torso, body);
      const d = distance(root, boneTarget);
      // Hand pull direction is from hold toward the shoulder. Foot force signs
      // cannot be inferred from these hand-grip screenshot annotations.
      let grip = null;
      if (LIMBS[limb].kind === 'arm') {
        const direction = directionPenalty(target, root);
        directionCost += direction.cost;
        if (direction.weight) directionContacts++;
        if (direction.weight === 1) reviewedContacts++;
        grip = gripCost(target, direction.mismatch);
        if (grip != null) handGripCost += grip;
        // Arm leverage on the hold, with the shoulder at a typical hang depth
        // (the planner has no depth of its own).
        const handCone = holdCone(target.profile);
        if (handCone?.weight === 1) {
          const leverage = gripLeverage(handCone, { x: target.x, y: target.y, z: target.z || 1 }, { x: root.x, y: root.y, z: PLANNER_SHOULDER_DEPTH });
          directionCost += (1 - leverage) ** 2;
          // Gaston: the hold's pull (the cone axis nearest hold→shoulder)
          // pointing sideways away from the body's midline.
          const lateral = { x: Math.cos(torso.theta), y: Math.sin(torso.theta) };
          const neck = { x: torso.x - Math.sin(torso.theta) * body.torsoLength, y: torso.y + Math.cos(torso.theta) * body.torsoLength };
          const handSide = Math.sign((target.x - neck.x) * lateral.x + (target.y - neck.y) * lateral.y) || LIMBS[limb].side;
          const toShoulder = Math.atan2(root.y - target.y, root.x - target.x);
          const off = a => Math.abs(Math.atan2(Math.sin(Math.atan2(a.y, a.x) - toShoulder), Math.cos(Math.atan2(a.y, a.x) - toShoulder)));
          const axis = handCone.axes.reduce((best, a) => (off(a) < off(best) ? a : best));
          const g = Math.max(0, handSide * (axis.x * lateral.x + axis.y * lateral.y));
          directionCost += g * g;
        }
        // An undercling is used standing over it: the centre of mass above
        // the hold, the arm curling it up.
        const cone = holdCone(target.profile);
        if (cone?.weight === 1 && cone.axes.every(axis => axis.y > 0.3)) {
          directionCost += Math.max(0, (target.y + 4 - (torso.y + body.torsoLength * 0.48)) / 12) ** 2;
        }
      }
      // A hand crossed past the body's midline reaches around the chest,
      // so it gets less of the arm's length the farther across it goes.
      let wrap = 0;
      if (LIMBS[limb].kind === 'arm') {
        const across = -LIMBS[limb].side * ((target.x - torso.x) * Math.cos(torso.theta) + (target.y - torso.y) * Math.sin(torso.theta));
        wrap = 0.35 * Math.max(0, across);
      }
      const reachViolation = segmentViolation(a, b, d + wrap);
      if (LIMBS[limb].kind === 'leg') {
        // A foot pushes its hold along the hold's direction (hip → hold).
        const cone = footCone(target.profile);
        if (cone.weight === 1) {
          const angle = coneAngle(cone, target.x - root.x, target.y - root.y), free = Math.min(179, cone.halfAngleDeg) * RAD;
          directionCost += (Math.max(0, angle - free) / (Math.PI - free)) ** 2;
          directionContacts++;
        }
        footDifficultyCost += spectrum?.footDifficulty(target, root).cost || 0;
        // A foot stays below its head and never goes above the hip line.
        maxFootHeightViolation=Math.max(maxFootHeightViolation,
          boneTarget.y+(torso.space?FOOT_BELOW_HEAD:PLANNING_HEADROOM)-headY,target.y-root.y);
        angleSquared+=.26*(Math.max(0,boneTarget.y-root.y-2)/9)**2;
      }
      const difficulty = target.difficulty;
      // Measured hold strength (force vectors) replaces the chart tier.
      if (LIMBS[limb].kind === 'arm' && grip == null && Number.isInteger(difficulty?.handTier)) {
        handDifficultyCost += difficulty.handConfidence * (difficulty.handTier / 3) * (0.4 + 0.6 * Math.min(1, d / (a + b)));
      }
      const angle = jointAngleDeg(a, b, Math.max(1e-5, d));
      // One source of joint limits: hard range from JOINT_LIMITS, and a mild
      // preference for the middle of the comfortable range.
      const [comfortMin, comfortMax, hardMin, hardMax] = JOINT_LIMITS[LIMBS[limb].kind === 'arm' ? 'elbow' : 'knee'];
      const angleViolation = Math.max(0, hardMin - angle, angle - hardMax);
      const comfortMid = (comfortMin + comfortMax) / 2;
      maxReachViolation = Math.max(maxReachViolation, reachViolation);
      maxAngleViolation = Math.max(maxAngleViolation, angleViolation);
      reachSquared += reachViolation * reachViolation + 2.2 * Math.max(0, (d + wrap) / (a + b) - 0.78) ** 2;
      angleSquared += angleViolation * angleViolation / 900 + 0.12 * ((angle - comfortMid) / 95) ** 2;
    }
    const com = { x: torso.x, y: torso.y + body.torsoLength * 0.48 };
    const hull = geometry.hull;
    const outside = outsideHullDistance(com, hull);
    // The 40° overhang only scales an out-of-support-polygon penalty by
    // tan(angle). It is not a calculation of force, friction, or fall risk.
    const overhangScale = Math.tan(Math.max(0, Math.min(70, overhangDeg)) * Math.PI / 180);
    const supportCost = (outside / 24) ** 2 * (1 + overhangScale) + Math.max(0, 3 - geometry.count) * 0.18;
    const effort = previous
      ? ((torso.x - previous.x) ** 2 + (torso.y - previous.y) ** 2) / 225 + ((torso.theta - previous.theta) / 0.25) ** 2 + (((torso.hipTheta || 0) - (previous.hipTheta || 0)) / 0.25) ** 2
      : 0;
    const orientationCost = (torso.theta / body.torsoAngleLimit) ** 2 * 0.2
      + ((torso.hipTheta || 0) / body.hipAngleLimit) ** 2 * 0.1
      + ((torso.theta - (torso.hipTheta || 0)) / 0.7) ** 2 * 0.12;
    return {
      cost: reachSquared * 12 + angleSquared * 4 + supportCost * 2.4 + effort * 0.12 + orientationCost + directionCost * 2 + footDifficultyCost * 0.35 + handDifficultyCost * 0.25 + handGripCost * 0.25 + maxFootHeightViolation ** 2 * 20,
      maxReachViolation, maxAngleViolation, supportCost, directionCost, footDifficultyCost, handDifficultyCost, handGripCost, directionContacts, reviewedContacts, com, hull,
      maxFootHeightViolation,
      reachable: maxReachViolation < 0.1,
      kinematic: maxReachViolation < 0.1 && maxAngleViolation < 0.1,
    };
  }
  function optimizeSeed(seed, geometry, previous, body, overhangDeg, iterations) {
    let torso = { x: seed.x, y: seed.y, theta: seed.theta, hipTheta: seed.hipTheta || 0 };
    let best = scoreTorso(torso, geometry, previous, body, overhangDeg);
    let xyStep = 7, angleStep = 0.16;
    for (let i = 0; i < iterations; i++) {
      let improved = false;
      for (const [key, step] of [['x', xyStep], ['y', xyStep], ['theta', angleStep], ['hipTheta', angleStep]]) {
        for (const direction of [-1, 1]) {
          const proposal = { ...torso, [key]: torso[key] + direction * step };
          proposal.x = Math.max(-62, Math.min(62, proposal.x));
          proposal.y = Math.max(0, Math.min(144, proposal.y));
          proposal.theta = Math.max(-body.torsoAngleLimit, Math.min(body.torsoAngleLimit, proposal.theta));
          proposal.hipTheta = Math.max(-body.hipAngleLimit, Math.min(body.hipAngleLimit, proposal.hipTheta));
          const candidate = scoreTorso(proposal, geometry, previous, body, overhangDeg);
          if (candidate.cost + 1e-9 < best.cost) { torso = proposal; best = candidate; improved = true; }
        }
      }
      if (!improved) { xyStep *= 0.58; angleStep *= 0.58; if (xyStep < 0.14) break; }
    }
    return { torso, score: best };
  }
  const HAND_DIGITS = [
    {name:'thumb',spread:-.83,length:.70,fractions:[.41,.34,.25],delay:-.13},
    {name:'index',spread:-.52,length:.94,fractions:[.47,.32,.21],delay:.03},
    {name:'middle',spread:-.17,length:1.04,fractions:[.47,.32,.21],delay:.11},
    {name:'ring',spread:.20,length:.98,fractions:[.46,.32,.22],delay:.07},
    {name:'little',spread:.55,length:.78,fractions:[.43,.32,.25],delay:-.08},
  ];
  function digitAngles(digit,grip,width,kind) {
    const small=clamp((3.5-width)/2.5,0,1);
    const close=clamp(grip+HAND_DIGITS[digit].delay*Math.sin(Math.PI*grip),0,1);
    if(digit===0) {
      const opposition=kind==='pinch' ? 1 : .45;
      return [12+37*opposition*close,10+24*close,7+17*close];
    }
    // Slopers take a flatter open hand. On edges the proximal joint
    // stays open while the middle joint curls and the nail tilts back.
    const follow = close * (.68 + .32 * close);
    if (kind === 'sloper') return [9 - 6*close, 8 + (29 + digit)*close, 5 + 16*follow];
    const pocket=kind==='pocket' && (digit===1 || digit===4);
    const edge=kind==='edge' || small>.35;
    const power=pocket ? .46*close : close;
    return [9 + (edge ? -5 : 7 + digit) * close, 8 + (edge ? 76 : kind==='jug' ? 64 : 49) * power,
      5 + (edge ? -15 : 24) * follow * (pocket ? .46 : 1)];
  }
  function digitChain(digit,parameters) {
    const {hand,palm,across,sign,grip,surface,angles,scale,board}=parameters;
    const thumb=digit.name==='thumb';
    const proximity = surface?.heightAt ? parameters.proximity : 0;
    // Keep a knuckle-width gap even on narrow edges. Outside digits can
    // drape past the edge instead of stacking on top of the middle fingers.
    const spacing = 1.67 + .28 * (1 - grip);
    const offset = sign * digit.spread * spacing;
    const axis = parameters.gripAxis ?? palm;
    const flat = Math.hypot(axis[0], axis[1]) > .05 ? unit([axis[0], axis[1], 0]) : surface?.lipDirection || [0,1,0];
    const along = slerp(palm, flat, proximity);
    const lateral = slerp(across, [flat[1], -flat[0], 0], proximity);
    const normal = unit(cross(along, lateral));
    const edge = surface?.kind === 'edge' ? proximity : 0;
    const root = addScaled(hand, along, thumb ? -1.36 : -.46 - .18 * Math.abs(offset) - .28 * edge);
    const base = addScaled(root, lateral, thumb ? offset * .78 : offset);
    const radius = thumb ? .34 : digit.name === 'little' ? .24 : .285;
    if (board) {
      const height = surface?.heightAt?.(base.x, base.y) || 0;
      const arch = thumb ? .58 : .85 - .16 * offset ** 2 - .21 * edge;
      base.z = Math.max(radius, height + radius, base.z + proximity * arch);
    }
    // The thumb sweeps out of the palm and then rotates back towards the
    // opposing pads. Its flexion plane is distinct from the four fingers.
    const pinch = surface?.kind === 'pinch' ? proximity : 0;
    const fan = thumb ? -sign * (1.44 - grip * (.47 - .33 * pinch)) : offset * (.14 - .18 * grip);
    const forward = unit(along.map((v,i) => v + fan * lateral[i]));
    const opposition = thumb ? sign * grip * (.85 + .62 * pinch) : 0;
    const bend = normal.map((v,i) => v + opposition * lateral[i]);
    const inwardAxis = unit(bend.map((v,i) => v - dot(bend,forward) * forward[i]));
    const lengths = digit.fractions.map(fraction => scale * digit.length * fraction);
    // Fit all three bones together. Opening at the base lets the fingertip
    // hook the far side even when the middle knuckle must clear the crown.
    function trace(pitch, flex) {
      const joints = [base];
      const solution = [pitch, angles[1] * flex, angles[2] * flex];
      let curl = 0;
      for (let i = 0; i < lengths.length; i++) {
        curl += solution[i] * RAD;
        const direction = forward.map((v,j) => v * Math.cos(curl) + inwardAxis[j] * Math.sin(curl));
        joints.push(addScaled(joints[i], direction, lengths[i]));
      }
      const dorsal = forward.map((v,i) => v * Math.sin(curl) - inwardAxis[i] * Math.cos(curl));
      return { name: digit.name, joints, angles: solution, dorsal, radius };
    }
    function clears({joints}) {
      for (let i = 1; i < joints.length; i++) {
        const pad = radius * (1 - .075 * i);
        if (joints[i].z < pad) return false;
        if (!surface?.heightAt) continue;
        const start = joints[i-1], delta = vector(start, joints[i]);
        for (const fraction of [.25,.5,.75,1]) {
          const p = addScaled(start, delta, fraction);
          if (p.z > surface.depth + pad) continue;
          if (surface.occupiedAt ? surface.occupiedAt(p.x, p.y, p.z, pad)
            : p.z < surface.heightAt(p.x, p.y) + pad) return false;
        }
      }
      return true;
    }
    const desired = trace(angles[0], 1);
    if (!board || clears(desired)) return desired;
    // Extend the first joint before relaxing the remaining joints. Use one
    // continuous parameter so contact changes smoothly while scrubbing.
    const opened = t => trace(angles[0] - (angles[0] + 26) * Math.min(1, t), Math.min(1, 2 - t));
    let blocked = 0, clear = 2;
    for (let i = 0; i < 11; i++) {
      const mid = (blocked + clear) / 2;
      if (clears(opened(mid))) clear = mid;
      else blocked = mid;
    }
    return opened(clear);
  }
  function extremities(pose, body, motion, jointsOnly) {
    pose.hands = {}; pose.feet = {};
    for (const side of ['left', 'right']) {
      const sign = side === 'left' ? -1 : 1;
      const contact = pose.points[side + 'Hand'], elbow = pose.points[side + 'Elbow'];
      const toe = pose.points[side + 'Foot'], knee = pose.points[side + 'Knee'];
      if (contact && elbow) {
        const grip = motion?.movingLimb === side+'Hand' && motion.fingerClosure != null
          ? motion.fingerClosure : motionGrip(motion,side+'Hand');
        const hand3d={...contact,z:pose.depth?.[side+'Hand']};
        const frame=pose.handFrames?.[side+'Hand'];
        const wrist = frame ? frame.wrist : twoBone({...elbow,z:pose.depth?.[side+'Elbow']},hand3d,body.lowerArm,body.palmLength,sign,-.72);
        pose.points[side + 'Wrist'] = {x:wrist.x,y:wrist.y};
        if (pose.depth) pose.depth[side + 'Wrist'] = wrist.z;
        const fingers = [];
        const patch=pose.gripPatches?.[side+'Hand'];
        const width=patch?.width??4;
        const kind=patch?.surface?.kind ?? contact.profile?.gripType;
        const flexion=HAND_DIGITS.map((_,digit)=>digitAngles(digit,grip,width,kind));
        const digits=[];
        if (!jointsOnly) {
          const palm=frame ? frame.u : unit(vector(wrist,hand3d));
          const across=frame ? unit(cross(frame.n,frame.u)) : unit(Math.hypot(palm[0],palm[1])>.001?[palm[1],-palm[0],0]:[1,0,0]);
          for (const [index,angles] of flexion.entries()) {
            const digit=digitChain(HAND_DIGITS[index],{hand:hand3d,palm,across,sign,grip,proximity:patch?.proximity ?? 1,surface:patch?.surface,
              gripAxis:motion?.gripAxes?.[side+'Hand'],angles,scale:body.fingerLength,board:Boolean(pose.depth)});
            digits.push(digit);
            fingers.push(digit.joints);
            flexion[index]=digit.angles;
          }
        }
        pose.hands[side] = { wrist, contact, fingers, flexion, digits };
      }
      if (toe && knee) {
        const angle = (pose.torso.hipTheta || 0) + sign * 0.22;
        let heel = { x: toe.x - sign * Math.cos(angle) * body.footLength, y: toe.y - 0.2 };
        let ankle,ball;
        if (pose.depth) {
          const shoe = shoeAt({ ...toe, z: pose.depth[side + 'Foot'] }, pose.torso, body, sign);
          pose.depth[side + 'Heel'] = shoe.heel.z;
          pose.depth[side + 'Ankle'] = shoe.ankle.z;
          ball=shoe.ball;
          heel = { x: shoe.heel.x, y: shoe.heel.y };
          ankle = { x: shoe.ankle.x, y: shoe.ankle.y };
        } else ankle = limbTarget(side + 'Foot', toe, pose.torso, body);
        pose.points[side + 'Ankle'] = ankle; pose.points[side + 'Heel'] = heel; pose.points[side + 'Toe'] = { ...toe };
        pose.feet[side] = { ankle, heel, toe, knee, ball };
      }
    }
  }
  function articulation(pose,headTilt,overhangDeg,skipFingers=false,motion=null) {
    const angles={}, outside={};
    let comfort=0;
    const add=(name,type,value)=>{
      const [min,max,hardMin,hardMax]=JOINT_LIMITS[type];
      angles[name]=value;
      if(value<hardMin || value>hardMax) outside[name]=Math.max(hardMin-value,value-hardMax);
      comfort+=(Math.max(0,min-value,value-max)/25)**2;
    };
    const p=name=>({...pose.points[name],z:pose.depth?.[name]});
    const up=unit(vector(p('pelvis'),p('neck')));
    const chestRight=unit(vector(p('leftShoulder'),p('rightShoulder')));
    const hipRight=unit(vector(p('leftHip'),p('rightHip')));
    const hipForward=unit(cross(up,hipRight));
    const down=up.map(x=>-x);
    const height=point=>point.y*Math.cos(overhangDeg*RAD)-(point.z||0)*Math.sin(overhangDeg*RAD);
    let footClearance=Infinity,footAboveHip=-Infinity,highFootViolation=0;
    // Spine bend between pelvis and chest. Whole-trunk pitch is not a spine
    // bend; the legacy stance still counts it so its numbers stay comparable.
    add('spine','spine', Math.hypot(pose.torso.theta-(pose.torso.hipTheta||0),
      (pose.torso.space?.chestYaw||0)-(pose.torso.space?.hipYaw||0),pose.physics?0:pose.torso.space?.pitch||0)*DEG);
    if(pose.points.lumbar) {
      add('lumbar','spine',angleBetween(vector(p('pelvis'),p('lumbar')),vector(p('lumbar'),p('thoracic'))));
      add('thoracic','spine',angleBetween(vector(p('lumbar'),p('thoracic')),vector(p('thoracic'),p('neck'))));
    }
    add('neck','neck',Math.abs(headTilt)*DEG);
    for(const side of ['left','right']) {
      const sign=side==='left'?-1:1;
      const name=joint=>side+joint;
      if(pose.hands[side]) {
        const shoulder=p(name('Shoulder')),elbow=p(name('Elbow')),wrist=p(name('Wrist')),hand=p(name('Hand'));
        const arm=unit(vector(shoulder,elbow));
        add(name('ShoulderElevation'),'shoulderElevation',angleBetween(down,arm));
        add(name('ShoulderCross'),'shoulderCross',Math.asin(clamp(-sign*dot(chestRight,arm),-1,1))*DEG);
        add(name('Elbow'),'elbow',angleBetween(vector(elbow,shoulder),vector(elbow,wrist)));
        add(name('Wrist'),'wrist',angleBetween(vector(elbow,wrist),vector(wrist,hand)));
        const frame=pose.handFrames?.[name('Hand')];
        if (frame) {
          const roll = forearmRollDeg(shoulder, elbow, wrist, frame.n, sign, pose.bendVectors?.[name('Hand')]);
          add(name('ForearmRoll'), 'forearmRoll', roll);
          comfort += gripRollCost((frame.rollPreference ?? 0) * frame.grip, roll);
        }
        if(!skipFingers) for(const [i,flexion] of pose.hands[side].flexion.entries()) {
          for(const [j,joint] of ['MCP','PIP','DIP'].entries()) {
            const jointName=i===0?'Thumb'+['CMC','MCP','IP'][j]:'Digit'+i+joint;
            add(name(jointName),'finger'+joint,flexion[j]);
          }
        }
      }
      if(pose.feet[side]) {
        const hip=p(name('Hip')),knee=p(name('Knee')),ankle=p(name('Ankle')),toe=p(name('Foot')),heel=p(name('Heel'));
        const thigh=unit(vector(hip,knee));
        const hipMotion=hipAngles(thigh,down,hipRight,hipForward,sign);
        add(name('HipElevation'),'hipElevation',hipMotion.elevation);
        add(name('HipExtension'),'hipExtension',hipMotion.extension);
        add(name('HipSide'),'hipSide',hipMotion.side);
        add(name('Knee'),'knee',angleBetween(vector(knee,hip),vector(knee,ankle)));
        const rotation=hipRotationDeg(hip,knee,ankle,hipRight,sign);
        if(rotation!=null) add(name('HipRotation'),'hipRotation',rotation);
        // A high step needs room for the knee to lead the toe. An unsupported
        // knee folded below the shoe does not get the elevated-foot allowance.
        const footHeight=height(toe),high=toe.y-hip.y;
        const kneeRoom=height(knee)-footHeight;
        if(high>0 && motion?.technique)comfort+=clamp(high/5,0,1)*(Math.max(0,1-kneeRoom)/3)**2;
        add(name('Ankle'),'ankle',90-angleBetween(vector(ankle,knee),vector(heel,toe)));
        for(const part of [toe,heel,ankle]) footClearance=Math.min(footClearance,p('head').y-part.y,height(p('head'))-height(part));
        footAboveHip=Math.max(footAboveHip,toe.y-hip.y);
        const allowance=5*clamp(kneeRoom/3,0,1);
        highFootViolation=Math.max(highFootViolation,high-allowance);
      }
    }
    return {angles,outside,comfort,footClearance,footAboveHip,highFootViolation,maxViolation:Math.max(0,...Object.values(outside))};
  }
  function constrainTorso(torso, geometry, body, space, motion, overhangDeg, pitchAdjustments = 2, physics = false) {
    const constrained = clampTorsoArticulation({ ...torso, space }, body, physics);
    // Each planted hand or shoe defines a reach sphere for the pelvis.
    // Project in all three dimensions so an extended limb can draw the
    // hips in toward the wall as well as moving them up or across.
    const limits = geometry.targets.map(({ limb, target }) => {
      const contact = { ...target, z: target.z || 0 };
      const root = rootFor(limb, constrained, body);
      const end = limbTarget(limb, contact, constrained, body);
      const [upper, lower] = lengths(limb, body, target, motion);
      const leg = LIMBS[limb].kind === 'leg';
      const kneeAngle = 122 - (limb === motion?.supportFoot ? 9 * (motion.load || 0) : 0);
      const reach = degrees=>Math.sqrt(upper ** 2 + lower ** 2 - 2 * upper * lower * Math.cos(degrees*RAD));
      return { x: torso.x + end.x - root.x, y: torso.y + end.y - root.y,
        z: space.depth + end.z - root.z, radius: upper + lower - 0.65,
        minRadius:reach(JOINT_LIMITS[leg?'knee':'elbow'][2]+1), flexed: leg ? reach(kneeAngle) : null };
    });
    let depth = space.depth;
    const hands = geometry.targets.filter(({limb})=>LIMBS[limb].kind==='arm').map(({target})=>target);
    const {neck,head}=bodyHead(constrained,body,motion);
    const trunk=unit(vector({...constrained,z:depth},neck));
    const upperBody=[
      [head,5.4],
      [neck,5.3],
      [addScaled(neck,trunk,-4.8),6.0],
    ].map(([point,radius])=>({x:point.x-torso.x,y:point.y-torso.y,z:point.z-depth,radius}));
    function makeRoomForHands() {
      // A grip in front of the face or sternum needs room for the palm
      // and forearm. Let the rib cage move out while the holds stay fixed.
      let requested=depth;
      for(const pad of upperBody) for(const hand of hands) {
        const dx=constrained.x+pad.x-hand.x,dy=constrained.y+pad.y-hand.y;
        const room=pad.radius**2-dx**2-dy**2;
        if(room>0) requested=Math.max(requested,(hand.z||0)-pad.z+Math.sqrt(room));
      }
      depth+=Math.min(2.5,(requested-depth)*.6);
    }
    const wallAngle = overhangDeg * Math.PI / 180;
    const upY = Math.cos(wallAngle), upZ = -Math.sin(wallAngle);
    const height = p => p.y*upY+(p.z||0)*upZ;
    // Use the lowest possible gaze within the current neck angle so later
    // torso projection cannot invalidate the clearance through a head turn.
    const lowHead=bodyHead(constrained,body).head;
    lowHead.y-=body.headRadius*1.65*(Math.cos(constrained.theta)-Math.cos(Math.abs(constrained.theta)+.32*(motion?.attention??0)));
    const offsetY=lowHead.y-torso.y, offsetHeight=height(lowHead)-height({y:torso.y,z:depth});
    let minY=-Infinity,minHeight=4.5;
    for(const {limb,target} of geometry.targets) if (LIMBS[limb].kind==='leg') {
      const shoe=shoeAt(target,constrained,body,LIMBS[limb].side);
      for(const point of [target,shoe.heel,shoe.ankle]) {
        minY=Math.max(minY,point.y+FOOT_BELOW_HEAD-offsetY);
        minHeight=Math.max(minHeight,height(point)+FOOT_BELOW_HEAD-offsetHeight);
      }
    }
    function clearFloor() {
      const boardCorrection=Math.max(0,minY-constrained.y);
      constrained.y+=boardCorrection;
      const correction = Math.max(0, minHeight - constrained.y * upY - depth * upZ);
      constrained.y += upY * correction;
      depth += upZ * correction;
      return correction+boardCorrection;
    }
    function project(limit, radius, weight, minimum=false) {
      const dx = constrained.x - limit.x, dy = constrained.y - limit.y, dz = depth - limit.z;
      const dist = Math.hypot(dx, dy, dz);
      if (minimum ? dist>=radius : dist<=radius) return 0;
      if (dist<1e-8) {constrained.y+=radius*weight;return radius*weight;}
      const correction = (dist - radius) * weight;
      constrained.x -= dx * correction / dist;
      constrained.y -= dy * correction / dist;
      depth -= dz * correction / dist;
      return Math.abs(correction);
    }
    // Bias the pose toward usable knee flexion. The final reach pass can
    // relax this preference when contacts span an unusually long stance.
    // The physics solver chooses the pelvis itself and only needs reach.
    for (let iteration = 0; iteration < (physics ? 0 : 9); iteration++) {
      makeRoomForHands();
      for (const limit of limits) {
        if (limit.flexed) project(limit, limit.flexed, 0.5);
        project(limit,limit.minRadius,.65,true);
        project(limit, limit.radius, 1);
      }
      clearFloor();
    }
    for (let iteration = 0; iteration < 42; iteration++) {
      // Finish with the convex reach and floor constraints. Enforcing the
      // minimum bend radius here can switch sides suddenly when the moving
      // hand passes close to the shoulder.
      const reachCorrection = limits.reduce((sum, limit) => sum + project(limit, limit.radius, 1), 0);
      if (reachCorrection + clearFloor() < 0.001) break;
    }
    // On a long reach the pelvis can be drawn closer to the board. Ease
    // the lean in response so the chest does not disappear into the panel.
    const minPitch = Math.asin(Math.max(-0.9, Math.min(0.24, (3.4 - depth) / body.torsoLength)));
    if (!physics && pitchAdjustments && space.pitch < minPitch - 0.002) {
      return constrainTorso(torso, geometry, body, { ...space, pitch: minPitch }, motion, overhangDeg, pitchAdjustments - 1);
    }
    constrained.space = { ...constrained.space, depth };
    return constrained;
  }
  function clampTorsoArticulation(torso, body, physics = false) {
    const theta = Math.max(-body.torsoAngleLimit, Math.min(body.torsoAngleLimit, torso.theta || 0));
    const hipLimit = Math.min(body.hipAngleLimit, body.pelvisTorsoAngleLimit ?? 0.18);
    const requestedHip = torso.hipTheta || 0;
    // Keep the pelvis and ribcage moving as one trunk. Allow a small amount of
    // pelvic counter-rotation for foot placements, but avoid a sharp waist kink.
    const hipTheta = Math.max(theta - hipLimit, Math.min(theta + hipLimit,
      Math.max(-body.hipAngleLimit, Math.min(body.hipAngleLimit, requestedHip))));
    const space=torso.space;
    if (!space) return { ...torso, theta, hipTheta };
    const swivel=physics ? clamp(space.activeRotation||0,0,1) : 0;
    const pelvisYawLimit=.3+.24*swivel, spineTwistLimit=.25+.15*swivel;
    const hipYaw=clamp(space.hipYaw||0,-pelvisYawLimit,pelvisYawLimit);
    const chestYaw=clamp(space.chestYaw||0,hipYaw-spineTwistLimit,hipYaw+spineTwistLimit);
    // Pitch is the whole trunk's lean relative to the wall, not a spine bend:
    // a body hanging plumb under a 40° overhang has pitch ≈ −0.70.
    if (physics) return { ...torso, theta, hipTheta, space:{...space,hipYaw,chestYaw,pitch:clamp(space.pitch||0,-1.1,.3)} };
    const pitchLimit=Math.sqrt((JOINT_LIMITS.spine[3]*RAD)**2-(theta-hipTheta)**2-(chestYaw-hipYaw)**2);
    return { ...torso, theta, hipTheta, space:{...space,hipYaw,chestYaw,
      pitch:clamp(space.pitch||0,-Math.min(.72,pitchLimit),.24)} };
  }
  function solve(contacts, placements, previous = null, options = {}) {
    const body = { ...DEFAULT_BODY, ...(options.body || {}) };
    const overhangDeg = options.overhangDeg ?? 40;
    const iterations = options.iterations ?? 16;
    const geometry = contactGeometry(contacts, placements, null, options.useGripPatches);
    const endpoints = geometry.targets.map(({ target }) => target).filter(Boolean);
    const mean = endpoints.reduce((acc, p) => ({ x: acc.x + p.x / endpoints.length, y: acc.y + p.y / endpoints.length }), { x: 0, y: 0 });
    const previousTorso = previous || { x: mean.x, y: mean.y - body.torsoLength * 0.7, theta: 0 };
    const seeds = [previousTorso, { x: mean.x, y: mean.y - body.torsoLength * 0.6, theta: 0 }, { x: mean.x, y: mean.y - body.torsoLength, theta: -0.12 }];
    let best = null;
    for (const seed of seeds) {
      const result = optimizeSeed(seed, geometry, previous, body, overhangDeg, iterations);
      if (!best || result.score.cost < best.score.cost) best = result;
    }
    return poseAt(best.torso, contacts, placements, options);
  }
  function spatialCenterOfMass(points, depth) {
    const center = { x: 0, y: 0, z: 0 };
    let total = 0;
    const add = (a, b, mass) => {
      if (!points[a] || !points[b]) return;
      center.x += mass * (points[a].x + points[b].x) / 2;
      center.y += mass * (points[a].y + points[b].y) / 2;
      center.z += mass * (depth[a] + depth[b]) / 2;
      total += mass;
    };
    // Approximate segment masses for a center-of-mass marker during playback.
    const m = SEGMENT_MASSES;
    add('pelvis', 'pelvis', m.pelvis);
    if(points.lumbar && points.thoracic) {
      add('pelvis','lumbar',m.trunk*.31);
      add('lumbar','thoracic',m.trunk*.36);
      add('thoracic','neck',m.trunk*.33);
    } else add('pelvis', 'neck', m.trunk);
    add('head', 'head', m.head);
    for (const side of ['left', 'right']) {
      add(side + 'Hip', side + 'Knee', m.thigh);
      add(side + 'Knee', side + 'Foot', m.shank);
      add(side + 'Shoulder', side + 'Elbow', m.upperArm);
      add(side + 'Elbow', side + 'Hand', m.forearm);
    }
    return { x: center.x / total, y: center.y / total, z: center.z / total };
  }
  /* Lawson–Hanson nonnegative least squares on normal equations: minimise
     ½xᵀGx − hᵀx subject to x ≥ 0. The passive set's Cholesky factor is grown
     one row at a time and rebuilt only when a variable leaves. `warm` seeds
     the passive set with a previous solution's support. */
  function nonnegativeLeastSquares(G, h, n, warm = null) {
    const x = new Float64Array(n), z = new Float64Array(n), passive = new Uint8Array(n);
    const order = new Int32Array(n), L = new Float64Array(n * n), y = new Float64Array(n);
    let m = 0;
    const append = (k) => {
      // New row of L for variable k: L[m,:m] solves L l = G[order, k].
      for (let i = 0; i < m; i++) {
        let sum = G[order[i] * n + k];
        for (let q = 0; q < i; q++) sum -= L[i * n + q] * L[m * n + q];
        L[m * n + i] = sum / L[i * n + i];
      }
      let diag = G[k * n + k];
      for (let q = 0; q < m; q++) diag -= L[m * n + q] ** 2;
      L[m * n + m] = Math.sqrt(Math.max(diag, 1e-12));
      order[m++] = k;
      passive[k] = 1;
    };
    const rebuild = () => {
      const keep = [];
      for (let i = 0; i < m; i++) if (passive[order[i]]) keep.push(order[i]);
      m = 0;
      for (const k of keep) { passive[k] = 0; append(k); }
    };
    const solveSubproblem = () => {
      for (let i = 0; i < m; i++) { let sum = h[order[i]]; for (let q = 0; q < i; q++) sum -= L[i * n + q] * y[q]; y[i] = sum / L[i * n + i]; }
      for (let i = m - 1; i >= 0; i--) { let sum = y[i]; for (let q = i + 1; q < m; q++) sum -= L[q * n + i] * y[q]; y[i] = sum / L[i * n + i]; }
      for (let i = 0; i < m; i++) z[order[i]] = y[i];
    };
    const settle = () => {
      // Step toward the subproblem solution until every passive value stays positive.
      for (let guard = 0; guard < 3 * n; guard++) {
        solveSubproblem();
        let alpha = 1, blocked = false;
        for (let i = 0; i < m; i++) {
          const k = order[i];
          if (z[k] <= 1e-12) { blocked = true; const step = x[k] / Math.max(1e-18, x[k] - z[k]); if (step < alpha) alpha = step; }
        }
        if (!blocked) { for (let i = 0; i < m; i++) x[order[i]] = z[order[i]]; return; }
        let removed = false;
        for (let i = 0; i < m; i++) {
          const k = order[i];
          x[k] += alpha * (z[k] - x[k]);
          if (x[k] <= 1e-12) { x[k] = 0; passive[k] = 0; removed = true; }
        }
        if (removed) rebuild();
      }
    };
    if (warm) {
      for (let k = 0; k < n; k++) if (warm[k] > 0) { x[k] = warm[k]; append(k); }
      if (m) settle();
    }
    for (let iteration = 0; iteration < 3 * n; iteration++) {
      let best = -1, bestValue = 1e-10;
      for (let i = 0; i < n; i++) {
        if (passive[i]) continue;
        let w = h[i];
        for (let q = 0; q < m; q++) w -= G[i * n + order[q]] * x[order[q]];
        if (w > bestValue) { bestValue = w; best = i; }
      }
      if (best < 0) break;
      append(best);
      settle();
    }
    return x;
  }
  /* Static contact forces with joint effort, for the physics pose solver.

     Solves for nonnegative ray coefficients c (each ray a unit force direction
     on the climber at one contact) minimising
        14400·|equilibrium residual|²           (force; torque about the CoM /28)
      + Σ_joints (torque · axis / capacity)²     (elbow, knee, ankle: hinge axis;
                                                 shoulder, hip, spine: all three)
      + Σ_hands (|F| / fSoft)² + Σ_feet .05|F|² + Σ_contacts (|M| / Mcap)²
     Hand rays exist only inside the hold's pull cone (both directions of a
     dual-use hold) and may pull out from the wall up to the grip's ratio; a
     hand's total is capped by its strength. Torques use the contact forces
     plus the weight of the segments beyond each joint, with the pelvis as root.
     Units: body weight (BW) and inches. */
  function contactEffort(pose, options = {}) {
    if (!pose?.depth || !pose.points?.pelvis) return null;
    const overhangDeg = options.overhangDeg ?? 40, wallAngle = overhangDeg * RAD;
    const gravity = [0, -Math.cos(wallAngle), Math.sin(wallAngle)];
    const reaction = options.requiredReaction ?? gravity.map(value=>-value);
    const effectiveGravity = reaction.map(value=>-value);
    const P = key => pose.points[key] ? [pose.points[key].x, pose.points[key].y, pose.depth[key] ?? 0] : null;
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    const com = options.centerOfMass ?? spatialCenterOfMass(pose.points, pose.depth);
    const center = [com.x, com.y, com.z];
    const activation=pose.motion?.activation;
    const movingLimb=pose.motion?.movingLimb;
    const unloaded = new Set([options.unloaded, pose.motion?.airborne || activation===0 ? movingLimb : null, ...(pose.freeLimbs || [])].filter(Boolean));
    const m = SEGMENT_MASSES;
    const segment = (a, b, mass) => (P(a) && P(b) ? { at: mid(P(a), P(b)), mass } : null);
    // Segments beyond each joint (pelvis is the root).
    const arm = side => [segment(side + 'Shoulder', side + 'Elbow', m.upperArm), segment(side + 'Elbow', side + 'Hand', m.forearm)];
    const leg = side => [segment(side + 'Hip', side + 'Knee', m.thigh), segment(side + 'Knee', side + 'Foot', m.shank)];
    const hingeOf = (a, b, c, limb) => {
      const axis = cross(sub(P(b), P(a)), sub(P(c), P(b)));
      const span = Math.hypot(...sub(P(c), P(a)));
      if (Math.hypot(...axis) > 1e-3 * span * span) return unit(axis);
      const bend = pose.bendVectors?.[limb];
      return bend ? unit(cross(sub(P(c), P(a)), bend)) : null;
    };
    const joints = [];
    for (const side of ['left', 'right']) {
      const hand = side + 'Hand', foot = side + 'Foot';
      if (P(side + 'Elbow') && P(side + 'Wrist')) {
        joints.push({ name: side + 'Elbow', type: 'elbow', at: P(side + 'Elbow'), contacts: [hand], segments: [arm(side)[1]],
          axes: [hingeOf(side + 'Shoulder', side + 'Elbow', side + 'Wrist', hand)].filter(Boolean) });
        joints.push({ name: side + 'Shoulder', type: 'shoulder', at: P(side + 'Shoulder'), contacts: [hand], segments: arm(side) });
      }
      if (P(side + 'Knee') && P(side + 'Ankle')) {
        joints.push({ name: side + 'Hip', type: 'hip', at: P(side + 'Hip'), contacts: [foot], segments: leg(side) });
        joints.push({ name: side + 'Knee', type: 'knee', at: P(side + 'Knee'), contacts: [foot], segments: [leg(side)[1]],
          axes: [hingeOf(side + 'Hip', side + 'Knee', side + 'Ankle', foot)].filter(Boolean) });
        const shin = sub(P(side + 'Knee'), P(side + 'Ankle')), sole = P(side + 'Heel') ? sub(P(foot), P(side + 'Heel')) : null;
        const ankleAxis = sole && Math.hypot(...cross(shin, sole)) > 1e-6 ? unit(cross(shin, sole)) : null;
        if (ankleAxis) joints.push({ name: side + 'Ankle', type: 'ankle', at: P(side + 'Ankle'), contacts: [foot], segments: [], axes: [ankleAxis] });
      }
    }
    joints.push({ name: 'spine', type: 'spine', at: P('pelvis'), contacts: ['leftHand', 'rightHand'],
      segments: [segment('pelvis', 'neck', m.trunk), segment('head', 'head', m.head), ...arm('left'), ...arm('right')] });
    for (const joint of joints) joint.segments = joint.segments.filter(Boolean);

    // Rays per contact (force on the climber).
    const contacts = [];
    for (const [limb, spec] of Object.entries(LIMBS)) {
      if (unloaded.has(limb) || !P(limb)) continue;
      const origin = P(limb);
      let rays, weight, cap = Infinity, rayExtra = null;
      if (spec.kind === 'leg') {
        // A shoe only pushes. The hold pushes the climber opposite the way the
        // foot presses it (inside the hold's cone), tilted toward or away from
        // the wall by rubber friction on that surface, plus a plain push
        // against the board. The leg is never in tension: the force on the
        // climber may not point away from the hip (no pulling with the leg;
        // heel and toe hooks are not modelled).
        const cone = footCone(pose.points[limb].profile);
        const half = Math.min(80, cone.halfAngleDeg) * RAD;
        const mu = FOOT_FRICTION[cone.gripType] ?? 0.5;
        rays = [[0, 0, 1]];
        for (const axis of cone.axes) for (const phi of [-half, half]) {
          const c = Math.cos(phi), s = Math.sin(phi);
          const n = [-(axis.x * c - axis.y * s), -(axis.x * s + axis.y * c)];
          for (const tilt of [mu, -mu]) rays.push([n[0], n[1], tilt]);
        }
        const hip = P(limb.replace('Foot', 'Hip'));
        if (hip) rays = clipToHalfSpace(rays.map(unit), unit(sub(hip, origin)));
        weight = 0.05;
      } else {
        const profile = pose.points[limb].profile;
        let cone = holdCone(profile);
        if (!cone) {
          // No usable label: allow a wide cone around hold→shoulder.
          const shoulder = P(limb.replace('Hand', 'Shoulder'));
          const toward = unit([shoulder[0] - origin[0], shoulder[1] - origin[1], 0]);
          cone = { axes: [{ x: toward[0], y: toward[1] }], halfAngleDeg: 120, strength: null, gripType: null };
        }
        const half = Math.min(170, cone.halfAngleDeg) * RAD * 0.95;
        const outward = (GRIP[cone.gripType] || GRIP.edge).outward;
        rays = [];
        // The cone's two edge directions span its interior when the
        // half-angle is under 90°; a wider cone also needs its centre.
        for (const axis of cone.axes) for (const phi of half > 80 * RAD ? [-half, 0, half] : [-half, half]) {
          const c = Math.cos(phi), s = Math.sin(phi);
          const pull = [axis.x * c - axis.y * s, axis.x * s + axis.y * c];
          // The climber pulls the hold in-plane and out from the wall; the
          // hold's reaction on the hand is the opposite.
          for (const out of [0, outward]) rays.push([-pull[0], -pull[1], -out]);
        }
        // An arm only pulls: the force on the climber at the hand may not
        // push the hand toward the shoulder. (On a 40° overhang nothing is
        // mantled or pressed.)
        // Checked in 3D and also up and across the wall: on the overhang the
        // shoulder is far out from the board, so pulling an overhead
        // undercling outward would otherwise pass while the hand in fact
        // pushes up toward the shoulder.
        const shoulder = P(limb.replace('Hand', 'Shoulder'));
        if (shoulder) {
          rays = clipToHalfSpace(rays.map(unit), unit(sub(origin, shoulder)));
          const inPlane = [origin[0] - shoulder[0], origin[1] - shoulder[1], 0];
          if (Math.hypot(...inPlane) > 1e-6) rays = clipToHalfSpace(rays, unit(inPlane));
        }
        const strength = Number.isFinite(cone.strength) ? cone.strength : 0.5;
        // The usable grip shrinks when the arm runs across the hold's pull.
        const leverage = shoulder ? gripLeverage(cone, { x: origin[0], y: origin[1], z: origin[2] },
          { x: shoulder[0], y: shoulder[1], z: shoulder[2] }) : 1;
        const fSoft = (0.25 + 0.85 * strength) * leverage;
        weight = 1 / fSoft ** 2;
        // Pulling a hold toward the body's midline uses the lats and chest;
        // pulling it away (a gaston: thumb down, elbow out) loads the weak
        // shoulder abductors and rotators. Each direction pays extra by how
        // far it pulls away from the midline (see GASTON_SOFT).
        const neck = P('neck'), leftShoulder = P('leftShoulder'), rightShoulder = P('rightShoulder');
        if (neck && leftShoulder && rightShoulder) {
          // Sideways, along the shoulder line, toward the hand's own side.
          const lateral = unit([rightShoulder[0] - leftShoulder[0], rightShoulder[1] - leftShoulder[1], 0]);
          const handSide = Math.sign((origin[0] - neck[0]) * lateral[0] + (origin[1] - neck[1]) * lateral[1]) || LIMBS[limb].side;
          const away = lateral.map(v => v * handSide);
          rayExtra = rays.map(ray => {
            const pull = Math.hypot(ray[0], ray[1]);
            const g = pull > 1e-6 ? Math.max(0, -(ray[0] * away[0] + ray[1] * away[1]) / pull) : 0;
            return g * g / GASTON_SOFT ** 2;
          });
        }
        cap = (profile?.kind === 'foot' ? 0.3 : 0.6 + 0.9 * strength) * leverage;
      }
      if (options.loadPreference?.limb === limb) weight *= options.loadPreference.weight;
      // A hand or toe also resists a little twisting (finger/wrist and toe
      // friction moments), which keeps matched two-point stances from being
      // knife-edges. Costed as (moment / capacity)²; capacity in BW·in.
      if (!rays.length) continue; // nothing this limb can carry here
      const participation=limb===movingLimb && Number.isFinite(activation) ? Math.max(.04,activation) : 1;
      const momentCapacity = (spec.kind === 'leg' ? 0.8 : 0.6)*participation;
      weight/=participation**2;
      if(Number.isFinite(cap))cap*=participation;
      contacts.push({ limb, origin, rays: rays.map(unit), rayExtra, weight, cap, momentCapacity, momentWeight: 1 / momentCapacity ** 2 });
    }
    // In-plane couples: they resist the "barn door" roll about a line of contacts.
    const COUPLES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]];
    // Assemble rows: 6 equilibrium + joint torque components (column-major).
    const EQ = 120, TORQUE_SCALE = 28;
    const count = contacts.reduce((n, contact) => n + contact.rays.length + COUPLES.length, 0);
    const jointAxes = [];
    for (const joint of joints) {
      let gravityTorque = [0, 0, 0];
      for (const seg of joint.segments) {
        const t = cross(sub(seg.at, joint.at), effectiveGravity);
        gravityTorque = [gravityTorque[0] + t[0] * seg.mass, gravityTorque[1] + t[1] * seg.mass, gravityTorque[2] + t[2] * seg.mass];
      }
      const scale = 1 / JOINT_CAPACITY[joint.type];
      for (const axis of joint.axes || [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) jointAxes.push({ joint, axis, scale, gravity: dot(gravityTorque, axis) });
    }
    const rows = 6 + jointAxes.length;
    const A = new Float64Array(rows * count), rayOf = new Float64Array(count * 3), momentOf = new Float64Array(count * 3), owner = new Int32Array(count);
    const extra = new Float64Array(count); // per-direction cost (gaston)
    const target = new Float64Array(rows);
    target[0] = EQ * reaction[0]; target[1] = EQ * reaction[1]; target[2] = EQ * reaction[2];
    jointAxes.forEach((row, i) => { target[6 + i] = -row.scale * row.gravity; });
    let k = 0;
    for (const [ci, contact] of contacts.entries()) {
      const lever = sub(contact.origin, center);
      // For a joint axis a and lever l from the joint to the contact, the
      // torque component of ray r is a·(l×r) = r·(a×l).
      const jointLevers = jointAxes.map(row => row.joint.contacts.includes(contact.limb)
        ? cross(row.axis, sub(contact.origin, row.joint.at)).map(v => v * row.scale) : null);
      for (const [ri, ray] of contact.rays.entries()) {
        extra[k] = contact.rayExtra?.[ri] || 0;
        const base = k * rows, moment = cross(lever, ray);
        A[base] = EQ * ray[0]; A[base + 1] = EQ * ray[1]; A[base + 2] = EQ * ray[2];
        A[base + 3] = EQ * moment[0] / TORQUE_SCALE; A[base + 4] = EQ * moment[1] / TORQUE_SCALE; A[base + 5] = EQ * moment[2] / TORQUE_SCALE;
        for (let i = 0; i < jointAxes.length; i++) A[base + 6 + i] = jointLevers[i] ? dot(ray, jointLevers[i]) : 0;
        rayOf[3 * k] = ray[0]; rayOf[3 * k + 1] = ray[1]; rayOf[3 * k + 2] = ray[2];
        owner[k] = ci;
        k++;
      }
      // Pure couples: no force, the same torque about the CoM and every joint
      // between the contact and the pelvis.
      for (const couple of COUPLES) {
        const base = k * rows;
        A[base + 3] = EQ * couple[0] / TORQUE_SCALE; A[base + 4] = EQ * couple[1] / TORQUE_SCALE; A[base + 5] = EQ * couple[2] / TORQUE_SCALE;
        for (let i = 0; i < jointAxes.length; i++) A[base + 6 + i] = jointAxes[i].joint.contacts.includes(contact.limb) ? jointAxes[i].scale * dot(couple, jointAxes[i].axis) : 0;
        momentOf[3 * k] = couple[0]; momentOf[3 * k + 1] = couple[1]; momentOf[3 * k + 2] = couple[2];
        owner[k] = ci;
        k++;
      }
    }
    // Normal equations with the grip/foot load terms: G = AᵀA + Σ w RᵀR.
    // Each contact's columns are nonzero only in the 6 balance rows and its
    // own limb's joint rows, so only shared rows are summed.
    const nc = contacts.length;
    const contactRows = contacts.map(contact => Int32Array.from([0, 1, 2, 3, 4, 5, ...jointAxes.flatMap((row, i) => row.joint.contacts.includes(contact.limb) ? [6 + i] : [])]));
    const sharedRows = [];
    for (let i = 0; i < nc; i++) for (let j = 0; j < nc; j++) sharedRows.push(Int32Array.from(contactRows[i].filter(r => contactRows[j].includes(r))));
    const G = new Float64Array(count * count), h = new Float64Array(count);
    for (let a = 0; a < count; a++) {
      let hv = 0;
      const ownRows = contactRows[owner[a]], baseA = a * rows;
      for (let q = 0; q < ownRows.length; q++) hv += A[baseA + ownRows[q]] * target[ownRows[q]];
      h[a] = hv;
      for (let b = a; b < count; b++) {
        let g = 0;
        const shared = sharedRows[owner[a] * nc + owner[b]], baseB = b * rows;
        for (let q = 0; q < shared.length; q++) { const r = shared[q]; g += A[baseA + r] * A[baseB + r]; }
        if (owner[a] === owner[b]) g += contacts[owner[a]].weight * (rayOf[3 * a] * rayOf[3 * b] + rayOf[3 * a + 1] * rayOf[3 * b + 1] + rayOf[3 * a + 2] * rayOf[3 * b + 2])
          + contacts[owner[a]].momentWeight * (momentOf[3 * a] * momentOf[3 * b] + momentOf[3 * a + 1] * momentOf[3 * b + 1] + momentOf[3 * a + 2] * momentOf[3 * b + 2]);
        if (a === b) g += 1e-9 + extra[a];
        G[a * count + b] = g; G[b * count + a] = g;
      }
    }
    const coefficient = nonnegativeLeastSquares(G, h, count, options.warm && options.warm.length === count ? options.warm : null);
    const residual = new Float64Array(rows);
    for (let r = 0; r < rows; r++) residual[r] = -target[r];
    const contactForce = new Float64Array(contacts.length * 3), contactMoment = new Float64Array(contacts.length * 3);
    let directionEffort = 0;
    for (let c = 0; c < count; c++) {
      const value = coefficient[c];
      if (!value) continue;
      directionEffort += extra[c] * value * value;
      for (let r = 0; r < rows; r++) residual[r] += value * A[c * rows + r];
      for (let i = 0; i < 3; i++) {
        contactForce[3 * owner[c] + i] += value * rayOf[3 * c + i];
        contactMoment[3 * owner[c] + i] += value * momentOf[3 * c + i];
      }
    }
    const jointRows = jointAxes.map(row => ({ joint: row.joint.name }));
    const forceResidual = Math.hypot(residual[0], residual[1], residual[2]) / EQ;
    const torqueResidual = Math.hypot(residual[3], residual[4], residual[5]) / EQ * TORQUE_SCALE;
    let jointEffort = 0, peak = { joint: null, load: 0 };
    const jointLoads = {};
    for (const [i, row] of jointRows.entries()) {
      const load = residual[6 + i] ** 2;
      jointEffort += load;
      jointLoads[row.joint] = (jointLoads[row.joint] || 0) + load;
    }
    for (const [joint, load] of Object.entries(jointLoads)) {
      jointLoads[joint] = Math.sqrt(load);
      if (jointLoads[joint] > peak.load) peak = { joint, load: jointLoads[joint] };
    }
    let gripEffort = directionEffort;
    const out = contacts.map((contact, i) => {
      const f = [contactForce[3 * i], contactForce[3 * i + 1], contactForce[3 * i + 2]];
      const magnitude = Math.hypot(...f);
      const moment = Math.hypot(contactMoment[3 * i], contactMoment[3 * i + 1], contactMoment[3 * i + 2]);
      gripEffort += contact.weight * magnitude ** 2 + contact.momentWeight * moment ** 2;
      return { limb: contact.limb, origin: { x: contact.origin[0], y: contact.origin[1], z: contact.origin[2] },
        force: { x: f[0], y: f[1], z: f[2] }, magnitude, moment, momentShare: moment / contact.momentCapacity, cap: contact.cap, capacityShare: Number.isFinite(contact.cap) ? magnitude / contact.cap : null };
    });
    let equilibrium = 0;
    for (let r = 0; r < 6; r++) equilibrium += residual[r] ** 2;
    return {
      center: com, gravity: { x: gravity[0], y: gravity[1], z: gravity[2] }, contacts: out,
      forceResidual, torqueResidual, jointLoads, peakJoint: peak, jointEffort, gripEffort,
      effort: jointEffort + gripEffort, objective: equilibrium + jointEffort + gripEffort, coefficients: coefficient, columns: count,
    };
  }
  function supportForces(pose, overhangDeg = 40, previousContacts = null, scenario) {
    const center = pose.diagnostics.centerOfMass;
    if (!pose.depth || !Number.isFinite(center.z)) return null;
    const wallAngle = overhangDeg * Math.PI / 180;
    const gravity = { x: 0, y: -Math.cos(wallAngle), z: Math.sin(wallAngle) };
    const torqueScale = 28; // Bring torques and forces onto comparable scales.
    const residual = [gravity.x, gravity.y, gravity.z, 0, 0, 0];
    const contacts = [];
    const basis = [];
    for (const [limb, spec] of Object.entries(LIMBS)) {
      if (pose.motion?.airborne && pose.motion.movingLimb === limb) continue;
      const point = pose.points[limb];
      if (!point) continue;
      const origin = { x: point.x, y: point.y, z: pose.depth[limb] };
      const force = { x: 0, y: 0, z: 0 };
      contacts.push({ limb, origin, force });
      const dx = origin.x - center.x, dy = origin.y - center.y, dz = origin.z - center.z;
      // Approximate reaction cones: toes push against the wall, hands
      // grip and pull. Coefficients stay nonnegative in both cones.
      // Include the upward reaction available on the top edge of a foothold.
      // A toe feature is treated as a ledge with a normal component, not a
      // shoe resting against a friction-only flat board.
      let directions;
      if (spec.kind === 'leg') {
        // A planted toe can push out from the wall and use the foothold edge
        // for upward or lateral support. The exact shoe/hold friction is
        // unknown, so keep this cone deliberately broad.
        directions = [[0, 0, 1], [0, 1, .12], [.48, .84, .35], [-.48, .84, .35], [0, -.30, 1]];
      } else if (!pose.points[limb.replace('Hand', 'Elbow')]) {
        directions = [[0, .20, -1], [0, 1, -.20], [.72, .70, -.63], [-.72, .70, -.63]];
      } else {
        // Orient hand reactions to the actual forearm: the hold pushes on the
        // climber roughly from elbow toward hand. This makes each hand's
        // available pull direction follow its position, instead of giving
        // every hand the same arbitrary upward/wallward rays.
        const elbowKey = limb.replace('Hand', 'Elbow');
        const elbow = pose.points[elbowKey];
        const elbowDepth = pose.depth[elbowKey] || 0;
        let axis = [origin.x - elbow.x, origin.y - elbow.y, Math.min(-.025, origin.z - elbowDepth)];
        const magnitude = Math.hypot(...axis) || 1;
        axis = axis.map(value => value / magnitude);
        const shoulderKey=limb.replace('Hand','Shoulder');
        const shoulder=pose.points[shoulderKey];
        if(shoulder) {
          const upper=unit(vector({...shoulder,z:pose.depth[shoulderKey]},origin));
          axis=unit(axis.map((v,i)=>v*.76+upper[i]*.24));
        }
        // Reviewed hold-direction annotations describe the climber pulling
        // on the hold; reverse that vector for the reaction on the hand.
        // Use them only when explicitly reviewed, since inferred labels do
        // not establish a real grip direction or force capacity.
        const pull = pose.points[limb]?.profile?.verified ? pose.points[limb].profile.pull : null;
        if (pull && Math.hypot(pull.x || 0, pull.y || 0) > 0.01) {
          const profileReaction = [-(pull.x || 0), -(pull.y || 0), -0.35];
          const profileLength = Math.hypot(...profileReaction);
          axis = axis.map((value, i) => value * 0.7 + profileReaction[i] / profileLength * 0.3);
          const blendedLength = Math.hypot(...axis) || 1;
          axis = axis.map(value => value / blendedLength);
        }
        let side = [-axis[1], axis[0], 0];
        let sideLength = Math.hypot(...side);
        if (sideLength < 0.001) { side = [1, 0, 0]; sideLength = 1; }
        side = side.map(value => value / sideLength);
        const normal = [axis[1] * side[2] - axis[2] * side[1],
          axis[2] * side[0] - axis[0] * side[2], axis[0] * side[1] - axis[1] * side[0]];
        const fingers=pose.hands?.[limb.startsWith('left')?'left':'right']?.flexion;
        const fingerClosure=(fingers?.[2]?.[1]??65)/90;
        const edgeWidth=pose.gripPatches?.[limb]?.width;
        // The hand posture only steers the directional prior. It says
        // nothing about a particular climber's strength or grip capacity.
        const spread=clamp(.65-.13*fingerClosure-.03*Math.max(0,3-(edgeWidth??3))+(scenario?.spread??0),.3,.8);
        directions = [axis,
          axis.map((value, i) => value + spread * side[i]),
          axis.map((value, i) => value - spread * side[i]),
          axis.map((value, i) => value + spread * normal[i]),
          axis.map((value, i) => value - spread * normal[i])];
        directions = directions.map(ray => {
          ray[2] = Math.min(-.001, ray[2]);
          const length = Math.hypot(...ray) || 1;
          return ray.map(value => value / length);
        });
      }
      for (const [x, y, z] of directions) {
        const column = [x, y, z, (dy * z - dz * y) / torqueScale,
          (dz * x - dx * z) / torqueScale, (dx * y - dy * x) / torqueScale];
        // Penalize each contact's resultant force to avoid large cancelling
        // reactions and solutions that depend on how many rays it has.
        const regularization = (spec.kind === 'leg' ? 0.025 : 0.055)*(scenario?.limb===limb?scenario.effort:1);
        const previous = previousContacts?.find(contact => contact.limb === limb)?.force;
        const continuity = previous ? .07 : 0;
        const norm = column.reduce((sum, value) => sum + value ** 2, 0.004)
          + (regularization + continuity) * (x ** 2 + y ** 2 + z ** 2);
        const priorProjection = previous ? x*previous.x + y*previous.y + z*previous.z : 0;
        basis.push({ column, norm, regularization, continuity, priorProjection, coefficient: 0, force });
      }
    }
    for (let iteration = 0; iteration < 66; iteration++) {
      for (let i = 0; i < basis.length; i++) {
        const ray = basis[iteration % 2 ? basis.length - i - 1 : i];
        const [x, y, z] = ray.column;
        const { force } = ray;
        const loadCost = (ray.regularization + ray.continuity) * (x * force.x + y * force.y + z * force.z)
          - ray.continuity * ray.priorProjection;
        const projection = ray.column.reduce((sum, value, i) => sum + value * residual[i],
          0.004 * ray.coefficient + loadCost);
        const next = Math.max(0, ray.coefficient - projection / ray.norm);
        const change = next - ray.coefficient;
        for (let j = 0; j < residual.length; j++) residual[j] += change * ray.column[j];
        force.x += change * x;
        force.y += change * y;
        force.z += change * z;
        ray.coefficient = next;
      }
    }
    // Rebuild from the nonnegative coefficients. Incremental updates can
    // leave a tiny reaction with the wrong sign when a contact unloads.
    for(const {force} of contacts) force.x=force.y=force.z=0;
    for(const {force,column,coefficient} of basis) {
      force.x+=column[0]*coefficient;
      force.y+=column[1]*coefficient;
      force.z+=column[2]*coefficient;
    }
    return { center, gravity, contacts, forceResidual: Math.hypot(...residual.slice(0, 3)),
      torqueResidual: Math.hypot(...residual.slice(3)) * torqueScale };
  }
  function usableBalance(balance) {
    return Boolean(balance && balance.contacts.length>=2 && balance.forceResidual<=.16 && balance.torqueResidual<=4
      && balance.contacts.every(({force})=>Math.hypot(force.x,force.y,force.z)<=2));
  }
  function forceRanges(pose, balance=supportForces(pose), overhangDeg=40) {
    if(!usableBalance(balance)) return null;
    const magnitude=({force})=>100*Math.hypot(force.x,force.y,force.z);
    const rows=balance.contacts.map(c=>({limb:c.limb,percent:magnitude(c),min:magnitude(c),max:magnitude(c)}));
    let scenarios=1;
    for(const {limb} of balance.contacts) for(const effort of [.15,4]) {
      const trial=supportForces(pose,overhangDeg,null,{limb,effort,spread:effort<1?.12:-.06});
      if(!usableBalance(trial)) continue;
      scenarios++;
      for(const [i,c] of trial.contacts.entries()) {
        const percent=magnitude(c);
        rows[i].min=Math.min(rows[i].min,percent);
        rows[i].max=Math.max(rows[i].max,percent);
      }
    }
    return {rows,scenarios};
  }
  // Toe of a flagged leg: an offset from the pelvis in the wall plane, about
  // 2 in off the board, drawn back within the leg's reach of its hip.
  const FLAG_TOE_DEPTH = 2;
  function flagTarget(limb, torso, body, flag) {
    const hip = rootFor(limb, torso, body);
    let toe = { x: torso.x + flag.x, y: torso.y + flag.y, z: FLAG_TOE_DEPTH };
    const reach = body.upperLeg + body.lowerLeg + body.footLength * 0.6 - 2;
    const d = distance(hip, toe);
    if (d > reach) toe = addScaled(hip, vector(hip, toe), reach / d);
    return toe;
  }
  // Playback projects the requested pose onto the reach limits without
  // rerunning the planner's search for a preferred stance.
  function poseAt(torso, contacts, placements, options = {}) {
    const body = { ...DEFAULT_BODY, ...(options.body || {}) };
    const motion = options.motion;
    const requestedTorso = torso;
    const physics = Boolean(options.physics && options.space);
    const useGripPatches = Boolean(options.space || options.useGripPatches);
    const geometry = contactGeometry(contacts, placements, motion?.airborne ? motion.movingLimb : null, useGripPatches,motion?.freeLimbs);
    if (options.space) torso = constrainTorso(torso, geometry, body, options.space, motion, options.overhangDeg ?? 40, 2, physics);
    else torso = clampTorsoArticulation(torso, body);
    // The physics solver scores poses itself; skip the planner's torso score.
    const diagnostics = physics
      ? { maxReachViolation: 0, maxFootHeightViolation: 0, maxAngleViolation: 0, supportCost: 0, cost: 0, directionCost: 0,
        footDifficultyCost: 0, handDifficultyCost: 0, handGripCost: 0, directionContacts: 0, reviewedContacts: 0, reachable: true, kinematic: true, com: null, hull: [] }
      : scoreTorso(torso, geometry, null, body, options.overhangDeg ?? 40);
    const pose = {
      torso,
      points: {
        pelvis: { x: torso.x, y: torso.y },
        neck: rootFor('leftHand', torso, body),
        head: { x: torso.x, y: torso.y + body.torsoLength + body.headRadius * 2 },
      },
      diagnostics: {
        maxReachViolation: diagnostics.maxReachViolation,
        maxFootHeightViolation: diagnostics.maxFootHeightViolation,
        torsoCorrection: Math.hypot(torso.x - requestedTorso.x, torso.y - requestedTorso.y,
          (torso.space?.depth || 0) - (options.space?.depth || 0)),
        maxAngleViolationDeg: diagnostics.maxAngleViolation,
        stabilityCost: diagnostics.supportCost,
        estimatedCost: diagnostics.cost,
        holdDirectionCost: diagnostics.directionCost,
        footDifficultyCost: diagnostics.footDifficultyCost,
        handDifficultyCost: diagnostics.handDifficultyCost,
        handGripCost: diagnostics.handGripCost,
        directionContacts: diagnostics.directionContacts,
        reviewedDirectionContacts: diagnostics.reviewedContacts,
        reachable: diagnostics.reachable,
        kinematic: diagnostics.kinematic,
        centerOfMass: diagnostics.com,
        supportHull: diagnostics.hull,
      },
    };
    if (torso.space) pose.depth = { pelvis: torso.space.depth };
    if(motion?.freeLimbs?.length)pose.freeLimbs=[...motion.freeLimbs];
    if (physics) { pose.physics = true; pose.handFrames = {}; pose.bendVectors = {}; }
    const setPoint = (key, point) => {
      pose.points[key] = { x: point.x, y: point.y };
      if (pose.depth) pose.depth[key] = point.z || 0;
    };
    // The shoulder line is represented by both arm roots. The torso line ends at
    // the midpoint between shoulders; lower/upper joints use exact link lengths.
    const leftShoulder = rootFor('leftHand', torso, body), rightShoulder = rootFor('rightHand', torso, body);
    setPoint('leftShoulder', leftShoulder);
    setPoint('rightShoulder', rightShoulder);
    const {neck,head,tilt}=bodyHead(torso,body,motion);
    setPoint('neck',neck);
    setPoint('head',head);
    setPoint('leftHip', rootFor('leftFoot', torso, body));
    setPoint('rightHip', rootFor('rightFoot', torso, body));
    const pelvisRight=unit(vector(rootFor('leftFoot',torso,body),rootFor('rightFoot',torso,body)));
    const chestRight=unit(vector(leftShoulder,rightShoulder));
    const pelvis={...pose.points.pelvis,z:pose.depth?.pelvis};
    const spine=pose.depth && Number.isFinite(motion?.spineFlex) ? spineJoints(pelvis,neck,pelvisRight,chestRight,motion) : null;
    if(spine) for(const [name,joint] of Object.entries(spine)) setPoint(name,joint);
    const lowerUp=unit(vector(pelvis,spine?.lumbar??neck));
    const upperUp=unit(vector(spine?.thoracic??pelvis,neck));
    const hipFrame={down:lowerUp.map(x=>-x),right:pelvisRight,forward:unit(cross(lowerUp,pelvisRight))};
    const upperBody={head,neck,chest:addScaled(neck,upperUp,-4.8)};
    let bodyCollision=0,minArmClearance=Infinity;
    let maxSegmentResidual = 0;
    for (const limb of Object.keys(LIMBS)) {
      const id = contacts[limb];
      // A flagged leg: no hold, its toe placed against the wall where the
      // solver puts it (relative to the pelvis) as a counterweight.
      const otherFoot = LIMBS[limb].side < 0 ? 'rightFoot' : 'leftFoot';
      const flagged = id == null && physics && LIMBS[limb].kind === 'leg' && options.space?.flag && contacts[otherFoot] != null
        ? flagTarget(limb, torso, body, options.space.flag) : null;
      if (flagged) pose.freeLimbs = [...(pose.freeLimbs || []), limb];
      if (id == null && physics && !flagged) {
        // A limb off the wall (feet cut loose, campusing) hangs along gravity.
        const wallAngle = (options.overhangDeg ?? 40) * RAD, down = [0, -Math.cos(wallAngle), Math.sin(wallAngle)];
        const root = rootFor(limb, torso, body), arm = LIMBS[limb].kind === 'arm';
        const joint = addScaled(root, down, arm ? body.upperArm : body.upperLeg);
        const end = addScaled(joint, down, arm ? body.lowerArm + body.palmLength : body.lowerLeg + body.footLength * 0.6);
        setPoint(limb.replace('Hand', 'Elbow').replace('Foot', 'Knee'), joint);
        setPoint(limb, end);
        if (arm) pose.handFrames[limb] = { u: down, n: [0, 0, -1], grip: 0, wrist: addScaled(joint, down, body.lowerArm) };
        pose.freeLimbs = [...(pose.freeLimbs || []), limb];
        pose.bendOffsets ??= {};
        pose.bendOffsets[limb] = options.bendOffsets?.[limb] ?? 0;
        continue;
      }
      if (id == null && !flagged) { pose.points[limb] = rootFor(limb, torso, body); continue; }
      const point=flagged || lookup(placements,id);
      const endpoint = useGripPatches ? contactAnchor(limb, point) : point;
      const root = rootFor(limb, torso, body);
      let [a, b] = lengths(limb, body, endpoint, motion);
      let boneEndpoint = limbTarget(limb, endpoint, torso, body);
      let frame = null;
      if (physics && LIMBS[limb].kind === 'arm') {
        // The arm reaches the wrist; the hand's orientation on the hold sets
        // where the wrist sits relative to the grip.
        const hand = { x: endpoint.x, y: endpoint.y, z: endpoint.z || 0 };
        // A moving hand crossfades between the grips on its old and new holds
        // and opens toward the arm's line while it travels.
        const reach = endpoint.reachProfiles;
        frame = reach ? blendFrames(handFrame(hand, root, reach[0]), handFrame(hand, root, reach[1]), reach[2])
          : handFrame(hand, root, endpoint.profile);
        // An opening hand's palm axis eases toward the arm's line; its palm
        // normal relaxes toward neutral once the elbow is placed (below).
        const grip = motionGrip(motion,limb);
        if (grip < 1) frame = { ...frame, u: blendFrames(handFrame(hand, root, null, true), frame, grip).u, closedU: frame.u, grip };
        else frame = { ...frame, grip: 1 };
        [a, b] = [body.upperArm, body.lowerArm];
        boneEndpoint = addScaled(hand, frame.u, -body.palmLength);
      }
      const bendSide = LIMBS[limb].kind === 'arm' ? -LIMBS[limb].side : LIMBS[limb].side;
      const jointKey = limb.replace('Hand', 'Elbow').replace('Foot', 'Knee');
      const previousJoint = options.previousPose?.points?.[jointKey];
      const { kind, side } = LIMBS[limb];
      const outward = torso.space
        ? kind === 'arm' ? 0.58 - side * torso.space.chestYaw * 0.22 : 0.91 - side * torso.space.hipYaw * 0.35
        : 0;
      const knee = torso.space && kind === 'leg'
        ? {side,yaw:torso.space.hipYaw,frame:hipFrame,shoeAxis:vector(shoeAt(endpoint,torso,body,side).heel,endpoint),
          upY:Math.cos((options.overhangDeg??40)*RAD),upZ:Math.sin((options.overhangDeg??40)*RAD),offset:options.bendOffsets?.[limb]}
        : null;
      const arm=torso.space && kind==='arm'
        ? {side,yaw:torso.space.chestYaw,right:chestRight,body:upperBody,offset:options.bendOffsets?.[limb],
          prior:options.bendPriors?.[limb],frame}:null;
      let primary = twoBone(root, boneEndpoint, a, b, bendSide, outward, knee, arm);
      if (frame && (frame.grip < 1 || frame.wristFreedom)) {
        // An open hand follows the forearm. An unmeasured grip can also
        // follow it partway after landing, since its usable edge is unknown.
        const hand = { x: endpoint.x, y: endpoint.y, z: endpoint.z || 0 };
        const u = slerp(unit(vector(primary, hand)), frame.closedU ?? frame.u, frame.grip * (1 - .75 * frame.wristFreedom));
        const along = dot(frame.n, u);
        const projectedNormal = frame.n.map((value, i) => value - along * u[i]);
        const n = unit(Math.hypot(...projectedNormal) > 1e-6 ? projectedNormal : cross(u, cross(frame.n, frame.u)));
        frame = { ...frame, u, n };
        boneEndpoint = addScaled(hand, u, -body.palmLength);
        primary = twoBone(root, boneEndpoint, a, b, bendSide, outward, knee, arm ? { ...arm, offset: primary.bendOffset } : arm);
      }
      const candidates = [primary, knee || arm ? primary : twoBone(root, boneEndpoint, a, b, -bendSide, outward)];
      const jointScore = (joint, index) => {
        const continuity = previousJoint ? Math.hypot(joint.x - previousJoint.x, joint.y - previousJoint.y) / (a + b) : 0;
        const direction = LIMBS[limb].kind === 'arm' ? directionPenalty(endpoint, joint).cost : 0;
        return continuity * 2 + direction * 0.4 + (index ? 0.12 : 0);
      };
      const locked = options.bendDirections?.[limb];
      const chosenIndex = locked === bendSide ? 0 : locked === -bendSide ? 1
        : jointScore(candidates[0], 0) <= jointScore(candidates[1], 1) ? 0 : 1;
      const joint = candidates[chosenIndex];
      if(knee || arm) {
        pose.bendOffsets??={};
        pose.bendOffsets[limb]=joint.bendOffset;
        if (physics) pose.bendVectors[limb] = joint.bendDirection;
      }
      if (frame) {
        const n = frame.grip < 1 ? relaxedPalm(root, joint, boneEndpoint, frame.n, frame.grip, LIMBS[limb].side, joint.bendDirection, frame.u) : frame.n;
        pose.handFrames[limb] = { u: frame.u, n, grip: frame.grip, wrist: boneEndpoint, rollPreference: frame.rollPreference };
      }
      if(arm) {
        const clearance=armClearance(root,joint,boneEndpoint,upperBody);
        bodyCollision+=clearance.cost;
        minArmClearance=Math.min(minArmClearance,clearance.gap);
      }
      pose.bendDirections ||= {};
      pose.bendDirections[limb] = chosenIndex === 0 ? bendSide : -bendSide;
      const upperResidual = Math.abs(distance(root, joint) - a);
      const lowerResidual = Math.abs(distance(joint, boneEndpoint) - b);
      maxSegmentResidual = Math.max(maxSegmentResidual, upperResidual, lowerResidual);
      setPoint(limb, endpoint);
      if (endpoint.profile) pose.points[limb].profile = endpoint.profile;
      if(endpoint.gripPatch) {
        pose.gripPatches??={};
        pose.gripPatches[limb]=endpoint.gripPatch;
      }
      setPoint(jointKey, joint);
    }
    pose.diagnostics.maxSegmentResidual = maxSegmentResidual;
    extremities(pose, body, motion, options.jointsOnly);
    const joints=articulation(pose,tilt,options.overhangDeg??40,Boolean(options.jointsOnly && physics),motion);
    pose.diagnostics.jointAnglesDeg=joints.angles;
    pose.diagnostics.jointViolationsDeg=joints.outside;
    pose.diagnostics.articulationCost=joints.comfort;
    if(pose.depth) bodyCollision+=legCrossing(pose);
    pose.diagnostics.bodyCollision=bodyCollision;
    pose.diagnostics.minArmClearance=minArmClearance;
    pose.diagnostics.footClearance=joints.footClearance;
    pose.diagnostics.footAboveHip=joints.footAboveHip;
    pose.diagnostics.highFootViolation=joints.highFootViolation;
    pose.diagnostics.maxAngleViolationDeg=joints.maxViolation;
    pose.diagnostics.kinematic = pose.diagnostics.reachable && maxSegmentResidual < 0.1
      && joints.maxViolation<.1 && joints.footClearance>=FOOT_BELOW_HEAD-.001 && minArmClearance>=-.1;
    if (pose.depth) pose.diagnostics.centerOfMass = spatialCenterOfMass(pose.points, pose.depth);
    if (motion) pose.motion = motion;
    return pose;
  }
  function interpolate(a, b, t) {
    const out = {};
    for (const key of Object.keys(a)) {
      if (a[key] && typeof a[key].x === 'number' && b[key] && typeof b[key].x === 'number') {
        out[key] = { x: a[key].x + (b[key].x - a[key].x) * t, y: a[key].y + (b[key].y - a[key].y) * t };
      }
    }
    return out;
  }
  return { DEFAULT_BODY, LIMBS, JOINT_LIMITS, FOOT_BELOW_HEAD, hipRotationDeg, footCone, gripLeverage, solve, poseAt, interpolate, lookup, contactAnchor, segmentViolation, convexHull, outsideHullDistance, holdCone, coneAngle, directionPenalty, gripCost, handFrame, blendFrames, contactEffort, spatialCenterOfMass, SEGMENT_MASSES, JOINT_CAPACITY, GRIP, supportForces, usableBalance, forceRanges };
});

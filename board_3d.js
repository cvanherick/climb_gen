/* Interactive spatial view of the TB2 Mirror and its solved climber pose. */
(function (root, factory) {
  const api = factory();
  root.ClimbGenBoard3D = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis, () => {
  const angle = 40 * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const toWorld = ([x, y, z]) => [x, y * cos - z * sin, y * sin + z * cos];
  const fromWorld = ([x, y, z]) => [x, y * cos + z * sin, z * cos - y * sin];
  const add = (a, b) => a.map((value, i) => value + b[i]);
  const sub = (a, b) => a.map((value, i) => value - b[i]);
  const scale = (v, amount) => v.map(value => value * amount);
  const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const unit = v => scale(v, 1 / (Math.hypot(...v) || 1));
  const mix = (a, b, t) => add(scale(a, 1 - t), scale(b, t));
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const orbitOffset = (yaw, pitch) => [Math.cos(pitch)*Math.sin(yaw), Math.sin(pitch), Math.cos(pitch)*Math.cos(yaw)];
  const palette = { 5: [.22, 1, .33], 6: [.21, .57, 1], 7: [1, .22, .25], 8: [.99, .29, .84] };
  const skin = [.76, .57, .45], shirt = [.77, .29, .20], pants = [.21, .25, .28], rubber = [.11, .12, .13];
  const shoeUpper = [.29, .34, .30], hair = [.24, .18, .14];
  const defaultView = { yaw: .47, pitch: .21, distance: 258 };
  const keyLight = unit([-.48, .66, .80]);
  const lightRight = unit(cross([0, 1, 0], keyLight));
  const lightUp = cross(keyLight, lightRight);
  const lightProjection = `
    uniform vec3 lightOrigin, keyLight, lightRight, lightUp;
    vec3 lightSpace(vec3 world) {
      vec3 p = world - lightOrigin;
      return vec3(dot(p, lightRight) / 105.0, dot(p, lightUp) / 105.0, -dot(p, keyLight) / 145.0);
    }`;
  const reliefBands = {
    jug:[[.98,.02,.12],[.89,.26,.05],[.86,.55,.18],[.94,.79,.5],[.80,.94,1.2],[.49,1,2.5],[.30,.84,3]],
    edge:[[.99,.02,.08],[1,.27,.11],[.97,.64,.24],[.90,.91,.63],[.74,1,1.7],[.46,1,3]],
    pinch:[[.98,.02,.08],[.95,.20,.12],[.80,.54,.31],[.83,.76,.62],[.68,.95,1.2],[.43,1,2.5]],
    pocket:[[.98,.02,.10],[1,.23,.17],[.90,.67,.48],[.75,.94,1.2],[.55,1,2.6],[.28,.98,3],[.21,.64,2],[.12,.51,3]],
    sloper:[[.99,.02,.08],[1,.20,.10],[.97,.47,.30],[.87,.73,.63],[.70,.93,1.2],[.40,1,2.5]],
    foot:[[.99,.02,.08],[.98,.31,.15],[.88,.70,.49],[.69,.94,1.1],[.42,1,2.5]],
  };
  // Visually distinguish the molded lip and the narrow waists visible in
  // the supplied hold crops. Manufacturer shape codes cover both mirrors.
  const photoRelief = {
    '24S': 'jug', '40L': 'pinch', '40R': 'pinch', '48L': 'pinch', '48R': 'pinch', '58S': 'pinch',
  };
  function surfaceStyle(hold) {
    if(hold.profile?.kind==='foot' || hold.difficulty?.footApproaches?.length)return 'foot';
    const typed=hold.profile?.gripType;
    if(typed && Object.hasOwn(reliefBands,typed))return typed;
    return photoRelief[hold.difficulty?.shape] ?? (hold.difficulty?.handTier>=2 && hold.set==='Wood' ? 'edge' : 'sloper');
  }
  const reliefCenter = kind => kind==='pocket' ? .50 : kind==='jug' ? .82 : 1;
  function surfaceHeight(hold,spec,kind) {
    const outline=spec.silhouette??spec.outline;
    const profile=[...reliefBands[kind],[0,reliefCenter(kind)]];
    return (x,y)=>{
      const px=x-hold.x,py=y-hold.y,radius=Math.hypot(px,py);
      if(radius<1e-6)return spec.depth*reliefCenter(kind);
      const dx=px/radius,dy=py/radius;
      let perimeter=0;
      for(let i=0;i<outline.length;i++) {
        const [ax,ay]=outline[i],[bx,by]=outline[(i+1)%outline.length];
        const ex=bx-ax,ey=by-ay;
        const denom=dx*ey-dy*ex;
        if(Math.abs(denom)<1e-7)continue;
        const edge=(ax*dy-ay*dx)/denom;
        if(edge>=0 && edge<=1)perimeter=Math.max(perimeter,(ax*ey-ay*ex)/denom);
      }
      if(!perimeter)return 0;
      const ratio=radius/perimeter;
      let height=0;
      for(let i=1;i<profile.length;i++) {
        const [a,z0]=profile[i-1],[b,z1]=profile[i];
        if(ratio<Math.min(a,b) || ratio>Math.max(a,b))continue;
        height=Math.max(height,a===b ? Math.max(z0,z1) : z0+(z1-z0)*(ratio-a)/(b-a));
      }
      return spec.depth*height;
    };
  }

  function gripPatch(hold,spec) {
    if (!spec?.outline?.length) return null;
    const reviewed=hold.profile?.verified && !hold.profile.unknown && hold.profile.pull;
    const toward=reviewed ? unit([-reviewed.x,-reviewed.y,0]) : [0,1,0];
    const across=toward[1] < 0 ? [-toward[1],toward[0],0] : [toward[1],-toward[0],0];
    const ranked=spec.outline.map(([x,y])=>({x,y,reach:x*toward[0]+y*toward[1]})).sort((a,b)=>b.reach-a.reach);
    const [tip,neighbor=tip]=ranked;
    // Stay just inside the top band of the reconstructed hold mesh.
    const rim=.43;
    const center = [rim*(tip.x*.75+neighbor.x*.25), rim*(tip.y*.75+neighbor.y*.25), 0];
    const gripLine = dot(center, toward);
    const crossings = [];
    for (let i = 0; i < spec.outline.length; i++) {
      const a = [...spec.outline[i], 0], b = [...spec.outline[(i + 1) % spec.outline.length], 0];
      const d0 = dot(a, toward) - gripLine, d1 = dot(b, toward) - gripLine;
      if ((d0 <= 0 && d1 > 0) || (d1 <= 0 && d0 > 0)) crossings.push(dot(mix(a, b, d0 / (d0 - d1)), across));
    }
    const width = crossings.length >= 2 ? Math.max(...crossings) - Math.min(...crossings) : 0;
    const halfSpan = Math.min(1.35, width * .23);
    const lateral = width > 0 ? clamp(dot(center, across), Math.min(...crossings) + halfSpan, Math.max(...crossings) - halfSpan) : 0;
    const anchor = add(center, scale(across, lateral - dot(center, across)));
    const kind=surfaceStyle(hold);
    const recess={jug:.16,pocket:.42,pinch:.04,edge:.025,sloper:0,foot:0}[kind];
    return { x:hold.x+center[0], y:hold.y+center[1], z:spec.depth, width, reviewed:Boolean(reviewed),
      surface:{kind,depth:spec.depth,lipDirection:toward,recess:spec.depth*recess,source:'estimated-relief',heightAt:surfaceHeight(hold,spec,kind)},
      canMatch: width >= 3.7 && hold.profile?.kind !== 'foot' && hold.profile?.gripType !== 'pocket',
      hands: Object.fromEntries([['leftHand', -1], ['rightHand', 1]].map(([limb, side]) => {
        const p = add(anchor, scale(across, side * halfSpan));
        return [limb, { x:hold.x+p[0], y:hold.y+p[1] }];
      })) };
  }
  function contactPlacements(placements, geometry) {
    return new Map([...placements].map(([id,hold])=>{
      const spec=geometry?.holds?.[id];
      return [id,{...hold,z:spec?.depth||0,gripPatch:gripPatch(hold,spec)}];
    }));
  }

  class Mesh {
    constructor() { this.data = []; }
    triangle(a, b, c, color, normals, material = 0) {
      const points = [a, b, c];
      const face = normals ? null : unit(cross(sub(b, a), sub(c, a)));
      const vertexColors = Array.isArray(color[0]);
      for (let i = 0; i < points.length; i++) {
        const point = points[i];
        this.data.push(...toWorld(point), ...toWorld(normals?.[i] ?? face), ...(vertexColors ? color[i] : color), point[0], point[1], material);
      }
    }
    quad(a, b, c, d, color, normals, material) {
      const vertexColors = Array.isArray(color[0]);
      this.triangle(a, b, c, vertexColors ? [color[0], color[1], color[2]] : color, normals && [normals[0], normals[1], normals[2]], material);
      this.triangle(a, c, d, vertexColors ? [color[0], color[2], color[3]] : color, normals && [normals[0], normals[2], normals[3]], material);
    }
    box(x0, y0, z0, x1, y1, z1, color) {
      this.quad([x0,y0,z1], [x1,y0,z1], [x1,y1,z1], [x0,y1,z1], color);
      this.quad([x1,y0,z0], [x0,y0,z0], [x0,y1,z0], [x1,y1,z0], color);
      this.quad([x0,y0,z0], [x0,y0,z1], [x0,y1,z1], [x0,y1,z0], color);
      this.quad([x1,y0,z1], [x1,y0,z0], [x1,y1,z0], [x1,y1,z1], color);
      this.quad([x0,y1,z1], [x1,y1,z1], [x1,y1,z0], [x0,y1,z0], color);
      this.quad([x0,y0,z0], [x1,y0,z0], [x1,y0,z1], [x0,y0,z1], color);
    }
    tube(a, b, r0, r1, color) {
      this.segment(a, b, [[0, r0], [1, r1]], color);
    }
    segment(a, b, profile, color, reference = [0, 0, 1], sides = 12) {
      if (Math.hypot(...sub(b, a)) < .001) return;
      const axis = unit(sub(b, a));
      const fallback = Math.abs(axis[1]) > .9 ? [1, 0, 0] : [0, 1, 0];
      const across = unit(cross(Math.hypot(...reference) < .5 || Math.abs(dot(axis, reference)) > .98 ? fallback : reference, axis));
      const second = cross(axis, across);
      const rings = profile.map(([offset, width, depth = width]) => {
        const center = mix(a, b, offset);
        return Array.from({ length: sides }, (_, i) => {
          const theta = i * 2 * Math.PI / sides;
          const c = Math.cos(theta), s = Math.sin(theta);
          return { point: add(center, add(scale(across, width * c), scale(second, depth * s))),
            normal: unit(add(scale(across, c / width), scale(second, s / depth))) };
        });
      });
      for (let row = 1; row < rings.length; row++) for (let i = 0; i < sides; i++) {
        const next = (i + 1) % sides;
        const corners = [rings[row - 1][i], rings[row - 1][next], rings[row][next], rings[row][i]];
        this.quad(...corners.map(c => c.point), color, corners.map(c => c.normal));
      }
      for (let i = 0; i < sides; i++) {
        const next = (i + 1) % sides;
        this.triangle(a, rings[0][next].point, rings[0][i].point, color);
        this.triangle(b, rings.at(-1)[i].point, rings.at(-1)[next].point, color);
      }
    }
    jointed(a,b,c,upper,lower,color,reference,sides=12) {
      const first=unit(sub(b,a)),last=unit(sub(c,b)),middle=unit(add(first,last));
      // Share a ring at the hinge so the rest of the limb stays connected
      // when it flexes. Project a common reference into each ring's plane.
      const path=[...upper.slice(0,-1).map(([t,w,h])=>[mix(a,b,t),first,w,h]),
        [b,middle,upper.at(-1)[1],upper.at(-1)[2]],
        ...lower.slice(1).map(([t,w,h])=>[mix(b,c,t),last,w,h])];
      const hinge=cross(first,last);
      const stable=Math.hypot(...hinge)>.06 ? unit(hinge) : reference;
      const rings=path.map(([center,axis,width,depth])=>{
        const lateral=unit(Math.abs(dot(stable,axis))<.98?cross(stable,axis):cross([0,1,0],axis));
        const z=cross(axis,lateral);
        return Array.from({length:sides},(_,i)=>{
          const angle=i*2*Math.PI/sides,x=Math.cos(angle),y=Math.sin(angle);
          return {p:add(center,add(scale(lateral,width*x),scale(z,depth*y))),
            n:unit(add(scale(lateral,x/width),scale(z,y/depth)))};
        });
      });
      for(let j=1;j<rings.length;j++)for(let i=0;i<sides;i++) {
        const n=(i+1)%sides,corners=[rings[j-1][i],rings[j-1][n],rings[j][n],rings[j][i]];
        this.quad(...corners.map(v=>v.p),color,corners.map(v=>v.n));
      }
    }
    ellipsoid(center, size, color, axes = [[1,0,0], [0,1,0], [0,0,1]], rows = 9, columns = 14, hairline) {
      const vertex = (row, col) => {
        const latitude = row / rows * Math.PI - Math.PI / 2, longitude = col / columns * 2 * Math.PI;
        const local = [Math.cos(latitude) * Math.cos(longitude), Math.sin(latitude),
          Math.cos(latitude) * Math.sin(longitude)];
        const orient = values => values.reduce((v, value, i) => add(v, scale(axes[i], value)), [0, 0, 0]);
        return { point: add(center, orient(local.map((v, i) => v * size[i]))),
          normal: unit(orient(local.map((v, i) => v / size[i]))), local };
      };
      for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
        const corners = [vertex(y, x), vertex(y + 1, x), vertex(y + 1, x + 1), vertex(y, x + 1)];
        const pigment = hairline && hairline(mix(corners[0].local, corners[2].local, .5)) ? hair : color;
        this.quad(...corners.map(c => c.point), pigment, corners.map(c => c.normal));
      }
    }
  }

  function drawHold(mesh, hold, spec) {
    const color = scale(spec.color, 1 / 255);
    // Vertical walls of the hold round into the grip surface. The profile
    // preserves the measured silhouette and the existing contact depth.
    const kind=surfaceStyle(hold),bands=reliefBands[kind];
    const profile = spec.silhouette ?? spec.outline;
    const outlineCenter = spec.silhouette ? [0, 0, 0] : scale(profile.reduce((sum, [x, y]) => add(sum, [x, y, 0]), [0, 0, 0]), 1 / profile.length);
    const points = profile.flatMap((point, i, outline) => {
      const next = outline[(i + 1) % outline.length];
      return [mix(point, next, .14), mix(point, next, .86)];
    });
    const rings = bands.map(([width, height, slope]) => points.map(([x, y], i) => {
      const prev = points[(i + points.length - 1) % points.length], next = points[(i + 1) % points.length];
      const tangent = sub(next, prev);
      const radial = [x - outlineCenter[0], y - outlineCenter[1], 0];
      const edgeNormal = unit([tangent[1], -tangent[0], 0]);
      const outward = dot(edgeNormal, radial) < 0 ? scale(edgeNormal, -1) : edgeNormal;
      return { point: [hold.x + x * width, hold.y + y * width, spec.depth * height],
        normal: unit([outward[0], outward[1], slope]) };
    }));
    const material = spec.rotatedFrom ? 0 : hold.set === 'Wood' ? 1 : 2;
    for (let i = 0; i < points.length; i++) {
      const next = (i + 1) % points.length;
      for (let j = 1; j < rings.length; j++) {
        const corners = [rings[j - 1][i], rings[j - 1][next], rings[j][next], rings[j][i]];
        mesh.quad(...corners.map(c => c.point), color, corners.map(c => c.normal), material);
      }
      const a = rings.at(-1)[i], b = rings.at(-1)[next];
      mesh.triangle(a.point, b.point, [hold.x, hold.y, spec.depth*reliefCenter(kind)], color, [a.normal, b.normal, [0, 0, 1]], material);
    }
  }

  function holdShadow(mesh, hold, spec) {
    const radius = spec.outline.reduce(([rx, ry], [x, y]) => [Math.max(rx, Math.abs(x)), Math.max(ry, Math.abs(y))], [1, 1]);
    const center = [hold.x + .24 * spec.depth, hold.y - .36 * spec.depth, .017];
    const point = (size, i) => add(center, [(radius[0] + .55) * size * Math.cos(i * Math.PI / 8),
      (radius[1] + .65) * size * Math.sin(i * Math.PI / 8), 0]);
    const dark = [.39, 0, 0], clear = [0, 0, 0];
    for (let i = 0; i < 16; i++) {
      const outer = [point(1.5, i), point(1.5, i + 1)], inner = [point(.68, i), point(.68, i + 1)];
      mesh.quad(inner[0], outer[0], outer[1], inner[1], [dark, clear, clear, dark], null, 4);
      mesh.triangle(center, inner[0], inner[1], dark, null, 4);
    }
  }

  function drawIndicator(mesh, hold, spec, color, focused) {
    const z = spec.depth + .1, radius = Math.max(2.1, ...spec.outline.map(([x, y]) => Math.hypot(x, y))) + .48;
    const point = (r, i) => [hold.x + r * Math.cos(i * Math.PI / 12), hold.y + r * Math.sin(i * Math.PI / 12), z];
    const width = focused ? 1.14 : .75;
    for (let i = 0; i < 24; i++) {
      mesh.quad(point(radius - width, i), point(radius, i), point(radius, i + 1), point(radius - width, i + 1), color, null, 5);
    }
  }
  function boardMesh(placements, geometry) {
    const mesh = new Mesh();
    const plywood = [[.71,.58,.42], [.75,.62,.47], [.73,.60,.44]];
    // Built in inches: 144 × 144 in face, angled 40° from vertical.
    mesh.box(-72, 0, -1.5, 72, 144, -.06, [.48,.33,.22]);
    for (const x of [-70, -2, 66]) mesh.box(x, 0, -4.7, x + 4, 144, -1.5, [.42,.28,.18]);
    for (const y of [1, 46, 94, 140]) mesh.box(-72, y, -5.2, 72, y + 3.2, -3.7, [.40,.28,.20]);
    for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) {
      const x0 = -71.96 + col * 48, x1 = x0 + 47.92;
      const y0 = row * 48 + .04, y1 = y0 + 47.92;
      mesh.quad([x0,y0,0], [x1,y0,0], [x1,y1,0], [x0,y1,0], plywood[(row * 2 + col) % 3], null, 3);
    }
    mesh.quad(...[[-180,-3,220],[180,-3,220],[180,-3,-130],[-180,-3,-130]].map(fromWorld), [.17,.16,.145]);
    for (let x = -102; x < 102; x += 34) {
      const mat = [.26,.28,.24];
      const worldQuad = (a, b, c, d) => mesh.quad(...[a, b, c, d].map(fromWorld), mat, null, 6);
      worldQuad([x+.32,-.22,161],[x+33.68,-.22,161],[x+33.68,-.22,3],[x+.32,-.22,3]);
      worldQuad([x+.32,-.22,3],[x+33.68,-.22,3],[x+33.68,-2.9,2],[x+.32,-2.9,2]);
    }
    for (const [id, hold] of placements) {
      const spec = geometry.holds[id];
      if (spec) holdShadow(mesh, hold, spec);
    }
    for (const [id, hold] of placements) {
      const spec = geometry.holds[id];
      if (spec) drawHold(mesh, hold, spec);
    }
    return mesh;
  }

  function torsoCurve(pose, point) {
    if(!pose.points.lumbar || !pose.points.thoracic) return t => mix(point('pelvis'),point('neck'),t);
    const times=[0,.31,.67,1];
    const joints=['pelvis','lumbar','thoracic','neck'].map(point);
    const tangents=joints.map((_,i)=>{
      const first=Math.max(0,i-1),last=Math.min(i+1,joints.length-1);
      return scale(sub(joints[last],joints[first]),1/(times[last]-times[first]));
    });
    return height=>{
      if(height<0)return add(joints[0],scale(tangents[0],height));
      if(height>1)return add(joints[3],scale(tangents[3],height-1));
      const i=height<times[1]?0:height<times[2]?1:2;
      const span=times[i+1]-times[i],t=(height-times[i])/span;
      return add(mix(joints[i],joints[i+1],t*t*(3-2*t)),
        add(scale(tangents[i],span*t*(t-1)**2),scale(tangents[i+1],span*t*t*(t-1))));
    };
  }

  function climberMesh(pose,detailLimb=null) {
    const mesh = new Mesh();
    if (!pose) return mesh;
    const p = key => [pose.points[key].x, pose.points[key].y, pose.depth?.[key] || 0];
    const pelvis = p('pelvis'), neck = p('neck'), head = p('head');
    const shoulderSpan = sub(p('rightShoulder'), p('leftShoulder'));
    const hipSpan = sub(p('rightHip'), p('leftHip'));
    const up = unit(sub(neck, pelvis));
    const back = unit(cross(shoulderSpan, up));
    const centerAt = torsoCurve(pose,p);
    for (const side of ['left', 'right']) {
      const hip = p(side + 'Hip'), knee = p(side + 'Knee'), ankle = p(side + 'Ankle');
      const shoulder = p(side + 'Shoulder'), elbow = p(side + 'Elbow'), wrist = p(side + 'Wrist');
      const toe = p(side + 'Foot'), heel = p(side + 'Heel'), hand = p(side + 'Hand');
      if(!detailLimb || detailLimb===side+'Foot') {
        if(!detailLimb)mesh.jointed(hip,knee,ankle,[[0,2.65,2.4],[.27,3.02,2.65],[.72,2.25,1.93],[1,1.67,1.52]],
          [[0,1.67,1.52],[.31,1.85,1.93],[.72,1.28,1.25],[1,1.02,.99]],pants,back);
        else mesh.segment(mix(ankle,knee,.32),ankle,[[0,1.15,1.12],[1,1.02,.99]],pants,back);
        const shoeAxis = unit(sub(toe, heel)), instep = sub(ankle, heel);
        const shoeTop = unit(sub(instep, scale(shoeAxis, dot(instep, shoeAxis))));
        const metatarsal = pose.feet?.[side]?.ball;
        const ball = metatarsal ? [metatarsal.x,metatarsal.y,metatarsal.z] : mix(heel,toe,.73);
        const soleBack = [[0,1.05,.54],[.25,1.23,.74],[.68,1.41,.60],[1,1.18,.40]];
        const soleFront = [[0,1.18,.40],[.55,1.02,.33],[1,.58,.19]];
        mesh.jointed(heel,ball,toe,soleBack,soleFront,rubber,shoeTop,16);
        mesh.segment(add(heel, scale(shoeTop,.42)), add(ball,scale(shoeTop,.19)),
          [[0,1.02,.65],[.28,1.19,.85],[.67,1.36,.53],[1,.49,.20]], shoeUpper, shoeTop);
        const strap = add(mix(heel,ball,.48),scale(shoeTop,.86));
        mesh.ellipsoid(strap,[1.2,.32,.12],rubber,[unit(cross(shoeAxis,shoeTop)),shoeAxis,shoeTop],5,12);
      }
      if(!detailLimb || detailLimb===side+'Hand') {
        if(!detailLimb)mesh.jointed(shoulder,elbow,wrist,[[0,1.97,1.87],[.23,2.19,1.88],[.65,1.65,1.60],[1,1.25,1.17]],
          [[0,1.25,1.17],[.3,1.50,1.20],[.75,.94,.86],[1,.67,.53]],skin,back);
        else mesh.segment(mix(wrist,elbow,.62),wrist,[[0,1.22,1.15],[1,.67,.53]],skin,back);
        const palmNormal = pose.handFrames?.[side + 'Hand']?.n || back;
        mesh.segment(wrist, hand, [[0,.69,.56],[.45,.98,.43],[.82,.91,.41],[1,.68,.36]], skin, palmNormal);
        for (const [digit,chain] of (pose.hands?.[side]?.fingers || []).entries()) {
          const radius=digit===0 ? .25 : digit===4 ? .16 : .2;
          for (let i = 1; i < chain.length; i++) {
            const from = chain[i-1], to = chain[i];
            mesh.segment([from.x,from.y,from.z], [to.x,to.y,to.z], [[0,radius-i*.019],[1,radius-i*.025]], skin, palmNormal, 8);
            if(i<chain.length-1)mesh.ellipsoid([to.x,to.y,to.z],Array(3).fill(radius-i*.022),skin,undefined,4,6);
          }
          const tip = chain.at(-1);
          mesh.ellipsoid([tip.x,tip.y,tip.z],[.13,.13,.13], skin, undefined, 4, 6);
          const last = chain.at(-2), end = [tip.x,tip.y,tip.z];
          const along = unit(sub(end,[last.x,last.y,last.z]));
          const top = pose.hands[side].digits?.[digit]?.dorsal;
          if(top) {
            const nail = add(add(end,scale(along,-.12)),scale(top,radius-.086));
            mesh.ellipsoid(nail,[radius*.63,.145,.027],[.79,.61,.55],[unit(cross(along,top)),along,top],5,8);
          }
        }
        if(!detailLimb) {
          mesh.ellipsoid(shoulder, [2.33,2.24,2.15], shirt);
          mesh.segment(shoulder, mix(shoulder, elbow, .34), [[0,2.29,2.09],[.55,2.31,2.08],[1,1.96,1.84]], shirt, back);
        }
      }
    }
    if(detailLimb)return mesh;
    const sides = 20;
    const torsoRings = [
      [-.13,.90,2.0,pants],[.02,1.07,2.77,pants],[.15,1.15,2.91,pants],
      [.19,1.08,2.73,shirt],[.38,.90,2.48,shirt],[.61,.95,2.83,shirt],
      [.79,1,3.06,shirt],[.93,.97,2.65,shirt],[1.04,.44,1.74,shirt],
    ].map(([height, width, thickness, color]) => {
      const center = centerAt(height);
      const trunkUp = unit(sub(centerAt(height+.015),centerAt(height-.015)));
      const span = mix(hipSpan, shoulderSpan, clamp(height, 0, 1));
      const across = scale(sub(span,scale(trunkUp,dot(span,trunkUp))),width/2);
      const right = unit(across), depthAxis = unit(cross(right, trunkUp));
      return { color, points: Array.from({ length: sides }, (_, i) => {
        const theta = i * 2 * Math.PI / sides;
        const c = Math.cos(theta), s = Math.sin(theta);
        const frontDepth = s < 0 ? thickness * 1.09 : thickness;
        return { point: add(center, add(scale(across, c), scale(depthAxis, s * frontDepth))),
          normal: unit(add(scale(right, c / Math.hypot(...across)), scale(depthAxis, s / frontDepth))) };
      }) };
    });
    for (let row = 1; row < torsoRings.length; row++) {
      const lower = torsoRings[row - 1], upper = torsoRings[row];
      for (let i = 0; i < sides; i++) {
        const next = (i + 1) % sides;
        const corners = [lower.points[i], upper.points[i], upper.points[next], lower.points[next]];
        mesh.quad(...corners.map(c => c.point), upper.color, corners.map(c => c.normal));
      }
    }
    const headUp = unit(sub(head, neck));
    const headBack = unit(cross(shoulderSpan, headUp));
    const headRight = unit(cross(headUp, headBack));
    const gaze=pose.motion?.gazeTarget;
    const lookYaw=gaze ? clamp((gaze.x-neck[0])/36,-1,1)*.30*(pose.motion.attention??0) : 0;
    const faceRight=add(scale(headRight,Math.cos(lookYaw)),scale(headBack,Math.sin(lookYaw)));
    const faceBack=add(scale(headBack,Math.cos(lookYaw)),scale(headRight,-Math.sin(lookYaw)));
    const faceAxes = [faceRight, headUp, faceBack];
    mesh.segment(neck, head, [[0,1.62,1.51],[.72,1.43,1.45],[1,1.56,1.5]], skin, headBack);
    mesh.ellipsoid(head, [2.78,3.64,2.84], skin, faceAxes, 16, 24,
      ([, y, z]) => y > .58 - .85 * z);
    const facialPoint = (x,y,z) => add(head, add(scale(faceRight,x), add(scale(headUp,y), scale(faceBack,z))));
    mesh.ellipsoid(facialPoint(0,-.65,-2.48), [1.57,1.87,.61], skin, faceAxes);
    mesh.ellipsoid(facialPoint(0,-.22,-2.93), [.47,.74,.62], skin, faceAxes);
    for (const side of [-1,1]) {
      mesh.ellipsoid(facialPoint(side * 2.70,-.34,.08), [.38,.79,.48], skin, faceAxes);
      mesh.ellipsoid(facialPoint(side * .95,.36,-2.57), [.28,.16,.11], [.24,.20,.16], faceAxes, 5, 8);
    }
    const bag = add(mix(pelvis, neck, .09), scale(back, 3.04));
    mesh.segment(add(bag, scale(up,-1.77)), add(bag, scale(up,1.48)),
      [[0,1.28,1.06],[.28,1.58,1.31],[1,1.58,1.27]], [.39,.46,.39], back);
    const rim = add(bag, scale(up,1.47));
    mesh.ellipsoid(rim, [1.55,.21,1.23], [.22,.26,.22], [unit(shoulderSpan),up,back]);
    return mesh;
  }

  function forceMesh(balance) {
    const mesh = new Mesh();
    if (!balance) return mesh;
    function arrow(from, vector, color) {
      const origin = [from.x, from.y, from.z];
      const direction = [vector.x, vector.y, vector.z];
      const length = Math.hypot(...direction) * 23;
      if (length < 1) return;
      const axis = unit(direction);
      const base = add(origin, scale(axis, length - Math.min(3, length * .36)));
      const tip = add(origin, scale(axis, length));
      mesh.tube(origin, base, .34, .34, color);
      mesh.tube(base, tip, 1.05, .01, color);
    }
    if (!balance.hideCenter) mesh.ellipsoid([balance.center.x, balance.center.y, balance.center.z],
      [1.3, 1.3, 1.3], [1, .76, .26]);
    if (balance.gravity) arrow(balance.center, balance.gravity, [1, .76, .26]);
    for (const { limb, origin, force } of balance.contacts) {
      const direction = balance.onHold ? {x:-force.x,y:-force.y,z:-force.z} : force;
      const color = (balance.analysis || balance.beta) && limb.endsWith('Foot') ? [.91,.53,1] : [.37,.95,1];
      if(balance.beta) mesh.ellipsoid([origin.x,origin.y,origin.z],[.57,.57,.57],color);
      arrow(origin, direction, color);
    }
    return mesh;
  }

  function create(canvas, placements, geometry) {
    if (!geometry || geometry.layoutId !== 10) throw new Error('TB2 Mirror geometry is unavailable.');
    const gl = canvas.getContext('webgl', { alpha: false, antialias: true });
    if (!gl) throw new Error('This browser could not open the 3D view.');
    function shader(type, source) {
      const compiled = gl.createShader(type);
      gl.shaderSource(compiled, source);
      gl.compileShader(compiled);
      if (!gl.getShaderParameter(compiled, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(compiled));
      return compiled;
    }
    function link(vertexSource, fragmentSource) {
      const program = gl.createProgram();
      const vertex = shader(gl.VERTEX_SHADER, vertexSource);
      const fragment = shader(gl.FRAGMENT_SHADER, fragmentSource);
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
      return program;
    }
    const precision = `
      #ifdef GL_FRAGMENT_PRECISION_HIGH
      precision highp float;
      #else
      precision mediump float;
      #endif`;
    const shadowPrecision = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision ? 'highp' : 'mediump';
    const program = link(`
      attribute vec3 position, normal, color, surface;
      uniform vec3 eye, right, up, forward;
      uniform vec2 lens;
      varying mediump vec3 vNormal, vColor, vSurface, vEye;
      varying ${shadowPrecision} vec3 vShadow;
      ${lightProjection}
      void main() {
        vec3 relative = position - eye;
        float depth = dot(relative, forward);
        gl_Position = vec4(dot(relative, right) * lens.x, dot(relative, up) * lens.y,
          depth * 1.00167 - 2.00167, depth);
        vNormal = normal;
        vColor = color;
        vSurface = surface;
        vEye = -relative;
        vShadow = lightSpace(position) * .5 + .5;
      }`, `
      ${precision}
      uniform sampler2D woodPhoto, plasticPhoto, shadowMap;
      uniform mediump vec3 keyDirection;
      uniform float shadowTexel;
      varying mediump vec3 vNormal, vColor, vSurface, vEye;
      varying ${shadowPrecision} vec3 vShadow;
      float visibility(float facing) {
        if (shadowTexel == 0.0 || any(lessThanEqual(vShadow, vec3(.002))) || any(greaterThanEqual(vShadow, vec3(.998)))) return 1.0;
        float depth = vShadow.z - mix(.0021, .00095, facing);
        float visible = 0.0;
        for (int y = -1; y <= 1; y++) {
          for (int x = -1; x <= 1; x++) {
            vec2 sampleAt = vShadow.xy + vec2(float(x), float(y)) * shadowTexel;
            vec2 packedDepth = texture2D(shadowMap, sampleAt).rg;
            visible += step(depth, packedDepth.r + packedDepth.g / 255.0);
          }
        }
        return visible / 9.0;
      }
      void main() {
        float material = vSurface.z;
        if (material > 4.5 && material < 5.5) {
          gl_FragColor = vec4(vColor, 1.0);
          return;
        }
        if (material > 3.5 && material < 4.5) {
          gl_FragColor = vec4(.19, .122, .072, vColor.x);
          return;
        }
        vec3 normal = normalize(vNormal);
        vec3 light = keyDirection;
        float diffuse = max(0.0, dot(normal, light));
        float fill = max(0.0, dot(normal, normalize(vec3(.65, .30, .65))));
        vec3 pigment = vColor;
        vec2 p = vSurface.xy;
        float grit = fract(52.9829189 * fract(dot(floor(p * 37.0), vec2(.06711056, .00583715))));
        float shine = .035;
        float gloss = 29.0;
        if (material > 5.5) {
          pigment *= .92 + .12 * grit + .05 * sin(p.x * .82) * sin(p.y * .9);
          shine = .012;
          gloss = 16.0;
        } else if (material > 2.5) {
          float waviness = 1.7 * sin(p.y * .12 + p.x * .07) + .42 * sin(p.y * .52);
          float grain = sin(p.x * 2.9 + waviness) + .45 * sin(p.x * 10.9 + waviness);
          float knot = sin(p.x * .36 + sin(p.y * .29)) * sin(p.y * .14);
          pigment *= .94 + .04 * grain + .035 * knot + .045 * grit;
          shine = .024;
        } else if (material > .5) {
          vec2 uv = vec2((p.x + 68.0) / 136.0, (144.0 - p.y) / 144.0);
          vec4 art = material < 1.5 ? texture2D(woodPhoto, uv) : texture2D(plasticPhoto, uv);
          pigment = mix(pigment, art.rgb, smoothstep(.32, .88, art.a) * .94);
          float chalk = clamp(sin(p.x * 1.8 + sin(p.y * 2.6)) * sin(p.y * 2.4), 0.0, 1.0);
          pigment = mix(pigment, vec3(.89, .88, .83), chalk * grit * (material < 1.5 ? .05 : .105));
          shine = material < 1.5 ? .034 : .05;
          gloss = material < 1.5 ? 48.0 : 23.0;
        }
        float lit = visibility(diffuse);
        float highlight = pow(max(0.0, dot(normal, normalize(light + normalize(vEye)))), gloss) * shine * lit;
        vec3 ambient = vec3(.65, .69, .73) + .16 * fill;
        vec3 illumination = ambient + vec3(.48, .44, .37) * diffuse * lit;
        gl_FragColor = vec4(pigment * illumination + highlight, 1.0);
      }`);
    const shadowProgram = link(`
      attribute vec3 position, surface;
      varying mediump float material;
      ${lightProjection}
      void main() {
        gl_Position = vec4(lightSpace(position), 1.0);
        material = surface.z;
      }`, `
      ${precision}
      varying mediump float material;
      void main() {
        if (material > 3.5 && material < 4.5) discard;
        float depth = gl_FragCoord.z * 255.0;
        gl_FragColor = vec4(floor(depth) / 255.0, fract(depth), 0.0, 1.0);
      }`);
    function setLighting(target) {
      gl.useProgram(target);
      const lighting = { lightOrigin: toWorld([0, 72, 0]), keyLight, lightRight, lightUp };
      for (const [name, vector] of Object.entries(lighting)) gl.uniform3fv(gl.getUniformLocation(target, name), vector);
    }
    setLighting(shadowProgram);
    setLighting(program);
    gl.uniform3fv(gl.getUniformLocation(program, 'keyDirection'), keyLight);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(.093, .089, .071, 1);
    const attributes = ['position', 'normal', 'color', 'surface'].map(name => gl.getAttribLocation(program, name));
    const uniforms = Object.fromEntries(['eye', 'right', 'up', 'forward', 'lens'].map(name => [name, gl.getUniformLocation(program, name)]));
    const shadowAttributes = ['position', 'surface'].map(name => gl.getAttribLocation(shadowProgram, name));
    const shadowSize = Math.min(1536, gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
    const shadowTexture = gl.createTexture();
    const shadowFrame = gl.createFramebuffer();
    const shadowDepth = gl.createRenderbuffer();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, shadowTexture);
    for (const [param, value] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, param, value);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, shadowSize, shadowSize, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFrame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, shadowTexture, 0);
    gl.bindRenderbuffer(gl.RENDERBUFFER, shadowDepth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, shadowSize, shadowSize);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, shadowDepth);
    const shadowsReady = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.uniform1i(gl.getUniformLocation(program, 'shadowMap'), 2);
    gl.uniform1f(gl.getUniformLocation(program, 'shadowTexel'), shadowsReady ? 1 / shadowSize : 0);

    function buffer() { return { id: gl.createBuffer(), vertices: 0 }; }
    function upload(location, mesh, usage) {
      gl.bindBuffer(gl.ARRAY_BUFFER, location.id);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.data), usage);
      location.vertices = mesh.data.length / 12;
    }
    function paint(location) {
      gl.bindBuffer(gl.ARRAY_BUFFER, location.id);
      attributes.forEach((attribute, i) => gl.vertexAttribPointer(attribute, 3, gl.FLOAT, false, 48, i * 12));
      gl.drawArrays(gl.TRIANGLES, 0, location.vertices);
    }
    function paintShadows() {
      gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFrame);
      gl.viewport(0, 0, shadowSize, shadowSize);
      gl.clearColor(1, 1, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.disable(gl.BLEND);
      gl.disable(gl.DITHER);
      gl.useProgram(shadowProgram);
      shadowAttributes.forEach(attribute => gl.enableVertexAttribArray(attribute));
      for (const model of [boardBuffer, climberBuffer]) {
        gl.bindBuffer(gl.ARRAY_BUFFER, model.id);
        gl.vertexAttribPointer(shadowAttributes[0], 3, gl.FLOAT, false, 48, 0);
        gl.vertexAttribPointer(shadowAttributes[1], 3, gl.FLOAT, false, 48, 36);
        gl.drawArrays(gl.TRIANGLES, 0, model.vertices);
      }
      shadowAttributes.forEach(attribute => gl.disableVertexAttribArray(attribute));
      gl.useProgram(program);
      gl.enable(gl.BLEND);
      gl.enable(gl.DITHER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(.093, .089, .071, 1);
    }
    function loadPhoto(unitIndex, sampler, source) {
      const texture = gl.createTexture();
      function bind() {
        gl.activeTexture(gl.TEXTURE0 + unitIndex);
        gl.bindTexture(gl.TEXTURE_2D, texture);
      }
      bind();
      // Transparent until the aligned hold artwork becomes available.
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(gl.getUniformLocation(program, sampler), unitIndex);
      const photo = new Image();
      photo.onload = () => {
        bind();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, photo);
        redraw();
      };
      photo.src = source;
    }
    const boardBuffer = buffer(), routeBuffer = buffer(), climberBuffer = buffer(), forceBuffer = buffer();
    upload(boardBuffer, boardMesh(placements, geometry), gl.STATIC_DRAW);
    const center = toWorld([0, 72, 0]);
    let view, target, pose, route, activeId, balance, pending = 0, detailLimb=null, detailOffset=null;
    let routeDirty = true, poseDirty = true, forcesDirty = true;
    const pointers = new Map();
    function camera() {
      const offset = orbitOffset(view.yaw, view.pitch);
      const forward = scale(offset, -1);
      const right = unit(cross(forward, [0, 1, 0]));
      return { eye: add(target, scale(offset, view.distance)), forward, right, up: cross(right, forward) };
    }
    function redraw() {
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        const { clientWidth, clientHeight } = canvas;
        if (!clientWidth || !clientHeight || gl.isContextLost()) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const width = Math.round(clientWidth * dpr), height = Math.round(clientHeight * dpr);
        if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
        if (routeDirty) {
          const mesh = new Mesh();
          for (const { id, role } of route?.holds || []) {
            const hold = placements.get(String(id)), spec = geometry.holds[id];
            if (hold && spec && palette[role]) drawIndicator(mesh, hold, spec, String(id) === activeId ? [1, .95, .63] : palette[role], String(id) === activeId);
          }
          upload(routeBuffer, mesh, gl.DYNAMIC_DRAW);
          routeDirty = false;
        }
        if (poseDirty) {
          upload(climberBuffer, climberMesh(pose,detailLimb), gl.DYNAMIC_DRAW);
          if (shadowsReady) paintShadows();
          poseDirty = false;
        }
        if (forcesDirty) {
          upload(forceBuffer, forceMesh(balance), gl.DYNAMIC_DRAW);
          forcesDirty = false;
        }
        gl.viewport(0, 0, width, height);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        for (const [key, value] of Object.entries(camera())) gl.uniform3fv(uniforms[key], value);
        // Widen the horizontal field without cutting off the wall on phones.
        const focal = 2.9 * Math.min(1, width / height);
        gl.uniform2f(uniforms.lens, focal * height / width, focal);
        attributes.forEach(attribute => gl.enableVertexAttribArray(attribute));
        paint(boardBuffer);
        if(!detailLimb)paint(routeBuffer);
        paint(climberBuffer);
        // Vectors are annotations. Display reactions even where their line
        // of action points through the wall face.
        if (balance) {
          gl.disable(gl.DEPTH_TEST);
          paint(forceBuffer);
          gl.enable(gl.DEPTH_TEST);
        }
        attributes.forEach(attribute => gl.disableVertexAttribArray(attribute));
      });
    }
    function preset(name) {
      if(detailLimb)poseDirty=true;
      detailLimb=null;
      view = { ...defaultView };
      if (name === 'front') Object.assign(view, { yaw: 0, pitch: -.18 });
      if (name === 'side') Object.assign(view, { yaw: 1.3, pitch: .09, distance: 280 });
      target = [...center];
      redraw();
    }
    function orbit(dx, dy) {
      view.yaw += dx * .009;
      view.pitch = clamp(view.pitch + dy * .009, -.62, 1.15);
      redraw();
    }
    function zoom(factor) {
      view.distance = clamp(view.distance * factor, 32, 650);
      redraw();
    }
    function pan(dx, dy) {
      const { right, up } = camera();
      const factor = view.distance / (1.5 * (canvas.clientHeight || 1));
      target = add(target, add(scale(right, -dx * factor), scale(up, dy * factor)));
      target = target.map((value, i) => clamp(value, center[i] - 150, center[i] + 150));
      redraw();
    }
    canvas.addEventListener('pointerdown', event => {
      if (pointers.size >= 2) return;
      canvas.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, [event.clientX, event.clientY]);
    });
    canvas.addEventListener('pointermove', event => {
      const previous = pointers.get(event.pointerId);
      if (!previous) return;
      const next = [event.clientX, event.clientY], [dx, dy] = sub(next, previous);
      pointers.set(event.pointerId, next);
      if (pointers.size === 2) {
        const second = [...pointers].find(([id]) => id !== event.pointerId)[1];
        zoom(Math.max(1, Math.hypot(...sub(previous, second))) / Math.max(1, Math.hypot(...sub(next, second))));
        pan(dx / 2, dy / 2);
      } else if (event.shiftKey || event.buttons & 2) pan(dx, dy);
      else orbit(-dx, dy);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(type, event => pointers.delete(event.pointerId));
    }
    canvas.addEventListener('contextmenu', event => event.preventDefault());
    canvas.addEventListener('wheel', event => {
      event.preventDefault();
      zoom(Math.exp(clamp(event.deltaY, -160, 160) * .002));
    }, { passive: false });
    canvas.addEventListener('keydown', event => {
      const direction = { ArrowLeft: [12, 0], ArrowRight: [-12, 0], ArrowUp: [0, 12], ArrowDown: [0, -12] }[event.key];
      if (direction) (event.shiftKey ? pan : orbit)(...direction);
      else if (event.key === '+' || event.key === '=') zoom(.88);
      else if (event.key === '-') zoom(1.14);
      else if (event.key === 'Home') preset('reset');
      else return;
      event.preventDefault();
    });
    const assets = globalThis.CLIMBGEN_ASSETS;
    loadPhoto(0, 'woodPhoto', assets?.wood || './assets/tb2-12x12-mirror-wood.png');
    loadPhoto(1, 'plasticPhoto', assets?.plastic || './assets/tb2-12x12-mirror-plastic.png');
    const resize = new ResizeObserver(redraw);
    resize.observe(canvas);
    preset('reset');
    return {
      preset, zoom,
      refreshHolds() {
        upload(boardBuffer, boardMesh(placements, geometry), gl.STATIC_DRAW);
        poseDirty = true;
        redraw();
      },
      focus(point, distance = 62, depth = point.z ?? 0) {
        if(detailLimb)poseDirty=true;
        detailLimb=null;
        target = toWorld([point.x, point.y, depth]);
        view.distance = distance;
        redraw();
      },
      focusContact(figure, limb) {
        const point = key => toWorld([figure.points[key].x, figure.points[key].y, figure.depth?.[key] || 0]);
        const hand = limb.endsWith('Hand') ? figure.hands?.[limb.startsWith('left')?'left':'right'] : null;
        const pads = hand?.digits?.flatMap(digit=>digit.joints.slice(1).map(j=>toWorld([j.x,j.y,j.z]))) ?? [];
        const centroid = pads.length ? scale(pads.reduce(add,[0,0,0]),1/pads.length) : point(limb);
        const aim = mix(point(limb),centroid,.6);
        const surface = figure.gripPatches?.[limb]?.surface;
        const joint = limb.replace(/Hand|Foot$/, hand ? 'Wrist' : 'Ankle');
        const limbAxis=unit(sub(point(joint),aim));
        let best = { cost: Infinity, yaw: defaultView.yaw, pitch: defaultView.pitch };
        for (const yaw of [defaultView.yaw,-.47,0,.86,-.86,1.24,-1.24]) for (const pitch of [.21,-.12,.47,-.39,-.63]) {
          const direction = orbitOffset(yaw,pitch);
          if(dot(direction,toWorld([0,0,1]))<.24)continue;
          let cost=.07*Math.abs(yaw-view.yaw)+.10*Math.abs(pitch-view.pitch);
          cost+=3*Math.max(0,dot(direction,limbAxis))**4;
          if(surface?.heightAt) for(const pad of pads) {
            const eye=add(aim,scale(direction,22));
            const look=unit(sub(eye,pad));
            for (const d of [.2,.55,1,1.8,2.6,3.5,5]) {
              const [x,y,z]=fromWorld(add(pad,scale(look,d)));
              if(surface.heightAt(x,y)>z+.08) {cost+=1.6;break;}
            }
          }
          if(cost<best.cost)best={cost,yaw,pitch};
        }
        target=aim;
        view={yaw:best.yaw,pitch:best.pitch,distance:22};
        detailLimb=limb;
        detailOffset=sub(aim,point(limb));
        poseDirty=true;
        redraw();
      },
      update(nextRoute, nextActive, nextPose, nextBalance) {
        const id = nextActive == null ? null : String(nextActive);
        if (route !== nextRoute || activeId !== id) routeDirty = true;
        if (pose !== nextPose) poseDirty = true;
        if (balance !== nextBalance) forcesDirty = true;
        route = nextRoute;
        activeId = id;
        pose = nextPose;
        balance = nextBalance;
        if(detailLimb && pose) {
          const {x,y}=pose.points[detailLimb];
          target=add(toWorld([x,y,pose.depth?.[detailLimb]??0]),detailOffset);
        } else if(detailLimb) preset('reset');
        redraw();
      },
    };
  }
  return { create, contactPlacements, gripPatch, toWorld };
});

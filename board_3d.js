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
  // The board is tilted. A low pelvis can be close to mat height in world
  // coordinates even when the hold is well above the kicker. Move the eye
  // up, then recompute the optical axis so the subject stays centered.
  function orbitCamera(target, view) {
    const eye = add(target, scale(orbitOffset(view.yaw, view.pitch), view.distance));
    eye[1] = Math.max(2, eye[1]);
    const forward = unit(sub(target, eye));
    const right = unit(cross(forward, [0, 1, 0]));
    return { eye, forward, right, up: cross(right, forward) };
  }
  const palette = { 5: [.22, 1, .33], 6: [.21, .57, 1], 7: [1, .22, .25], 8: [.99, .29, .84] };
  const skin = [.76, .57, .45], shirt = [.77, .29, .20], pants = [.21, .25, .28], rubber = [.11, .12, .13];
  const shoeUpper = [.86, .55, .21], hair = [.24, .18, .14];
  // Start close to face-on so the lower footholds remain readable on phones.
  const defaultView = { yaw: .19, pitch: -.17, distance: 268 };
  const keyLight = unit([-.48, .38, .94]);
  const lightRight = unit(cross([0, 1, 0], keyLight));
  const lightUp = cross(keyLight, lightRight);
  const boardCenter = toWorld([0, 72, 0]);
  const lightProjection = `
    uniform vec3 lightOrigin, keyLight, lightRight, lightUp;
    uniform vec2 lightSpan;
    vec3 lightSpace(vec3 world) {
      vec3 p = world - lightOrigin;
      return vec3(dot(p, lightRight) / lightSpan.x, dot(p, lightUp) / lightSpan.x, -dot(p, keyLight) / lightSpan.y);
    }`;
  // Radius, depth, and change in radius at the working edge. These sections
  // are estimated from frontal artwork and grip type. A smaller throat below
  // the lip creates a real overhang rather than a recess painted on the face.
  const reliefBands = {
    jug: [[.95,0,0],[1,.15,0],[.94,.33,-.12],[.86,.54,-.27],[.83,.68,-.20],
      [.92,.80,.04],[.82,.94,.13],[.54,1,.08],[.28,.85,.02]],
    edge: [[.97,0,0],[1,.24,0],[.96,.55,-.09],[.94,.77,-.13],[.92,.91,.03],[.74,1,.10],[.43,1,.03]],
    pinch: [[.96,0,0],[1,.19,0],[.93,.39,-.09],[.83,.61,-.12],[.86,.76,-.03],[.73,.95,.02],[.44,1,0]],
    pocket: [[.97,0,0],[1,.22,0],[.91,.68,0],[.74,.93,0],[.55,1,0],[.29,.98,0],[.21,.63,0],[.11,.51,0]],
    sloper: [[.96,0,0],[1,.20,0],[.96,.47,0],[.87,.71,0],[.69,.90,0],[.43,.99,0],[.22,1,0]],
    foot: [[.96,0,0],[1,.28,0],[.88,.57,-.055],[.77,.77,-.085],[.66,.94,.04],[.41,1,.03]],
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
  const reliefCenter = kind => kind === 'pocket' ? .50 : kind === 'jug' ? .82 : 1;
  const shapeCache = new WeakMap();
  function lipDirection(hold) {
    const pull = hold.profile?.pull;
    return pull && !hold.profile.unknown && Math.hypot(pull.x, pull.y) > .01
      ? unit([-pull.x, -pull.y, 0]) : [0, 1, 0];
  }

  function estimatedSurface(spec, kind, toward) {
    const outline = spec.silhouette ?? spec.outline;
    const contour = outline.flatMap((point, i) => {
      // Round the corners of the traced silhouette with a quadratic arc.
      const previous = outline[(i + outline.length - 1) % outline.length];
      const next = outline[(i + 1) % outline.length];
      const entry = mix(point, previous, .32), exit = mix(point, next, .32);
      return [entry, mix(point, mix(entry, exit, .5), .5), exit];
    });
    const signedArea = contour.reduce((sum, [x, y], i) => {
      const [nx, ny] = contour[(i + 1) % contour.length];
      return sum + x * ny - y * nx;
    }, 0);
    if (signedArea < 0) contour.reverse();
    const size = contour.length;
    const vertices = reliefBands[kind].flatMap(([radius, height, lip]) => contour.map(([x, y]) => {
      const side = dot(unit([x, y, 0]), toward);
      const workingEdge = kind === 'pinch' ? (1 - side * side) ** 2 : Math.max(0, side) ** 1.7;
      const width = Math.min(1, radius + lip * workingEdge);
      return [x * width, y * width, spec.depth * height];
    }));
    const bottom = vertices.length, cap = bottom + 1, lastRing = bottom - size;
    vertices.push([0, 0, 0], [0, 0, spec.depth * reliefCenter(kind)]);
    const triangles = [];
    for (let i = 0; i < size; i++) {
      const next = (i + 1) % size;
      triangles.push([bottom, next, i], [lastRing + i, lastRing + next, cap]);
      for (let j = size; j < bottom; j += size) {
        const a = j - size + i, b = j - size + next, c = j + next, d = j + i;
        triangles.push([a, b, c], [a, c, d]);
      }
    }
    return { vertices, triangles };
  }

  function projectSurface(vertices, triangles) {
    // Index projected triangles only when a grip or light pipe samples this
    // hold. A column may have several hits on a pocket or an overhanging lip.
    const axes = [0, 1].map(axis => vertices.reduce(([low, high], vertex) =>
      [Math.min(low, vertex[axis]), Math.max(high, vertex[axis])], [Infinity, -Infinity]));
    const [[left, right], [bottom, top]] = axes;
    const cells = 8;
    const cell = (value, low, high) => clamp(Math.floor(cells * (value - low) / (high - low || 1)), 0, cells - 1);
    const grid = Array.from({ length: cells * cells }, () => []);
    for (const face of triangles) {
      const [a, b, c] = face.map(i => vertices[i]);
      const dx = b[0] - a[0], dy = b[1] - a[1], ex = c[0] - a[0], ey = c[1] - a[1];
      const determinant = dx * ey - dy * ex;
      if (Math.abs(determinant) < 1e-8) continue;
      const xmin = cell(Math.min(a[0], b[0], c[0]), left, right), xmax = cell(Math.max(a[0], b[0], c[0]), left, right);
      const ymin = cell(Math.min(a[1], b[1], c[1]), bottom, top), ymax = cell(Math.max(a[1], b[1], c[1]), bottom, top);
      const hit = [a[0], a[1], a[2], ey / determinant, -ex / determinant, -dy / determinant, dx / determinant,
        b[2] - a[2], c[2] - a[2]];
      for (let j = ymin; j <= ymax; j++) for (let i = xmin; i <= xmax; i++) grid[j * cells + i].push(hit);
    }
    return (x, y) => {
      if (x < left || x > right || y < bottom || y > top) return [];
      const hits = [];
      for (const [ax, ay, az, u0, u1, v0, v1, dz, ez] of grid[cell(y, bottom, top) * cells + cell(x, left, right)]) {
        const u = (x - ax) * u0 + (y - ay) * u1, v = (x - ax) * v0 + (y - ay) * v1;
        if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) hits.push(az + u * dz + v * ez);
      }
      return hits.sort((a, b) => a - b).filter((z, i) => i === 0 || z - hits[i - 1] > .0001);
    };
  }

  function holdShape(hold, spec) {
    const kind = surfaceStyle(hold), toward = lipDirection(hold);
    const key = spec.scan ? 'scan' : [kind, ...toward].join('/');
    const cached = shapeCache.get(spec);
    if (cached?.key === key) return cached;
    const { vertices, triangles } = spec.scan ?? estimatedSurface(spec, kind, toward);
    let projection;
    const column = (x, y) => (projection ??= projectSurface(vertices, triangles))(x, y);
    const shape = { key, kind, toward, vertices, triangles, column };
    shapeCache.set(spec, shape);
    return shape;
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
    const shape = holdShape(hold, spec), { kind } = shape;
    const heightAt = (x, y) => shape.column(x - hold.x, y - hold.y).at(-1) ?? 0;
    const occupiedAt = (x, y, z, margin = 0) => {
      if (z < -margin || z > spec.depth + margin) return false;
      const hits = shape.column(x - hold.x, y - hold.y);
      if (hits.length === 1) return Math.abs(z - hits[0]) <= margin;
      if (hits.length % 2) return z <= hits.at(-1) + margin;
      for (let i = 0; i < hits.length; i += 2) if (z >= hits[i] - margin && z <= hits[i + 1] + margin) return true;
      return false;
    };
    const recess={jug:.16,pocket:.42,pinch:.04,edge:.025,sloper:0,foot:0}[kind];
    return { x:hold.x+center[0], y:hold.y+center[1], z:spec.scan ? heightAt(hold.x+center[0], hold.y+center[1]) : spec.depth,
      width, reviewed:Boolean(reviewed),
      surface:{kind,depth:spec.depth,lipDirection:toward,recess:spec.scan ? 0 : spec.depth*recess,
        source:spec.scan ? 'supplied-scan' : 'estimated-relief',heightAt,occupiedAt},
      canMatch: width >= 3.7 && hold.profile?.kind !== 'foot' && hold.profile?.gripType !== 'pocket',
      hands: Object.fromEntries([['leftHand', -1], ['rightHand', 1]].map(([limb, side]) => {
        const p = add(anchor, scale(across, side * halfSpan));
        const x = hold.x+p[0], y = hold.y+p[1];
        return [limb, spec.scan ? { x, y, z:heightAt(x, y) } : { x, y }];
      })) };
  }
  function contactPlacements(placements, geometry) {
    return new Map([...placements].map(([id,hold])=>{
      const spec=geometry?.holds?.[id];
      const patch = gripPatch(hold, spec);
      return [id,{...hold,z:spec?.scan ? patch.surface.heightAt(hold.x, hold.y) : spec?.depth||0,gripPatch:patch}];
    }));
  }

  class Mesh {
    constructor() { this.data = []; }
    triangle(a, b, c, color, normals, material = 0, detail) {
      const points = [a, b, c];
      const face = normals ? null : unit(cross(sub(b, a), sub(c, a)));
      const vertexColors = Array.isArray(color[0]);
      for (let i = 0; i < points.length; i++) {
        const point = points[i];
        this.data.push(...toWorld(point), ...toWorld(normals?.[i] ?? face), ...(vertexColors ? color[i] : color),
          point[0], point[1], material, ...(detail?.[i] ?? [0, 0, 0]));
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
    // Connect tissue rings with normals from both the circumference and
    // longitudinal slope. The old radial normals made every muscle look flat.
    loft(rings, color) {
      const count = rings[0].length;
      const normals = rings.map((ring, row) => ring.map((point, i) => {
        const around = sub(ring[(i+1)%count], ring[(i+count-1)%count]);
        const along = sub(rings[Math.min(row+1,rings.length-1)][i], rings[Math.max(row-1,0)][i]);
        return unit(cross(around,along));
      }));
      for (let row=1; row<rings.length; row++) {
        for (let i=0; i<count; i++) {
          const next = (i+1)%count;
          this.quad(rings[row-1][i], rings[row-1][next], rings[row][next], rings[row][i],
            Array.isArray(color[0]) ? color[row] : color,
            [normals[row-1][i], normals[row-1][next], normals[row][next], normals[row][i]]);
        }
      }
    }
    limb(root, hinge, end, reference, arm, effort) {
      const upper = unit(sub(hinge,root)), lower = unit(sub(end,hinge));
      const flexion = clamp((1-dot(upper,lower))*.62,0,1);
      const flex = flexion * (.45 + .55 * effort);
      // Keep a body-relative cross section even in near extension. Transport
      // it through the bend instead of flipping the frame at a straight joint.
      const turn = cross(upper,lower);
      const start = Math.abs(dot(upper,reference)) < .96 ? reference : [0,1,0];
      const lateral = unit(cross(start,upper));
      function transport(axis) {
        const v = cross(upper,axis), offset = cross(v,lateral);
        return unit(add(add(lateral,offset),scale(cross(v,offset),1/Math.max(.001,1+dot(upper,axis)))));
      }
      // Distance along bone, width, thickness, offset towards the inside
      // of the bend. The forearm thickens during a squeeze, even in a hang.
      const first = arm ? [
        [0,2.04,2.03,0],[.12,2.37,2.32,0],[.23,2.25,2.15,-.08],
        [.35,1.92,1.92,-.11],[.48,1.91,2.04+.28*flex,.11*flex],
        [.60,1.86,2.02+.38*flex,.24*flex],[.72,1.68,1.71+.16*flex,.16*flex],
        [.84,1.39,1.35,0],[.94,1.35,1.23,-.08]
      ] : [
        [0,2.99,3.11,0],[.14,3.32,3.34,.09],[.29,3.24,3.33+.18*flex,-.1],
        [.47,2.95,3.02,-.24],[.65,2.56,2.66,-.21],[.78,2.26,2.17,-.18],
        [.90,1.96,1.86,-.06],[.96,1.91,1.85,0]
      ];
      const second = arm ? [
        [.07,1.44,1.38,0],[.19,1.66+.12*effort,1.63+.18*effort,.12],
        [.31,1.64+.13*effort,1.58+.12*effort,.13],[.48,1.34,1.23,.08],
        [.67,1.04,.94,0],[.83,.86,.73,0],[.93,.81,.61,0],[1,.75,.56,0]
      ] : [
        [.08,1.73,1.61,0],[.20,1.99,1.99,.22],[.32,2.04,2.05+.12*effort,.3],
        [.44,1.88,1.87,.23],[.60,1.49,1.49,.10],[.77,1.14,1.19,0],
        [.92,1.02,1.04,0],[1,.95,.96,0]
      ];
      function ring(center,axis,width,depth,offset) {
        const x = transport(axis), y = cross(axis,x);
        const belly = cross(turn,axis);
        return Array.from({length:16},(_,i)=>{
          const theta=i*Math.PI/8;
          const outward=add(scale(x,Math.cos(theta)),scale(y,Math.sin(theta)));
          const alignment=dot(outward,belly);
          const shape=width+(depth-width)*alignment*alignment;
          return add(add(center,scale(belly,offset)),scale(outward,shape));
        });
      }
      const mid = unit(add(upper,lower));
      const rings = first.map(([t,w,d,o])=>ring(mix(root,hinge,t),upper,w,d,o));
      rings.push(ring(hinge,mid,arm?1.37:1.87,arm?1.29:1.8,-.09));
      for (const [t,w,d,o] of second) rings.push(ring(mix(hinge,end,t),lower,w,d,o));
      this.loft(rings,arm ? skin : pants);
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
    const { vertices, triangles, toward } = holdShape(hold, spec);
    const normals = vertices.map(() => [0, 0, 0]);
    for (const face of triangles) {
      const [a, b, c] = face.map(i => vertices[i]);
      // Keep the flat mounting cap from tilting the rounded side normals.
      if (a[2] === 0 && b[2] === 0 && c[2] === 0) continue;
      const normal = unit(cross(sub(b, a), sub(c, a)));
      for (const i of face) normals[i] = add(normals[i], normal);
    }
    const smooth = normals.map(unit);
    const board = vertices.map(([x, y, z]) => [x + hold.x, y + hold.y, z]);
    const wood = hold.set === 'Wood';
    const [xx, xy, yy] = spec.outline.reduce(([sxx, sxy, syy], [x, y]) => [sxx + x*x, sxy + x*y, syy + y*y], [0, 0, 0]);
    const grain = .5 * Math.atan2(2 * xy, xx - yy);
    const axis = wood ? [Math.cos(grain), Math.sin(grain), 0] : toward;
    const across = [-axis[1], axis[0], 0];
    const detail = vertices.map(p => [dot(p, axis), dot(p, across), p[2]]);
    for (const face of triangles) {
      mesh.triangle(...face.map(i => board[i]), color, face.map(i => smooth[i]), wood ? 1 : 2, face.map(i => detail[i]));
    }
    drawLightPipe(mesh, hold, spec);
  }

  function drawLightPipe(mesh, hold, spec, glow) {
    if (!spec.lightPipeMm) return;
    const surface = holdShape(hold, spec);
    const radius = spec.lightPipeMm / 50.8;
    const center = spec.scan ? surface.column(0, 0).at(-1) : spec.depth * reliefCenter(surface.kind);
    if (center == null) return;
    const z = center + (glow ? .047 : .018);
    const mat = glow ? 5 : 7;
    const lens = glow ?? [.60, .62, .58], rim = [.21, .22, .20];
    const point = (i, r) => [hold.x + r * Math.cos(i * Math.PI / 10), hold.y + r * Math.sin(i * Math.PI / 10), z];
    for (let i = 0; i < 20; i++) {
      const a = point(i, radius * .83), b = point(i + 1, radius * .83);
      if (!glow) mesh.quad(a, point(i, radius), point(i + 1, radius), b, rim, null, mat);
      mesh.triangle([hold.x, hold.y, z + (glow ? .011 : .023)], a, b, lens, null, mat);
    }
  }

  function drawIndicator(mesh, hold, spec, color, focused) {
    drawLightPipe(mesh, hold, spec, color);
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

  const coordinates = point => [point.x, point.y, point.z || 0];
  function drawDigit(mesh, digit, close) {
    const points = digit.joints.map(coordinates);
    const axes = points.slice(1).map((point, i) => unit(sub(point, points[i])));
    const last = axes[2], lateral = unit(cross(last, digit.dorsal));
    const radius = digit.radius;
    // A shared cross section at each hinge prevents the rounded knuckle
    // from breaking apart when the fingertip folds underneath a ledge.
    const rings = [];
    const sides = close ? 14 : 7;
    function ring(center, tangent, size, tone = 1, taper = 0) {
      const dorsal = unit(cross(lateral, tangent));
      const vertices = [];
      for (let i = 0; i < sides; i++) {
        const theta = i * Math.PI * 2 / sides;
        const x = Math.cos(theta), y = Math.sin(theta);
        const radial = add(scale(lateral, x), scale(dorsal, y));
        const offset = add(scale(lateral, x), scale(dorsal, y * (y < 0 ? 1.04 : .86)));
        const point = add(center, scale(offset, radius * size));
        const normal = unit(add(radial, scale(tangent, taper)));
        const color = mix(scale(skin, tone), [.94,.86,.79], .19 * Math.max(0,-y));
        vertices.push({point,normal,color});
      }
      rings.push(vertices);
    }
    ring(add(points[0],scale(axes[0],-.15)),axes[0],1.07);
    for (let i = 0; i < 2; i++) {
      const bend = unit(add(axes[i], axes[i+1]));
      const width = 1 - .09 * i;
      ring(mix(points[i],points[i+1],.56), axes[i], width * .93);
      if (close) ring(mix(points[i],points[i+1],.79), axes[i], width * .96,.94);
      const knuckle = points[i+1];
      if (close) ring(mix(knuckle,points[i],.09),unit(mix(axes[i],bend,.42)),width,1.02);
      ring(knuckle,bend,width,1.04);
      if (close) ring(mix(knuckle,points[i+2],.10),unit(mix(bend,axes[i+1],.58)),width,1.02);
      if (close) ring(mix(points[i+1],points[i+2],.21), axes[i+1],width * .92,.89);
    }
    const tip = points[3];
    ring(mix(points[2],tip,.61),last,.82,1.03);
    ring(tip,last,.75,1.02,.34);
    ring(add(tip,scale(last,radius*.49)),last,.54,1.06,1.1);
    ring(add(tip,scale(last,radius*.70)),last,.04,1.07,9);
    for (let j = 1; j < rings.length; j++) for (let i = 0; i < sides; i++) {
      const n = (i+1) % sides;
      const quad = [rings[j-1][i],rings[j-1][n],rings[j][n],rings[j][i]];
      mesh.quad(...quad.map(v=>v.point),quad.map(v=>v.color),quad.map(v=>v.normal));
    }
    if (close) {
      const nail = add(mix(points[2],tip,.69),scale(digit.dorsal,radius*.65));
      mesh.ellipsoid(nail,[radius*.63,radius*.95,.042],[.89,.72,.65],
        [lateral,last,digit.dorsal],6,12);
    }
  }

  function drawHand(mesh, hand, wrist, elbow, close) {
    if (!hand?.digits?.length) return;
    const [thumb, index, middle, ring, little] = hand.digits.map(d => coordinates(d.joints[0]));
    const knuckles = mix(middle,ring,.5);
    const across = unit(sub(little,index));
    const base = mix(wrist,elbow,.105);
    const up = unit(sub(knuckles,base));
    const back = unit(cross(across,up));
    const width = Math.hypot(...sub(little,index)) / 2 + .21;
    mesh.segment(base,knuckles,[[0,.75,.56],[.28,.87,.55],[.56,width*.95,.52],[.82,width,.42],[1,width*.87,.31],[1.08,width*.67,.16]],
      skin,back,close ? 20 : 10);
    mesh.ellipsoid(mix(thumb,mix(base,knuckles,.59),.34),[.58,.79,.47],skin,
      [unit(cross(up,back)),up,back],close ? 8 : 4,close ? 14 : 8);
    for (const digit of hand.digits) {
      const joint = coordinates(digit.joints[0]);
      const root = mix(base,joint,.46);
      mesh.segment(root,joint,[[0,.34,.40],[.76,digit.radius*1.12,.36],[1,digit.radius,.29]],skin,back,close ? 12 : 6);
      if (close) mesh.ellipsoid(joint,[digit.radius*1.08,.38,digit.radius*1.13],skin,
        [unit(cross(up,back)),up,back],7,12);
      drawDigit(mesh,digit,close);
    }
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
    const engagement = limb => {
      if (pose.motion?.movingLimb === limb) return pose.motion.activation ?? 1;
      return pose.freeLimbs?.includes(limb) ? 0 : 1;
    };
    for (const side of ['left', 'right']) {
      const hip = p(side + 'Hip'), knee = p(side + 'Knee'), ankle = p(side + 'Ankle');
      const shoulder = p(side + 'Shoulder'), elbow = p(side + 'Elbow'), wrist = p(side + 'Wrist');
      const toe = p(side + 'Foot'), heel = p(side + 'Heel');
      if(!detailLimb || detailLimb===side+'Foot') {
        if (!detailLimb) mesh.limb(hip,knee,ankle,back,false,engagement(side+'Foot'));
        else mesh.segment(mix(ankle,knee,.68),ankle,[[0,1.8,1.65],[.72,1.23,1.11],[1,.92,.9]],pants,back);
        const shoeAxis = unit(sub(toe, heel)), instep = sub(ankle, heel);
        const shoeTop = unit(sub(instep, scale(shoeAxis, dot(instep, shoeAxis))));
        const metatarsal = pose.feet?.[side]?.ball;
        const ball = metatarsal ? [metatarsal.x,metatarsal.y,metatarsal.z] : mix(heel,toe,.73);
        const axes = [unit(cross(shoeAxis,shoeTop)),shoeAxis,shoeTop];
        // Keep the sole aligned to the instep even when the toe bends
        // down. A hinge-based frame can roll it ninety degrees sideways.
        const heelCup = add(heel,scale(shoeTop,.42));
        const vamp = add(ball,scale(shoeTop,.19));
        mesh.ellipsoid(heelCup,[.96,.91,.92],rubber,axes);
        mesh.segment(heel,ball,[[0,.81,.43],[.3,.98,.51],[.67,1.09,.36],[1,1.03,.34]],rubber,shoeTop,16);
        mesh.segment(ball,toe,[[0,1.04,.35],[.44,.92,.34],[.83,.62,.26],[1,.13,.09]],rubber,shoeTop,16);
        mesh.ellipsoid(ball,[1.05,.69,.38],rubber,axes);
        mesh.segment(heelCup,vamp,[[0,.84,.71],[.25,1.01,.87],[.6,1.05,.73],[.94,.94,.42],[1,.84,.28]],shoeUpper,shoeTop,16);
        mesh.ellipsoid(mix(heelCup,ankle,.69),[.97,.96,.89],rubber,axes);
        mesh.ellipsoid(ankle,[.92,.88,.79],pants,axes);
        for (const t of [.45,.71]) {
          const strap = add(mix(heelCup,vamp,t),scale(shoeTop,.24));
          mesh.ellipsoid(strap,[1.1,.21,1.02-.49*t],rubber,axes,6,14);
        }
      }
      if(!detailLimb || detailLimb===side+'Hand') {
        if (!detailLimb) mesh.limb(shoulder,elbow,wrist,back,true,engagement(side+'Hand'));
        else mesh.segment(mix(wrist,elbow,.62),wrist,[[0,1.22,1.15],[1,.67,.53]],skin,back);
        drawHand(mesh, pose.hands?.[side], wrist, elbow, Boolean(detailLimb));
        if(!detailLimb) {
          const arm = unit(sub(elbow, shoulder));
          const lift = clamp(.5 + .5*dot(arm,up),0,1);
          const cap = add(mix(shoulder,elbow,.056),scale(up,.32*lift));
          mesh.ellipsoid(cap,[2.43,2.50,2.37],skin,[unit(shoulderSpan),up,back],10,16);
          const trap = add(neck,scale(up,1.58 + .36*lift));
          mesh.segment(trap,shoulder,[[0,1.36,1.31],[.44,1.59,1.78],[.8,2.07,1.99],[1,2.1,2.08]],shirt,back,16);
        }
      }
    }
    if(detailLimb)return mesh;
    const leftReach = dot(unit(sub(p('leftElbow'),p('leftShoulder'))),up);
    const rightReach = dot(unit(sub(p('rightElbow'),p('rightShoulder'))),up);
    const torsoProfile = [
      [-.155,.82,1.95,pants],[-.07,1.18,2.96,pants],[.04,1.22,3.35,pants],
      [.13,1.13,3.11,pants],[.155,1.14,3.14,rubber],[.18,1.10,3.05,rubber],
      [.21,1.12,3.01,shirt],[.27,1.00,2.79,shirt],[.36,.94,2.71,shirt],
      [.46,.97,2.89,shirt],[.57,1.05,3.21,shirt],[.7,1.13,3.54,shirt],
      [.81,1.15,3.6,shirt],[.91,1.09,3.28,shirt],[.98,.92,2.83,shirt],
      [1.045,.64,2.15,shirt],[1.09,.30,1.63,shirt]
    ];
    const torsoRings = torsoProfile.map(([height,width,thickness]) => {
      const center = centerAt(height);
      const trunkUp = unit(sub(centerAt(height+.015),centerAt(height-.015)));
      const span = mix(hipSpan, shoulderSpan, clamp(height, 0, 1));
      const across = scale(sub(span,scale(trunkUp,dot(span,trunkUp))),width/2);
      const depthAxis = unit(cross(across, trunkUp));
      return Array.from({length:32},(_,i)=>{
        const theta = -i*Math.PI/16, c = Math.cos(theta), s = Math.sin(theta);
        // Shoulder blades glide outward and up on the reaching side.
        const reach = c < 0 ? leftReach : rightReach;
        const blade = Math.exp(-(((height-.80-.06*reach)/.15)**2 + ((Math.abs(c)-.50-.09*reach)/.27)**2));
        const groove = Math.exp(-((c/.18)**2));
        const depth = s > 0 ? thickness + .49*blade - .22*groove : thickness*1.08;
        return add(center,add(scale(across,c),scale(depthAxis,s*depth)));
      });
    });
    mesh.loft(torsoRings,torsoProfile.map(row=>row[3]));
    const gaze=pose.motion?.gazeTarget;
    const nod = gaze ? clamp((gaze.y-head[1])/44,-1,1)*.36*(pose.motion.attention??0) : 0;
    const headUp = unit(add(unit(sub(head,neck)),scale(back,nod)));
    const headBack = unit(cross(shoulderSpan, headUp));
    const headRight = unit(cross(headUp, headBack));
    const lookYaw=gaze ? clamp((gaze.x-neck[0])/30,-1,1)*.52*(pose.motion.attention??0) : 0;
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
    const derivatives = gl.getExtension('OES_standard_derivatives');
    const boardNormal = [0, -sin, cos].map(value => value.toFixed(9)).join(', ');
    const program = link(`
      attribute vec3 position, normal, color, surface, detail;
      uniform vec3 eye, right, up, forward;
      uniform vec2 lens;
      varying mediump vec3 vNormal, vColor, vEye, vDetail;
      varying ${shadowPrecision} vec3 vSurface;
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
        vDetail = detail;
        vEye = -relative;
        vShadow = lightSpace(position) * .5 + .5;
      }`, `
      ${derivatives ? '#extension GL_OES_standard_derivatives : enable' : ''}
      ${precision}
      uniform sampler2D woodPhoto, plasticPhoto, shadowMap, mirrorPhoto;
      uniform mediump vec3 keyDirection;
      uniform vec3 mirrorU, mirrorV;
      uniform vec2 mirrorTexel;
      uniform float shadowTexel, mirrorReady;
      varying mediump vec3 vNormal, vColor, vEye, vDetail;
      varying ${shadowPrecision} vec3 vSurface;
      varying ${shadowPrecision} vec3 vShadow;
      const vec3 wallNormal = vec3(${boardNormal});
      float hash(vec3 p) {
        p = fract(p * .1031);
        p += dot(p, p.yzx + 33.33);
        return fract((p.x + p.y) * p.z);
      }
      float noise(vec3 p) {
        vec3 cell = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(mix(hash(cell), hash(cell + vec3(1,0,0)), f.x),
              mix(hash(cell + vec3(0,1,0)), hash(cell + vec3(1,1,0)), f.x), f.y),
          mix(mix(hash(cell + vec3(0,0,1)), hash(cell + vec3(1,0,1)), f.x),
              mix(hash(cell + vec3(0,1,1)), hash(cell + vec3(1,1,1)), f.x), f.y), f.z);
      }
      vec3 sharpMirror(vec2 uv, float closeup) {
        vec3 color = texture2D(mirrorPhoto, uv).rgb;
        if (closeup > .02) {
          vec2 dx = vec2(mirrorTexel.x, 0.0), dy = vec2(0.0, mirrorTexel.y);
          vec3 adjacent = (texture2D(mirrorPhoto, uv - dx).rgb + texture2D(mirrorPhoto, uv + dx).rgb +
            texture2D(mirrorPhoto, uv - dy).rgb + texture2D(mirrorPhoto, uv + dy).rgb) * .25;
          color += closeup * .40 * clamp(color - adjacent, vec3(-.12), vec3(.12));
        }
        return clamp(color, 0.0, 1.0);
      }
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
        vec3 normal = normalize(vNormal);
        vec3 light = keyDirection;
        vec3 pigment = vColor;
        vec2 p = vSurface.xy;
        float grit = hash(vec3(floor(p * 37.0), 1.0));
        float shine = .035;
        float gloss = 29.0;
        if (material > 6.5) {
          shine = .12;
          gloss = 78.0;
        } else if (material > 5.5) {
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
          bool wood = material < 1.5;
          float facing = max(0.0, dot(normal, wallNormal));
          float closeup = 1.0 - smoothstep(20.0, 85.0, length(vEye));
          vec3 uvw = vDetail;
          vec2 uv = vec2((p.x + 68.0) / 136.0, (144.0 - p.y) / 144.0);
          vec4 art = wood ? texture2D(woodPhoto, uv) : texture2D(plasticPhoto, uv);
          float photoMask = smoothstep(.27, .76, facing) * smoothstep(.25, .84, art.a);
          pigment = wood ? pigment * vec3(.98,.91,.77) : pigment * vec3(.63,.66,.67);
          pigment = mix(pigment, art.rgb, photoMask * .68);
          if (mirrorReady > .5 && photoMask > .01) {
            vec3 xy = vec3(p, 1.0);
            vec2 mirrorUv = vec2(dot(mirrorU, xy), dot(mirrorV, xy));
            vec3 reference = sharpMirror(mirrorUv, closeup);
            float colorCue = wood ? smoothstep(.026, .10, reference.r - reference.b)
              : 1.0 - smoothstep(.29, .49, dot(reference, vec3(.2126,.7152,.0722)));
            pigment = mix(pigment, reference, photoMask * (.65 + .30 * colorCue));
          }
          // Recesses near the mounting face receive less bounced light.
          pigment *= .71 + .29 * smoothstep(.0, .48, uvw.z);
          float rough = wood ? .48 : smoothstep(-.25, .55, uvw.x + .3 * (facing - .5));
          float surfaceGrain = 0.0;
          if (closeup > .01) {
            if (wood) {
              // Fibres follow the long axis of the installed shape and continue
              // down the side. The front image retains the actual color marks.
              float drift = noise(vec3(uvw.x * .65, uvw.y * 4.0, uvw.z * .9));
              vec3 fibres = vec3(uvw.x * 2.7, uvw.y * 69.0 + drift * 5.0, uvw.z * 35.0);
              surfaceGrain = .72 * noise(fibres) + .28 * noise(fibres * 2.15) - .5;
              pigment *= 1.0 + surfaceGrain * mix(.31, .20, facing) * closeup;
            } else {
              float stipple = noise(uvw * 36.0), fine = noise(uvw * 111.0);
              surfaceGrain = (.66 * stipple + .34 * fine - .5) * (.35 + rough * .65);
              pigment *= 1.0 + surfaceGrain * .50 * closeup;
              float chalk = smoothstep(.39, .79, noise(uvw * 4.8)) * rough;
              pigment = mix(pigment, vec3(.76, .75, .71), chalk * (.04 + .08 * stipple) * closeup);
            }
          }
          ${derivatives ? `
          // Convert the local microrelief gradient to a world-space bump.
          vec3 dx = dFdx(-vEye), dy = dFdy(-vEye);
          vec3 tangent = cross(dy, normal), bitangent = cross(normal, dx);
          float denominator = dot(dx, tangent);
          if (abs(denominator) > .000001) {
            vec3 gradient = (tangent * dFdx(surfaceGrain) + bitangent * dFdy(surfaceGrain)) / denominator;
            normal = normalize(normal - gradient * closeup * (wood ? .009 : .014));
          }` : ''}
          shine = wood ? .035 : mix(.081, .027, rough);
          gloss = wood ? 46.0 : mix(76.0, 19.0, rough);
        }
        float diffuse = max(0.0, dot(normal, light));
        float fill = max(0.0, dot(normal, normalize(vec3(.65, .30, .65))));
        float lit = visibility(diffuse);
        float highlight = pow(max(0.0, dot(normal, normalize(light + normalize(vEye)))), gloss) * shine * lit;
        vec3 ambient = vec3(.61, .63, .68) + .17 * fill;
        ambient *= .79 + .21 * lit;
        vec3 illumination = ambient + vec3(.48, .44, .37) * diffuse * lit;
        gl_FragColor = vec4(pigment * illumination + highlight, 1.0);
      }`);
    const shadowProgram = link(`
      attribute vec3 position;
      ${lightProjection}
      void main() {
        gl_Position = vec4(lightSpace(position), 1.0);
      }`, `
      ${precision}
      void main() {
        float depth = gl_FragCoord.z * 255.0;
        gl_FragColor = vec4(floor(depth) / 255.0, fract(depth), 0.0, 1.0);
      }`);
    function setLighting(lightOrigin, span) {
      for (const target of [shadowProgram, program]) {
        gl.useProgram(target);
        const lighting = { lightOrigin, keyLight, lightRight, lightUp };
        for (const [name, vector] of Object.entries(lighting)) gl.uniform3fv(gl.getUniformLocation(target, name), vector);
        gl.uniform2fv(gl.getUniformLocation(target, 'lightSpan'), span);
      }
    }
    setLighting(boardCenter, [105, 145]);
    gl.uniform3fv(gl.getUniformLocation(program, 'keyDirection'), keyLight);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(.093, .089, .071, 1);
    const attributes = ['position', 'normal', 'color', 'surface', 'detail'].map(name => gl.getAttribLocation(program, name));
    const vertexStride = attributes.length * 3;
    const strideBytes = vertexStride * Float32Array.BYTES_PER_ELEMENT;
    const uniforms = Object.fromEntries(['eye', 'right', 'up', 'forward', 'lens'].map(name => [name, gl.getUniformLocation(program, name)]));
    const shadowPosition = gl.getAttribLocation(shadowProgram, 'position');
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
      location.vertices = mesh.data.length / vertexStride;
    }
    function paint(location) {
      gl.bindBuffer(gl.ARRAY_BUFFER, location.id);
      attributes.forEach((attribute, i) => gl.vertexAttribPointer(attribute, 3, gl.FLOAT, false, strideBytes, i * 12));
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
      gl.enableVertexAttribArray(shadowPosition);
      for (const model of [boardBuffer, climberBuffer]) {
        gl.bindBuffer(gl.ARRAY_BUFFER, model.id);
        gl.vertexAttribPointer(shadowPosition, 3, gl.FLOAT, false, strideBytes, 0);
        gl.drawArrays(gl.TRIANGLES, 0, model.vertices);
      }
      gl.disableVertexAttribArray(shadowPosition);
      gl.useProgram(program);
      gl.enable(gl.BLEND);
      gl.enable(gl.DITHER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(.093, .089, .071, 1);
    }
    function loadPhoto(unitIndex, sampler, source, onUpload) {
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
      if (!source) return;
      const photo = new Image();
      if (onUpload) photo.crossOrigin = 'anonymous';
      photo.onload = () => {
        if (gl.isContextLost()) return;
        bind();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, photo);
        onUpload?.(photo);
        redraw();
      };
      photo.src = source;
    }
    const boardBuffer = buffer(), routeBuffer = buffer(), climberBuffer = buffer(), forceBuffer = buffer();
    upload(boardBuffer, boardMesh(placements, geometry), gl.STATIC_DRAW);
    const center = boardCenter;
    let view, target, pose, route, activeId, balance, pending = 0;
    let detailLimb = null, detailOffset = null, inspectedHold = null, following = false;
    function followTarget(figure) {
      const point = name => toWorld([figure.points[name].x,figure.points[name].y,figure.depth?.[name] ?? 0]);
      // Bias the center slightly toward extended arms, without locking
      // the camera to a fast moving hand during a reach.
      return mix(mix(point('pelvis'),point('neck'),.45),
        mix(point('leftHand'),point('rightHand'),.5),.13);
    }
    let routeDirty = true, poseDirty = true, forcesDirty = true, shadowsDirty = true;
    const pointers = new Map();
    function camera() {
      return orbitCamera(target, view);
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
          shadowsDirty = true;
          poseDirty = false;
        }
        if (shadowsReady && shadowsDirty) {
          if (detailLimb) setLighting(target, [18, 28]);
          paintShadows();
          shadowsDirty = false;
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
        if (!detailLimb && !inspectedHold) paint(routeBuffer);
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
    function clearHoldInspection() {
      inspectedHold = null;
      setLighting(center, [105, 145]);
      shadowsDirty = true;
    }
    function preset(name) {
      following = false;
      if ((inspectedHold || detailLimb) && name !== 'reset') {
        const side = Math.sign(view.yaw) || 1;
        Object.assign(view, name === 'front' ? { yaw: 0, pitch: -.34 } : { yaw: side * 1.30, pitch: -.23 });
        redraw();
        return;
      }
      if (detailLimb) poseDirty = true;
      detailLimb = null;
      clearHoldInspection();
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
      view.distance = clamp(view.distance * factor, 8, 650);
      redraw();
    }
    function pan(dx, dy) {
      following = false;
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
    const mirrorArt = geometry.mirrorArt;
    const detailWidth = Math.min(4319, gl.getParameter(gl.MAX_TEXTURE_SIZE) - 1);
    loadPhoto(3, 'mirrorPhoto', mirrorArt && `${mirrorArt.url}&width=${detailWidth}&format=webp`, photo => {
      gl.uniform3fv(gl.getUniformLocation(program, 'mirrorU'), mirrorArt.uv[0]);
      gl.uniform3fv(gl.getUniformLocation(program, 'mirrorV'), mirrorArt.uv[1]);
      gl.uniform2f(gl.getUniformLocation(program, 'mirrorTexel'), 1 / photo.naturalWidth, 1 / photo.naturalHeight);
      gl.uniform1f(gl.getUniformLocation(program, 'mirrorReady'), 1);
    });
    const resize = new ResizeObserver(redraw);
    resize.observe(canvas);
    preset('reset');
    return {
      preset, zoom,
      get focusedLimb() { return detailLimb; },
      refreshHolds() {
        upload(boardBuffer, boardMesh(placements, geometry), gl.STATIC_DRAW);
        poseDirty = true;
        redraw();
      },
      get following() { return following; },
      follow(figure) {
        if(detailLimb)poseDirty=true;
        detailLimb=null;
        clearHoldInspection();
        following = true;
        target = followTarget(figure);
        view = {yaw:.32,pitch:-.12,distance:146};
        redraw();
      },
      focusHold(id) {
        following = false;
        const hold = placements.get(String(id)), spec = geometry.holds[id];
        if (!hold || !spec) return;
        if (detailLimb) poseDirty = true;
        detailLimb = null;
        inspectedHold = String(id);
        const toward = lipDirection(hold);
        const radius = Math.max(...spec.outline.map(point => Math.hypot(...point)));
        target = toWorld([hold.x, hold.y, spec.depth * .55]);
        view = { yaw: toward[0] > .15 ? -.74 : .74, pitch: -.23, distance: Math.max(12, radius * 5.7) };
        setLighting(target, [26, 32]);
        shadowsDirty = true;
        redraw();
      },
      focusContact(figure, limb) {
        following = false;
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
          if (hand?.digits?.length === 5) {
            // Keep fingers visually separated and show a little of the lip.
            const span = unit(sub(coordinates(hand.digits[1].joints[0]),coordinates(hand.digits[4].joints[0])));
            cost += 1.6 * dot(direction,toWorld(span)) ** 2;
            cost += .75 * Math.abs(dot(direction,toWorld([0,0,1])) - .77);
          }
          if(surface?.heightAt) for(const pad of pads) {
            const eye=add(aim,scale(direction,22));
            const look=unit(sub(eye,pad));
            for (const d of [.2,.55,1,1.8,2.6,3.5,5]) {
              const [x,y,z]=fromWorld(add(pad,scale(look,d)));
              if(surface.occupiedAt ? surface.occupiedAt(x,y,z,.045) : surface.heightAt(x,y)>z+.08) {cost+=1.6;break;}
            }
          }
          if(cost<best.cost)best={cost,yaw,pitch};
        }
        target=aim;
        view={yaw:best.yaw,pitch:best.pitch,distance:hand ? 12.5 : 17};
        detailLimb=limb;
        clearHoldInspection();
        detailOffset=sub(aim,point(limb));
        poseDirty=true;
        redraw();
      },
      update(nextRoute, nextActive, nextPose, nextBalance) {
        const id = nextActive == null ? null : String(nextActive);
        if ((inspectedHold || detailLimb || following) && route !== nextRoute) preset('reset');
        if (route !== nextRoute || activeId !== id) routeDirty = true;
        if (pose !== nextPose) poseDirty = true;
        if (balance !== nextBalance) forcesDirty = true;
        route = nextRoute;
        activeId = id;
        pose = nextPose;
        balance = nextBalance;
        if (following && pose) target = followTarget(pose);
        if(detailLimb && pose) {
          const {x,y}=pose.points[detailLimb];
          target=add(toWorld([x,y,pose.depth?.[detailLimb]??0]),detailOffset);
        } else if(detailLimb) preset('reset');
        redraw();
      },
    };
  }
  return { create, contactPlacements, gripPatch, toWorld, orbitCamera };
});

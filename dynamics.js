/* Dynamic moves: transitions that carry momentum between two contact sets.

   One physical model at two fidelities. The climber's centre of mass (CoM)
   is a point mass driven by gravity and by contact forces, each inside its
   contact's force cone. Board coordinates: x right, y up the board, z out
   from the board (inches). Forces in body weight (BW), accelerations in g,
   time in seconds. On a 40° board gravity pulls down the board and out from
   it, so a throw must also carry the body toward the wall.

   A move has three phases:
     drive   every launch contact pushes or pulls the CoM up to speed
     flight  the moving hand (and any released feet) are off; kept contacts
             (the other hand, kept feet) can still pull or push
     catch   the new hold joins the kept contacts and stops the body

   screen()        Closed-form check for the planner (microseconds). Finds a
                   catch CoM within reach of the target and kept contacts, a
                   takeoff point within reach of the launch contacts, and the
                   ballistic flight between them; reports the drive and catch
                   forces that requires against the contacts' capacities.
   optimizeMove()  Centroidal trajectory optimisation for one chosen move.
                   Contact forces are piecewise constant per interval and
                   nonnegative combinations of cone rays, so the CoM path is
                   affine in them. With the phase durations fixed and the
                   reach and angular-momentum terms linearised about a
                   reference path, the problem is nonnegative least squares;
                   it is iterated (sequential convex programming) and the
                   phase durations are chosen by a pattern search over their
                   logarithms. The result is checked afterwards against the
                   full body (pose_physics.js). */
(function (root, factory) {
  const api = factory(root.ClimbGenIK || (typeof require === 'function' ? require('./ik') : null));
  root.ClimbGenDynamics = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis, (IK) => {
  const G = 386.09; // in/s²
  const RAD = Math.PI / 180;
  // Closest the CoM gets to the board (pelvis and chest thickness).
  const MIN_COM_DEPTH = 7;
  // CoM height above the pelvis with the arms overhead and legs extended
  // (BODY_SEGMENTS masses), used for reach limits.
  const COM_ABOVE_PELVIS = 3;
  // How far the CoM may be from a contact (inches), from body dimensions:
  // the farthest has every joint between CoM and contact straight; the
  // nearest is a hand locked off at the chest or a foot at a deep high step.
  function reachLimits(kind, body = IK.DEFAULT_BODY) {
    if (kind === 'arm') {
      const shoulder = Math.hypot(body.torsoLength - COM_ABOVE_PELVIS, body.shoulderWidth / 2);
      return { min: 9, max: 0.97 * (shoulder + body.upperArm + body.lowerArm + body.palmLength) };
    }
    const hip = Math.hypot(COM_ABOVE_PELVIS, body.hipWidth / 2);
    return { min: 14, max: 0.97 * (hip + body.upperLeg + body.lowerLeg + 0.6 * body.footLength) };
  }
  // A contact's limits, widened to what a solved pose shows it reaching.
  function contactReach(contact) {
    const limits = reachLimits(kindOf(contact.limb));
    return { min: limits.min, max: Math.max(limits.max, contact.reachMax ?? 0) };
  }
  // Rough peak force a single leg drives through a foothold, and a foot's
  // share of stopping a swing (BW). Hands use their hold's cap.
  const FOOT_DRIVE_CAP = 1.4;
  const FOOT_CATCH_CAP = 0.5;
  // Arm and body give while catching (inches): the distance the CoM travels
  // while the catching contacts bring it to rest.
  const CATCH_GIVE = 7;

  const kindOf = (limb) => (limb.endsWith('Hand') ? 'arm' : 'leg');
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const add = (a, b, t = 1) => [a[0] + b[0] * t, a[1] + b[1] * t, a[2] + b[2] * t];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => Math.hypot(a[0], a[1], a[2]);
  const unit = (a) => { const n = norm(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
  const gravityVector = (overhangDeg = 40) => [0, -Math.cos(overhangDeg * RAD), Math.sin(overhangDeg * RAD)];

  // A limb pulls (hand) or pushes (foot) along its own axis; force off the
  // axis needs joint torque. The screen allows this half-angle around it.
  const LIMB_CONE = 30 * RAD;
  const capacity = (c, footCap) => (kindOf(c.limb) === 'arm' ? (Number.isFinite(c.cap) ? c.cap : 1) : footCap);
  // Can `contacts` put `force` (BW, on the climber) on a CoM at `com`? Each
  // limb's load stays inside LIMB_CONE of its axis and is shared in
  // proportion to its cap. Returns the largest load over cap plus a penalty
  // for any force the limbs cannot supply.
  function forceDemand(contacts, com, force, footCap) {
    const rays = [], owner = [], tan = Math.tan(LIMB_CONE);
    contacts.forEach((c, i) => {
      const axis = kindOf(c.limb) === 'arm' ? unit(sub(c.point, com)) : unit(sub(com, c.point));
      const e1 = unit(cross(axis, Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0])), e2 = cross(axis, e1);
      for (const [a, b] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) { rays.push(unit(add(add(axis, e1, tan * a), e2, tan * b))); owner.push(i); }
    });
    const caps = contacts.map((c) => capacity(c, footCap)), n = rays.length;
    const Gm = new Float64Array(n * n), h = new Float64Array(n);
    for (let a = 0; a < n; a++) {
      h[a] = dot(rays[a], force);
      for (let b = 0; b < n; b++) Gm[a * n + b] = dot(rays[a], rays[b]) * (1 + (owner[a] === owner[b] ? 0.02 / caps[owner[a]] ** 2 : 0)) + (a === b ? 1e-9 : 0);
    }
    const x = IK.nonnegativeLeastSquares(Gm, h, n);
    const forces = contacts.map(() => [0, 0, 0]);
    let total = [0, 0, 0];
    rays.forEach((ray, k) => { forces[owner[k]] = add(forces[owner[k]], ray, x[k]); total = add(total, ray, x[k]); });
    const share = Math.max(0, ...forces.map((f, i) => norm(f) / caps[i]));
    return share + 4 * Math.max(0, norm(sub(total, force)) - 0.05);
  }

  // Can `contacts` hold a CoM at `com` at rest? The same limb cones and caps
  // as a throw's drive; above 1 the stance cannot be held statically.
  const holdDemand = (contacts, com, overhangDeg) =>
    forceDemand(contacts, com, gravityVector(overhangDeg).map((x) => -x), FOOT_DRIVE_CAP);

  /* Planner screen.
     spec = { launch: { com, contacts: [{ limb, point, cap? }] }, kept: [{ limb, point, cap? }],
              target: { limb, point, cap }, overhangDeg }
     Points are [x, y, z]. Returns { ok, reason?, demand, ... }. */
  function screen(spec) {
    const g = gravityVector(spec.overhangDeg);
    const balls = [{ point: spec.target.point, ...reachLimits('arm') },
      ...spec.kept.map((c) => ({ point: c.point, ...reachLimits(kindOf(c.limb)) }))];
    // Catch CoM: the point nearest the launch CoM that every catching
    // contact reaches (alternating projections onto the reach shells and the
    // wall half-space, from the launch CoM).
    let catchCom = spec.launch.com.slice();
    const project = (c) => {
      for (const { point, min, max } of balls) {
        const offset = sub(c, point), d = norm(offset);
        if (d > max) c = add(point, offset, max / d);
        else if (d < min && d > 1e-9) c = add(point, offset, min / d);
      }
      if (c[2] < MIN_COM_DEPTH) c = [c[0], c[1], MIN_COM_DEPTH];
      return c;
    };
    for (let i = 0; i < 60; i++) catchCom = project(catchCom);
    const catchMiss = Math.max(0, ...balls.map(({ point, min, max }) => { const d = norm(sub(catchCom, point)); return Math.max(d - max, min - d); }));
    if (catchMiss > 0.5) return { ok: false, reason: 'catch out of reach', catchMiss };
    // Takeoff: as far toward the catch as the launch contacts allow.
    const launchBalls = spec.launch.contacts.map((c) => ({ point: c.point, max: reachLimits(kindOf(c.limb)).max }));
    const span = sub(catchCom, spec.launch.com), distance = norm(span);
    const inReach = (s) => launchBalls.every(({ point, max }) => norm(sub(add(spec.launch.com, span, s / Math.max(distance, 1e-9)), point)) <= max);
    let low = 0, high = distance;
    if (!inReach(0)) return { ok: false, reason: 'launch stance out of reach' };
    if (inReach(high)) low = high;
    else for (let i = 0; i < 30; i++) { const mid = (low + high) / 2; if (inReach(mid)) low = mid; else high = mid; }
    const driveDistance = Math.min(low, 18);
    const takeoffCom = add(spec.launch.com, span, driveDistance / Math.max(distance, 1e-9));
    const flight = sub(catchCom, takeoffCom);
    const driveCom = add(spec.launch.com, sub(takeoffCom, spec.launch.com), 0.5);
    const catchContacts = [spec.target, ...spec.kept];
    let best = null;
    for (let i = 0; i <= 28; i++) {
      // Flight time: from a short hop to a long, floating throw.
      const T = norm(flight) < 1 ? 0 : 0.05 + i * 0.02;
      const v1 = T ? sub(flight, g.map((x) => 0.5 * G * x * T * T)).map((x) => x / T) : [0, 0, 0];
      const v2 = add(v1, g, G * T);
      // Constant acceleration from rest over the drive distance; with no room
      // to drive, any takeoff speed is unattainable.
      const takeoffSpeed = norm(v1), arrivalSpeed = norm(v2);
      const driveAcceleration = takeoffSpeed < 1e-6 ? 0 : driveDistance > 0.5 ? takeoffSpeed ** 2 / (2 * driveDistance) / G : Infinity;
      const driveForce = norm(sub(unit(v1).map((x) => x * driveAcceleration), g));
      const catchAcceleration = arrivalSpeed ** 2 / (2 * CATCH_GIVE) / G;
      const catchForce = norm(sub(unit(v2).map((x) => -x * catchAcceleration), g));
      const driveRatio = driveAcceleration === Infinity ? Infinity
        : forceDemand(spec.launch.contacts, driveCom, sub(unit(v1).map((x) => x * driveAcceleration), g), FOOT_DRIVE_CAP);
      const catchRatio = forceDemand(catchContacts, catchCom, sub(unit(v2).map((x) => -x * catchAcceleration), g), FOOT_CATCH_CAP);
      const cost = driveRatio ** 2 + catchRatio ** 2;
      if (!best || cost < best.cost) best = { cost, T, takeoffSpeed, arrivalSpeed, driveForce, catchForce, driveRatio, catchRatio, takeoffVelocity: v1 };
      if (!T) break;
    }
    const demand = Math.max(best.driveRatio, best.catchRatio);
    return { ok: demand <= 1, reason: demand <= 1 ? null : 'beyond modelled drive or catch strength', demand,
      flightTime: best.T, takeoffSpeed: best.takeoffSpeed, arrivalSpeed: best.arrivalSpeed, driveDistance,
      driveForce: best.driveForce, catchForce: best.catchForce, driveRatio: best.driveRatio, catchRatio: best.catchRatio,
      takeoffVelocity: best.takeoffVelocity, launchCom: spec.launch.com, takeoffCom, catchCom, flightDistance: norm(flight) };
  }

  /* Centroidal trajectory optimisation.
     spec = {
       overhangDeg, start: [x,y,z] (CoM at rest), end: [x,y,z] (CoM at rest),
       catchGuess: [x,y,z] (reference CoM at the catch, for linearisation),
       phases: { drive: contacts, flight: contacts, catch: contacts },
         contact = { limb, origin, rays, rayExtra?, weight, cap } (IK.contactModel),
           plus `root` (the shoulder, [x,y,z]) for a hand and an optional
           `reachMax` when a solved pose shows the limb reaching farther than
           the body-dimension limit
       movingLimb, durations?: { drive, flight, catch }
     } */
  // A catch with the feet cut loose rides out a swing (a pendulum period is
  // about two seconds), so the catch phase may run long.
  const INTERVALS = { drive: 4, flight: 3, catch: 6 };
  const PHASES = ['drive', 'flight', 'catch'];
  const WORKING_SET = 4; // inches
  const BOUNDS = { drive: [0.15, 0.7], flight: [0.03, 0.6], catch: [0.12, 1.6] };
  // Least-squares weights (per inch², per (in/s)², per BW², per rad², …).
  // Contact force is costed per interval, not per second: integrated over
  // time it would make every phase cheapest when shortest (a near-instant
  // catch), whereas a climber is limited by how hard, not how long, they
  // pull. `sparse` is a linear cost on ray coefficients: it prefers the
  // fewest rays for a given contact force, which keeps the active set (and
  // solve) small.
  const WEIGHT = { end: 25, endVelocity: 0.25, reach: 40, effort: 3, smooth: 0.5, torque: 2, shoulder: 3, cap: 50, sparse: 0.5 };

  function layout(spec, durations) {
    const intervals = [];
    let t = 0;
    for (const phase of PHASES) {
      const n = INTERVALS[phase], h = durations[phase] / n;
      for (let i = 0; i < n; i++) { intervals.push({ phase, t0: t, h, contacts: spec.phases[phase] }); t += h; }
    }
    // Variables: every ray of every contact in every interval, then slacks.
    let count = 0;
    for (const interval of intervals) {
      interval.vars = interval.contacts.map((contact) => contact.rays.map(() => count++));
    }
    return { intervals, rayCount: count, total: t };
  }

  // Minimise Σ weight·(value·x − rhs)² + 2·linear·x over x ≥ 0, for rows
  // { index: [...], value: [...], rhs, weight }.
  function solveRows(rows, n, linear, warm) {
    const Gm = new Float64Array(n * n), h = new Float64Array(n);
    for (const row of rows) {
      const { index, value, rhs, weight } = row;
      for (let a = 0; a < index.length; a++) {
        const ia = index[a], va = weight * value[a];
        h[ia] += va * rhs;
        for (let b = 0; b < index.length; b++) Gm[ia * n + index[b]] += va * value[b];
      }
    }
    for (let i = 0; i < n; i++) { Gm[i * n + i] += 1e-9; h[i] -= linear[i]; }
    return IK.nonnegativeLeastSquares(Gm, h, n, warm && warm.length === n ? warm : null);
  }

  // One convex subproblem for fixed durations and a reference CoM path.
  function subproblem(spec, plan, reference, loads, warm) {
    const g = gravityVector(spec.overhangDeg);
    const { intervals, rayCount } = plan;
    const N = intervals.length;
    const knotTime = [...intervals.map((iv) => iv.t0), plan.total];
    // c_k = start + Σ_{i<k} β_{k,i} a_i,  v_k = Σ_{i<k} G h_i a_i,
    // with a_i = g + Σ (ray · coefficient) for interval i.
    const beta = (k, i) => G * intervals[i].h * (knotTime[k] - intervals[i].t0 - intervals[i].h / 2);
    const constantPosition = (k) => {
      let c = spec.start.slice();
      for (let i = 0; i < k; i++) c = add(c, g, beta(k, i));
      return c;
    };
    // Sparse coefficients of direction·c_k (or of direction·v_N).
    const along = (k, direction, velocity = false) => {
      const index = [], value = [];
      for (let i = 0; i < k; i++) {
        const scale = velocity ? G * intervals[i].h : beta(k, i);
        intervals[i].contacts.forEach((contact, c) => contact.rays.forEach((ray, r) => {
          index.push(intervals[i].vars[c][r]); value.push(scale * dot(direction, ray));
        }));
      }
      return { index, value };
    };
    const rows = [];
    let slack = rayCount;
    const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    // Come to rest at the settled CoM.
    const endConstant = constantPosition(N);
    for (const [d, axis] of axes.entries()) rows.push({ ...along(N, axis), rhs: spec.end[d] - endConstant[d], weight: WEIGHT.end, kind: 'end' });
    const endVelocityConstant = intervals.reduce((v, iv) => add(v, g, G * iv.h), [0, 0, 0]);
    for (const [d, axis] of axes.entries()) rows.push({ ...along(N, axis, true), rhs: -endVelocityConstant[d], weight: WEIGHT.endVelocity, kind: 'velocity' });
    // Reach shells and the wall at every knot after the start, for each
    // contact loaded on either side of it (hinges via nonnegative slacks).
    // Only bounds the reference path comes within WORKING_SET of are
    // included: a satisfied hinge keeps its slack in the active set, which
    // would make every solve larger. Later iterations pick up the rest.
    for (let k = 1; k <= N; k++) {
      const constant = constantPosition(k);
      const near = new Map();
      for (const iv of [intervals[k - 1], intervals[k]].filter(Boolean)) for (const contact of iv.contacts) near.set(contact.limb, contact);
      for (const contact of near.values()) {
        const limits = contactReach(contact);
        const n = unit(sub(reference[k], contact.origin)), distance = norm(sub(reference[k], contact.origin));
        const base = along(k, n), offset = dot(n, sub(constant, contact.origin));
        for (const [bound, sign] of [[limits.max, 1], [limits.min, -1]]) {
          if (sign * (distance - bound) < -WORKING_SET) continue;
          rows.push({ index: [...base.index, slack++], value: [...base.value, sign], rhs: bound - offset, weight: WEIGHT.reach, kind: 'reach' });
        }
      }
      if (reference[k][2] > MIN_COM_DEPTH + WORKING_SET) continue;
      const wall = along(k, [0, 0, 1]);
      rows.push({ index: [...wall.index, slack++], value: [...wall.value, -1], rhs: MIN_COM_DEPTH - constant[2], weight: WEIGHT.reach, kind: 'wall' });
    }
    // Grip and leg effort, per-direction extra cost (gaston) and smoothness.
    intervals.forEach((iv, i) => iv.contacts.forEach((contact, c) => {
      const scale = WEIGHT.effort * contact.weight / INTERVALS[iv.phase];
      for (const axis of axes) rows.push({ index: iv.vars[c], value: contact.rays.map((ray) => dot(ray, axis)), rhs: 0, weight: scale, kind: 'effort' });
      contact.rayExtra?.forEach((extra, r) => { if (extra > 0) rows.push({ index: [iv.vars[c][r]], value: [1], rhs: 0, weight: WEIGHT.effort * extra / INTERVALS[iv.phase], kind: 'effort' }); });
      // A hand's force across the arm turns the shoulder: (torque/capacity)².
      // Along the arm the skeleton carries it.
      if (contact.root) {
        const arm = sub(contact.root, contact.origin), u = unit(arm);
        const share = (norm(arm) / IK.JOINT_CAPACITY.shoulder) ** 2;
        for (const axis of axes) rows.push({ index: iv.vars[c], value: contact.rays.map((ray) => dot(ray, axis) - dot(ray, u) * dot(u, axis)),
          rhs: 0, weight: WEIGHT.shoulder * share / INTERVALS[iv.phase], kind: 'shoulder' });
      }
      const next = intervals[i + 1], nc = next?.contacts.findIndex((other) => other.limb === contact.limb) ?? -1;
      if (nc >= 0) for (const axis of axes) {
        rows.push({ index: [...iv.vars[c], ...next.vars[nc]], value: [...contact.rays.map((ray) => -dot(ray, axis)), ...next.contacts[nc].rays.map((ray) => dot(ray, axis))],
          rhs: 0, weight: WEIGHT.smooth, kind: 'smooth' });
      }
    }));
    // Angular momentum about the CoM stays constant (zero contact torque
    // about the reference CoM in every interval), as the full-body check
    // (IK.contactEffort, no body rotation) assumes.
    intervals.forEach((iv, i) => {
      const mid = add(reference[i], sub(reference[i + 1], reference[i]), 0.5);
      const torqueRows = axes.map(() => ({ index: [], value: [], rhs: 0, weight: WEIGHT.torque, kind: 'torque' }));
      iv.contacts.forEach((contact, c) => contact.rays.forEach((ray, r) => {
        const torque = cross(sub(contact.origin, mid), ray);
        for (let d = 0; d < 3; d++) { torqueRows[d].index.push(iv.vars[c][r]); torqueRows[d].value.push(torque[d]); }
      }));
      rows.push(...torqueRows);
    });
    // Contact strength: Σ coefficients ≤ cap (rays are unit vectors, so this
    // bounds |f| slightly conservatively), for the contacts the previous
    // solution loaded near their cap.
    intervals.forEach((iv, i) => iv.contacts.forEach((contact, c) => {
      const f = loads?.[i]?.forces[contact.limb];
      if (!f || norm(f) < 0.7 * capOf(contact)) return;
      rows.push({ index: [...iv.vars[c], slack++], value: [...contact.rays.map(() => 1), 1], rhs: capOf(contact), weight: WEIGHT.cap, kind: 'cap' });
    }));
    const n = slack;
    const linear = new Float64Array(n);
    intervals.forEach((iv) => iv.contacts.forEach((contact, c) => {
      for (const index of iv.vars[c]) linear[index] = WEIGHT.sparse * contact.weight / INTERVALS[iv.phase];
    }));
    // Warm-start the ray coefficients; slacks differ between solves.
    const start = warm ? Float64Array.from({ length: n }, (_, i) => (i < rayCount ? warm[i] : 0)) : null;
    const x = solveRows(rows, n, linear, start);
    let objective = 0;
    for (let i = 0; i < n; i++) objective += 2 * linear[i] * x[i];
    const byKind = {};
    for (const row of rows) {
      let r = -row.rhs;
      for (let a = 0; a < row.index.length; a++) r += row.value[a] * x[row.index[a]];
      objective += row.weight * r * r;
      byKind[row.kind] = (byKind[row.kind] || 0) + row.weight * r * r;
    }
    return { x, objective, byKind, n, trajectory: integrate(spec, plan, x) };
  }

  // CoM knots and per-interval accelerations and forces for a solution.
  function integrate(spec, plan, x) {
    const g = gravityVector(spec.overhangDeg);
    let com = spec.start.slice(), velocity = [0, 0, 0];
    const knots = [{ t: 0, com, velocity }];
    const intervals = plan.intervals.map((iv) => {
      const forces = {};
      let acceleration = g.slice();
      iv.contacts.forEach((contact, c) => {
        let f = [0, 0, 0];
        contact.rays.forEach((ray, r) => { f = add(f, ray, x[iv.vars[c][r]]); });
        forces[contact.limb] = f;
        acceleration = add(acceleration, f);
      });
      com = add(add(com, velocity, iv.h), acceleration, 0.5 * G * iv.h * iv.h);
      velocity = add(velocity, acceleration, G * iv.h);
      knots.push({ t: iv.t0 + iv.h, com, velocity });
      return { phase: iv.phase, t0: iv.t0, h: iv.h, acceleration, forces };
    });
    return { knots, intervals };
  }

  // Solve for fixed durations: a few convex subproblems, each linearised
  // about the previous path and its contact loads.
  function solveFixed(spec, durations, iterations, previous = null) {
    const plan = layout(spec, durations);
    const N = plan.intervals.length;
    let reference;
    if (previous) reference = resample(previous.trajectory.knots, plan);
    else {
      // Start → catch guess over drive + flight, then → end.
      const catchTime = durations.drive + durations.flight;
      reference = [0, ...plan.intervals.map((iv) => iv.t0 + iv.h)].map((t) => (t <= catchTime
        ? add(spec.start, sub(spec.catchGuess, spec.start), t / catchTime)
        : add(spec.catchGuess, sub(spec.end, spec.catchGuess), (t - catchTime) / Math.max(1e-9, plan.total - catchTime))));
    }
    let result = null, loads = previous?.trajectory.intervals ?? null;
    for (let iteration = 0; iteration < iterations; iteration++) {
      result = subproblem(spec, plan, reference, loads, result?.x ?? previous?.x);
      reference = result.trajectory.knots.map((k) => k.com);
      loads = result.trajectory.intervals;
    }
    return { ...result, durations, plan };
  }
  const capOf = (contact) => (Number.isFinite(contact.cap) ? contact.cap : kindOf(contact.limb) === 'leg' ? FOOT_DRIVE_CAP : 1);
  function resample(knots, plan) {
    const times = [0, ...plan.intervals.map((iv) => iv.t0 + iv.h)], total = knots.at(-1).t;
    return times.map((t) => {
      const s = (t / plan.total) * total;
      let i = 0;
      while (i < knots.length - 2 && knots[i + 1].t < s) i++;
      const a = knots[i], b = knots[i + 1], f = Math.min(1, Math.max(0, (s - a.t) / Math.max(1e-9, b.t - a.t)));
      return add(a.com, sub(b.com, a.com), f);
    });
  }
  // At most MAX_RAYS of a contact's rays: the most spread-out ones, picked
  // greedily from the ray farthest from the cone's mean direction. Their
  // cone lies inside the original (slightly conservative); fewer columns
  // keep each solve small.
  const MAX_RAYS = 6;
  function pruneRays(contact) {
    if (contact.rays.length <= MAX_RAYS) return contact;
    const mean = unit(contact.rays.reduce((m, r) => add(m, r), [0, 0, 0]));
    const chosen = [contact.rays.reduce((best, r, i) => (dot(r, mean) < dot(contact.rays[best], mean) ? i : best), 0)];
    while (chosen.length < MAX_RAYS) {
      let pick = -1, farthest = Infinity;
      contact.rays.forEach((r, i) => {
        if (chosen.includes(i)) return;
        const nearest = Math.max(...chosen.map((j) => dot(r, contact.rays[j])));
        if (nearest < farthest) { farthest = nearest; pick = i; }
      });
      chosen.push(pick);
    }
    return { ...contact, rays: chosen.map((i) => contact.rays[i]), rayExtra: contact.rayExtra && chosen.map((i) => contact.rayExtra[i]) };
  }
  // How far a solution is from physically valid: the largest reach or wall
  // violation (inches), contacts over their caps, and the end state.
  function measure(spec, result) {
    const { knots, intervals } = result.trajectory;
    let reachViolation = 0, over = 0, maxShare = 0;
    knots.forEach((knot, k) => {
      if (!k) return;
      for (const iv of [result.plan.intervals[k - 1], result.plan.intervals[k]].filter(Boolean)) for (const contact of iv.contacts) {
        const limits = contactReach(contact), d = norm(sub(knot.com, contact.origin));
        reachViolation = Math.max(reachViolation, d - limits.max, limits.min - d);
      }
      reachViolation = Math.max(reachViolation, MIN_COM_DEPTH - knot.com[2]);
    });
    result.plan.intervals.forEach((iv, i) => iv.contacts.forEach((contact) => {
      const share = norm(intervals[i].forces[contact.limb]) / capOf(contact);
      maxShare = Math.max(maxShare, share);
      over += Math.max(0, share - 1) ** 2 / INTERVALS[iv.phase];
    }));
    const end = knots.at(-1);
    return { reachViolation, over, maxShare, endError: norm(sub(end.com, spec.end)), endSpeed: norm(end.velocity) };
  }
  // Outer objective: violations dominate, then the least-squares value.
  function score(spec, result) {
    const m = measure(spec, result);
    const violation = Math.max(0, m.reachViolation - 0.5) ** 2 + 10 * m.over + Math.max(0, m.endError - 1) ** 2 + Math.max(0, m.endSpeed - 10) ** 2 / 25;
    return result.objective + 200 * violation;
  }
  // Duration search starts: a quick deadpoint, a long swing, a floated throw.
  const STARTS = [{ drive: 0.45, flight: null, catch: 0.6 }, { drive: 0.65, flight: 0.06, catch: 1.1 }, { drive: 0.35, flight: 0.25, catch: 0.45 }];

  /* A generator: yields the number of subproblems solved so far, returns
     the optimised move (see report()). Pattern search over the logarithms
     of the phase durations from each start; `spec.durations.flight` (the
     screen's flight time) fills the first start. */
  function* optimizeMoveSteps(spec, options = {}) {
    spec = { ...spec, phases: Object.fromEntries(PHASES.map((phase) => [phase, spec.phases[phase].map(pruneRays)])) };
    const clampPhase = (phase, value) => Math.min(BOUNDS[phase][1], Math.max(BOUNDS[phase][0], value));
    const durationsOf = (values) => Object.fromEntries(PHASES.map((phase, i) => [phase, clampPhase(phase, Math.exp(values[i]))]));
    const budget = options.budget ?? 16;
    let solved = 0, best = null;
    for (const start of STARTS) {
      let u = PHASES.map((phase) => Math.log(clampPhase(phase, start[phase] ?? spec.durations?.[phase] ?? 0.15)));
      let local = solveFixed(spec, durationsOf(u), 2);
      local.score = score(spec, local);
      solved += 2;
      yield solved;
      let step = 0.4, evaluations = 0;
      while (step > 0.08 && evaluations < budget) {
        let improved = false;
        for (let i = 0; i < PHASES.length && evaluations < budget; i++) for (const direction of [1, -1]) {
          const trial = u.slice();
          trial[i] += direction * step;
          const durations = durationsOf(trial);
          if (Math.abs(durations[PHASES[i]] - local.durations[PHASES[i]]) < 1e-6) continue;
          const result = solveFixed(spec, durations, 2, local);
          result.score = score(spec, result);
          solved += 2; evaluations++;
          yield solved;
          if (result.score < local.score - 1e-9) { local = result; u = trial; improved = true; break; }
        }
        if (!improved) step /= 2;
      }
      if (!best || local.score < best.score) best = local;
    }
    const final = solveFixed(spec, best.durations, 4, best);
    final.score = score(spec, final);
    yield solved + 4;
    return report(spec, final.score <= best.score ? final : best);
  }
  function optimizeMove(spec, options = {}) {
    const iterator = optimizeMoveSteps(spec, options);
    let step;
    while (!(step = iterator.next()).done) { /* run */ }
    return step.value;
  }

  // A valid move ends within this of the settled CoM (inches) and speed
  // (in/s), stays within this of limb reach (inches) and loads no contact
  // beyond this share of its cap.
  const VALID = { endError: 2, endSpeed: 20, reach: 1.5, capacityShare: 1.1 };
  // Readable result with the checks a coach would ask about.
  function report(spec, result) {
    const { knots, intervals } = result.trajectory;
    const phaseEnd = (phase) => {
      let k = 0;
      intervals.forEach((iv, i) => { if (iv.phase === phase) k = i + 1; });
      return knots[k];
    };
    const takeoff = phaseEnd('drive'), arrival = phaseEnd('flight');
    const peaks = {};
    for (const phase of PHASES) {
      peaks[phase] = {};
      result.plan.intervals.forEach((iv, i) => {
        if (iv.phase !== phase) return;
        for (const contact of iv.contacts) {
          const magnitude = norm(intervals[i].forces[contact.limb]), share = magnitude / capOf(contact);
          const previous = peaks[phase][contact.limb];
          if (!previous || magnitude > previous.force) peaks[phase][contact.limb] = { force: magnitude, capacityShare: share };
        }
      });
    }
    const { reachViolation, endError, endSpeed, maxShare } = measure(spec, result);
    const catchPeak = peaks.catch[spec.movingLimb];
    const airborne = !spec.phases.flight.length;
    const reasons = [];
    if (endError > VALID.endError || endSpeed > VALID.endSpeed) reasons.push('cannot bring the body to rest on the new holds');
    if (reachViolation > VALID.reach) reasons.push('path leaves limb reach');
    if (maxShare > VALID.capacityShare) reasons.push('a contact exceeds its modelled strength');
    const ok = !reasons.length;
    return {
      ok, reasons, airborne, durations: result.durations, score: result.score, objectiveTerms: result.byKind,
      takeoff: { t: takeoff.t, com: takeoff.com, velocity: takeoff.velocity, speed: norm(takeoff.velocity) },
      arrival: { t: arrival.t, com: arrival.com, velocity: arrival.velocity, speed: norm(arrival.velocity) },
      // Depth change from the start of the move to takeoff: negative when
      // the climber pulls in toward the wall before leaving.
      pullIn: takeoff.com[2] - spec.start[2],
      peaks, catchLoad: catchPeak ?? null, maxCapacityShare: maxShare, reachViolation, endError, endSpeed,
      knots, intervals, movingLimb: spec.movingLimb, overhangDeg: spec.overhangDeg ?? 40,
    };
  }

  /* CoM state and contact forces at time t (seconds) of a report. */
  function sample(move, t) {
    const { intervals, knots } = move;
    const time = Math.max(0, Math.min(knots.at(-1).t, t));
    let i = intervals.findIndex((iv) => time < iv.t0 + iv.h);
    if (i < 0) i = intervals.length - 1;
    const iv = intervals[i], knot = knots[i], tau = time - iv.t0;
    return {
      t: time, phase: iv.phase,
      com: add(add(knot.com, knot.velocity, tau), iv.acceleration, 0.5 * G * tau * tau),
      velocity: add(knot.velocity, iv.acceleration, G * tau),
      acceleration: iv.acceleration.slice(), forces: iv.forces,
    };
  }
  return { G, MIN_COM_DEPTH, COM_ABOVE_PELVIS, gravityVector, reachLimits, holdDemand, screen, optimizeMove, optimizeMoveSteps, sample, PHASES };
});

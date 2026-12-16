(() => {
  const svg = document.getElementById('board-svg');
  const $ = (id) => document.getElementById(id);
  const roleName = { 5: 'start', 6: 'hand', 7: 'finish', 8: 'foot' };
  const boardAssets = window.CLIMBGEN_ASSETS || {
    wood: './assets/tb2-12x12-mirror-wood.png',
    plastic: './assets/tb2-12x12-mirror-plastic.png',
  };
  const board = { left: -68, right: 68, bottom: 0, top: 144, x: 20, y: 13.26, width: 560, height: 593.48 };
  const wallPreview = $('home-wall-preview');
  wallPreview.style.setProperty('--wall-wood', `url("${boardAssets.wood}")`);
  wallPreview.style.setProperty('--wall-plastic', `url("${boardAssets.plastic}")`);
  const holdMap = new Map();
  const holdGeometry = window.CLIMBGEN_HOLD_GEOMETRY;
  let spatialView;
  let catchEnd = null;
  let lastLoadReportAt=-Infinity;
  const loadRows=new Map();
  let analysisView, activeView = 'home';
  let tb2Step = 'settings';
  let generationSequence = crypto.getRandomValues(new Uint32Array(1))[0];
  let holdProfileRevision = 0;
  let afterGeneration = null; // deferred hold-data update while a route is being generated
  let dataset, routeGenerator, generatedCount = 0, betaFrame = 0, betaPaused = false, betaPlaybackIndex = 0, betaResult = null, betaAlternatives = [], activeBetaIndex = 0, currentPose = null, generating = false, currentProblem = null;

  function point(x, y) {
    return {
      x: board.x + (x - board.left) / (board.right - board.left) * board.width,
      y: board.y + board.height - (y - board.bottom) / (board.top - board.bottom) * board.height,
    };
  }
  function svgEl(name, attrs = {}) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return el;
  }
  const boardLayer = svgEl('g');
  const activeRing = svgEl('circle', { r: 16, class: 'active-ring', 'pointer-events': 'none' });
  const avatar = svgEl('g', { class: 'climber', 'pointer-events': 'none' });
  const overlay = svgEl('g', { 'pointer-events': 'none' });
  const scaleX = board.width / (board.right - board.left), scaleY = board.height / (board.top - board.bottom);
  const origin = point(0, 0);
  // The figure uses the same board coordinates as the solver and contact targets.
  avatar.setAttribute('transform', `translate(${origin.x} ${origin.y}) scale(${scaleX} ${-scaleY})`);
  svg.append(
    svgEl('rect', { x: 8, y: 6, width: 584, height: 606, rx: 3, class: 'board-face' }),
    svgEl('path', { d: 'M 8 208 H 592 M 8 412 H 592 M 203 6 V 612 M 397 6 V 612', class: 'board-seams' }),
    svgEl('image', { x: board.x, y: board.y, width: board.width, height: board.height, href: boardAssets.plastic, preserveAspectRatio: 'none' }),
    svgEl('image', { x: board.x, y: board.y, width: board.width, height: board.height, href: boardAssets.wood, preserveAspectRatio: 'none' }),
    boardLayer, activeRing, avatar, overlay,
  );
  let ringRoute, ringRevision, ringVectors;
  function updateRouteRings(route, showVectors) {
    if (ringRoute === route && ringRevision === holdProfileRevision && ringVectors === showVectors) return;
    ringRoute = route; ringRevision = holdProfileRevision; ringVectors = showVectors;
    boardLayer.replaceChildren();
    if (route) {
      route.holds.forEach((hold) => {
        const position = holdMap.get(String(hold.id));
        const p = point(position.x, position.y);
        const role = roleName[hold.role];
        const ring = svgEl('circle', { cx: p.x, cy: p.y, r: 11, class: `route-ring ${role}` });
        const title = svgEl('title');
        title.textContent = `${role} · ${position.label} · placement ${hold.id}`;
        ring.append(title);
        boardLayer.append(ring);
        const profile = position.profile;
        if (showVectors && profile && !profile.unknown) {
          const end = point(position.x + profile.pull.x * 5, position.y + profile.pull.y * 5);
          const dx = end.x - p.x, dy = end.y - p.y, angle = Math.atan2(dy, dx);
          const arrow = svgEl('path', { d: `M ${p.x} ${p.y} L ${end.x} ${end.y} M ${end.x - 4 * Math.cos(angle - 0.6)} ${end.y - 4 * Math.sin(angle - 0.6)} L ${end.x} ${end.y} L ${end.x - 4 * Math.cos(angle + 0.6)} ${end.y - 4 * Math.sin(angle + 0.6)}`, fill: 'none', stroke: profile.verified ? '#a9e84a' : '#ffba68', 'stroke-width': 1.7, 'pointer-events': 'none' });
          boardLayer.append(arrow);
        }
        ring.addEventListener('click', () => { $('hold-profile-select').value = String(hold.id); $('hold-profile-select').dispatchEvent(new Event('change')); });
      });
    }
  }
  const physicsBalanced=(e)=>Boolean(e && e.forceResidual<=.03 && e.torqueResidual<=.5);
  function drawLoadPanel(figure,balance,forceVisible) {
    const panel=$('board-3d-force-panel');
    panel.hidden=!forceVisible;
    if(!forceVisible){lastLoadReportAt=-Infinity;return;}
    const legend=$('board-3d-force-legend');
    legend.hidden=!balance;
    const now=performance.now();
    if(!betaPaused && now-lastLoadReportAt<120)return;
    lastLoadReportAt=now;
    // Physics poses report the solver's single static estimate per contact.
    const estimate=!balance?null:figure?.physics
      ?(physicsBalanced(balance)?{rows:balance.contacts.map(c=>({limb:c.limb,percent:100*c.magnitude,min:100*c.magnitude,max:100*c.magnitude})),scenarios:1}:null)
      :ClimbGenIK.forceRanges(figure,balance);
    const status=$('hold-load-status');
    status.textContent=estimate ? (figure.motion?.airborne?'Static estimate during limb movement':'Estimated static load') :
      figure?.motion?.unsupported ? 'All limbs airborne. No hold loads.' :
      figure?.motion?.swinging ? 'Dynamic swing. Static load estimates are unavailable here.' :
      figure?.motion?.rapid ? 'Rapid body movement. Static load estimates are unavailable here.' :
        figure?'No reliable load estimate for this frame.':'Reveal beta to see load estimates.';
    const rows=$('hold-load-rows');
    const activeRows=estimate?.rows??[];
    for(const [limb,entry] of loadRows) entry.row.hidden=!activeRows.some(load=>load.limb===limb);
    if(!estimate)return;
    const labels={leftHand:'Left hand',rightHand:'Right hand',leftFoot:'Left foot',rightFoot:'Right foot'};
    for(const {limb,percent,min,max} of activeRows) {
      if(!loadRows.has(limb)) {
        const row=document.createElement('div');
        const term=document.createElement('dt');
        const label=document.createElement('button');
        label.type='button';
        label.title='Focus the 3D camera on this contact';
        label.addEventListener('click',()=>{
          if(!currentPose?.points[limb])return;
          if(!betaPaused)$('playback-toggle').click();
          spatialView.focusContact(currentPose,limb);
          updateContactView();
        });
        const value=document.createElement('dd');
        term.append(label);row.append(term,value);rows.append(row);
        loadRows.set(limb,{row,label,value});
      }
      const {row,label,value}=loadRows.get(limb);
      row.hidden=false;
      const id=figure.contactIds?.[limb];
      label.textContent=labels[limb]+(id==null?'':' · #'+id);
      const low=Math.floor(min),high=Math.ceil(max);
      value.textContent=estimate.scenarios<2 || low===high ? '≈'+Math.round(percent)+'%' : low+'–'+high+'%';
    }
  }
  function drawBoard(route = null, activeStep = -1, figure = null) {
    $('focus-climber').disabled = !figure;
    $('focus-hand').disabled = !figure;
    $('watch-catch').disabled = !figure || !betaTimeline?.segments.some(segment => segment.isHand)
      || $('board-3d-toggle').disabled || Boolean(poseSolve);
    $('focus-foot').disabled = !figure;
    const step = route?.betaSteps?.[activeStep];
    if (!$('board-3d-canvas').hidden) {
      const show=$('board-3d-forces').checked;
      const forces=figure?.depth && show && !figure.motion?.rapid && !figure.motion?.swinging
        ? (figure.physics ? ClimbGenIK.contactEffort(figure) : ClimbGenIK.supportForces(figure)) : null;
      const usable=forces && (figure.physics ? physicsBalanced(forces) : ClimbGenIK.usableBalance(forces));
      const display=forces ? {...forces,beta:true,onHold:true,contacts:usable?forces.contacts:[]} : null;
      spatialView.update(route, step?.id, figure, display);
      updateContactView();
      drawLoadPanel(figure,forces,show);
      return;
    }
    updateRouteRings(route, Boolean($('hold-vectors')?.checked));
    // A flag has no hold: mark where the foot is instead.
    const target = step?.id != null ? holdMap.get(String(step.id)) : step && figure?.points?.[step.limb];
    activeRing.style.display = target ? '' : 'none';
    if (target) {
      const p = point(target.x, target.y);
      activeRing.setAttribute('cx', p.x);
      activeRing.setAttribute('cy', p.y);
    }
    avatar.style.display = figure ? '' : 'none';
    if (figure) drawClimber(figure);
    overlay.replaceChildren();
    if (figure && !$('planner-debug').hidden && $('planner-debug').open) drawPlannerOverlay(figure);
  }
  let prefer3D = true;
  function setBoardView(spatial) {
    const canvas = $('board-3d-canvas'), toggle = $('board-3d-toggle'), error = $('board-3d-error');
    if (spatial && !spatialView) {
      try {
        spatialView = ClimbGenBoard3D.create(canvas, holdMap, holdGeometry);
      } catch (problem) {
        console.warn('Using the 2D board', problem);
        error.textContent = '3D is unavailable in this browser. You can view the problem on the 2D board.';
        error.hidden = false;
        drawBoard(currentProblem, -1, currentPose);
        return;
      }
    }
    if (!spatial) leaveContact();
    error.hidden = true;
    canvas.hidden = !spatial;
    svg.toggleAttribute('hidden', spatial);
    canvas.parentElement.classList.toggle('is-3d', spatial);
    $('board-3d-tools').hidden = !spatial;
    toggle.setAttribute('aria-pressed', String(spatial));
    toggle.textContent = spatial ? 'View in 2D' : 'View in 3D';
    const activeStep = currentPose && betaClock.elapsed < betaTimeline?.duration ? betaPlaybackIndex : -1;
    drawBoard(currentProblem, activeStep, currentPose);
  }
  function updateContactView() {
    $('focus-climber').setAttribute('aria-pressed', String(Boolean(spatialView?.following)));
    const limb = spatialView?.focusedLimb;
    $('contact-view').hidden = !limb;
    $('focus-hand').setAttribute('aria-pressed', String(Boolean(limb?.endsWith('Hand'))));
    $('focus-foot').setAttribute('aria-pressed', String(Boolean(limb?.endsWith('Foot'))));
    if (!limb) return;
    const side = limb.startsWith('left') ? 'Left' : 'Right';
    const part = limb.endsWith('Hand') ? 'hand' : 'foot';
    const id = currentPose?.contactIds?.[limb];
    const label = [side + ' ' + part, id == null ? 'Free' : '#' + id, catchEnd == null ? '' : '¼×'].filter(Boolean).join(' · ');
    if ($('contact-label').textContent !== label) $('contact-label').textContent = label;
  }
  function leaveContact() {
    if (catchEnd != null && !betaPaused) $('playback-toggle').click();
    catchEnd = null;
    if (spatialView?.focusedLimb) spatialView.preset('reset');
    updateContactView();
  }
  $('leave-contact').addEventListener('click', () => {
    leaveContact();
    $('board-3d-canvas').focus({preventScroll:true});
  });
  $('board-3d-canvas').addEventListener('keydown', event => {
    if (event.key === 'Home' || event.key === 'Escape') leaveContact();
  });
  $('board-3d-canvas').addEventListener('pointerup', updateContactView);
  $('board-3d-canvas').addEventListener('keydown', () => queueMicrotask(updateContactView));
  $('board-3d-toggle').addEventListener('click', () => {
    prefer3D = $('board-3d-canvas').hidden;
    setBoardView(prefer3D);
  });
  $('board-3d-forces').addEventListener('change', () => {
    lastLoadReportAt=-Infinity;
    const activeStep = currentPose && betaClock.elapsed < betaTimeline?.duration ? betaPlaybackIndex : -1;
    drawBoard(currentProblem, activeStep, currentPose);
  });
  $('board-3d-tools').addEventListener('click', event => {
    const action = event.target.closest('[data-camera]')?.dataset.camera;
    if (action === 'reset' || action === 'climber') leaveContact();
    if (action === 'climber' && currentPose) {
      if (spatialView.following) spatialView.preset('reset');
      else spatialView.follow(currentPose);
    }
    else if((action==='hand' || action==='foot') && currentPose) {
      if(!betaPaused)$('playback-toggle').click();
      const {movingLimb,airborne}=currentPose.motion || {};
      const part=action==='hand'?'Hand':'Foot';
      const preferred=movingLimb?.endsWith(part) ? movingLimb : 'right'+part;
      const other=preferred.startsWith('left') ? 'right'+part : 'left'+part;
      const inFlight=airborne && preferred===movingLimb;
      const otherPlanted=currentPose.contactIds?.[preferred]==null && currentPose.contactIds?.[other]!=null;
      const previous = spatialView.focusedLimb;
      const limb = previous === preferred ? other : previous === other ? preferred
        : inFlight || otherPlanted ? other : preferred;
      spatialView.focusContact(currentPose,limb);
    }
    else if (action === 'closer' || action === 'farther') spatialView.zoom(action === 'closer' ? 0.86 : 1.16);
    else if (action) spatialView.preset(action);
    updateContactView();
  });
  $('board-3d-canvas').addEventListener('webglcontextlost', () => {
    $('board-3d-toggle').disabled = true;
    setBoardView(false);
    $('board-3d-error').textContent = 'The 3D view closed. Reload the page to reopen it.';
    $('board-3d-error').hidden = false;
  });
  function drawPlannerOverlay(frame) {
    const diagnostics = frame.diagnostics;
    if (diagnostics?.supportHull?.length > 1) {
      const points = diagnostics.supportHull.map((p) => { const q = point(p.x, p.y); return `${q.x},${q.y}`; }).join(' ');
      overlay.append(svgEl('polygon', { points, class: 'debug-support' }));
    }
    if (diagnostics?.centerOfMass) {
      const p = point(diagnostics.centerOfMass.x, diagnostics.centerOfMass.y);
      overlay.append(svgEl('circle', { cx: p.x, cy: p.y, r: 5, class: 'debug-com' }));
    }
    for (const limb of ['leftHand', 'rightHand', 'leftFoot', 'rightFoot']) {
      const anchor = frame.points[limb];
      if (!anchor) continue;
      const p = point(anchor.x, anchor.y);
      overlay.append(svgEl('circle', { cx: p.x, cy: p.y, r: 4, class: 'debug-contact' }));
    }
  }
  const bodyPaths = new Map();
  const xy = p => `${p.x.toFixed(3)} ${p.y.toFixed(3)}`;
  const blend = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  // Outline a limb along its solved centreline, with its widest point near the muscle belly.
  function limbShape(a, b, startRadius, belly, endRadius) {
    const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy) || 1;
    const side = (t, r) => xy({ x: a.x + dx * t - dy / length * r, y: a.y + dy * t + dx / length * r });
    return `M ${side(0, startRadius)} Q ${side(0.36, belly)} ${side(1, endRadius)} A ${endRadius} ${endRadius} 0 0 0 ${side(1, -endRadius)} Q ${side(0.36, -belly)} ${side(0, -startRadius)} A ${startRadius} ${startRadius} 0 0 0 ${side(0, startRadius)} Z`;
  }
  function drawClimber(frame) {
    // Reuse the paths during playback so the board photos, interaction targets,
    // and figure stay mounted even when the browser drops a frame.
    const paint = (id, material, d) => {
      let path = bodyPaths.get(id);
      if (!path) {
        path = svgEl('path', { class: `kit-${material}` });
        avatar.append(path);
        bodyPaths.set(id, path);
      }
      path.setAttribute('d', d);
    };
    const p = frame.points;
    const limb = (id, material, a, b, ra, rb, rc) => paint(id, material, limbShape(a, b, ra, rb, rc));
    for (const side of ['left', 'right']) {
      const hip = p[side + 'Hip'], knee = p[side + 'Knee'];
      const foot = frame.feet[side], arm = frame.hands[side];
      const shoulder = p[side + 'Shoulder'], elbow = p[side + 'Elbow'];
      const angle = frame.diagnostics?.jointAnglesDeg?.[side + 'Elbow'] ?? 160;
      const flexion = Math.max(0, Math.min(1, (160 - angle) / 95));
      limb(side + 'thigh', 'pants', hip, knee, 3.45, 4.35, 2.0);
      limb(side + 'shin', 'pants', knee, foot.ankle, 2.05, 3.35, 1.08);
      const shoeUpper = blend(foot.ankle, knee, 0.07);
      paint(side + 'shoe', 'rubber', `M ${xy(foot.heel)} Q ${xy(shoeUpper)} ${xy(foot.ankle)} L ${xy(foot.toe)} Q ${foot.toe.x} ${(foot.toe.y - 0.6).toFixed(3)} ${xy(foot.heel)} Z`);
      limb(side + 'upperArm', 'skin', shoulder, elbow, 2.35, 2.65 + .85 * flexion, 1.48);
      limb(side + 'forearm', 'skin', elbow, arm.wrist, 1.48, 2.8 + .3 * flexion, 0.86);
      limb(side + 'palm', 'skin', arm.wrist, arm.contact, 0.86, 1.24, 0.7);
      paint(side + 'fingers', 'fingers', arm.fingers.map(chain => 'M ' + chain.map(xy).join(' L ')).join(' '));
    }
    // Waist, ribcage and shoulder line deform independently with the hips and chest.
    const at = (across, up) => blend(blend(p.leftHip, p.rightHip, across), blend(p.leftShoulder, p.rightShoulder, across), up);
    const q = (across, up) => xy(at(across, up));
    paint('seat', 'pants', `M ${q(-0.06, 0.2)} L ${q(1.06, 0.2)} Q ${q(1.24, -0.28)} ${q(0.5, -0.24)} Q ${q(-0.24, -0.28)} ${q(-0.06, 0.2)} Z`);
    limb('neck', 'skin', p.neck, p.head, 1.7, 1.65, 1.8);
    paint('jersey', 'shirt', `M ${q(-0.09, 0.99)} Q ${q(0.5, 1.18)} ${q(1.09, 0.99)} Q ${q(1.18, 0.72)} ${q(1.00, 0.45)} L ${q(1.06, 0.07)} Q ${q(0.48, -0.03)} ${q(-0.06, 0.09)} L ${q(0.02, 0.43)} Q ${q(-0.17, 0.76)} ${q(-0.09, 0.99)} Z`);
    paint('waistband', 'belt', `M ${q(-0.01, 0.06)} Q ${q(0.5, -0.04)} ${q(1.01, 0.06)}`);
    paint('chalkBag', 'bag', `M ${q(0.32, 0.06)} L ${q(0.71, 0.09)} L ${q(0.72, -0.14)} Q ${q(0.54, -0.27)} ${q(0.36, -0.16)} Z`);
    const crown = blend(p.neck, p.head, 1.26), nape = blend(p.neck, p.head, 0.8);
    limb('head', 'hair', nape, crown, 2.45, 3.5, 2.85);
  }
  function routeHolds(record) {
    return record.holds.map(([id, role]) => ({ id, role }));
  }
  async function sampleProblem() {
    const sequence = generationSequence;
    generationSequence = (generationSequence + 1) >>> 0;
    const grade = $('grade-select').value;
    const climbStyle = $('style-select').value;
    const typedName = $('climb-name').value.trim();
    const climbName = typedName || `Climb ${String(generatedCount + 1).padStart(2, '0')}`;
    const anchors = ClimbGenBoard3D.contactPlacements(holdMap, holdGeometry);
    const candidate = await routeGenerator.generatePlayable({ grade, name: climbName, named: Boolean(typedName), sequence, style: climbStyle },
      variant => ClimbGenPlanner.planAsync({ holds: routeHolds(variant) }, holdMap, {
        maxExpanded: 420, beamWidth: 24, maxDepth: 26, style: climbStyle, movementIntent: variant.source.movementIntent,
        allowFlags: !legacyBeta, allowSkipping: true, requiredHandIds: variant.source.cruxHolds,
      }), {
        maxChecks: climbStyle==='dynamic' ? 10 : 7, styleCandidates: 2, refineFeet: true,
        assessMotion: plan => plan.steps.some(step => step.id == null)
          ? null : ClimbGenAnimation.create(plan, anchors, { probe: true }),
        onProgress: (attempt, total) => {
          $('tb2-generation-status').textContent = `Checking movement on candidate ${attempt} of ${total}…`;
        },
        onRefine: () => { $('tb2-generation-status').textContent = 'Checking a foothold adjustment…'; },
        onCandidateError: error => console.warn('Skipped a failed TB2 candidate.', error),
      });
    return {
      holds: routeHolds(candidate),
      source: candidate.source,
      style: climbStyle,
      styleMatched: candidate.styleMatched,
      movementFit: candidate.movementFit,
      name: climbName,
      betaPlan: candidate.betaPlan,
    };
  }
  // Preserve the exact placements, including unnamed problems, without
  // persisting a solver state tied to the current model and grip profiles.
  const historyKey = 'climbgen-mirror-recent-v1';
  let recent = [];
  function loadRecent() {
    try {
      const records = JSON.parse(localStorage.getItem(historyKey) || '[]');
      if (Array.isArray(records)) recent = records.filter(r =>
        typeof r?.name === 'string' && ClimbGenRouteGenerator.menuStyles.includes(r.style) &&
        /^V\d{1,2}$/.test(r.source?.grade) && Array.isArray(r.holds) && r.holds.length &&
        r.holds.every(h => holdMap.has(String(h?.id)) && [5,6,7,8].includes(h.role)) &&
        [5,7].every(role => r.holds.some(h => h.role === role))
      ).slice(0, 12);
    } catch { /* Storage can be unavailable in private browsing. */ }
    updateRecent();
  }
  function updateRecent() {
    const select = $('recent-climbs');
    select.hidden = !recent.length || generating && tb2Step !== 'result';
    select.replaceChildren(new Option('Recent climbs', ''), ...recent.map((r, i) =>
      new Option(r.source.grade + ' · ' + r.name + ' · ' + r.holds.length + ' holds', String(i))));
    $('resume-climb').hidden = !recent.length || generating && tb2Step !== 'result';
    if (recent.length) $('resume-climb').textContent = 'Resume ' + recent[0].name + ' · ' + recent[0].source.grade + ' →';
  }
  function rememberProblem({name, style, holds, styleMatched, movementFit, source}) {
    const { grade, movementIntent, cruxHolds, model, templateKind } = source;
    const record = { name, style, holds, styleMatched, movementFit, source: { grade, movementIntent, cruxHolds, model, templateKind } };
    const key = JSON.stringify(holds);
    recent = [record, ...recent.filter(r => JSON.stringify(r.holds) !== key)].slice(0, 12);
    try { localStorage.setItem(historyKey, JSON.stringify(recent)); } catch { /* Session only. */ }
    updateRecent();
  }
  function openRecent(index) {
    const record = recent[index];
    if (!record || generating) return;
    if (index !== 0 || tb2Step !== 'result') {
      cancelPoseSolve();
      renderResult({ ...record });
    }
    setActiveView('tb2');
  }
  $('resume-climb').addEventListener('click', () => openRecent(0));
  $('recent-climbs').addEventListener('change', event => {
    const value = event.target.value;
    event.target.value = '';
    if (value !== '') openRecent(Number(value));
  });
  function renderResult(problem) {
    cancelAnimationFrame(betaFrame);
    leaveContact();
    currentProblem = problem;
    $('route-title').textContent = problem.name;
    $('route-grade').textContent = `${problem.source.grade} target`;
    const style = ClimbGenRouteGenerator.styles[problem.style];
    const intent = problem.source.movementIntent;
    $('route-copy').textContent = problem.style === 'any'
      ? (problem.movementFit >= .35 ? `Movement · ${intent}` : `Setting target · ${intent}`)
      : (problem.styleMatched ? style.label : `Closest fit for ${style.label.toLowerCase()}`);
    $('route-copy').textContent += ' · ' + problem.holds.length + ' holds';
    $('beta-note').textContent = problem.style === 'dynamic'
      ? `${problem.holds.length} holds · Dynamic replay tests launch and foot cuts. Static checks controlled alternatives.`
      : 'Suggested beta for one modeled climber.';
    $('beta-details').hidden = true;
    $('beta-button').disabled = false;
    $('beta-button').textContent = 'Reveal beta';
    $('tb2-result').removeAttribute('data-playing');
    $('playback-controls').hidden = true;
    $('planner-debug').hidden = true;
    betaResult = null;
    betaTimeline = null;
    betaAlternatives = [];
    activeBetaIndex = 0;
    $('playback-alternative').textContent = 'Alternative beta';
    $('playback-alternative').disabled = true;
    currentPose = null;
    betaPlaybackIndex = 0;
    $('board-status').textContent = 'Problem ready';
    $('move-counter').textContent = '';
    $('tb2-result').dataset.generator = problem.source.model || problem.source.templateKind;
    $('board-status').classList.add('ready');
    $('sequence-list').replaceChildren();
    showTB2Step('result');
    $('camera-options').open = false;
    if (spatialView && !$('board-3d-toggle').disabled) spatialView.preset('reset');
    if (!$('board-3d-toggle').disabled) setBoardView(prefer3D);
    else drawBoard(problem, -1);
    rememberProblem(problem);
  }
  const posOf = (id) => holdMap.get(String(id));
  // Physics keyframes per plan (pose_physics.js). `?beta=legacy` keeps the
  // earlier scripted stance for comparison.
  const physicsKeyframes = new WeakMap();
  const betaMode = new URLSearchParams(location.search).get('beta');
  const legacyBeta = betaMode === 'legacy' || !window.ClimbGenPosePhysics;
  let poseSolve = null, betaRanking = null;
  function cancelPoseSolve() { poseSolve?.abort(); poseSolve = null; }
  function solveProgress(progress) {
    $('beta-status').textContent = progress.phase === 'rank'
      ? `Comparing sequences · ${progress.alternative}/${progress.of}`
      : `Checking body positions · ${Math.min(99, Math.round(100 * progress.done / Math.max(1, progress.total)))}%`;
  }
  const limbName = step => step.label.replace(/^L /,'Left ').replace(/^R /,'Right ');
  function betaRow(step, i, keyframes) {
    const dynamic = keyframes?.moves[i]?.catch.dynamic ? ' · unbalanced catch' : '';
    const row = document.createElement('li');
    const button = document.createElement('button');
    const hold = step.id == null ? null : holdMap.get(String(step.id));
    const role = step.role === 7 ? 'finish' : step.limb.endsWith('Foot') ? 'foot' : 'hand';
    if (hold) row.dataset.holdId = step.id;
    button.type = 'button';
    button.innerHTML = `<span class="step-number">${i + 1}</span><i class="step-dot ${role}" aria-hidden="true"></i><span class="step-hold">${limbName(step)}</span><span class="step-limb">${step.movementType}${dynamic}</span>`;
    button.title = hold ? `Hold #${step.id} · ${hold.label}` : 'Free limb';
    button.setAttribute('aria-label',`Move ${i+1}, ${limbName(step)}, ${step.movementType}${dynamic}, ${button.title}`);
    button.addEventListener('click', () => {
      const segment = betaTimeline?.segments[i];
      if (!segment) return;
      const last = segment.frameTimes.length - 1;
      const settled = Math.min(last - 1, Math.ceil(last * (segment.catch + (1 - segment.catch) * .7)));
      seekBeta(segment.start + segment.frameTimes[settled]);
      if (matchMedia('(max-width:620px)').matches) {
        document.querySelector('.board-area').scrollIntoView({ block:'start' });
      }
      if (spatialView?.focusedLimb) {
        spatialView.focusContact(currentPose, step.limb);
        updateContactView();
      }
    });
    row.append(button);
    if (step.movementType === 'hand match') row.classList.add('hand-match');
    return row;
  }
  function plannerReport(result) {
    const keyframes = physicsKeyframes.get(result);
    const ranked = betaRanking?.ranked;
    const physics = legacyBeta ? 'disabled (?beta=legacy): scripted stance, display-only force estimate' : keyframes ? {
      model: 'static equilibrium per keyframe (release, catch, settled): hand forces inside each hold\'s pull cone and capped by its strength, toe friction, joint torque over capacity; no momentum',
      holdData: holdMap.values().next().value?.profile?.source || 'unknown',
      solveMs: betaRanking?.solveMs != null ? Math.round(betaRanking.solveMs) : null,
      chosenPlannerRank: ranked ? ranked[activeBetaIndex]?.index + 1 : null,
      dynamicMoves: keyframes.totals.dynamicMoves,
      peakEffort: { ...keyframes.totals.peak, effort: Number(keyframes.totals.peak.effort.toFixed(2)) },
      infeasibleKeyframes: keyframes.totals.infeasibleKeyframes,
      maxForceResidualBW: Number(keyframes.totals.maxForceResidual.toFixed(3)),
      alternatives: ranked?.map((r, i) => ({ shownAs: i + 1, plannerRank: r.index + 1, score: Number(r.score.toFixed(1)), catchEffort: Number(r.catchEffort.toFixed(1)),
        peakEffort: Number(r.peak.toFixed(1)), infeasibleCatches: r.infeasible, unbalancedCatches: r.dynamic, plannerCost: Number(r.plannerCost.toFixed(1)) })),
    } : 'not solved yet';
    return JSON.stringify({ expandedStates: result.expanded, invalidTransitions: result.invalidTransitions, planningTimeMs: result.elapsedMs, weightedCost: Number(result.cost.toFixed(2)), skippedHandholds: result.skippedHandholds, holdDirectionCost: result.diagnostics.maxHoldDirectionCost, holdDifficultySource: 'provisional manufacturer-chart tiers; grade model uses community route labels', movementTypes: [...new Set(result.steps.map((step) => step.movementType))], feasibility: { geometry: result.diagnostics.maxReachViolation < 0.25 ? 'modeled limb reach satisfied' : 'reach warning', kinematics: result.diagnostics.maxAngleViolationDeg < 1 && result.diagnostics.maxSegmentResidual < 0.1 ? 'modeled joint and segment limits satisfied' : 'pose warning', physical: legacyBeta ? 'unverified; no force, friction, grip, collision, or fall simulation' : 'static equilibrium with hold cones; no dynamics, collisions or falls' }, physics, centerOfMassApproximation: result.initialPose.diagnostics.centerOfMass, maxReachViolation: result.diagnostics.maxReachViolation, maxJointAngleLimitViolationDeg: result.diagnostics.maxAngleViolationDeg, maxTwoSegmentLengthResidual: result.diagnostics.maxSegmentResidual }, null, 2);
  }
  function alternativeLabel() {
    if (betaAlternatives.length < 2) return 'One beta found';
    return `Next beta · ${activeBetaIndex + 1}/${betaAlternatives.length}`;
  }
  function showBeta() {
    const keyframes = physicsKeyframes.get(betaResult);
    $('playback-alternative').disabled = betaAlternatives.length < 2;
    $('playback-alternative').hidden = betaAlternatives.length < 2;
    $('playback-alternative').textContent = alternativeLabel();
    currentProblem.betaSteps = betaResult.steps;
    $('sequence-list').replaceChildren(...betaResult.steps.map((step, i) => betaRow(step, i, keyframes)));
    $('planner-diagnostics').textContent = plannerReport(betaResult);
    $('planner-debug').hidden = false;
    $('playback-controls').hidden = false;
    const unresolved = keyframes?.totals.dynamicMoves.length || 0;
    const styleNote = $('playback-style-note');
    styleNote.hidden = playbackMovement.value !== 'static' || !unresolved;
    if (!styleNote.hidden) styleNote.textContent = `Static balance could not be verified on ${unresolved} ${unresolved === 1 ? 'catch' : 'catches'}.`;
  }
  function preferredBetaIndex() {
    if (playbackMovement.value !== 'static' || !betaRanking?.ranked?.length) return 0;
    return betaRanking.ranked.reduce((best, candidate, i, ranked) => {
      const current = ranked[best];
      return candidate.infeasible < current.infeasible ||
        (candidate.infeasible === current.infeasible && candidate.dynamic < current.dynamic) ? i : best;
    }, 0);
  }
  // Solve one plan's keyframes in the background (for an alternative beta).
  async function ensureKeyframes(plan, stale) {
    if (legacyBeta || physicsKeyframes.has(plan)) return true;
    const job = new AbortController();
    poseSolve = job;
    const anchors = ClimbGenBoard3D.contactPlacements(holdMap, holdGeometry);
    try {
      const solved = await ClimbGenPosePhysics.solveAsync(plan, anchors, { signal: job.signal,
        onProgress: (p) => { if (!stale()) solveProgress({ phase: 'solve', ...p }); } });
      if (!solved || job.signal.aborted || stale()) return false;
      physicsKeyframes.set(plan, solved);
      return true;
    } finally {
      if (poseSolve === job) poseSolve = null;
    }
  }
  async function revealBeta() {
    if (!currentProblem) return;
    if (poseSolve) { cancelPoseSolve(); return; } // the button cancels a running pose solve
    if (betaTimeline && betaResult?.ok) return playBeta(0);
    cancelAnimationFrame(betaFrame);
    const button = $('beta-button');
    button.disabled = true;
    button.textContent = 'Planning contacts…';
    $('beta-details').hidden = false;
    $('beta-status').textContent = 'Finding hand and foot placements…';
    const revision = holdProfileRevision, problem = currentProblem;
    const stale = () => revision !== holdProfileRevision || problem !== currentProblem;
    try {
      // The physics pass compares several betas; plan a wider set if needed.
      let result = problem.betaPlan;
      if (!result || (!legacyBeta && (result.alternatives?.length || 1) < 4)) {
        const wider = await ClimbGenPlanner.planAsync(problem, holdMap, { style: problem.style, movementIntent: problem.source.movementIntent, allowFlags: !legacyBeta, allowSkipping: true, requiredHandIds: problem.source.cruxHolds,
          numStartingStances: 2, numAlternatives: 6, preserveBodyOptions: !legacyBeta, alternativeDepthSlack: legacyBeta ? 0 : 2 });
        if (wider.ok || !result?.ok) result = wider;
      }
      if (stale()) return;
      if (!result.ok) {
        button.disabled = false;
        button.textContent = 'Try beta search again';
        $('beta-status').textContent = 'NO VALIDATED CONTACT PLAN';
        $('beta-note').textContent = result.reason;
        return;
      }
      problem.betaPlan = result;
      let alternatives = result.alternatives || [result];
      betaRanking = null;
      if (!legacyBeta) {
        const anchors = ClimbGenBoard3D.contactPlacements(holdMap, holdGeometry);
        const job = new AbortController();
        poseSolve = job;
        button.disabled = false;
        button.textContent = 'Cancel pose solve';
        $('beta-status').textContent = 'Checking body positions…';
        const startedAt = performance.now();
        const solved = await ClimbGenPosePhysics.solveBestAsync(alternatives, anchors, { signal: job.signal, maxAlternatives: 6, onProgress: p => { if (!stale()) solveProgress(p); } });
        if (poseSolve === job) poseSolve = null;
        if (stale()) return;
        if (!solved) {
          button.disabled = false;
          button.textContent = 'Reveal beta';
          $('beta-status').textContent = 'POSE SOLVE CANCELLED';
          return;
        }
        betaRanking = { ...solved, solveMs: performance.now() - startedAt };
        // Show the betas in physics order; the winner's keyframes are solved.
        alternatives = solved.ranked.map((r) => alternatives[r.index]);
        physicsKeyframes.set(alternatives[0], solved.keyframes);
      }
      betaAlternatives = alternatives;
      activeBetaIndex = preferredBetaIndex();
      betaResult = alternatives[activeBetaIndex];
      if (!await ensureKeyframes(betaResult,stale)) {
        if (!stale()) {
          button.textContent = 'Reveal beta';
          $('beta-status').textContent = 'Pose solve cancelled';
        }
        return;
      }
      showBeta();
      button.disabled = false;
      button.textContent = 'Replay beta';
      if (!$('tb2-view').hidden) playBeta(0);
      else {
        betaPaused = true;
        $('playback-toggle').textContent = 'Play';
      }
    } catch (error) {
      if (stale()) return;
      poseSolve = null;
      console.error('ClimbGen beta playback failed', error);
      button.disabled = false;
      button.textContent = 'Replay beta';
      $('beta-status').textContent = 'Playback unavailable';
    }
  }
  let betaTimeline = null;
  const timelines = new WeakMap();
  const betaClock = ClimbGenAnimation.clock();
  const playbackPosition = $('playback-position');
  const playbackMovement = $('playback-movement');
  function showBetaFrame(elapsed, seeking = false) {
    const frame = betaTimeline.sample(elapsed);
    currentPose = frame.pose;
    const list = $('sequence-list'), rows = list.children, row = rows[frame.stepIndex];
    if (frame.done || betaPlaybackIndex !== frame.stepIndex) {
      rows[betaPlaybackIndex]?.classList.remove('active');
      rows[betaPlaybackIndex]?.firstElementChild.removeAttribute('aria-current');
    }
    if (!frame.done && row && !row.classList.contains('active')) {
      row.classList.add('active');
      row.firstElementChild.setAttribute('aria-current', 'step');
      const bounds = row.getBoundingClientRect(), viewport = list.getBoundingClientRect();
      if (bounds.bottom > viewport.bottom) list.scrollTop += Math.ceil(bounds.bottom - viewport.bottom);
      else if (bounds.top < viewport.top) list.scrollTop -= Math.ceil(viewport.top - bounds.top);
    }
    betaPlaybackIndex = frame.stepIndex;
    const counter = $('move-counter');
    const progress = frame.done ? 'Finish' : (frame.stepIndex + 1) + ' / ' + betaResult.steps.length;
    if (counter.textContent !== progress) {
      counter.textContent = progress;
      playbackPosition.setAttribute('aria-valuetext', frame.done ? 'Finish' : 'Move ' + progress);
    }
    const limb = frame.done ? 'Finish' : limbName(betaResult.steps[frame.stepIndex]);
    if ($('board-status').textContent !== limb) $('board-status').textContent = limb;
    drawBoard(currentProblem, frame.done ? -1 : frame.stepIndex, frame.pose);
    if (!seeking) playbackPosition.value = Math.round(elapsed / (betaTimeline.duration || 1) * 1000);
    if (frame.done) {
      betaPaused = true;
      if(!$('board-3d-canvas').hidden && $('board-3d-forces').checked) drawBoard(currentProblem,-1,frame.pose);
      betaClock.pause();
      $('playback-toggle').textContent = 'Replay';
      $('beta-status').textContent = betaTimeline.warningMoves ? `Replay complete · ${betaTimeline.warningMoves} modeled limit warnings` : 'Finish controlled';
      return;
    }
    const step = betaResult.steps[frame.stepIndex];
    const action = frame.pose.motion?.technique ?? step.movementType;
    const message = `${limbName(step)} · ${action}`;
    const status = $('beta-status');
    if (status.textContent !== message) status.textContent = message;
  }
  async function playBeta(startIndex = 0, resume = false, stopAt = null) {
    if (!betaResult?.ok || poseSolve) return;
    cancelAnimationFrame(betaFrame);
    if (!resume) leaveContact();
    catchEnd = stopAt;
    if (!resume || !betaTimeline) {
      const style = playbackMovement.value;
      const replays = timelines.get(betaResult) || new Map();
      if (!replays.has(style)) {
        const plan=betaResult;
        const anchors = ClimbGenBoard3D.contactPlacements(holdMap, holdGeometry);
        const job=new AbortController();
        poseSolve=job;betaPaused=true;betaTimeline=null;
        $('watch-catch').disabled=true;
        $('tb2-result').removeAttribute('data-playing');
        $('beta-button').textContent='Cancel motion preparation';
        $('playback-toggle').disabled=true;$('playback-replay').disabled=true;
        playbackMovement.disabled=true;
        $('beta-status').textContent='Preparing movement…';
        let timeline;
        try {
          timeline=await ClimbGenAnimation.createAsync(plan,anchors,{legacy:legacyBeta,procedural:betaMode==='procedural',
            footCuts:style==='dynamic',staticReplay:style==='static',
            keyframes:physicsKeyframes.get(plan),signal:job.signal,
            onProgress:({done,total})=>{$('beta-status').textContent=`Preparing movement · ${done}/${total}`;}});
        } catch(error) {
          console.error('Could not prepare the beta timeline',error);
        } finally {
          if(poseSolve===job)poseSolve=null;
          $('playback-toggle').disabled=false;$('playback-replay').disabled=false;
          playbackMovement.disabled=legacyBeta || betaMode==='procedural';
        }
        if(plan!==betaResult || poseSolve)return;
        $('beta-button').textContent='Replay beta';
        if(!timeline || job.signal.aborted) {
          $('beta-status').textContent=job.signal.aborted?'Motion preparation cancelled':'Playback unavailable';
          $('playback-toggle').textContent='Play';
          return;
        }
        replays.set(style,timeline);
        timelines.set(plan,replays);
      }
      betaTimeline = replays.get(style);
      $('tb2-result').setAttribute('data-playing', '');
      if (!resume) showBetaFrame(betaTimeline.segments[startIndex]?.start || 0);
      if (style==='dynamic') {
        const estimate=betaTimeline.segments.find(segment=>segment.dynoDemand)?.dynoDemand;
        const note=$('playback-style-note');
        note.hidden=!estimate;
        if(estimate) {
          const [low,high]=estimate.catchBW.map(bw=>Math.round(bw*10)*10);
          const balance = estimate.pushSupported && estimate.catchSupported ? '' : ' Contact capacity uncertain.';
          note.textContent=`Modeled dyno · ${Math.round(estimate.seconds*1000)} ms airborne · average catch demand ${low}–${high}% bodyweight across contacts.${balance}`;
        }
      }
      betaClock.reset(betaTimeline.segments[startIndex]?.start || 0);
    }
    if($('tb2-view').hidden)return;
    if (!resume) $('sequence-list').scrollTop = 0;
    betaPaused = false;
    $('playback-toggle').textContent = 'Pause';
    const tick = (now) => {
      if (betaPaused) return;
      const elapsed = betaClock.tick(now, catchEnd != null ? .25 : Number($('playback-speed').value || 1));
      if (catchEnd != null && elapsed >= catchEnd) {
        seekBeta(catchEnd);
        return;
      }
      showBetaFrame(Math.min(elapsed, betaTimeline.duration));
      if (!betaPaused) betaFrame = requestAnimationFrame(tick);
    };
    betaFrame = requestAnimationFrame(tick);
  }
  function seekBeta(elapsed, fromSlider = false) {
    if (!betaTimeline || !betaResult) return;
    cancelAnimationFrame(betaFrame);
    catchEnd = null;
    betaPaused = true;
    $('playback-toggle').textContent = 'Play';
    betaClock.reset(elapsed);
    showBetaFrame(elapsed, fromSlider);
  }
  playbackPosition.addEventListener('input', () => {
    if (betaTimeline) seekBeta(Number(playbackPosition.value) / 1000 * betaTimeline.duration, true);
  });
  $('watch-catch').addEventListener('click', () => {
    if (!betaTimeline || poseSolve) return;
    const hands = betaTimeline.segments.filter(segment => segment.isHand);
    const move = hands.find(segment => segment.index >= betaPlaybackIndex) ?? hands.at(-1);
    if (!move) return;
    setBoardView(true);
    if ($('board-3d-canvas').hidden) return;
    // Playback is time-warped by effort. Locate the approach and settle
    // in the solved samples instead of assuming constant move speed.
    const times = move.frameTimes;
    const timeAt = phase => move.start + times[Math.round(phase * (times.length - 1))];
    const end = timeAt(Math.min(.99, move.catch + .16));
    const landing = betaTimeline.sample(end).pose;
    spatialView.focusContact(landing, move.step.limb);
    seekBeta(timeAt(Math.max(move.release, move.catch - .16)));
    playBeta(0, true, end);
    $('board-3d-canvas').scrollIntoView({block:'nearest'});
  });
  $('playback-toggle').addEventListener('click', () => {
    if (!betaResult?.ok) return;
    if (betaPaused) {
      if (betaClock.elapsed >= betaTimeline?.duration) playBeta(0);
      else playBeta(0, true, catchEnd);
    } else {
      betaPaused = true;
      betaClock.pause();
      cancelAnimationFrame(betaFrame);
      $('playback-toggle').textContent = 'Play';
      if(currentPose)drawBoard(currentProblem,betaPlaybackIndex,currentPose);
    }
  });
  $('playback-replay').addEventListener('click', () => playBeta(0));
  async function selectBeta(index) {
    const plan = betaAlternatives[index];
    if (!plan || poseSolve) return;
    const revision = holdProfileRevision, problem = currentProblem;
    const stale = () => revision !== holdProfileRevision || problem !== currentProblem;
    if (!physicsKeyframes.has(plan) && !legacyBeta) {
      cancelAnimationFrame(betaFrame);
      betaPaused = true;
      $('playback-alternative').disabled = true;
      playbackMovement.disabled = true;
      try {
        if (!(await ensureKeyframes(plan, stale))) return;
      } catch(error) {
        console.error('Could not prepare the selected beta',error);
        if(!stale())$('beta-status').textContent='That beta could not be prepared. Choose another beta or replay style.';
        return;
      } finally {
        if(!stale())$('playback-alternative').disabled = false;
        playbackMovement.disabled = legacyBeta || betaMode==='procedural';
      }
    }
    activeBetaIndex = index;
    betaResult = plan;
    showBeta();
    playBeta(0);
  }
  playbackMovement.disabled=legacyBeta || betaMode==='procedural';
  playbackMovement.addEventListener('change',()=>selectBeta(preferredBetaIndex()));
  $('playback-alternative').addEventListener('click', () => {
    if(betaAlternatives.length>1)selectBeta((activeBetaIndex+1)%betaAlternatives.length);
  });
  $('planner-debug').addEventListener('toggle', () => {
    if (currentProblem && currentPose) drawBoard(currentProblem, betaClock.elapsed >= betaTimeline?.duration ? -1 : betaPlaybackIndex, currentPose);
  });
  function showTB2Step(step) {
    tb2Step = step;
    $('tb2-setup').hidden = step === 'result';
    $('tb2-settings').hidden = step !== 'settings';
    $('tb2-name').hidden = step !== 'name';
    $('tb2-result').hidden = step !== 'result';
    $('tb2-new').hidden = step !== 'result';
    if (activeView !== 'tb2') return;
    if (step === 'result') $('route-title').focus({ preventScroll: true });
    else if (step === 'name') $('climb-name').focus();
    else $('style-options').querySelector('input:checked')?.focus();
  }
  function makeProblem(event) {
    event.preventDefault();
    const button = $('generate-button');
    if (generating || tb2Step !== 'name') return;
    if (!routeGenerator) { showLoadError(); return; }
    cancelPoseSolve();
    generating = true;
    updateRecent();
    button.disabled = true;
    $('tb2-back').disabled = true;
    $('climb-name').readOnly = true;
    button.textContent = 'Generating…';
    $('tb2-generation-status').textContent = 'Finding a climb…';
    window.setTimeout(async () => {
      try {
        renderResult(await sampleProblem());
        generatedCount++;
        $('tb2-generation-status').textContent = '';
      } catch (error) {
        console.error('ClimbGen route generation failed', error);
        $('tb2-generation-status').textContent = error.code === 'NO_PLAYABLE_CLIMB' && $('style-select').value === 'match'
          ? error.message : 'No suitable climb found. Try again or change the style or grade.';
      } finally {
        generating = false;
        updateRecent();
        button.disabled = false;
        $('tb2-back').disabled = false;
        $('climb-name').readOnly = false;
        button.textContent = 'Generate climb';
        const pending = afterGeneration;
        afterGeneration = null;
        pending?.();
      }
    }, 40);
  }
  $('beta-button').addEventListener('click', revealBeta);
  function showLoadError() {
    $('tb2-generation-status').textContent = 'TB2 data could not load. Reload the page to try again.';
  }

  function initHoldProfiles() {
    const storageKey = 'climbgen-reviewed-hold-directions-v1';
    const Vectors = window.ClimbGenHoldVectors;
    let annotations = {};
    let vectors = null;
    let status = '';
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored) annotations = ClimbGenHoldProfiles.parseAnnotations(JSON.parse(stored));
    } catch (_) { status = 'Saved directions were unavailable; using original estimates.'; }
    const vectorsDisabled = () => { try { return localStorage.getItem(Vectors.DISABLED_KEY) === '1'; } catch (_) { return false; } };
    // Force vectors: a copy saved by an earlier import or local load, else a
    // bundled copy if one ships. The local file (fetched below) replaces both.
    if (Vectors && !vectorsDisabled()) {
      try {
        const stored = localStorage.getItem(Vectors.STORAGE_KEY);
        if (stored) vectors = Vectors.fromStorage(stored, holdMap);
      } catch (_) { vectors = null; }
      if (!vectors && Vectors.bundled()) {
        try { vectors = Vectors.normalize(Vectors.bundled(), holdMap, 'vectors-bundled'); } catch (_) { vectors = null; }
      }
    }
    const applyHoldData = () => {
      ClimbGenHoldProfiles.apply(holdMap, window.CLIMBGEN_HOLD_PROFILES, annotations, vectors);
      for (const hold of holdMap.values()) hold.gripPatch = ClimbGenBoard3D.gripPatch(hold, holdGeometry?.holds?.[hold.id]);
    };
    const sourceName = { 'vectors-local': 'local file', 'vectors-imported': 'imported file', 'vectors-bundled': 'bundled' };
    const vectorStatus = () => vectors
      ? `Force vectors: ${vectors.counts?.holds ?? Object.keys(vectors.byId).length} holds (${vectors.counts?.hand ?? '?'} hand / ${vectors.counts?.foot ?? '?'} foot) · ${sourceName[vectors.source] || vectors.source}.`
      : 'No force vectors loaded; using screenshot direction estimates.';
    const saveVectors = () => {
      try { localStorage.setItem(Vectors.STORAGE_KEY, Vectors.toStorage(vectors)); localStorage.removeItem(Vectors.DISABLED_KEY); return true; } catch (_) { return false; }
    };
    applyHoldData();
    const select = $('hold-profile-select');
    for (const hold of holdMap.values()) {
      const option = document.createElement('option');
      option.value = hold.id;
      option.textContent = `${hold.difficulty?.shape ?? hold.label} · ${hold.profile.material} · #${hold.id}`;
      select.append(option);
    }
    const preview = () => {
      const hold = holdMap.get(select.value), profile = hold.profile;
      const crop = $('hold-profile-crop');
      const atlas = window.CLIMBGEN_ASSETS?.holdAtlas || './assets/tb2-hold-crops-atlas.webp';
      crop.style.backgroundImage = `url("${atlas}")`;
      crop.style.backgroundPosition = `${-(profile.atlasIndex % 16) * 64}px ${-Math.floor(profile.atlasIndex / 16) * 64}px`;
      crop.setAttribute('aria-label', `Screenshot crop of hold #${hold.id}`);
      const compass = (v) => ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'][Math.round(((Math.atan2(v.x, v.y) * 180 / Math.PI + 360) % 360) / 22.5) % 16];
      $('hold-profile-info').textContent = profile.source?.startsWith('vectors')
        ? `${profile.material} · ${profile.kind === 'foot' ? 'foothold' : `${profile.gripType}, pull ${compass(profile.pull)}${profile.pull2 ? ` or ${compass(profile.pull2)}` : ''} ±${profile.toleranceDeg}°, relative strength ${profile.strength == null ? 'n/a' : profile.strength.toFixed(2)}`} (${profile.verified ? 'your tagged label' : 'guess'}).`
        : `${profile.material} · ${profile.unknown ? 'direction unresolved' : profile.verified ? 'reviewed direction' : 'low-confidence direction estimate'}. No measured grip strength.`;
      const difficulty = hold.difficulty;
      const tiers = ['Easy','Intermediate','Advanced','Hard'];
      if (difficulty) $('hold-profile-info').textContent += ` Shape ${difficulty.shape}. Hand tier: ${difficulty.handTier == null ? 'unknown' : tiers[difficulty.handTier] + ' (chart-derived)'}.` ;
      if (difficulty?.footApproaches?.length) $('hold-profile-info').textContent += ` Foot tier varies by approach: ${[...new Set(difficulty.footApproaches.map(a=>tiers[a.tier]))].join(' / ')} (provisional).`;
      const surface=holdGeometry?.holds?.[hold.id];
      if(surface?.outline.length) {
        const span=axis=>Math.max(...surface.outline.map(p=>p[axis]))-Math.min(...surface.outline.map(p=>p[axis]));
        const size=[span(0),span(1),surface.depth].map(inches=>Math.round(inches*25.4/5)*5).join(' × ');
        $('hold-profile-info').textContent += surface.scan
          ? ` Supplied scan. Mounted width × height × depth ${size} mm.`
          : ` Estimated width × height × depth ${size} mm. Incut reconstructed from the grip profile.`;
        if (surface.lightPipeMm) $('hold-profile-info').textContent += ` Mirror guide specifies a ${surface.lightPipeMm} mm light pipe and ${surface.screwCount} screws.`;
      }
    };
    const refresh = () => {
      holdProfileRevision++;
      leaveContact();
      cancelPoseSolve();
      cancelAnimationFrame(betaFrame);
      betaResult = null; betaTimeline = null; betaAlternatives = []; currentPose = null;
      if (currentProblem) {
        currentProblem.betaPlan = null;
        currentProblem.betaSteps = null;
        $('beta-button').disabled = false;
        $('tb2-result').removeAttribute('data-playing');
        $('beta-button').textContent = 'Replan beta with updated directions';
        $('beta-status').textContent = 'DIRECTIONS UPDATED · REPLAN BETA';
        $('beta-details').hidden = true;
        $('playback-controls').hidden = true;
        $('planner-debug').hidden = true;
        $('sequence-list').replaceChildren();
      }
      spatialView?.refreshHolds();
      preview(); drawBoard(currentProblem);
    };
    select.addEventListener('change', preview);
    $('inspect-hold-3d').addEventListener('click', () => {
      leaveContact();
      if (!betaPaused && currentPose) $('playback-toggle').click();
      setBoardView(true);
      if (!$('board-3d-canvas').hidden) {
        spatialView.focusHold(select.value);
        $('board-3d-canvas').focus();
      }
    });
    $('hold-vectors').addEventListener('change', () => drawBoard(currentProblem, -1, currentPose));
    $('hold-profile-import').addEventListener('change', async (event) => {
      if (generating) { $('hold-profile-status').textContent = 'Wait for generation to finish before importing directions.'; event.target.value = ''; return; }
      const file = event.target.files[0];
      if (!file) return;
      try {
        if (file.size > 2000000) throw new Error('Direction JSON is too large.');
        const document = JSON.parse(await file.text());
        if (generating) throw new Error('Wait for generation to finish before importing directions.');
        if (Vectors?.isVectorDocument(document)) {
          // A force-vector file (local/hold_vectors/tb2_mirror_force_vectors.json).
          vectors = Vectors.normalize(document, holdMap, 'vectors-imported');
          applyHoldData();
          const saved = saveVectors();
          $('hold-profile-status').textContent = `Imported force vectors. ${vectorStatus()}${saved ? '' : ' Saved for this session only; browser storage unavailable.'}`;
        } else {
          annotations = ClimbGenHoldProfiles.parseAnnotations(document);
          applyHoldData();
          let saved = true;
          try { localStorage.setItem(storageKey, JSON.stringify({ layout_id: 10, reviewed_annotations: annotations })); } catch (_) { saved = false; }
          $('hold-profile-status').textContent = `Imported ${Object.keys(annotations).length} annotations${saved ? '.' : ' for this session; browser storage unavailable.'}`;
        }
        refresh();
      } catch (error) { $('hold-profile-status').textContent = error.message; }
      event.target.value = '';
    });
    $('hold-profile-reset').addEventListener('click', () => {
      if (generating) return;
      annotations = {};
      try { localStorage.removeItem(storageKey); } catch (_) {}
      applyHoldData();
      $('hold-profile-status').textContent = `Removed reviewed annotations. ${vectorStatus()}`;
      refresh();
    });
    $('hold-vectors-forget')?.addEventListener('click', () => {
      if (generating) return;
      vectors = null;
      try { localStorage.removeItem(Vectors.STORAGE_KEY); localStorage.setItem(Vectors.DISABLED_KEY, '1'); } catch (_) {}
      applyHoldData();
      $('hold-profile-status').textContent = 'Force vectors removed; the local file will not auto-load until you import vectors again.';
      refresh();
    });
    $('hold-profile-status').textContent = status || `498 mapped holds · ${Object.keys(annotations).length} annotations applied. ${vectorStatus()}`;
    preview();
    // On this machine, pick up the git-ignored local vector file. Elsewhere
    // (GitHub Pages, file://) fetchLocal resolves to null without a request.
    if (Vectors && !vectorsDisabled()) {
      Vectors.fetchLocal().then((doc) => {
        if (!doc) return;
        let loaded;
        try { loaded = Vectors.normalize(doc, holdMap, 'vectors-local'); }
        catch (error) { $('hold-profile-status').textContent = `Local force vectors ignored: ${error.message}`; return; }
        // Already applied from the saved copy: nothing to replan.
        if (vectors && Vectors.toStorage(vectors) === Vectors.toStorage(loaded)) return;
        const install = () => {
          vectors = loaded;
          applyHoldData();
          saveVectors();
          $('hold-profile-status').textContent = `${Object.keys(annotations).length} annotations applied. ${vectorStatus()}`;
          refresh();
        };
        if (generating) afterGeneration = install; else install();
      });
    }
  }

  function setActiveView(view) {
    if (activeView === 'analysis' && view !== 'analysis') analysisView?.close();
    activeView = view;
    if (view !== 'tb2' && betaResult && !betaPaused) {
      betaPaused = true;
      betaClock.pause();
      cancelAnimationFrame(betaFrame);
      $('playback-toggle').textContent = 'Play';
    }
    $('home-screen').hidden = view !== 'home';
    $('tb2-view').hidden = view !== 'tb2';
    $('analysis-view').hidden = view !== 'analysis';
    for (const link of document.querySelectorAll('.main-nav button')) {
      if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (view === 'tb2') {
      showTB2Step(tb2Step);
      if (tb2Step === 'result' && !$('board-3d-canvas').hidden) {
        drawBoard(currentProblem, currentPose ? betaPlaybackIndex : -1, currentPose);
      }
    }
    if (view === 'analysis') analysisView?.open();
  }

  document.querySelector('.main-nav').addEventListener('click', event => {
    const view = event.target.closest('[data-view]')?.dataset.view;
    if (view && view !== activeView) setActiveView(view);
  });
  $('brand-home').addEventListener('click', (event) => { event.preventDefault(); setActiveView('home'); });
  $('home-tb2').addEventListener('click', () => {
    if (tb2Step === 'result') $('tb2-new').click();
    setActiveView('tb2');
  });
  $('home-analysis').addEventListener('click', () => setActiveView('analysis'));
  setActiveView('home');
  $('tb2-settings').addEventListener('submit', event => {
    event.preventDefault();
    if (!routeGenerator || generating) return;
    const style = ClimbGenRouteGenerator.styles[$('style-select').value].label;
    const grade = $('grade-select').value;
    $('tb2-selection').textContent = `${style} · ${grade === 'any' ? 'Any grade' : grade}`;
    $('tb2-generation-status').textContent = '';
    showTB2Step('name');
  });
  $('tb2-back').addEventListener('click', () => {
    $('tb2-generation-status').textContent = '';
    showTB2Step('settings');
  });
  $('tb2-new').addEventListener('click', () => {
    if (spatialView) spatialView.preset('reset');
    cancelPoseSolve();
    cancelAnimationFrame(betaFrame);
    betaPaused = true;
    betaClock.pause();
    $('climb-name').value = '';
    currentProblem = null;
    betaResult = null;
    betaTimeline = null;
    showTB2Step('settings');
  });
  $('tb2-name').addEventListener('submit', makeProblem);
  function makeOptions(key) {
    const select = $(key + '-select');
    const group = $(key + '-options');
    for (const option of select.options) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = key;
      input.value = option.value;
      input.checked = option.selected;
      input.addEventListener('change', () => {
        select.value = input.value;
        select.dispatchEvent(new Event('change'));
      });
      const text = document.createElement('span');
      text.textContent = option.textContent;
      label.append(input, text);
      group.append(label);
    }
    select.addEventListener('change', () => {
      for (const input of group.querySelectorAll('input')) input.checked = input.value === select.value;
    });
  }

  function showCommunityExamples() {
    const grades = new Map();
    for (const route of dataset.routes) {
      if (route.quality < 2.4 || !route.holds?.length || grades.get(route.grade)?.ascents >= route.ascents) continue;
      if (route.holds.every(h => roleName[h[1]] && holdMap.has(String(h[0])))) grades.set(route.grade, route);
    }
    const examples = [...grades.values()].sort((a, b) => a.grade.localeCompare(b.grade, 'en', { numeric: true }));
    if (!examples.length) {
      wallPreview.nextElementSibling.hidden = true;
      return;
    }
    let index = Math.max(0, examples.findIndex(r => r.grade === 'V5'));
    function render(offset) {
      index = (index + offset + examples.length) % examples.length;
      const { grade, holds } = examples[index];
      $('sample-board').replaceChildren(...holds.map(([id, role]) => {
        const p = holdMap.get(String(id));
        const ring = document.createElement('i');
        ring.className = 'sample-ring ' + roleName[role];
        ring.style.left = (p.x - board.left) * 100 / (board.right - board.left) + '%';
        ring.style.top = (board.top - p.y) * 100 / (board.top - board.bottom) + '%';
        return ring;
      }));
      $('example-grade').textContent = grade;
      $('example-caption').textContent = 'Community climb · ' + holds.length + ' holds';
    }
    $('previous-example').addEventListener('click', () => render(-1));
    $('next-example').addEventListener('click', () => render(1));
    render(0);
  }
  try {
    dataset = window.CLIMBGEN_DATA;
    if (!dataset?.placements?.length || !dataset?.routes?.length) throw new Error('Bundled TB2 data is missing');
    for (const hold of dataset.placements) holdMap.set(String(hold.id), hold);
    ClimbGenHoldSpectrum.apply(holdMap);
    initHoldProfiles();
    routeGenerator = ClimbGenRouteGenerator.create(dataset, { placements: holdMap });
    const styles = ClimbGenRouteGenerator.styles;
    $('style-select').replaceChildren(...ClimbGenRouteGenerator.menuStyles.map(id => new Option(styles[id].label, id)));
    makeOptions('style');
    makeOptions('grade');
    loadRecent();
    function describeStyle() {
      $('style-description').textContent = styles[$('style-select').value].description;
    }
    $('style-select').addEventListener('change', describeStyle);
    describeStyle();
    $('board-3d-toggle').disabled = !holdGeometry;
    drawBoard();
    $('tb2-continue').disabled = false;
    showCommunityExamples();
  } catch (error) {
    console.error('ClimbGen TB2 initialization failed', error);
    showLoadError();
  }
  try {
    analysisView = ClimbGenAnalysisUI.init(holdMap, holdGeometry);
  } catch (error) {
    $('analysis-status').textContent = 'Climb analysis could not initialize. ' + error.message;
  }
})();

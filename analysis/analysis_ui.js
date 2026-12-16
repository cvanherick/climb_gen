/* Dashboard controller. All panels use the same selected media timestamp. */
(function (root) {
  const M=root.ClimbGenAnalysisModel, V=root.ClimbGenVideo, R=root.ClimbGenReconstruction;
  const Sessions=root.ClimbGenAnalysisSession, Review=root.ClimbGenMoveReview;
  const PoseSource=root.ClimbGenPoseSource;
  const wire='leftHand rightHand leftFoot rightFoot'.split(' ');
  const label={leftHand:'Left hand',rightHand:'Right hand',leftFoot:'Left foot',rightFoot:'Right foot'};
  const hand='#67e8f9', foot='#e7a5ff', gold='#ffc761';
  const color=limb=>limb.endsWith('Foot') ? foot : hand;
  const $=suffix=>document.getElementById('analysis-'+suffix);
  function init(holdMap,geometry) {
    const video=$('video'), overlay=$('overlay'), flat=$('board-flat'), stage=$('stage'), canvas=$('board');
    const ctx=overlay.getContext('2d'), flatCtx=flat.getContext('2d');
    const holds=root.ClimbGenBoard3D.contactPlacements(holdMap,geometry);
    let session=null, url=null, controller=null, view3D, webglUnavailable=false, visible=false;
    let calibration=null, corners=[], draft=null, preview=null, metadata=null, resultsRevision=0, sampleTimes=[];
    let rangeDraft=null, clipIdentity=null, restoring=false;
    let reviewContacts=[], reviewing=null;
    let stepRequest=0, betaJob=null;
    let activeKey='', activeRoute=null, hoveredHold=null;
    let moments=[], selectedMoment=null, comparison=null, looping=false, openingTimer;
    let calibrationCursor=null, alignmentError='', focusRange=true;
    let screen='video', trackPreview=false, panel='move-review', opening=null, currentFile=null;
    const player=V.attach(video,render);
    const getHoldList=()=>[...holds.keys()].map(String).sort((a,b)=>Number(a)-Number(b));
    for(const id of getHoldList()) $('edit-hold').add(new Option('#'+id,id));
    function setStatus(message) { $('status').textContent=message; }
    function showPanel(next) {
      panel=next;
      if (next==='review-tools-grid') $('frame-details').open=true;
      workflow();
      player.refresh();
    }
    $('sections').addEventListener('click',event=>{
      const button=event.target.closest('[data-panel]');
      if(button) showPanel(button.dataset.panel);
    });
    $('return').addEventListener('click',()=>{
      if (!session || controller || restoring || opening) return;
      draft=null; preview=null; selectedCorner=null;
      calibrationUI();
      setStatus('Showing your last completed analysis.');
      showScreen('review');
    });
    function workflow() {
      const aligned=Boolean(metadata && calibration && !draft);
      const review=screen==='review' && Boolean(session);
      const previewVisible=screen==='align' || review || (screen==='track' && trackPreview && !controller);
      $('upload-screen').hidden=screen!=='video';
      $('resume').hidden=!metadata;
      $('return').hidden=!session || review || Boolean(controller || restoring);
      $('screen-nav').hidden=screen==='video';
      $('workspace').hidden=screen==='video';
      $('workspace').dataset.screen=screen;
      for (const stage of ['align','track','review']) $(stage+'-screen').hidden=screen!==stage;
      $('prev-screen').disabled=Boolean(controller || restoring);
      $('prev-screen').textContent=screen==='review' ? '← Analysis settings' : screen==='track' ? '← Board alignment' : '← Change video';
      $('clip-name').textContent=metadata ? metadata.name+' · '+metadata.duration.toFixed(1)+' s' : '';
      $('markers').hidden=!review;
      $('phases').hidden=!review || !selectedMoment || panel!=='move-review';
      $('restore').hidden=!metadata;
      $('media-grid').hidden=!previewVisible;
      $('time-card').hidden=!previewVisible;
      $('workspace').classList.toggle('analysis-single-preview',!(review && aligned));
      $('preview-toggle').hidden=Boolean(controller);
      $('preview-toggle').setAttribute('aria-expanded',String(trackPreview));
      $('preview-toggle').textContent=trackPreview?'Hide preview':'Preview or trim clip';
      $('correct-alignment').textContent=aligned?'Adjust board corners':'Align board for hold loads';
      const feedbackSlot=$(screen==='track'?'run-feedback':screen==='review'?'review-feedback':screen==='align'?'align-feedback':'upload-feedback');
      if ($('status').parentElement!==feedbackSlot) feedbackSlot.append($('progress'),$('status'));
      $('overlay-settings').hidden=$('insights').hidden=!review;
      $('contact-editor').hidden=!(review && aligned);
      if(review && !aligned && ['spatial','demands'].includes(panel)) panel='move-review';
      for(const button of $('sections').children){
        const key=button.dataset.panel;
        button.hidden=!aligned && ['spatial','demands'].includes(key);
        button.setAttribute('aria-pressed',String(panel===key));
        $(key).hidden=!review || key!==panel || button.hidden;
      }
      if (review && aligned && panel==='spatial') ensureBoard();
      if (review && panel==='move-review') revealSelectedMoment();
      for (const step of $('workflow').children) {
        const active = step.dataset.phase === screen;
        if (active) step.setAttribute('aria-current','step');
        else step.removeAttribute('aria-current');
        step.classList.toggle('done', step.dataset.phase === 'video' && Boolean(metadata)
          || step.dataset.phase === 'align' && aligned
          || step.dataset.phase === 'track' && Boolean(session));
      }
    }
    function showScreen(next) {
      screen=next;
      if (metadata) timeline();
      if (next!=='review') {
        setLoop(false);video.pause();
        $('timebar').style.removeProperty('--review-from');
        $('timebar').style.removeProperty('--review-to');
      } else renderReview();
      if (next==='track') trackPreview=false;
      setBusy(Boolean(controller)); showRange(); player.refresh();
      if (visible) {
        $(next==='video'?'upload-heading':next+'-heading').focus({preventScroll:true});
        $('view').scrollIntoView({block:'start'});
      }
    }
    $('prev-screen').addEventListener('click',()=>{
      setStatus('');
      if (screen==='align') showScreen('video');
      else if (screen==='track') beginAlignment();
      else showScreen('track');
    });
    $('resume').addEventListener('click',()=>{
      setStatus('');
      if (draft) showScreen('align');
      else if (session) showScreen('review');
      else if (calibration) showScreen('track');
      else beginAlignment();
    });
    $('preview-toggle').addEventListener('click',()=>{trackPreview=!trackPreview;workflow();player.refresh();});
    $('correct-alignment').addEventListener('click',beginAlignment);
    function syncMode() {
      const useFlat=webglUnavailable || $('flat-toggle').getAttribute('aria-pressed')==='true';
      flat.hidden=!useFlat; canvas.hidden=useFlat;
      $('flat-toggle').textContent=useFlat?'3D board':'2D board';
      $('flat-toggle').disabled=webglUnavailable;
      for(const button of $('camera').querySelectorAll('[data-camera]')) button.disabled=useFlat;
    }
    function ensureBoard() {
      if (visible && !view3D && !webglUnavailable) {
        try { view3D=root.ClimbGenBoard3D.create(canvas,holdMap,geometry); }
        catch { webglUnavailable=true; syncMode(); player.refresh(); }
      }
    }
    function open() {
      visible=true;
      workflow();
      player.refresh();
    }
    function close() {
      visible=false;
      opening?.abort();
      video.pause();
      player.cancelStep();
      betaJob?.abort();
      controller?.abort();
      setLoop(false);
    }
    function setBusy(value) {
      workflow();
      $('run').disabled=value || restoring || !metadata || Boolean(calibration && draft);
      $('run').textContent=calibration ? (session ? 'Analyze again' : 'Analyze climb') : 'Analyze movement only';
      $('calibrate').disabled=value || restoring || Boolean(draft);
      $('corner-reset').disabled=value || restoring;
      $('corner-apply').disabled=value || restoring || !preview;
      $('corner-undo').disabled=value || restoring || !draft?.length;
      $('corner-cancel').disabled=value || restoring;
      $('skip-align').disabled=value || restoring;
      $('cancel').hidden=!value; $('progress').hidden=!value;
      $('track-screen').classList.toggle('tracking',value);
      $('advanced').hidden=value;
      $('run').hidden=value;
      $('track-heading').textContent=value?'Analyzing your climb':'Ready to analyze';
      $('form').setAttribute('aria-busy',String(value));
      for(const key of ['play','timebar','speed']) $(key).disabled=value;
      $('height').disabled=value || restoring; $('weight').disabled=value || restoring;
      $('import').disabled=value || restoring || !metadata;
      $('cruxes').disabled=value || restoring || !metadata;
      $('clear-cruxes').disabled=$('cruxes').disabled;
      $('refine-option').hidden=!root.ClimbGenPoseTracker.supportsRefinement;
      $('refine-contacts').disabled=value || restoring || !calibration || $('cruxes').files.length>0;
      for(const key of ['range-start','range-end','range-full']) $(key).disabled=value || restoring;
    }
    function showRange() {
      $('range-tools').hidden=true;
      if(!rangeDraft)return;
      $('range-label').textContent='Analyze '+rangeDraft.start.toFixed(2)+'–'+rangeDraft.end.toFixed(2)+' s';
      const active=session?.range;
      $('track-summary').textContent=(calibration?'Board aligned':'Movement only')+' · '+rangeDraft.start.toFixed(2)+'–'+rangeDraft.end.toFixed(2)+' s';
      $('timeline-scope').hidden=screen!=='review' || !active || (active.start===0 && active.end===metadata?.duration);
      $('range-tools').hidden=screen!=='track' && $('timeline-scope').hidden;
      for(const id of ['range-start','range-end','range-full','range-label']) $(id).hidden=screen!=='track';
      $('timeline-scope').setAttribute('aria-pressed',String(focusRange && !$('timeline-scope').hidden));
      $('timeline-scope').textContent=focusRange?'Show full timeline':'Focus analyzed range';
      if(active && (rangeDraft.start!==active.start || rangeDraft.end!==active.end)) {
        $('range-label').textContent+=' · Run analysis to apply';
      }
    }
    function timelineRange() {
      return (screen==='review' && focusRange && session?.range) || {start:0,end:metadata?.duration??1};
    }
    function timelinePercent(time) {
      const {start,end}=timelineRange();
      return M.clamp((time-start)*100/(end-start),0,100);
    }
    function dimensions() {
      if (!metadata) return;
      const aspect=metadata.width/metadata.height;
      stage.style.aspectRatio=String(aspect);
      stage.style.setProperty('--video-width',Math.min(100,aspect*62)+'vh');
      const factor=Math.min(1,1280/Math.max(metadata.width,metadata.height));
      overlay.width=Math.round(metadata.width*factor);
      overlay.height=Math.round(metadata.height*factor);
    }
    $('file').addEventListener('change',async()=>{
      const file=$('file').files[0];
      $('file').value='';
      await openClip(file);
    });
    const dropZone=document.getElementById('video-drop');
    dropZone.addEventListener('dragover',event=>{
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    });
    dropZone.addEventListener('drop',event=>{
      const file=event.dataTransfer?.files[0];
      if (!file) return;
      event.preventDefault();
      void openClip(file);
    });
    async function openClip(file) {
      if (!file || controller || restoring) return;
      opening?.abort();opening=null;$('resume').disabled=$('return').disabled=false;
      if (!file.size) return setStatus('This file is empty. Choose another climbing video.');
      if (!/^video\//.test(file.type) && !/\.(mp4|mov|webm)$/i.test(file.name))
        return setStatus('Choose an MP4, MOV or WebM video.');
      // Read metadata before releasing a working review. Mobile browsers may
      // defer frame decoding until the visible player is shown or played.
      const check=new AbortController(), probe=document.createElement('video');
      const candidate=URL.createObjectURL(file);
      opening=check;
      probe.muted=true; probe.playsInline=true; probe.preload='metadata';
      probe.className='analysis-decoder';
      probe.setAttribute('aria-hidden','true');
      document.body.append(probe);
      $('resume').disabled=$('return').disabled=true;
      setStatus('Checking the video…');
      try {
        const ready=V.loadMetadata(probe,candidate,check.signal,20000);
        probe.load();
        await ready;
        if(!probe.videoWidth || !probe.videoHeight || !Number.isFinite(probe.duration) || probe.duration<=0)
          throw new Error('No video track');
        check.signal.throwIfAborted();
      } catch(error) {
        URL.revokeObjectURL(candidate);
        if(opening===check)setStatus(check.signal.aborted?'Video selection cancelled.':'Could not read this video. Try an H.264 MP4 or WebM file.');
        return;
      } finally {
        probe.removeAttribute('src');probe.load();probe.remove();
        if(opening===check){opening=null;$('resume').disabled=$('return').disabled=false;}
      }
      currentFile=file;
      panel='move-review';
      clearTimeout(openingTimer);
      controller?.abort(); controller=null;
      restoring=false;
      betaJob?.abort();
      resultsRevision++;
      video.pause();
      if(url) URL.revokeObjectURL(url);
      screen='video';trackPreview=false;
      metadata=null; session=null; calibration=null; corners=[]; draft=null; preview=null; hoveredHold=null; rangeDraft=null;
      selectedMoment=null; comparison=null; moments=[]; focusRange=true; setLoop(false); renderReview();
      renderDemands();
      clipIdentity=Sessions.fingerprint(file).catch(()=>null);
      $('cruxes').value='';
      $('clear-cruxes').hidden=true;
      sampleTimes=[]; $('export').disabled=true; $('beta').disabled=true;
      $('undo-contact').disabled=true;
      $('review-tools').hidden=true;
      $('beta-result').textContent='';
      setBusy(false); player.reset(); calibrationUI(); timeline(); feedback(); showRange();
      setStatus('Opening video…');
      url=candidate;
      openingTimer=setTimeout(()=>{
        if (!metadata) setStatus('The video is taking too long to open. Try a smaller H.264 MP4 or WebM clip.');
      },20000);
      video.src=url;
      video.load();
    }
    video.addEventListener('loadedmetadata',()=>{
      clearTimeout(openingTimer);
      if (!Number.isFinite(video.duration) || video.duration<=0 || !video.videoWidth) {
        setStatus('Choose a video with a finite duration and an image track.');
        return;
      }
      const file=currentFile;
      if(!file || metadata || video.currentSrc!==url)return;
      metadata={name:file?.name,size:file?.size,width:video.videoWidth,height:video.videoHeight,duration:video.duration};
      rangeDraft={start:0,end:video.duration};
      $('timebar').max=String(video.duration);
      setBusy(false); dimensions();
      $('edit-end').max=String(Math.ceil(video.duration*1000)/1000);
      setStatus('');
      editDefaults(); showRange(); beginAlignment();
    });
    video.addEventListener('loadeddata',()=>{calibrationUI();player.refresh();});
    video.addEventListener('error',()=>{
      if (!video.getAttribute('src')) return;
      clearTimeout(openingTimer);
      controller?.abort(); controller=null;
      screen='video';
      metadata=null; session=null; calibration=null; selectedMoment=null; moments=[]; comparison=null;
      setLoop(false); renderReview(); setBusy(false);
      setStatus('This browser could not open the video. Try an H.264 MP4 or a WebM file.');
    });
    $('form').addEventListener('submit',async event=>{
      event.preventDefault();
      if (screen!=='track' || !metadata || draft || controller || restoring) return;
      const analysis=new AbortController();
      controller=analysis;
      const source = document.createElement('video');
      source.className='analysis-decoder';
      source.muted=true; source.playsInline=true; source.preload='auto';
      const clip={...metadata};
      const bounds={...rangeDraft};
      const previewTime=player.time;
      const cachedPose=$('cruxes').files[0];
      const refineContacts=Boolean(root.ClimbGenPoseTracker.supportsRefinement && calibration && $('refine-contacts').checked && !cachedPose);
      let decoder=source;
      const height=$('height').valueAsNumber, weight=$('weight').valueAsNumber;
      let finished=false;
      setBusy(true); video.pause(); $('progress').removeAttribute('value');
      $('cancel').focus({preventScroll:true});
      player.cancelStep();
      setStatus('Preparing the video decoder…');
      document.body.append(source);
      try {
        let frames, execution, tracker='MediaPipe Pose Landmarker';
        if(cachedPose) {
          setStatus('Reading Cruxes tracking…');
          if(cachedPose.size>128*1024*1024)throw new Error('The Cruxes export exceeds 128 MB.');
          let payload;
          try { payload=JSON.parse(await cachedPose.text()); }
          catch { throw new Error('Choose a valid Cruxes landmarks JSON.'); }
          frames=PoseSource.importCruxes(payload,clip,bounds);
          execution='import';tracker='Cruxes landmark cache';
        } else {
          try {
            await V.loadMetadata(source,url,analysis.signal);
            await V.seekDecoded(source,bounds.start,analysis.signal);
          } catch {
            analysis.signal.throwIfAborted();
            decoder=video;
            source.removeAttribute('src');source.load();
            setStatus('Using the preview player to decode this clip…');
            await V.seekDecoded(decoder,bounds.start,analysis.signal);
          }
          setStatus('Loading the local pose tracker…');
          frames=await root.ClimbGenPoseTracker.analyze(decoder,analysis.signal,(count,fraction,backend,quality)=>{
            if (controller!==analysis) return;
            execution=backend;
            if(quality)tracker='MediaPipe Pose Landmarker '+quality;
            $('progress').value=fraction;
            if(backend==='loading main-thread tracker') setStatus('Loading the fallback pose tracker…');
            else if(backend==='loading contact tracker') setStatus('Loading the RTMPose hand and foot model…');
            else if(count===1 || count%6===0) setStatus('Tracking pose · '+Math.round(fraction*100)+'%');
          },bounds,calibration,refineContacts);
        }
        analysis.signal.throwIfAborted();
        const refinedSamples=frames.filter(frame=>frame.contactPoints).length;
        if(refinedSamples)tracker+=' + RTMPose';
        const smoothed=M.smooth(frames);
        if(!smoothed.some(f=>f.image)) throw new Error('No climber was detected. Try a brighter clip with the climber larger in frame.');
        $('progress').removeAttribute('value');
        setStatus(calibration?'Matching contacts and estimating steady hold loads…':'Finding movement highlights…');
        await new Promise(resolve=>setTimeout(resolve,0));
        analysis.signal.throwIfAborted();
        const completedSession={ schemaVersion:1, board:Sessions.board,
          video:clip, range:bounds, climber:{heightCm:height,weightKg:Number.isFinite(weight)?weight:null},
          sampling:{targetFps:12,tracker,execution,refinedSamples}, frames:smoothed,
          edits:session?.edits ?? [] };
        clipIdentity.then(fingerprint=>{clip.fingerprint=fingerprint;});
        session=completedSession;selectedMoment=null;
        const coverage=smoothed.filter(f=>f.image).length/smoothed.length;
        session.poseCoverage=coverage;
        sampleTimes=frames.map(f=>f.t);
        session.motion=M.motion(smoothed,clip.width/clip.height);
        focusRange=true; rebuild(); showRange();
        panel='move-review';
        player.seek(selectedMoment?.time ?? bounds.start);
        const refinedText=refineContacts ? (refinedSamples ? ` ${refinedSamples} samples refined by RTMPose.` : ' Used the standard tracker for all samples.') : '';
        const coverageText=Math.round(coverage*100)+'% pose coverage.'+refinedText;
        const alignmentHint=!calibration ? ' Mark the board corners to identify TB2 contacts and estimate hold loads.'
          : !smoothed.some(frame=>frame.world) ? ' This tracking export has no world landmarks for hold-load estimation.' : '';
        setStatus(coverage<.55
          ? 'Tracking is intermittent. '+coverageText+' Try a shorter, brighter section with the climber fully visible.'+alignmentHint
          : (refinedText+alignmentHint).trim());
        finished=true;
      } catch(error) {
        if(controller===analysis) {
          if(decoder===video && metadata) player.seek(previewTime);
          setStatus(error.name==='AbortError'?'Analysis cancelled.':error.message || 'Pose detection failed.');
        }
      } finally {
        source.removeAttribute('src'); source.load(); source.remove();
        if(controller===analysis) {
          controller=null;
          if (finished) showScreen('review');
          else setBusy(false);
        }
      }
    });
    for(const [button,edge] of [['range-start','start'],['range-end','end'],['range-full',null]]) {
      $(button).addEventListener('click',()=>{
        if(!metadata || controller || restoring)return;
        video.pause();
        const next=edge ? {...rangeDraft,[edge]:player.time} : {start:0,end:metadata.duration};
        try {
          rangeDraft=Sessions.range(next.start,next.end,metadata.duration);
          if (!edge) { focusRange=false; timeline(); renderReview(); player.refresh(); }
          showRange();
        }
        catch(error) { setStatus(error.message); }
      });
    }
    $('cruxes').addEventListener('change',()=>{
      $('clear-cruxes').hidden=!$('cruxes').files.length;
      $('refine-contacts').disabled=!calibration || $('cruxes').files.length>0;
    });
    $('clear-cruxes').addEventListener('click',()=>{
      $('cruxes').value='';
      $('clear-cruxes').hidden=true;
      $('refine-contacts').disabled=!calibration;
      $('cruxes').focus();
      setStatus('Browser tracking selected.');
    });
    $('import').addEventListener('change',async()=>{
      const file=$('import').files[0], clip=metadata;
      $('import').value='';
      if(!file || !clip || controller || restoring)return;
      if(file.size>128*1024*1024) {setStatus('This review exceeds 128 MB. Save a shorter analysis segment.');return;}
      restoring=true;
      setBusy(false);
      setStatus('Opening saved review…');
      try {
        const [json,fingerprint]=await Promise.all([file.text(),clipIdentity]);
        if(metadata!==clip)return;
        const result=Sessions.restore(JSON.parse(json),{...clip,fingerprint},holds);
        const restoredCalibration=result.corners ?
          root.ClimbGenCalibration.calibrate(result.corners,clip.width/clip.height):null;
        video.pause();
        player.cancelStep();
        session=result.session;panel='move-review';selectedMoment=null;
        calibration=restoredCalibration; corners=result.corners??[]; draft=null;preview=null;hoveredHold=null;
        rangeDraft={...session.range}; focusRange=true;
        $('height').value=String(session.climber.heightCm);
        $('weight').value=session.climber.weightKg??'';
        $('show-holds').checked=false;
        sampleTimes=session.frames.map(f=>f.t);
        session.motion=M.motion(session.frames,clip.width/clip.height);
        calibrationUI(); rebuild(); showRange(); player.seek(result.resumeTime);
        setStatus(calibration ? 'Saved review reopened from cached pose samples.' : 'Saved tracking loaded. Align the board to calculate hold loads.');
        showScreen('review');
      } catch(error) {
        if(metadata===clip) setStatus(error instanceof SyntaxError?'Choose a valid ClimbGen review JSON.':error.message);
      } finally {
        if(metadata===clip){restoring=false;setBusy(false);}
      }
    });
    for(const key of ['height','weight']) $(key).addEventListener('change',()=>{
      if(!session || !$(key).validity.valid) return;
      if(key==='height') {
        session.climber.heightCm=$('height').valueAsNumber;
        rebuild();
        setStatus('Climber height applied to the cached 3D fit.');
      } else {
        session.climber.weightKg=Number.isFinite($('weight').valueAsNumber) ? $('weight').valueAsNumber : null;
        renderDemands(); renderReview(); player.refresh();
        setStatus('Force units updated using your body weight.');
      }
    });
    $('cancel').addEventListener('click',()=>controller?.abort());
    $('play').addEventListener('click',()=>{
      if (video.paused) {
        if (looping && selectedMoment && (player.time<selectedMoment.start || player.time>=selectedMoment.end)) player.seek(selectedMoment.start);
        video.play().catch(()=>setStatus('Playback could not start at this speed.'));
      }
      else video.pause();
    });
    for (const type of ['play','pause','ended']) video.addEventListener(type,()=>{ $('play').textContent=video.paused?'Play':'Pause'; });
    video.addEventListener('ended',()=>{
      if (!looping || !selectedMoment || !metadata) return;
      video.currentTime=selectedMoment.start;
      startLoopPlayback();
    });
    $('speed').addEventListener('change',()=>{
      try {
        video.playbackRate=Number($('speed').value);
        if (video.playbackRate!==Number($('speed').value)) throw new Error();
      } catch {
        $('speed').value=String(video.playbackRate);
        setStatus('This browser does not support the selected playback speed.');
      }
    });
    $('timebar').addEventListener('input',()=>{setLoop(false);player.seek($('timebar').valueAsNumber);});
    $('timeline-scope').addEventListener('click',()=>{
      if (!session) return;
      focusRange=!focusRange;
      const {start,end}=timelineRange();
      timeline(); renderReview(); showRange();
      if (player.time<start || player.time>end) player.seek(start);
      else player.refresh();
    });
    for (const [id,direction] of [['prev',-1],['next',1]]) $(id).addEventListener('click',async()=>{
      if (controller || restoring) return;
      const request=++stepRequest;
      const status=$('step-status');
      status.hidden=false;status.textContent='Finding frame…';
      $('prev').disabled=$('next').disabled=true;
      try { await player.step(direction,sampleTimes); }
      catch(error) { if(error.name!=='AbortError') setStatus('Could not step to that video frame.'); }
      finally {
        if(request===stepRequest) {
          $('prev').disabled=$('next').disabled=false;
          if(status.textContent==='Finding frame…') status.hidden=true;
        }
      }
    });
    $('fullscreen').addEventListener('click',async()=>{
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else if(stage.requestFullscreen) await stage.requestFullscreen();
        else if(video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      } catch { setStatus('Fullscreen is not available in this browser.'); }
    });
    for (const id of ['pose','com','trail','motion','holds','forces']) $('show-'+id).addEventListener('change',()=>player.refresh());
    $('track-point').addEventListener('change',()=>player.refresh());
    $('tracking-gap').addEventListener('click',()=>{
      const gap=session?.tracking?.gap;
      if(!gap)return;
      setLoop(false);player.seek((gap.start+gap.end)/2);stage.scrollIntoView({block:'nearest'});
    });
    $('force-side').addEventListener('change',()=>player.refresh());
    for (const button of $('camera').querySelectorAll('[data-camera]')) {
      button.addEventListener('click',()=>view3D?.preset(button.dataset.camera));
    }
    $('flat-toggle').addEventListener('click',()=>{
      const next=canvas.hidden?'false':'true';
      $('flat-toggle').setAttribute('aria-pressed',next);
      syncMode(); player.refresh();
    });
    canvas.addEventListener('webglcontextlost',event=>{
      event.preventDefault(); webglUnavailable=true; syncMode(); player.refresh();
    });
    function calibrationUI() {
      const count=draft?.length??corners.length;
      [...$('corner-progress').children].forEach((step,i)=>step.classList.toggle('done',i<count));
      $('calibration-status').textContent=count===4
          ? preview ? selectedCorner==null ? 'Check the dots against the holds. To adjust, select a corner and tap its new position.'
          : 'Tap the new position for corner '+(selectedCorner+1)+'.'
          : alignmentError ? alignmentError+' Undo a corner or start over.' : 'Board aligned.'
        : count ? count+' of 4 marked. Tap the remaining corners in any order.'
          : video.readyState<2 ? 'If the preview is blank, press Play and pause on a clear view of the board.'
          : 'Tap the upper-left corner of the board first. Exclude the kicker at the bottom.';
      $('calibrate').textContent=calibration?'Correct board corners':'Mark board corners';
      $('calibrate').hidden=Boolean(draft);
      $('corner-apply').hidden=!draft;
      $('corner-apply').textContent=session?'Apply corners and view results':'Confirm corners and continue';
      $('corner-undo').hidden=!draft?.length;
      $('corner-cancel').hidden=!draft || !calibration;
      $('corner-reset').hidden=!draft || count<2;
      $('corner-reset').textContent='Start over';
      $('skip-align').hidden=Boolean(calibration);
      overlay.classList.toggle('marking',Boolean(draft));
      overlay.tabIndex=draft ? 0 : -1;
      setBusy(Boolean(controller));
    }
    let selectedCorner=null;
    const starterCorners=[{x:.14,y:.14},{x:.86,y:.14},{x:.86,y:.86},{x:.14,y:.86}];
    function refreshDraft() {
      preview=null;alignmentError='';
      try {
        if(draft?.length===4) {
          const ordered=root.ClimbGenCalibration.orderCorners(draft);
          preview={...root.ClimbGenCalibration.calibrate(ordered,metadata.width/metadata.height), corners:ordered};
        }
      } catch(error) { alignmentError=error.message; }
      calibrationUI();player.refresh();
    }
    function beginAlignment() {
      setStatus('');video.pause();setLoop(false);player.cancelStep();draft=corners.slice();selectedCorner=null;
      calibrationCursor=draft[0] ?? {x:.14,y:.14};
      showScreen('align');
      refreshDraft(); if (visible) overlay.focus({preventScroll:true});
    }
    $('calibrate').addEventListener('click',beginAlignment);
    $('corner-undo').addEventListener('click',()=>{
      draft?.pop();selectedCorner=null;calibrationCursor=starterCorners[draft?.length??0];refreshDraft();
      overlay.focus({preventScroll:true});
    });
    $('corner-cancel').addEventListener('click',()=>{
      draft=null;selectedCorner=null;refreshDraft();
      if (calibration) showScreen(session?'review':'track');
    });
    $('skip-align').addEventListener('click',()=>{
      draft=null;selectedCorner=null;refreshDraft();
      setStatus('Align the board later to estimate hold loads.');
      showScreen(session?'review':'track');
    });
    $('corner-apply').addEventListener('click',()=>{
      if(!preview) {
        const status=$('calibration-status');
        if (draft?.length<4) status.textContent='Mark all four corners before continuing. '+draft.length+' of 4 marked.';
        status.focus();
        return;
      }
      calibration=preview;corners=preview.corners;draft=null;selectedCorner=null;
      $('show-holds').checked=false;
      refreshDraft();rebuild();
      setStatus(session ? 'Board alignment updated. Contact and load estimates refreshed.' : '');
      showScreen(session?'review':'track');
    });
    $('corner-reset').addEventListener('click',()=>{
      hoveredHold=null;
      draft=[];selectedCorner=null;calibrationCursor=starterCorners[0];
      refreshDraft();overlay.focus({preventScroll:true});
    });
    function imagePoint(event) {
      const bounds=overlay.getBoundingClientRect();
      const scale=Math.min(bounds.width/metadata.width,bounds.height/metadata.height);
      const width=metadata.width*scale,height=metadata.height*scale;
      const click={x:(event.clientX-bounds.left-(bounds.width-width)/2)/width,
        y:(event.clientY-bounds.top-(bounds.height-height)/2)/height};
      return click.x<0 || click.x>1 || click.y<0 || click.y>1 ? null : click;
    }
    function nearestHold(click) {
      const bounds=overlay.getBoundingClientRect();
      const scale=Math.min(bounds.width/metadata.width,bounds.height/metadata.height);
      return M.projectedHold(click,calibration,holds,metadata.width*scale,metadata.height*scale);
    }
    overlay.addEventListener('keydown',event=>{
      if (!draft || controller || restoring) return;
      const arrow={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
      const number=Number(event.key)-1;
      if (/^[1-4]$/.test(event.key) && draft[number]) {
        selectedCorner=number; calibrationCursor={...draft[number]};
      } else if (arrow) {
        const distance=event.shiftKey ? .025 : .006;
        const point=calibrationCursor ?? starterCorners[draft.length] ?? starterCorners[0];
        calibrationCursor={x:M.clamp(point.x+arrow[0]*distance,0,1),y:M.clamp(point.y+arrow[1]*distance,0,1)};
        if (selectedCorner!=null) draft[selectedCorner]={...calibrationCursor};
      } else if (event.key==='Enter' && selectedCorner!=null) {
        selectedCorner=null; calibrationCursor=starterCorners[draft.length] ?? null;
      } else if (event.key==='Enter' && draft.length<4) {
        draft.push({...(calibrationCursor ?? starterCorners[draft.length])});
        calibrationCursor=starterCorners[draft.length] ?? null;
      } else if (event.key==='Enter' && draft.length===4) {
        $('corner-apply').click(); event.preventDefault(); return;
      } else if (event.key==='Escape' && calibration) {
        $('corner-cancel').click(); event.preventDefault(); return;
      } else return;
      event.preventDefault(); refreshDraft();
    });
    overlay.addEventListener('pointermove',event=>{
      if(!metadata || !calibration || draft || !editingMap())return;
      const p=imagePoint(event);
      const id=p && nearestHold(p);
      if(id!==hoveredHold){hoveredHold=id;player.refresh();}
    });
    overlay.addEventListener('pointerleave',()=>{
      if(hoveredHold){hoveredHold=null;player.refresh();}
    });
    overlay.addEventListener('click',event=>{
      if(!metadata || controller || restoring)return;
      const click=imagePoint(event);
      if(!click)return;
      if(draft){
        let placedLast=false;
        if(draft.length<4 && selectedCorner==null) {
          draft.push(click); calibrationCursor=starterCorners[draft.length] ?? null;
          placedLast=draft.length===4;
        }
        else if(selectedCorner!=null) {draft[selectedCorner]=click;selectedCorner=null;}
        else {
          // Select the nearest handle in screen space, regardless of video aspect.
          selectedCorner=draft.reduce((best,p,i)=>{
            const d=Math.hypot((p.x-click.x)*overlay.width,(p.y-click.y)*overlay.height);
            return d<best.d?{i,d}:best;
          },{i:null,d:Infinity}).i;
        }
        refreshDraft();
        if(placedLast && preview) $('corner-apply').scrollIntoView({block:'nearest'});
      } else if(screen==='review' && calibration && editingMap()){
        const id=nearestHold(click);
        if(id) {
          if(!editingContact()) editDefaults();
          showContactEditor(); $('edit-hold').value=id;
          $('edit-feedback').textContent='Selected #'+id+'. Apply the edit to update your review.';
          player.refresh();
        }
      }
    });
    function rebuild() {
      if (!session) return;
      const previous=selectedMoment;
      betaJob?.abort();
      for(const [id,hold] of root.ClimbGenBoard3D.contactPlacements(holdMap,geometry)) holds.set(id,hold);
      const frames=session.frames;
      session.tracking??=PoseSource.coverage(frames,session.range);
      const {torso,hands,feet,gap}=session.tracking;
      $('tracking-coverage').textContent=`Clear tracking in sampled frames · torso ${torso}% · both hands ${hands}% · both feet ${feet}%`;
      $('tracking-gap').hidden=!gap;
      if(gap)$('tracking-gap').textContent=`Review tracking gap at ${gap.start.toFixed(1)} s`;
      const {start,end}=session.range;
      session.calibration=calibration ? {corners,estimatedFocalLength:calibration.focalKnown} : null;
      let contacts=M.detectContacts(frames,calibration,holds,geometry,end);
      if(calibration) for(const edit of session.edits) {
        const clipped={...edit,start:Math.max(start,edit.start),end:Math.min(end,edit.end)};
        if(clipped.end>clipped.start) contacts=M.editContacts(contacts,clipped);
      }
      session.contacts=contacts;
      session.stances=M.contactStances(contacts,metadata.duration);
      session.loadError=false;
      try {
        session.reconstruction=calibration ? R.build(frames,session.motion,calibration,contacts,holds,session.climber.heightCm,metadata.width/metadata.height) : [];
        session.loadSummary=R.summarize(session.reconstruction,contacts,holds,calibration?.focalKnown);
      } catch(error) {
        console.warn('TB2 hold-load reconstruction failed.',error);
        session.loadError=true;
        session.reconstruction=[];
        session.loadSummary={rows:[],supported:0,sampled:frames.length};
      }
      session.events=root.ClimbGenFeedback.analyze(frames,session.motion,contacts,!!calibration,metadata.width/metadata.height)
        .map(e=>({...e,start:Math.max(e.start,start),end:Math.min(e.end,end)}))
        .filter(e=>e.end>e.start);
      reviewContacts=M.contactsToReview(contacts);
      reviewing=null;
      $('review-tools').hidden=!reviewContacts.length;
      $('review-count').textContent=reviewContacts.length+' uncertain '+(reviewContacts.length===1?'contact':'contacts');
      resultsRevision++;
      $('export').disabled=false; $('beta').disabled=contacts.length<3;
      $('undo-contact').disabled=!session.edits.length;
      $('beta-result').textContent='';
      comparison=null;
      moments=Review.moments({contacts,events:session.events,start,end,frames});
      selectedMoment=moments.find(moment=>moment.key===previous?.key)
        ?? moments.find(moment=>previous?.time>=moment.start && previous?.time<=moment.end) ?? moments.find(moment=>moment.type==='move' && moment.confidence!=='uncertain')
        ?? moments.find(moment=>moment.type==='rise') ?? moments[0] ?? null;
      setLoop(false); renderDemands(); renderReview(); workflow();
      timeline(); feedback(); editDefaults(); player.refresh();
    }
    let editOrigin=null;
    function editDefaults(c) {
      if(!metadata) return;
      const t=player.time;
      c??=session?.contacts?.find(c=>c.limb===$('edit-limb').value && c.start<=t && t<c.end);
      editOrigin=c;
      if(c) $('edit-limb').value=c.limb;
      const bounds=session?.range??{start:0,end:metadata.duration};
      const from=c?.start??M.clamp(t,bounds.start,Math.max(bounds.start,bounds.end-.25));
      $('edit-start').value=from.toFixed(3);
      $('edit-end').value=Math.min(bounds.end,c?.end??from+.6).toFixed(3);
      $('edit-hold').value=c?.id??'';
    }
    $('contact-editor').querySelector('summary').addEventListener('click',()=>{
      if (!$('contact-editor').open) {
        setLoop(false);video.pause();editDefaults();
        $('edit-feedback').textContent='Choose a hold on the video or in the list.';
      }
    });
    function editingContact() {
      return panel==='review-tools-grid' && $('frame-details').open && $('contact-editor').open;
    }
    function editingMap() {
      return $('show-holds').checked || editingContact();
    }
    for(const id of ['frame-details','contact-editor']) $(id).addEventListener('toggle',()=>player.refresh());
    function showContactEditor() {
      setLoop(false);video.pause();
      showPanel('review-tools-grid');
      setStatus('');
      $('edit-feedback').textContent='Choose a hold on the video or in the list.';
      $('frame-details').open=true;
      $('contact-form').closest('details').open=true;
    }
    function applyCorrection(edit) {
      if(edit.id && !holds.has(edit.id)) throw new Error('Select a hold from this board.');
      if(edit.start<session.range.start-.0005 || edit.end>session.range.end+.0005) {
        throw new Error('Keep the correction within the analyzed range.');
      }
      edit.start=Math.max(edit.start,session.range.start);
      edit.end=Math.min(edit.end,session.range.end);
      M.editContacts(session.contacts,edit);
      session.edits.push(edit);
      rebuild(); player.seek(edit.start);editDefaults(edit);
      const status=edit.id ? label[edit.limb]+' #'+edit.id+' confirmed.' : 'Contact marked absent.';
      $('edit-feedback').textContent=status;
      setStatus(status);
    }
    $('edit-limb').addEventListener('change',()=>editDefaults());
    $('contact-form').addEventListener('submit',event=>{
      event.preventDefault();
      if(!session || !calibration) { setStatus('Track the climber and mark the four board corners first.'); return; }
      const edit={limb:$('edit-limb').value,id:$('edit-hold').value||null,start:$('edit-start').valueAsNumber,
        end:Math.min(metadata.duration,$('edit-end').valueAsNumber)};
      try { applyCorrection(M.preciseEdit(edit,editOrigin));
      } catch(error) { $('edit-feedback').textContent=error.message; }
    });
    for(const [button,direction] of [['review-prev',-1],['review-next',1]]) {
      $(button).addEventListener('click',()=>{
        if(!reviewContacts.length)return;
        let index=reviewing==null ? V.lowerBound(reviewContacts,player.time,c=>c.start) : reviewing;
        if(direction<0 || reviewing!=null) index+=direction;
        reviewing=(index+reviewContacts.length)%reviewContacts.length;
        const contact=reviewContacts[reviewing];
        const moment=moments.find(entry=>entry.to===contact);
        if (moment) selectMoment(moment,{seek:false});
        $('review-count').textContent=(reviewing+1)+' of '+reviewContacts.length+' · '+label[contact.limb]+' #'+contact.id;
        showContactEditor();
        player.seek(contact.start+Math.min(.045,(contact.end-contact.start)/2));
        editDefaults(contact);
      });
    }
    $('undo-contact').addEventListener('click',()=>{
      if(!session?.edits.length)return;
      session.edits.pop();
      rebuild();
      $('edit-feedback').textContent='Last correction undone.'; setStatus('Last correction undone.');
    });
    function setLoop(value) {
      looping=Boolean(value && selectedMoment);
      $('move-loop').setAttribute('aria-pressed',String(looping));
      $('move-loop').textContent=looping?'Stop loop':'Loop move';
    }
    function momentTitle(moment) {
      return moment.type==='move' ? label[moment.limb]+' · #'+moment.from.id+' → #'+moment.to.id
        : moment.notes[0].category;
    }
    function modelLoad(low,high=low) {
      const interval=high-low>=.05;
      const lower=Math.floor(low*20)*5, upper=Math.ceil(high*20)*5, midpoint=Math.round((low+high)*10)*5;
      const percent=interval ? lower+'–'+upper : '≈'+midpoint;
      const mass=session?.climber.weightKg;
      if (!mass) return percent+'% BW';
      const scale=mass*9.80665/500;
      const force=interval ? Math.floor(lower*scale)*5+'–'+Math.ceil(upper*scale)*5 : '≈'+Math.round(midpoint*scale)*5;
      return percent+'% BW · '+force+' N';
    }
    function seekLoad(row) {
      if (!row) return;
      setLoop(false); video.pause(); hoveredHold=row.id;
      player.seek(row.time);
      stage.scrollIntoView({block:'nearest'});
    }
    $('strength-seek').addEventListener('click',()=>seekLoad(session?.loadSummary?.hand));
    $('contact-recovery').addEventListener('click',()=>{
      if (reviewContacts.length) $('move-uncertain').click();
      else {
        setLoop(false);video.pause();showContactEditor();editDefaults();$('edit-hold').focus();
      }
    });
    function renderDemands() {
      const report=session?.loadSummary;
      const rows=$('demand-rows'), empty=$('demand-empty'), coverage=$('demand-coverage');
      rows.replaceChildren();
      rows.hidden=!report?.rows.length;
      empty.hidden=Boolean(report?.rows.length);
      $('strength').hidden=!report?.hand;
      $('contact-recovery').hidden=!report || Boolean(report.rows.length) || !calibration
        || (!reviewContacts.length && !['Contact confidence too low','No reliable static balance'].includes(report.mainLimit));
      if (!report) return;
      coverage.textContent=report.supported+' of '+report.sampled+' sampled frames supported a static estimate.';
      const recovery={
        'Pose confidence too low':'Try a brighter section with the climber’s hands, feet and torso visible.',
        'Contact confidence too low':'Review the estimated contacts, then confirm or correct the hold IDs.',
        'No reliable static balance':'Review the board alignment and contact assignments. Hooks and dynamic moves can be outside the static model.',
        'Possible support off the board':'Set the start of the analysis after the climber leaves the mat.',
      };
      empty.textContent=session.loadError ? 'Pose tracking succeeded, but the hold-load calculation failed. You can still review the movement and contacts. Try a shorter section to recalculate.'
        : 'No steady load estimate is available. '+
          (recovery[report.mainLimit] ?? 'Try analyzing a steadier section of the climb.');
      if (report.hand) {
        const {hand}=report;
        $('strength-load').textContent=modelLoad(hand.low,hand.high);
        const grip=holds.get(hand.id)?.profile?.gripType;
        const duration=hand.sustained>=.15 ? ' · Held near this load for about '+hand.sustained.toFixed(1)+' s' : '';
        $('strength-context').textContent=label[hand.limb]+' on #'+hand.id+(grip?' · '+grip:'')+' · '+hand.direction+' · '+hand.time.toFixed(2)+' s'+duration;
      }
      for (const row of report.rows) {
        const button=document.createElement('button'), hold=document.createElement('span');
        const details=document.createElement('small'), load=document.createElement('strong');
        button.type='button'; button.className='analysis-demand-row';
        hold.textContent=label[row.limb]+' #'+row.id;
        details.textContent=(row.limb.endsWith('Hand')?'Pull: ':'Push: ')+row.direction+' · '+row.time.toFixed(2)+' s'+(row.reviewed?' · Reviewed contact':'');
        load.textContent=modelLoad(row.low,row.high);
        button.append(hold,load,details);
        button.addEventListener('click',()=>seekLoad(row));
        rows.append(button);
      }
    }
    function moveDemand(moment) {
      if (!calibration || moment.type!=='move' || moment.confidence==='uncertain') return null;
      return session.loadSummary?.rows.find(row=>row.limb.endsWith('Hand') && row.time>=moment.start && row.time<=moment.end);
    }
    for (const phase of ['setup','arrival']) $(phase+'-frame').addEventListener('click',()=>{
      const m=selectedMoment;
      if(!m || m.type==='note')return;
      setLoop(false); video.pause();
      player.seek(phase==='setup'?m.time:m.type==='rise'?m.arrival:Math.min(m.to.end-.001,m.arrival+.04));
      stage.scrollIntoView({block:'nearest'});
    });
    function renderReview() {
      const list=$('move-list'), state=$('move-state');
      const selectedIndex=moments.indexOf(selectedMoment);
      $('move-workspace').hidden=selectedIndex<0;
      const uncertain=$('move-uncertain');
      uncertain.hidden=!session || !reviewContacts.length;
      uncertain.textContent='Review '+reviewContacts.length+' uncertain '+(reviewContacts.length===1?'contact':'contacts');
      state.textContent=!session?'Analyze a clip to review individual moves.':
        !moments.length?(calibration?'No clear transitions in this range. Review uncertain contacts or try a clearer clip.'
          :'Align the board to identify the holds used in each move.'):
        moments.length+' '+(moments.length===1?'moment':'moments');
      list.replaceChildren();
      for (const [index,moment] of moments.entries()) {
        const item=document.createElement('li'), button=document.createElement('button');
        const time=document.createElement('span'), title=document.createElement('strong');
        button.type='button'; button.className='analysis-move-button';
        button.dataset.index=String(index);
        button.setAttribute('aria-current',index===selectedIndex?'true':'false');
        button.tabIndex=index===selectedIndex?0:-1;
        time.textContent=(moment.arrival??moment.time).toFixed(2)+' s';
        title.textContent=momentTitle(moment);
        button.append(time,title); item.append(button); list.append(item);
      }
      const moment=selectedMoment;
      const timebar=$('timebar');
      $('phases').hidden=!moment || screen!=='review' || panel!=='move-review';
      $('phase-title').textContent=moment ? (selectedIndex+1)+' / '+moments.length+' · '+momentTitle(moment) : '';
      $('previous-moment').disabled=selectedIndex<=0;
      $('next-moment').disabled=selectedIndex>=moments.length-1;
      if (moment && metadata) {
        timebar.style.setProperty('--review-from',timelinePercent(moment.start)+'%');
        timebar.style.setProperty('--review-to',timelinePercent(moment.end)+'%');
      } else {
        timebar.style.removeProperty('--review-from');timebar.style.removeProperty('--review-to');
      }
      if (!moment) return;
      const move=moment.type==='move';
      $('setup-frame').hidden=$('arrival-frame').hidden=moment.type==='note';
      $('setup-frame').textContent=move?'Setup':'Before';
      $('arrival-frame').textContent=move?'Landing':'After';
      $('move-title').textContent=momentTitle(moment);
      $('move-confidence').textContent=moment.confidence==='reviewed'?'Reviewed contacts':
        moment.confidence==='uncertain'?'Verify reach in video':'Estimated from video';
      const support=move ? moment.setup.filter(c=>c.limb!==moment.limb && Review.trusted(c)) : [];
      $('move-support').textContent=move && support.length
        ? 'Before the reach: '+support.map(c=>label[c.limb]+' #'+c.id).join(' · ')+'.'
        : move ? 'The planted limbs are unclear. Check the video before comparing setups.' : '';
      const note=moment.notes[0];
      $('move-tip').textContent=note ? note.observation+' '+note.suggestion
        : moment.confidence==='uncertain'
          ? 'Compare Setup and Landing. If the gold rings miss your hand, edit the contact or adjust the board corners.'
          : 'Loop the reach at half speed. Check when your hips move over the supporting foot.';
      const load=$('move-load');
      const demand=moveDemand(moment);
      load.hidden=!demand;
      if(demand) {
        const feet=M.contactAt(session.contacts,demand.time).filter(c=>c.limb.endsWith('Foot') && Review.trusted(c));
        const setup=feet.length ? 'Compare when you weighted '+feet.map(c=>`${label[c.limb].toLowerCase()} on #${c.id}`).join(' and ')+' relative to the reach.'
          : 'Review whether your feet came off before this hand took the load.';
        load.textContent=label[demand.limb]+' · estimated static load '+modelLoad(demand.low,demand.high)+' on #'+demand.id+' at '+demand.time.toFixed(2)+' s. '+setup;
      }
      $('move-edit').hidden=!move;
      $('move-confirm').hidden=!move || moment.to.source==='manual';
      const request=Review.comparisonRequest(moment,session?.contacts??[]);
      $('move-compare').hidden=!request;
      $('move-comparison').hidden=!comparison;
      $('move-clear').hidden=!comparison?.option;
      if (comparison) {
        const option=comparison.option;
        $('move-comparison').textContent=option
          ? 'Model option · Move your '+label[option.foot].toLowerCase()+' to #'+option.holdId+' first, then make the same reach. Gold marks the suggested hold.'
            +(option.lowerModeledDemand?' The model estimated an easier weight shift.':'')
          : 'No useful alternate setup found with the observed footholds. You can still loop and review the move.';
      }
    }
    function revealSelectedMoment() {
      const list=$('move-list'), item=list.querySelector('[aria-current=true]');
      if(!item || !list.clientHeight)return;
      const top=item.offsetTop-list.offsetTop;
      if(top<list.scrollTop || top+item.offsetHeight>list.scrollTop+list.clientHeight)list.scrollTop=top;
    }
    function selectMoment(moment,{focus=false,seek=true}={}) {
      if (!moment) return;
      setLoop(false); selectedMoment=moment; comparison=null; renderReview(); revealSelectedMoment();
      if (seek) {video.pause();player.seek(moment.time);}
      if (focus) $('move-list').querySelector('[aria-current="true"]')?.focus();
    }
    for(const [id,delta] of [['previous-moment',-1],['next-moment',1]]) $(id).addEventListener('click',()=>{
      selectMoment(moments[moments.indexOf(selectedMoment)+delta]);
    });
    $('move-uncertain').addEventListener('click',()=>{
      $('review-next').click();
      $('edit-hold').focus();
    });
    $('move-list').addEventListener('click',event=>{
      const button=event.target.closest('[data-index]');
      if (button) {
        selectMoment(moments[Number(button.dataset.index)],{focus:true});
        if(event.detail && matchMedia('(max-width:839px)').matches) stage.scrollIntoView({block:'start'});
      }
    });
    $('move-list').addEventListener('keydown',event=>{
      const index=moments.indexOf(selectedMoment), delta={ArrowDown:1,ArrowUp:-1,ArrowRight:1,ArrowLeft:-1}[event.key];
      if (delta==null && event.key!=='Home' && event.key!=='End') return;
      const next=event.key==='Home'?0:event.key==='End'?moments.length-1:M.clamp(index+delta,0,moments.length-1);
      event.preventDefault(); selectMoment(moments[next],{focus:true});
    });
    function startLoopPlayback() {
      video.play().catch(()=>{
        setLoop(false);
        setStatus('Playback could not start. Use the frame controls to review this move.');
      });
    }
    $('move-loop').addEventListener('click',()=>{
      if (!selectedMoment) return;
      if (looping) { setLoop(false); video.pause(); return; }
      setLoop(true); player.seek(selectedMoment.start); startLoopPlayback();
    });
    $('move-edit').addEventListener('click',()=>{
      if (!selectedMoment?.to) return;
      setLoop(false); player.seek(Math.min(selectedMoment.to.end-.001,selectedMoment.arrival+.025));
      showContactEditor(); editDefaults(selectedMoment.to);
      $('edit-hold').focus();
    });
    $('move-confirm').addEventListener('click',()=>{
      if (!selectedMoment?.to || !session || !calibration) return;
      const {id,limb,start,end}=selectedMoment.to;
      try {
        applyCorrection({id,limb,start,end});
        if (selectedMoment) $('move-edit').focus();
      } catch(error) { setStatus(error.message); }
    });
    $('move-compare').addEventListener('click',()=>{
      const request=Review.comparisonRequest(selectedMoment,session?.contacts??[]);
      if (!request || !session) return;
      setLoop(false); player.seek(selectedMoment.time);
      let option=null;
      try { option=root.ClimbGenPlanner.compareReach(request,holds,{heightCm:session.climber.heightCm}); }
      catch (error) { console.warn('Could not compare the selected move.',error); }
      comparison={option,request}; renderReview(); player.refresh();
    });
    $('move-clear').addEventListener('click',()=>{
      comparison=null;renderReview();player.refresh();$('move-compare').focus();
    });
    $('export').addEventListener('click',()=>{
      if (!session) return;
      // Keep derived data for evaluate_climb_analysis.cjs. Restore recomputes it.
      const payload={...session,reviewTime:player.time};
      const href=URL.createObjectURL(new Blob([JSON.stringify(payload)],{type:'application/json'}));
      const a=document.createElement('a'); a.href=href; a.download='climbgen-analysis-v1.json'; a.click();
      setStatus('To reopen this review, choose the same video and load the saved file on Align.');
      setTimeout(()=>URL.revokeObjectURL(href),1000);
    });
    $('beta').addEventListener('click',async()=>{
      const found=session?.contacts?.filter(Review.trusted)??[];
      const hands=found.filter(c=>c.limb.endsWith('Hand'));
      if(!hands.length) { $('beta-result').textContent='Confirm hand placements first.';return; }
      const first=hands[0];
      const other=hands.find(c=>c.limb!==first.limb && c.start<first.end && c.start-first.start<=.35);
      const starts=new Set(other ? [first.id,other.id] : [first.id]);
      const finish=hands.at(-1).id;
      const role=new Map(found.map(c=>[c.id,8]));
      for(const c of hands) role.set(c.id,6);
      for(const id of starts) role.set(id,5);
      if(starts.has(finish)) { $('beta-result').textContent='Confirm an observed finish on a different hold.';return; }
      role.set(finish,7);
      if(![...role.values()].includes(6) || ![...role.values()].includes(8)) {
        $('beta-result').textContent='Confirm an intermediate handhold and at least one separate foothold.';
        return;
      }
      betaJob?.abort();
      const job=new AbortController();
      betaJob=job;
      $('beta').disabled=true;
      $('beta-result').textContent='Searching for model-generated beta…';
      try {
        const result=await root.ClimbGenPlanner.planAsync(
          {holds:[...role].map(([id,role])=>({id,role}))},holdMap,
          {maxExpanded:550,beamWidth:30,maxDepth:32,allowSkipping:true,numStartingStances:2,signal:job.signal}
        );
        if(!job.signal.aborted && betaJob===job) {
          $('beta-result').textContent=result.ok?'Model option using the observed holds · '+result.steps.map(s=>label[s.limb]+(s.id==null?' flag':' #'+s.id)).join(' → '):
            'No alternative was found for those estimated holds. Review the contact sequence and try again.';
        }
      } catch {
        if(!job.signal.aborted) $('beta-result').textContent='An alternative could not be computed for these contacts.';
      } finally {
        if(betaJob===job) {
          betaJob=null;
          $('beta').disabled=(session?.contacts?.length??0)<3;
          if(job.signal.aborted) $('beta-result').textContent='';
        }
      }
    });
    function seekButton(text,time) {
      const button=document.createElement('button');
      button.type='button'; button.className='view-button'; button.textContent=text;
      button.addEventListener('click',()=>{setLoop(false);player.seek(Math.min(video.duration,time+.001));});
      return button;
    }
    function timeline() {
      const target=$('markers');
      target.replaceChildren();
      const range=timelineRange();
      const timebar=$('timebar');
      timebar.min=String(range.start);timebar.max=String(range.end);
      if(!session) { $('force-trace').hidden=true; return; }
      const lanes=wire.map(limb=>[label[limb],session.contacts.filter(c=>c.limb===limb)]);
      lanes.push(['Technique',session.events??[]]);
      for (const [name,events] of lanes) {
        const lane=document.createElement('div');
        lane.className='analysis-lane';
        const heading=document.createElement('span');
        heading.textContent=name;
        const track=document.createElement('div'); track.className='analysis-track';
        track.setAttribute('role','group'); track.setAttribute('aria-label',name+' markers');
        for (const c of events) {
          if (c.end<=range.start || c.start>=range.end) continue;
          const title=(c.category??label[c.limb]+' #'+c.id)+' · '+c.start.toFixed(2)+'–'+c.end.toFixed(2)+' s'+
            (c.source==='manual'?' · Corrected':c.limb && !Review.trusted(c)?' · Check contact':'');
          const button=seekButton('',c.limb?c.start+Math.min(.045,(c.end-c.start)/2):c.start);
          button.className=c.limb?'analysis-tick analysis-contact-tick':'analysis-tick';
          button.title=title; button.setAttribute('aria-label',title);
          button.style.left=timelinePercent(c.start)+'%';
          button.style.setProperty('--marker-color',c.limb?color(c.limb):gold);
          if(c.limb) {
            button.style.width=(timelinePercent(c.end)-timelinePercent(c.start))+'%';
            button.classList.toggle('manual',c.source==='manual');
            button.classList.toggle('uncertain',!Review.trusted(c));
            button.addEventListener('click',()=>{
              const moment=moments.find(entry=>entry.to===c);
              if(moment) selectMoment(moment,{seek:false});
              showContactEditor();editDefaults(c);
            });
          } else {
            button.addEventListener('click',()=>{
              showPanel('move-review');
              const moment=moments.find(entry=>entry.notes.includes(c));
              if(moment) selectMoment(moment,{seek:false});
            });
          }
          track.append(button);
        }
        lane.append(heading,track);
        target.append(lane);
      }
      const trace=$('force-trace');
      if(!trace) return;
      trace.hidden=!session.reconstruction?.some(f=>f.forces.balance);
      const pen=trace.getContext('2d'), w=trace.width,h=trace.height;
      pen.clearRect(0,0,w,h);
      for(const [i,limb] of wire.entries()){
        let end=null;
        pen.beginPath();pen.strokeStyle=[hand,'#419afb',foot,'#b773e3'][i];pen.lineWidth=1.4;
        for(const f of session.reconstruction){
          if (f.t<range.start || f.t>range.end) continue;
          const forces=f.forces.balance?.contacts;
          if (!forces){end=null;continue;}
          const contact=forces.find(c=>c.limb===limb);
          const force=contact?.force;
          const x=w*timelinePercent(f.t)/100;
          const y=h-2-(h-4)*(force?Math.hypot(force.x,force.y,force.z)/1.8:0);
          const current=f.key.split(',').find(key=>key.startsWith(limb+':'));
          if(!current || end!==current) pen.moveTo(x,y);
          else pen.lineTo(x,y);
          end=current;
        }
        pen.stroke();
      }
    }
    function feedback() {
      const list=$('feedback');
      list.replaceChildren();
      for(const event of session?.events??[]) {
        const li=document.createElement('li');
        const detail=document.createElement('p');
        detail.textContent=event.observation+' '+event.suggestion;
        const button=seekButton(event.start.toFixed(2)+' s · '+event.category,event.start);
        button.addEventListener('click',()=>{
          showPanel('move-review');
          const moment=moments.find(entry=>entry.notes.includes(event));
          if(moment) selectMoment(moment,{seek:false});
        });
        li.append(button,detail);
        list.append(li);
      }
      if(!list.childElementCount) {
        const item=document.createElement('li');
        item.textContent=session?'No events met the confidence thresholds.':'Analyze a video to find moments to review.';
        list.append(item);
      }
    }
    function drawVideo(frame,movement,active,t) {
      const w=overlay.width,h=overlay.height;
      ctx.clearRect(0,0,w,h);
      const at=p=>[p.x*w,p.y*h];
      function line(a,b,stroke,width=2,dash=[]) {
        ctx.strokeStyle=stroke;ctx.lineWidth=width;ctx.setLineDash(dash);
        ctx.beginPath();ctx.moveTo(...at(a));ctx.lineTo(...at(b));ctx.stroke();ctx.setLineDash([]);
      }
      function dot(p,r,fill) {
        ctx.fillStyle=fill;ctx.beginPath();ctx.arc(...at(p),r,0,2*Math.PI);ctx.fill();
      }
      function idAt(id,p) {
        ctx.font='10px monospace';ctx.fillStyle='#fff';ctx.strokeStyle='#142021';ctx.lineWidth=2.5;
        ctx.strokeText(id,p.x*w+4,p.y*h-2);ctx.fillText(id,p.x*w+4,p.y*h-2);
      }
      if(screen==='review' && panel==='move-review' && selectedMoment?.type==='rise' &&
          t>=selectedMoment.start && t<=selectedMoment.end) {
        const points=selectedMoment.path;
        for(let i=1;i<points.length;i++)line(points[i-1],points[i],'#81e2ca',4);
        for(const p of [points[0],points.at(-1)]) {dot(p,8,'#102b2a');dot(p,5,'#81e2ca');}
      }
      const projectedBoard=draft?preview:calibration;
      if(projectedBoard){
        const ids=Boolean(preview) || (screen==='review' && editingMap());
        const m=selectedMoment;
        if (screen==='review' && panel==='move-review' && m?.type==='move' && t>=m.start && t<=m.end) {
          const points=[m.from,m.to].map(c=>holds.get(c.id)).map(h=>h && calibration.project(h.x,h.y,h.z));
          if(points.every(Boolean)){
            const stroke=m.confidence==='uncertain'?gold:'#81e2ca';
            line(...points,stroke,3,[6,5]);
            points.forEach((p,i)=>{
              ctx.strokeStyle=stroke;ctx.lineWidth=3;ctx.beginPath();
              ctx.arc(...at(p),i?14:10,0,2*Math.PI);ctx.stroke();
              idAt('#'+(i?m.to:m.from).id,{x:p.x+.01,y:p.y-16/h});
            });
          }
        }
        if(ids) for(const [id,h] of holds){
          const p=projectedBoard.project(h.x,h.y,h.z);
          dot(p,2,'#a7e687bb');
          if(!draft && (id===hoveredHold || id===$('edit-hold').value)) idAt(id,p);
        }
        if(!draft) for(const c of active) {
          const h=holds.get(c.id);
          if(!h)continue;
          const p=calibration.project(h.x,h.y,h.z);
          dot(p,7,color(c.limb));
          dot(p,4,'#162021');
          if(ids) idAt(c.id,p);
        }
      }
      const option=comparison?.option;
      if (screen==='review' && !draft && calibration && option && selectedMoment && t>=selectedMoment.start && t<=selectedMoment.end) {
        const from=holds.get(comparison.request.contacts[option.foot]), to=holds.get(option.holdId);
        if (from && to) {
          const a=calibration.project(from.x,from.y), b=calibration.project(to.x,to.y);
          line(a,b,gold,2.5,[5,4]); dot(b,8,gold); dot(b,4,'#172326'); idAt('#'+option.holdId,b);
        }
      }
      if (draft && calibrationCursor) dot(calibrationCursor,4,'#fff5ce');
      if (draft) {
        const outline=preview?.corners??draft;
        outline.forEach((p,i)=>{
          if(i) line(outline[i-1],p,'#b8ef66',3,[6,4]);
          if(i===3) line(p,outline[0],'#b8ef66',3,[6,4]);
        });
        draft.forEach((p,i)=>{
          dot(p,i===selectedCorner?10:7,i===selectedCorner?gold:'#b8ef66'); idAt(String(i+1),p);
        });
      }
      if(frame?.image && $('show-pose').checked){
        for(const [a,b] of M.links){
          const p=frame.image[a],q=frame.image[b],certainty=Math.min(M.confidence(p),M.confidence(q));
          if(!p || !q || certainty<.19)continue;
          line(p,q,certainty<.5?'#f5a972ac':'#e8fbef',2.1,certainty<.5?[5,4]:[]);
        }
        for(const point of Object.values(frame.image)){
          const certainty=M.confidence(point);
          if(certainty>=.19) dot(point,3,certainty<.5?'#f5a972ac':'#baf884');
        }
      }
      const center=movement?.center, selected=$('track-point').value;
      const showTrail=$('show-trail').checked, showMotion=$('show-motion').checked;
      const segments=screen==='review' && session && (showTrail || showMotion) ? PoseSource.trail(session.frames,selected,t,metadata.width/metadata.height) : [];
      const recent=segments.at(-1), present=recent && t-recent.time<.16 ? recent : null;
      $('track-reading').textContent=present && frame?.image ? `Recent speed · ${(present.speed*100).toFixed(1)}% of image height per second` : '';
      if(screen==='review' && showTrail)for(const part of segments)line(part.from,part.to,selected==='center'?gold:color(selected),2.3);
      if(center && $('show-com').checked){dot(center,7,'#1e221b');dot(center,4.5,gold);}
      const anchor=selected==='center'?center:present?.to;
      if(showMotion && anchor && frame?.image){
        const vectors=selected==='center' ? [[movement?.velocity,'#80caff',.5],[movement?.acceleration,'#fd9e7c',.18]]
          : [[present?.velocity,'#80caff',.5]];
        for(const [v,c,scale] of vectors){
          if(!v)continue;
          const end={x:anchor.x+M.clamp(v.x*scale,-.18,.18),y:anchor.y+M.clamp(v.y*scale,-.18,.18)};
          const angle=Math.atan2((end.y-anchor.y)*h,(end.x-anchor.x)*w);
          line(anchor,end,c,2.6);
          for(const offset of [-.48,.48]) line(end,{x:end.x-10*Math.cos(angle+offset)/w,y:end.y-10*Math.sin(angle+offset)/h},c,2.6);
        }
      }
    }
    function drawFlat(active,pose,proposed) {
      if(flat.hidden || $('spatial').hidden)return;
      flat.width=500;flat.height=500;
      const at=(x,y)=>[20+(x+72)*460/144,480-y*460/144];
      const dot=(x,y,r,color)=>{
        flatCtx.fillStyle=color;flatCtx.beginPath();flatCtx.arc(...at(x,y),r,0,Math.PI*2);flatCtx.fill();
      };
      flatCtx.fillStyle='#273230';flatCtx.fillRect(0,0,500,500);
      flatCtx.fillStyle='#726b5b';flatCtx.fillRect(20,20,460,460);
      for(const [id,h] of holds){
        dot(h.x,h.y,2,h.material==='wood'?'#d0be95':'#24292b');
        if($('show-holds').checked) { flatCtx.font='8px monospace';flatCtx.fillStyle='#fff';flatCtx.fillText(id,...at(h.x+.8,h.y+.6)); }
      }
      if(pose && $('show-pose').checked){
        flatCtx.strokeStyle='#e9f3ed';flatCtx.lineWidth=2.5;
        for(const [a,b] of M.links){
          const p=pose.points[a],q=pose.points[b];
          flatCtx.beginPath();flatCtx.moveTo(...at(p.x,p.y));flatCtx.lineTo(...at(q.x,q.y));flatCtx.stroke();
        }
      }
      if(pose && $('show-com').checked){
        const {x,y}=pose.diagnostics.centerOfMass;dot(x,y,4.5,gold);
      }
      for(const c of active){
        const h=holds.get(c.id);
        if(h)dot(h.x,h.y,5,color(c.limb));
      }
      if(proposed) {
        const hold=holds.get(proposed);
        if(hold) { dot(hold.x,hold.y,8,gold); dot(hold.x,hold.y,4,'#273230'); }
      }
    }
    function viewSample(t,active) {
      if(!session?.reconstruction?.length)return {};
      const samples=session.reconstruction,index=V.lowerBound(samples,t,f=>f.t);
      const a=samples[index-1], b=samples[index];
      const nearest=(!a || b && b.t-t<t-a.t) ? b:a;
      const selected=active.map(c=>c.limb+':'+c.id).sort().join(',');
      const poseRow=[a,b].filter(r=>r?.key===selected && Math.abs(r.t-t)<=.13).sort((u,v)=>Math.abs(u.t-t)-Math.abs(v.t-t))[0];
      if(!poseRow)return {forces:nearest?.forces?.balance ? {status:'Between force samples'}:nearest?.forces};
      const blend=a?.pose && b?.pose && b.t-a.t<.21 && a.key===b.key && a.key===selected;
      if(!blend)return poseRow;
      const u=(t-a.t)/(b.t-a.t);
      const from=a.pose,to=b.pose;
      return {t:poseRow.t,forces:poseRow.forces,pose:{...poseRow.pose,
        points:Object.fromEntries(Object.entries(from.points).map(([key,p])=>[key,{x:M.lerp(p.x,to.points[key].x,u),y:M.lerp(p.y,to.points[key].y,u)}])),
        depth:Object.fromEntries(Object.keys(from.depth).map(key=>[key,M.lerp(from.depth[key],to.depth[key],u)])),
        diagnostics:{centerOfMass:Object.fromEntries(['x','y','z'].map(key=>[key,
          M.lerp(from.diagnostics.centerOfMass[key],to.diagnostics.centerOfMass[key],u)]))},
      }};
    }
    function render(timing,meta) {
      if(!metadata || !visible)return;
      const t=Math.max(0,Math.min(metadata.duration,timing));
      if (looping && selectedMoment && !video.paused && !video.seeking
        && video.currentTime >= selectedMoment.end-.02 && t >= selectedMoment.end-.04) {
        video.currentTime=selectedMoment.start;
        return;
      }
      $('timebar').value=String(t);
      if(screen==='review') $('markers').style.setProperty('--now',timelinePercent(t)+'%');
      $('timebar').setAttribute('aria-valuetext',t.toFixed(2)+' seconds');
      const bounds=session?.range;
      const outside=screen!=='review' || Boolean(bounds && (t<bounds.start-.001 || t>bounds.end+.001));
      const frame=outside ? null : M.sample(session?.frames??[],t);
      const sampleIndex=session ? V.lowerBound(session.frames,t,f=>f.t) : 0;
      const movement=M.motionAt(session?.motion??[],frame,t,metadata.width/metadata.height);
      const active=outside ? [] : M.contactAt(session?.contacts??[],t===bounds?.end ? t-.0001:t);
      const sample=outside ? {} : viewSample(t,active);
      const fit=frame?.image?sample.pose:null;
      const pose=fit?.quality>=.3 && fit.boneError<=4.5 ? fit:null;
      let forces=fit?sample.forces:null;
      if(forces?.balance && frame.kind==='interpolated' && (movement?.speed==null || movement.speed>.15)) {
        forces={status:'No static estimate between these frames'};
      }
      const status=screen!=='review'?'':frame?.image ? ' · '+(frame.kind==='observed'?'Tracked sample '+(sampleIndex+1):frame.kind==='interpolated'?'Interpolated pose':'Nearest sample') :
        outside ? ' · Outside analyzed range' : session ? ' · No tracked pose' : '';
      $('time').textContent=t.toFixed(3)+' / '+metadata.duration.toFixed(3)+' s'+status;
      $('time').title=meta.presented?'Decoded frame timestamp':'Video seek time';
      const stepStatus=$('step-status');
      if(meta.sampled) {stepStatus.textContent='Stepped by sample time';stepStatus.hidden=false;}
      else if(stepStatus.textContent!=='Finding frame…') stepStatus.hidden=true;
      $('fit').textContent=pose?'Estimated from video · Fit quality '+Math.round(pose.quality*100)+'/100 · '+pose.fitError.toFixed(1)+' in model adjustment':
        fit?'3D fit hidden · Low confidence or inconsistent limb lengths.':
        calibration?'No usable 3D fit at this time.':'Mark board corners to align the estimated body with the wall.';
      $('balance').textContent=forces ? forces.status+(forces.balance?' at '+sample.t.toFixed(2)+' s':'')+
        (forces.residual?' · '+forces.residual:'') : 'No force estimate at this time.';
      const center=movement?.center;
      let phase=movement?.speed==null?'Motion unclear':movement.speed<.035?'Steady':movement.speed<.15?'Weight shift':'Fast motion';
      const matching=active.some((c,i)=>active.slice(0,i).some(other=>other.id===c.id));
      if(matching) phase+=' · Matched hold';
      if(active.length && session?.stances?.length){
        const index=V.lowerBound(session.stances,t,s=>s.end);
        const stance=session.stances[index]?.end===t ? session.stances[index+1]:session.stances[index];
        if(stance) phase+=' · Stance '+(stance.end-stance.start).toFixed(2)+' s';
      }
      $('movement').textContent=center ? phase+' · Projected COM '+(center.x*100).toFixed(1)+'%, '+(center.y*100).toFixed(1)+'%'+
        (movement.speed==null?'':' · '+(movement.speed*100).toFixed(1)+'% image height/s') : 'No tracked center of mass at this time.';
      const angles=movement?.angles;
      $('angles').textContent=frame?.world && angles ? Object.entries(angles).map(([key,value])=>{
        const name=key.replace(/([A-Z])/g,' $1').toLowerCase();
        return name+' '+(value==null?'—':Math.round(value)+'°');
      }).join(' · ') : '';
      const balance=forces?.balance;
      const onHold=$('force-side').value==='hold';
      const proposed=selectedMoment && t>=selectedMoment.start && t<=selectedMoment.end ? comparison?.option?.holdId : null;
      const routeKey=resultsRevision+':'+active.map(c=>c.limb+c.id).join(',')+':'+(proposed??'');
      if(routeKey!==activeKey){
        activeKey=routeKey;
        activeRoute={holds:active.map(c=>({id:c.id,role:c.limb.endsWith('Foot')?8:6}))};
        if(proposed && !active.some(c=>c.id===proposed)) activeRoute.holds.push({id:proposed,role:8});
      }
      const list=$('live-contacts');
      const listKey=routeKey+':'+onHold;
      if(list.dataset.key!==listKey){
        list.dataset.key=listKey; list.replaceChildren();
        for(const c of active){
          const item=document.createElement('li'), button=seekButton(label[c.limb]+' #'+c.id,c.start);
          button.addEventListener('click',()=>{showContactEditor();editDefaults(c);});
          const text=document.createElement('span');
          text.dataset.limb=c.limb; item.append(button,text); list.append(item);
        }
        if(!active.length){
          const item=document.createElement('li');item.textContent='No active contacts at this time.';list.append(item);
        }
      }
      for(const [i,c] of active.entries()){
        const force=balance?.contacts.find(p=>p.limb===c.limb)?.force;
        const sign=onHold?-1:1;
        list.children[i].lastElementChild.textContent=' '+(c.source==='manual'?'Reviewed':Review.trusted(c)?'Estimated contact':'Needs review')+
          ' · '+(c.end-c.start).toFixed(2)+' s'+
          (force?' · '+modelLoad(Math.hypot(force.x,force.y,force.z))+' · x/y/z (BW) '+
          [force.x,force.y,force.z].map(x=>(x*sign).toFixed(2)).join(' / '):'');
      }
      const arrows=$('show-forces').checked;
      const rendered=pose && $('show-pose').checked?pose:null;
      if(!$('spatial').hidden && !canvas.hidden) view3D?.update(activeRoute,proposed,rendered,pose && (arrows && balance || $('show-com').checked) ? {
        center:pose.diagnostics.centerOfMass, gravity:arrows ? balance?.gravity : null,
        contacts:arrows ? balance?.contacts??[] : [], analysis:true,onHold,hideCenter:!$('show-com').checked,
      }:null);
      drawFlat(active,pose,proposed);
      drawVideo(frame,movement,active,t);
    }
    syncMode();
    return {open,close};
  }
  root.ClimbGenAnalysisUI={init};
})(globalThis);

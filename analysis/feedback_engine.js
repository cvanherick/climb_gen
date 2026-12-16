/* Coaching rules report observations and offer experiments. */
(function(root){
  const M=root.ClimbGenAnalysisModel || require('./analysis_model');
  function analyze(frames, measurements, contacts, calibrated, aspect=1) {
    const events=[];
    const add=(category,start,end,confidence,observation,suggestion)=>{
      if (events.some(e=>e.category===category && start<e.end+.4 && end>e.start-.4)) return;
      events.push({category,start,end,confidence,observation,suggestion});
    };
    const activeAt=i=>M.contactAt(contacts,frames[i].t);
    let lastSupport, swingStart, restStart, restQuality,restEnd;
    const finishPause=()=>{
      if (restStart!=null && restEnd-restStart>=3.75) add('Long pause',restStart,restEnd,restQuality,
        'Your projected center of mass stays nearly still for '+(restEnd-restStart).toFixed(1)+' seconds.',
        'If you were deciding between holds, rehearse the next grip and foot placement before starting.');
      restStart=restQuality=restEnd=undefined;
    };
    for (let i=0;i<frames.length;i++) {
      const {t,image}=frames[i], row=measurements[i];
      const usable=image && row?.center?.confidence>=.58;
      if (!usable || (i && t-frames[i-1].t>.21)) {
        finishPause(); lastSupport=swingStart=undefined;
        if(!usable)continue;
      }
      const contactsNow=activeAt(i), active=contactsNow.filter(M.reliableContact);
      const feet=active.filter(c=>c.limb.endsWith('Foot'));
      const hand=active.find(c=>c.limb.endsWith('Hand'));
      const visibleFeet=Math.min(M.confidence(image.leftFoot),M.confidence(image.rightFoot));
      if (visibleFeet<.55 || contactsNow.some(c=>c.limb.endsWith('Foot') && !M.reliableContact(c))) {
        lastSupport=swingStart=undefined;
      } else if (feet.length) {
        if (swingStart && t-swingStart.time>=.22 && t-swingStart.time<=2.5 && swingStart.distance>.021) {
          add('Possible foot cut',swingStart.time,t,Math.min(swingStart.quality,visibleFeet),
            'No foothold was detected for '+(t-swingStart.time).toFixed(1)+' s while a hand appeared to stay on the board.',
            'Try keeping pressure through the toes and bringing your hips closer before the reach.');
        }
        lastSupport={time:t,image,feet};
        swingStart=undefined;
      } else if (calibrated && lastSupport && t-lastSupport.time<.32 && !swingStart && hand) {
        swingStart={...lastSupport,time:t,distance:0,quality:.7};
        lastSupport=undefined;
      }
      if (swingStart) {
        if (!hand || t-swingStart.time>2.5) swingStart=undefined;
        else {
          const distance=({limb})=>Math.hypot((image[limb].x-swingStart.image[limb].x)*aspect,image[limb].y-swingStart.image[limb].y);
          swingStart.distance=Math.max(swingStart.distance,Math.min(...swingStart.feet.map(distance)));
          swingStart.quality=Math.min(swingStart.quality,visibleFeet,hand.confidence??1);
        }
      }
      if (active.length>=2 && row.speed!=null && row.speed<.025 && hand) {
        restStart??=t; restEnd=t; restQuality=Math.min(restQuality??.75,row.center.confidence);
      } else finishPause();
      const past=measurements[Math.max(0,i-6)];
      if (row.pelvis && past?.pelvis && t-past.t>.38 && t-past.t<=.75 && row.speed>.13 &&
          Math.abs(row.pelvis.x-past.pelvis.x)*aspect>.10 && M.observedBetween(frames,'pelvis',past.t,t)) {
        add('Lateral hip swing',past.t,t,Math.min(.78,row.center.confidence),
          'Your hips move '+(row.pelvis.x>past.pelvis.x?'right':'left')+' by about '+Math.round(100*Math.abs(row.pelvis.x-past.pelvis.x))+'% of the frame width in '+(t-past.t).toFixed(1)+' s.',
          'Compare the move with a deliberate hip turn and a more stable opposite foot.');
      }
      if (row.acceleration && row.speed>.12 && Math.hypot(row.acceleration.x*aspect,row.acceleration.y)>.85) {
        add('Abrupt COM change',Math.max(0,t-.18),t+.18,Math.min(.72,row.center.confidence),
          'The projected center of mass changes speed abruptly.',
          'Compare this attempt with a smoother weight shift before releasing the moving limb.');
      }
    }
    finishPause();
    for (const limb of M.limbs) {
      const name=limb.replace('Hand',' hand').replace('Foot',' foot');
      const sequence=contacts.filter(c=>c.limb===limb).sort((a,b)=>a.start-b.start);
      const supported=group=>group.every(M.reliableContact) && (!frames.length ||
        M.observedBetween(frames,limb,group[0].end,group.at(-1).start));
      for (let i=1;i<sequence.length;i++) {
        const a=sequence[i-1],b=sequence[i],c=sequence[i+1];
        if (a.id===b.id && b.start-a.end>.09 && b.start-a.end<.65 && limb.endsWith('Hand') && supported([a,b])) {
          add('Possible regrip',a.end,b.start,Math.min(.71,a.confidence,b.confidence),
            'Your '+name+' appears to return to #'+b.id+' after '+(b.start-a.end).toFixed(2)+' s.',
            'Compare where your fingers arrive with where they settle.');
        }
        if (c && c.id===a.id && b.id!==a.id && c.start-a.end<2.5 && supported([a,b,c])) {
          add('Contact reversal',a.end,c.start,Math.min(.74,a.confidence,b.confidence,c.confidence),
            'Your '+name+' appears to go from #'+a.id+' to #'+b.id+' and back.',
            'Try planning the intermediate placement from the start. Review the footage to see whether it was deliberate.');
        }
      }
      for (let i=3;i<sequence.length;i++) {
        const recent=sequence.slice(i-3,i+1);
        if (recent.at(-1).start-recent[0].start>2.8 || !supported(recent)) continue;
        const repeated=recent[0].id!==recent[1].id && recent[0].id===recent[2].id && recent[1].id===recent[3].id;
        add(repeated?'Repeated contact pattern':'Rapid contact adjustments',recent[0].start,recent.at(-1).start,
          Math.min(.75,...recent.map(c=>c.confidence)),
          repeated?'The same two estimated placements alternate twice.':'This limb changes or re-establishes contact several times in a short window.',
          'Review what changed between placements and try a more deliberate first contact.');
      }
    }
    return events.sort((a,b)=>a.start-b.start).slice(0,60);
  }
  root.ClimbGenFeedback={analyze};
  if(typeof module==='object' && module.exports) module.exports={analyze};
})(globalThis);

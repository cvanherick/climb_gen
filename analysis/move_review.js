/* Link contact transitions and coaching observations to reviewable clip ranges. */
(function (root) {
  const M = root.ClimbGenAnalysisModel || require('./analysis_model');
  const trusted = M.reliableContact;

  // One visual checkpoint that works even without reliable hold IDs.
  // Only compare consecutive, clearly tracked hip and shoulder samples.
  function hipRise(frames,start,end) {
    let first=0, best=null;
    for(let i=0;i<frames.length;i++) {
      const {t,image}=frames[i];
      if(t<start || t>end || Math.min(M.confidence(image?.pelvis),M.confidence(image?.neck))<.65) {
        first=i+1;
        continue;
      }
      if(i>first) {
        const prev=frames[i-1];
        const dt=t-prev.t;
        if(dt>.21 || Math.abs(image.pelvis.y-prev.image.pelvis.y)>.8*dt) first=i;
      }
      while(first<i && t-frames[first].t>1)first++;
      const a=frames[first], dt=t-a.t;
      const rise=a.image.pelvis.y-image.pelvis.y;
      if(dt<.78 || i-first<5 || rise<.05 || rise<=(best?.rise??0) ||
          a.image.neck.y-image.neck.y<.4*rise) continue;
      best={first,last:i,dt,rise};
    }
    if(!best)return null;
    const time=frames[best.first].t, arrival=frames[best.last].t;
    return {key:'hip-rise',type:'rise',time,arrival,confidence:'estimated',
      start:Math.max(start,time-.35),end:Math.min(end,arrival+.4),
      path:frames.slice(best.first,best.last+1).map(f=>f.image.pelvis),
      notes:[{category:'Hip rise',
        observation:'The mint line traces your hips rising about '+Math.round(best.rise*100)+'% of the frame height in '+best.dt.toFixed(1)+' s.',
        suggestion:'Watch at half speed. Do your legs start to straighten before or after you pull with your arms?'}]};
  }

  function moments({ contacts = [], events = [], start, end, frames }) {
    const result = [];
    const attached = new Set();
    for (const limb of M.limbs.filter(id => id.endsWith('Hand'))) {
      const ordered = contacts.filter(c => c.limb === limb).sort((a, b) => a.start - b.start);
      for (let i = 1; i < ordered.length; i++) {
        const from = ordered[i - 1], to = ordered[i];
        if (from.id === to.id || to.start - from.end > 1.8 || from.end <= start || to.start >= end) continue;
        const setupTime = Math.max(start, from.start, from.end - .06);
        const landingTime = Math.min(to.end - .001, to.start + .04);
        const setup = M.contactAt(contacts, setupTime);
        const landing = M.contactAt(contacts, landingTime);
        const notes = events.filter(event => event.start <= to.start + .48 && event.end >= from.end - .32);
        notes.forEach(note => attached.add(note));
        const tracked = !frames || M.observedBetween(frames, limb, setupTime, landingTime);
        const confidence = tracked && trusted(from) && trusted(to) && setup.some(c => c.limb !== limb && trusted(c))
          ? from.source === 'manual' && to.source === 'manual' ? 'reviewed' : 'estimated'
          : 'uncertain';
        result.push({
          key: limb + ':' + to.start.toFixed(3) + ':' + to.id, type: 'move', time: setupTime, arrival: to.start,
          start: Math.max(start, from.end - .7), end: Math.min(end, Math.max(to.start + .45, from.end + .45)),
          limb, from, to, setup, landing, notes, confidence,
        });
      }
    }
    for (const [index, note] of events.entries()) {
      if (attached.has(note)) continue;
      const time = Math.max(start, note.start);
      if (time >= end || note.end <= start) continue;
      result.push({ key: 'note:' + index, type: 'note', time,
        start: Math.max(start, note.start - .4), end: Math.min(end, Math.max(note.end + .4, time + .5)),
        notes: [note], confidence: 'estimated' });
    }
    const rise=frames && hipRise(frames,start,end);
    const ordered=result.sort((a,b)=>(a.arrival??a.time)-(b.arrival??b.time)).slice(0,80);
    if(rise) {
      const index=ordered.findIndex(m=>(m.arrival??m.time)>rise.arrival);
      ordered.splice(index<0?ordered.length:index,0,rise);
    }
    return ordered;
  }

  function comparisonRequest(moment, allContacts) {
    if (moment?.type !== 'move' || moment.confidence === 'uncertain'
      || !trusted(moment.to) || !M.limbs.every(limb => moment.setup.some(c => c.limb === limb && trusted(c)))) return null;
    const contacts = Object.fromEntries(moment.setup.map(c => [c.limb, String(c.id)]));
    const footholds = [...new Set(allContacts.filter(c => c.limb.endsWith('Foot') && trusted(c)).map(c => String(c.id)))];
    const seenAlternatives = new Set(Object.values(contacts));
    if (!footholds.some(id => !seenAlternatives.has(id) && id !== String(moment.to.id))) return null;
    return { contacts, hand: moment.limb, target: String(moment.to.id), footholds };
  }

  const api = { moments, trusted, comparisonRequest };
  root.ClimbGenMoveReview = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);

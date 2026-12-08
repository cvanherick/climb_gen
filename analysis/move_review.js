/* Link contact transitions and coaching observations to reviewable clip ranges. */
(function (root) {
  const M = root.ClimbGenAnalysisModel || require('./analysis_model');
  const trusted = M.reliableContact;

  function moments({ contacts = [], events = [], start, end }) {
    const result = [];
    const attached = new Set();
    for (const limb of M.limbs.filter(id => id.endsWith('Hand'))) {
      const ordered = contacts.filter(c => c.limb === limb).sort((a, b) => a.start - b.start);
      for (let i = 1; i < ordered.length; i++) {
        const from = ordered[i - 1], to = ordered[i];
        if (from.id === to.id || to.start - from.end > 1.8 || to.start < start || to.start >= end) continue;
        const setupTime = Math.max(from.start, from.end - .06);
        const landingTime = Math.min(to.end - .001, to.start + .04);
        const setup = M.contactAt(contacts, setupTime);
        const landing = M.contactAt(contacts, landingTime);
        const notes = events.filter(event => event.start <= to.start + .48 && event.end >= from.end - .32);
        notes.forEach(note => attached.add(note));
        const confidence = trusted(from) && trusted(to) && setup.some(c => c.limb !== limb && trusted(c))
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
      if (time >= end) continue;
      result.push({ key: 'note:' + index, type: 'note', time,
        start: Math.max(start, note.start - .4), end: Math.min(end, Math.max(note.end + .4, time + .5)),
        notes: [note], confidence: 'estimated' });
    }
    return result.sort((a, b) => (a.arrival ?? a.time) - (b.arrival ?? b.time)).slice(0, 80);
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

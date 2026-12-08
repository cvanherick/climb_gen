/* Per-hold force vectors: the direction a hand pulls each hold, a tolerance
   cone, grip type, relative strength and hand/foot kind. The data is produced
   locally (local/hold_vectors/, git-ignored) and is loaded at runtime only on
   the developer's machine or by import; nothing here bundles it. */
(function (root) {
  const STORAGE_KEY = 'climbgen-hold-vectors-v1';
  const DISABLED_KEY = 'climbgen-hold-vectors-disabled';
  const VECTOR_URL = './local/hold_vectors/tb2_mirror_force_vectors.json';
  const GRIPS = new Set(['edge', 'jug', 'pinch', 'sloper', 'pocket', 'foot']);
  const KINDS = new Set(['hand', 'foot']);

  const lookup = (placements, id) => placements instanceof Map
    ? placements.get(String(id)) || placements.get(Number(id))
    : Array.isArray(placements) ? placements.find((p) => String(p.id) === String(id)) : placements?.[id];

  function isVectorDocument(doc) {
    return Boolean(doc && typeof doc === 'object' && doc.holds && typeof doc.holds === 'object' && !Array.isArray(doc.holds)
      && Object.values(doc.holds).some((h) => h && 'pull_x' in h));
  }

  /* Validate a force-vector document against the installed placements and
     return {byId, source, counts, labels}. Throws on any mismatch so a stale or
     foreign file is never half-applied. */
  function normalize(doc, placements, source = 'vectors-imported') {
    if (!isVectorDocument(doc)) throw new Error('Expected a force-vector file with a "holds" object of pull vectors.');
    const byId = {};
    const counts = { holds: 0, hand: 0, foot: 0, labelled: 0, secondDirection: 0 };
    for (const [id, h] of Object.entries(doc.holds)) {
      const p = lookup(placements, id);
      if (!p) throw new Error(`Force vector for unknown hold #${id}`);
      if (Math.abs(h.x - p.x) > 0.01 || Math.abs(h.y - p.y) > 0.01) throw new Error(`Force vector coordinates differ for #${id}`);
      const norm = Math.hypot(h.pull_x, h.pull_y);
      if (!Number.isFinite(norm) || norm < 0.01) throw new Error(`Invalid pull direction for #${id}`);
      if (!KINDS.has(h.kind)) throw new Error(`Invalid hand/foot kind for #${id}`);
      if (h.strength != null && !(Number.isFinite(h.strength) && h.strength >= 0 && h.strength <= 1)) throw new Error(`Invalid strength for #${id}`);
      const tolerance = h.tolerance_deg == null ? 60 : Number(h.tolerance_deg);
      if (!(tolerance > 0 && tolerance < 180)) throw new Error(`Invalid tolerance for #${id}`);
      let pull2 = null;
      if (h.pull_angle_2 != null) {
        if (!Number.isFinite(h.pull_angle_2)) throw new Error(`Invalid second direction for #${id}`);
        const a = h.pull_angle_2 * Math.PI / 180;
        pull2 = { x: Math.sin(a), y: Math.cos(a) };
        counts.secondDirection++;
      }
      byId[String(id)] = {
        // Board coordinates, y up the wall: the direction the climber pulls the hold.
        pull: { x: h.pull_x / norm, y: h.pull_y / norm },
        pull2,
        toleranceDeg: tolerance,
        gripType: GRIPS.has(h.grip_type) ? h.grip_type : 'edge',
        strength: h.strength ?? null,
        kind: h.kind,
        labelled: h.labelled === true,
      };
      counts.holds++;
      counts[h.kind]++;
      if (h.labelled === true) counts.labelled++;
    }
    const labels = doc._meta?.labels;
    return { byId, source, counts, labels: labels ? { reviewed: labels.shapes_reviewed ?? null, shapes: labels.base_shapes ?? null, updated: labels.updated ?? null } : null };
  }

  function toStorage(vectors) {
    return JSON.stringify({ version: 1, source: vectors.source, counts: vectors.counts, byId: vectors.byId });
  }

  function fromStorage(text, placements) {
    const stored = JSON.parse(text);
    if (stored?.version !== 1 || !stored.byId) throw new Error('Saved force vectors have an unknown format.');
    for (const [id, v] of Object.entries(stored.byId)) {
      if (!lookup(placements, id) || !Number.isFinite(v?.pull?.x) || !Number.isFinite(v?.pull?.y) || !KINDS.has(v.kind)) {
        throw new Error(`Saved force vector for #${id} is invalid.`);
      }
    }
    return { byId: stored.byId, source: stored.source === 'vectors-local' ? 'vectors-local' : 'vectors-imported', counts: stored.counts };
  }

  /* Fetch the git-ignored local file when the app is served from this machine.
     Resolves to the parsed document, or null (never throws): file:// pages,
     GitHub Pages, a missing file and invalid JSON all quietly fall back. */
  async function fetchLocal({ fetchImpl = root.fetch, location = root.location, timeoutMs = 1500 } = {}) {
    try {
      if (typeof fetchImpl !== 'function' || !location) return null;
      if (!/^https?:$/.test(location.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return null;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const response = await fetchImpl(VECTOR_URL, { cache: 'no-store', signal: controller?.signal });
        if (!response?.ok) return null;
        const doc = await response.json();
        return isVectorDocument(doc) ? doc : null;
      } finally { if (timer) clearTimeout(timer); }
    } catch (_) { return null; }
  }

  // A future bundled copy (data/tb2-hold-vectors.js) would define this global.
  const bundled = () => root.CLIMBGEN_HOLD_VECTORS || null;

  const api = { STORAGE_KEY, DISABLED_KEY, VECTOR_URL, isVectorDocument, normalize, toStorage, fromStorage, fetchLocal, bundled };
  root.ClimbGenHoldVectors = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);

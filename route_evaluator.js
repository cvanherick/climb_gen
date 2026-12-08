/* Lightweight inference for a learned TB2 grade and community-quality model. */
(function attach(root, factory) {
  const spectrum = root.ClimbGenHoldSpectrum || (typeof require === 'function' ? require('./hold_spectrum') : null);
  const api = factory(() => root?.CLIMBGEN_ROUTE_EVALUATOR || null, spectrum);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ClimbGenRouteEvaluator = api;
})(typeof globalThis === 'object' ? globalThis : this, (getModel, spectrum) => {
  const FEATURE_NAMES = ['starts', 'hands', 'finishes', 'feet', 'handMeanX', 'handMeanY', 'handSpanX', 'handSpanY', 'routeMeanX', 'routeMeanY', 'routeSpanX', 'routeSpanY', 'handPairMean', 'nearestMean', 'finishProgress', 'bboxDensity', ...(spectrum?.FEATURE_NAMES || [])];
  const MOVEMENT_NAMES = ['inferredReachMean', 'inferredReachPeak', 'inferredReachSpread',
    'inferredLateralMean', 'inferredTurns', 'inferredCruxDemand', 'inferredFootGap'];
  FEATURE_NAMES.push(...MOVEMENT_NAMES);
  const rootSpectrum = id => globalThis.CLIMBGEN_HOLD_SPECTRUM?.holds?.[id];

  function movementFeatures(starts, hands, feet) {
    if (!starts.length || !hands.length) return MOVEMENT_NAMES.map(() => 0);
    const anchors = [...starts].sort((a, b) => a.x - b.x || a.y - b.y);
    let left = anchors[0], right = anchors.at(-1), priorX = (left.x + right.x) / 2;
    let priorDx = 0, turns = 0;
    const distances = [], sideways = [], effort = [], footGaps = [];
    const ordered = [...hands].sort((a, b) => a.role - b.role || a.y - b.y || a.x - b.x);
    for (const point of ordered) {
      const dl = Math.hypot(point.x - left.x, point.y - left.y), dr = Math.hypot(point.x - right.x, point.y - right.y);
      const reach = Math.min(dl, dr), dx = point.x - priorX;
      const footGap = Math.min(48, ...feet.filter(foot => foot.y <= point.y - 8)
        .map(foot => Math.hypot(.8 * (foot.x - point.x), .65 * (foot.y - point.y + 24))));
      const tier = point.difficulty?.handTier ?? 1;
      distances.push(reach); sideways.push(Math.abs(dx)); footGaps.push(footGap);
      effort.push(.56 * Math.min(reach / 45, 1.6) + .29 * tier / 3 + .15 * footGap / 48);
      if (dx * priorDx < -48) turns++;
      if (dl < dr || (dl === dr && point.x <= (left.x + right.x) / 2)) left = point;
      else right = point;
      priorDx = dx;
      priorX = point.x;
    }
    const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
    const average = mean(distances);
    return [average, Math.max(...distances), Math.sqrt(mean(distances.map(d => (d - average) ** 2))),
      mean(sideways), turns / ordered.length, Math.max(...effort), mean(footGaps)];
  }

  function featureVector(holds, placements) {
    const lookup = (id) => placements instanceof Map ? placements.get(String(id)) || placements.get(id) : placements?.[String(id)];
    const points = (holds || []).map((entry) => {
      const id = Array.isArray(entry) ? entry[0] : entry.id;
      const role = Number(Array.isArray(entry) ? entry[1] : entry.role);
      const position = lookup(id);
      return position ? { x: Number(position.x), y: Number(position.y), role,
        difficulty: position.difficulty ?? rootSpectrum(id) } : null;
    }).filter((point) => point && Number.isFinite(point.x) && Number.isFinite(point.y));
    const starts = points.filter((p) => p.role === 5), hands = points.filter((p) => p.role === 6 || p.role === 7);
    const finishes = points.filter((p) => p.role === 7), feet = points.filter((p) => p.role === 8);
    const active = points.filter((p) => p.role === 5 || p.role === 6 || p.role === 7);
    const mean = (items, key) => items.length ? items.reduce((sum, p) => sum + p[key], 0) / items.length : 0;
    const span = (items, key) => items.length ? Math.max(...items.map((p) => p[key])) - Math.min(...items.map((p) => p[key])) : 0;
    let pairTotal = 0, pairCount = 0;
    for (let i = 0; i < hands.length; i++) for (let j = i + 1; j < hands.length; j++) { pairTotal += Math.hypot(hands[i].x - hands[j].x, hands[i].y - hands[j].y); pairCount++; }
    const nearestDistances = hands.map((p, i) => {
      const distances = hands.filter((_, j) => j !== i).map((q) => Math.hypot(p.x - q.x, p.y - q.y));
      return distances.length ? Math.min(...distances) : NaN;
    }).filter(Number.isFinite);
    const bboxArea = Math.max(1, span(active, 'x') * span(active, 'y'));
    return [starts.length, hands.length, finishes.length, feet.length, mean(hands, 'x'), mean(hands, 'y'), span(hands, 'x'), span(hands, 'y'), mean(active, 'x'), mean(active, 'y'), span(active, 'x'), span(active, 'y'), pairCount ? pairTotal / pairCount : 0, nearestDistances.length ? nearestDistances.reduce((a, b) => a + b, 0) / nearestDistances.length : 0, mean(finishes, 'y') - mean(starts, 'y'), points.length / bboxArea, ...(spectrum?.routeFeatures(holds, placements) || []), ...movementFeatures(starts, hands, feet)];
  }
  function create(model = getModel()) {
    if (!model?.featureNames || !model?.gradeWeights || !model?.qualityWeights) return null;
    if (!model.featureNames.length || model.featureNames.some((name, i) => name !== FEATURE_NAMES[i])) return null;
    const gradeLabels = model.gradeLabels || [];
    function predict(holds, placements) {
      const raw = featureVector(holds, placements).slice(0, model.featureNames.length);
      const x = raw.map((value, index) => (value - model.featureMean[index]) / model.featureScale[index]);
      const logits = model.gradeWeights.map((weights, i) => weights.reduce((sum, weight, j) => sum + weight * x[j], model.gradeBias[i]));
      const maxLogit = Math.max(...logits), exp = logits.map((value) => Math.exp(value - maxLogit));
      const total = exp.reduce((a, b) => a + b, 0) || 1;
      const probabilities = exp.map((value) => value / total);
      const expectedGrade = probabilities.reduce((sum, probability, index) => sum + probability * Number(gradeLabels[index].slice(1)), 0);
      const quality = Math.max(1, Math.min(5, model.qualityBias + model.qualityWeights.reduce((sum, weight, index) => sum + weight * x[index], 0)));
      return { predictedGrade: `V${Math.max(0, Math.min(11, Math.round(expectedGrade)))}`, expectedGrade, quality, gradeProbabilities: Object.fromEntries(gradeLabels.map((grade, i) => [grade, probabilities[i]])) };
    }
    function score(holds, placements, targetGrade) {
      const prediction = predict(holds, placements);
      const target = /^V(?:[0-9]|10|11)$/.test(String(targetGrade)) ? Number(String(targetGrade).slice(1)) : prediction.expectedGrade;
      return { ...prediction, rankScore: prediction.quality - 0.85 * Math.abs(prediction.expectedGrade - target) };
    }
    return { predict, score, featureVector, metadata: model.metadata || {} };
  }
  return { create, featureVector };
});

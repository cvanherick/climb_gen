/* Extract optional training-only hand orders from the real four-limb planner. */
const fs = require('node:fs');
const { load } = require('./beta_fixture');
const Planner = require('../planner');

const [, , corpusFile, output, perGrade = '4'] = process.argv;
if (!corpusFile || !output) throw new Error('Usage: node scripts/transformer_planner_orders.cjs corpus.json orders.json [per grade]');
const { train } = JSON.parse(fs.readFileSync(corpusFile, 'utf8'));
const { holdMap } = load();
const indexed = {};
let attempted = 0, differing = 0;
for (let grade = 0; grade < 12; grade++) {
  const rows = train.filter(r => r.grade === grade)
    .sort((a, b) => b.quality - a.quality || a.key.localeCompare(b.key));
  for (const row of rows.slice(0, Number(perGrade))) {
    attempted++;
    const holds = row.holds.map(([id, role]) => ({ id, role }));
    const result = Planner.plan({ holds }, holdMap, { beamWidth: 17, maxExpanded: 280, numAlternatives: 2 });
    if (!result.ok) continue;
    const order = [...new Set(result.steps.filter(step => step.role === 6 && step.limb.endsWith('Hand')).map(step => Number(step.id)))];
    if (order.length !== holds.filter(h => h.role === 6).length) continue;
    indexed[row.key] = order;
    const heuristicOrders = row.orders.map(([line]) => line.filter(([, role]) => role === 1).map(([index]) => [...holdMap.values()][index].id));
    differing += Number(!heuristicOrders.some(line => line.join() === order.join()));
  }
}
fs.writeFileSync(output, JSON.stringify(indexed));
console.log(`Planner completed ${Object.keys(indexed).length}/${attempted} training routes; ${differing} orders differed from the geometric alternatives.`);

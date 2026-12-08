/* Compare fixed batches through the same grade evaluator and contact planner.
   Input is a JSON array of /api/candidates responses enriched with mode, style,
   name, sequence and timeMs so inference can be timed independently. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { load } = require('./beta_fixture');
const { plan } = require('../planner');
require('../data/tb2-setting-data');
const Evaluator = require('../route_evaluator');
const modelContext = { window: {} };
vm.runInNewContext(fs.readFileSync(require.resolve('../data/tb2-route-evaluator.js'), 'utf8'), modelContext);
const evaluator = Evaluator.create(modelContext.window.CLIMBGEN_ROUTE_EVALUATOR);
if (!evaluator) throw new Error('The TB2 evaluator weights do not match this build.');

const [fixture, generatorPath, budget] = process.argv.slice(2);
if (!fixture) throw new Error('Usage: node scripts/benchmark_generation.cjs batches.json [route_generator.js] [expanded states]');
const Current = require('../route_generator');
const Generator = generatorPath ? require(path.resolve(generatorPath)) : Current;
const { data, holdMap } = load();
for (const placement of data.placements) Object.assign(placement, holdMap.get(String(placement.id)));
const rows = JSON.parse(fs.readFileSync(fixture, 'utf8'));
const mean = rows => rows.reduce((sum, value) => sum + value, 0) / Math.max(1, rows.length);

async function benchmark() {
  const results = [];
  const maxExpanded = Number(budget) || 500;
  for (const row of rows) {
    const generator = Generator.create(data, { salt: 'tb2-model-benchmark', placements: holdMap, evaluator });
    const started = performance.now();
    let proposals = row.candidates;
    if (row.template) {
      proposals = [];
      for (let i = 0; i < 12; i++) {
        try {
          const draft = generator.generate({ ...row, sequence: 100 * row.sequence + i },
            { composeLine: false, rememberResult: false, seedKind: 'template', reserve: false });
          proposals.push({ holds: draft.holds, model: 'template' });
        } catch (error) {
          if (error.code !== 'NO_CANDIDATE') throw error;
        }
      }
    }
    let candidate, checked = 0, playable = 0;
    try {
      candidate = await generator.generatePlayable(row, (variant) => {
        checked++;
        const holds = variant.holds.map(([id, role]) => ({ id, role }));
        const beta = plan({ holds }, holdMap, {
          maxExpanded, beamWidth: 24, maxDepth: 24, style: row.style, movementIntent: variant.source.movementIntent,
          allowSkipping: true, requiredHandIds: variant.source.cruxHolds,
        });
        playable += Number(beta.ok);
        return beta;
      }, { maxChecks: row.checks ?? 6, styleCandidates: 2, modelCandidates: proposals, requireModel: true });
    } catch (error) {
      if (!error.message.startsWith('Could not find a beta-plannable variant')) throw error;
    }
    console.error(`${row.mode} ${row.grade} ${row.style}: ${playable}/${checked} playable${candidate ? `, selected ${candidate.source.model}` : ''}`);
    results.push({ mode: row.mode, grade: row.grade, style: row.style, inferenceMs: row.timeMs,
      betaMs: performance.now() - started, checked, playable, source: candidate?.source.model,
      candidateHolds: proposals.map(row => row.holds), holds: candidate?.holds,
      plannedHands: candidate?.betaPlan?.steps.filter(step => step.limb.endsWith('Hand')).map(step => step.id),
      styleMatched: candidate?.styleMatched, styleFit: candidate?.styleFit, movementFit: candidate?.movementFit,
      quality: candidate?.evaluation?.quality, gradeError: candidate && Math.abs(candidate.evaluation.expectedGrade - Number(row.grade.slice(1))),
      settingScore: candidate && Current.forerun(candidate.holds, holdMap, candidate.betaPlan, row.style, row.grade).score,
    });
  }
  for (const mode of new Set(rows.map(row => row.mode))) {
    const cases = results.filter(result => result.mode === mode);
    const successes = cases.filter(result => result.source);
    const specific = cases.filter(result => result.style !== 'any');
    console.log(JSON.stringify({ mode, cases: cases.length, solved: successes.length,
      requestedStyles: specific.length, stylesMatched: specific.filter(result => result.styleMatched).length,
      meanStyleFit: mean(specific.map(result => result.styleFit ?? 0)),
      meanGradeError: mean(successes.map(result => result.gradeError)),
      meanEstimatedQuality: mean(successes.map(result => result.quality)),
      meanMovementFit: mean(cases.map(result => result.movementFit ?? 0)),
      meanSettingScore: mean(successes.map(result => result.settingScore)),
      meanInferenceMs: mean(cases.map(result => result.inferenceMs)), meanBetaMs: mean(cases.map(result => result.betaMs)),
      candidateChecks: cases.reduce((sum, result) => sum + result.checked, 0),
      playableCandidates: cases.reduce((sum, result) => sum + result.playable, 0),
      winners: Object.fromEntries(['rnn', 'diffusion'].map(model => [model, successes.filter(result => result.source === model).length])),
    }));
  }
  console.log(JSON.stringify(results));
}

benchmark().catch(error => { console.error(error); process.exitCode = 1; });

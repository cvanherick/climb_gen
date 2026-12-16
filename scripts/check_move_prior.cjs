/* Same named requests and planner budget with and without learned motion scoring. */
const {load}=require('./beta_fixture');
global.window=global;
require('../data/tb2-route-evaluator');
require('../data/tb2-transformer-pool');
require('../data/tb2-move-prior');
const Generator=require('../route_generator');
const Planner=require('../planner');
const {data,holdMap}=load();
async function run(enabled) {
  const g=Generator.create(data,{placements:holdMap,movePrior:enabled});
  const rows=[];
  for(const grade of ['V2','V5','V8','V10'])for(const style of Generator.menuStyles) {
    const start=performance.now();
    let checks=0;
    try {
      const result=await g.generatePlayable({name:'Switchback '+grade,grade,style,named:true},variant=>{
        checks++;
        return Planner.plan({holds:variant.holds.map(([id,role])=>({id,role}))},holdMap,{
          maxExpanded:420,beamWidth:24,maxDepth:26,style,movementIntent:variant.source.movementIntent,
          allowFlags:true,allowSkipping:true,requiredHandIds:variant.source.cruxHolds});
      },{maxChecks:style==='dynamic'?10:7,styleCandidates:2,refineFeet:true});
      rows.push({grade,style,checks,signature:result.signature,fit:result.styleFit,matched:result.styleMatched,
        score:result.setting.score,quality:result.evaluation.quality,mae:Math.abs(result.evaluation.expectedGrade-Number(grade.slice(1))),
        ms:Math.round(performance.now()-start),prior:result.source.movePrior});
    }catch(e){
      if(e.code!=='NO_PLAYABLE_CLIMB')throw e;
      rows.push({grade,style,failed:true,checks});
    }
    console.error(grade,style,checks,rows.at(-1).matched);
  }
  const good=rows.filter(r=>!r.failed), requested=good.filter(r=>r.style!=='any');
  const mean=(key,items=good)=>items.reduce((s,r)=>s+r[key],0)/items.length;
  console.log(JSON.stringify({enabled,generated:good.length,matched:requested.filter(r=>r.matched).length,
    styleFit:mean('fit',requested),gradeMAE:mean('mae'),quality:mean('quality'),setting:mean('score'),ms:mean('ms'),rows}));
}
run(process.argv[2]!=='baseline').catch(e=>{console.error(e);process.exitCode=1});

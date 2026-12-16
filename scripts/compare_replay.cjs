/* Export a self-contained, side-by-side replay for blinded review. */
const fs=require('node:fs');
const path=require('node:path');
const Fixture=require('./beta_fixture');
const Planner=require('../planner');
const Board=require('../board_3d');
const Physics=require('../pose_physics');
const Animation=require('../animation');
const {data,holdMap,geometry}=Fixture.load();
const index=Number(process.argv[2]??33);
const route=data.generated[index];
if(!route)throw new Error('Choose a bundled route index from 0 to '+(data.generated.length-1));
const plan=Planner.plan({holds:route.holds.map(([id,role])=>({id,role}))},holdMap,{maxExpanded:500,beamWidth:30,maxDepth:24});
if(!plan.ok)throw new Error(plan.reason);
const outputs=Board.contactPlacements(holdMap,geometry);
const keyframes=Physics.solvePlanSync(plan,outputs);
const keys=['pelvis','neck','head',...['left','right'].flatMap(s=>['Shoulder','Elbow','Hand','Hip','Knee','Foot'].map(k=>s+k))];
const pair=[Animation.create(plan,outputs,{keyframes,procedural:true}),Animation.create(plan,outputs,{keyframes})];
const strides=24;
const moves=plan.steps.map((step,i)=>({label:step.label+' · '+step.movementType,
  tracks:pair.map(timeline=>{
    const segment=timeline.segments[i];
    return Array.from({length:strides+1},(_,j)=>{
      const pose=timeline.sample(segment.start+Math.min(segment.duration-.00001,segment.duration*j/strides)).pose;
      return keys.map(k=>Board.toWorld([pose.points[k].x,pose.points[k].y,pose.depth[k]]).map(x=>Number(x.toFixed(2))));
    });
  })}));
const file=path.resolve(process.argv[3]??'local/motion-review/route-'+index+'.html');
fs.mkdirSync(path.dirname(file),{recursive:true});
const shuffle=index%2;
if(shuffle)for(const move of moves)move.tracks.reverse();
fs.writeFileSync(file,`<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Climbing beta motion comparison</title>
<style>body{font:16px system-ui;background:#20231f;color:#eff0e8;max-width:1080px;margin:32px auto;padding:0 16px}main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}section{background:#292e28;border:1px solid #61685b;padding:12px;border-radius:8px}canvas{width:100%;height:auto}button,select,input{font:inherit;margin:6px}h2{margin:0}@media(max-width:640px){main{grid-template-columns:1fr}}</style>
<h1>Compare climbing motion</h1>
<label>Movement <select id="move"></select></label>
<button id="play">Play</button>
<label>Movement position <input type="range" id="position" min="0" max="${strides}" value="0"></label>
<main><section><h2>Replay A</h2><canvas width="480" height="315" aria-label="Climber from the side and front"></canvas></section>
<section><h2>Replay B</h2><canvas width="480" height="315" aria-label="Climber from the side and front"></canvas></section></main>
<details><summary>Reveal which replay changed</summary>Replay ${shuffle?'A':'B'} uses the updated motion and reference prior.</details>
<script>
const moves=${JSON.stringify(moves)}, keys=${JSON.stringify(keys)}, steps=${strides};
const pairs=[[0,1],[1,2],[3,9],[6,12],[0,6],[0,12],[1,3],[1,9],[3,4],[4,5],[6,7],[7,8],[9,10],[10,11],[12,13],[13,14]];
const move=document.getElementById('move'),pos=document.getElementById('position'),play=document.getElementById('play');
moves.forEach((m,i)=>move.add(new Option((i+1)+' · '+m.label,i)));
const canvases=[...document.querySelectorAll('canvas')];
function draw(){
  const tracks=moves[Number(move.value)].tracks, current=Number(pos.value);
  const all=tracks.flat(2);
  const bounds=[2,0].map(axis=>{
    const xs=all.map(p=>p[axis]),ys=all.map(p=>p[1]);
    return [(Math.min(...xs)+Math.max(...xs))/2,(Math.min(...ys)+Math.max(...ys))/2,
      188/Math.max(Math.max(...xs)-Math.min(...xs),Math.max(...ys)-Math.min(...ys),45)];
  });
  for(const [canvasIndex,canvas] of canvases.entries()){
    const ctx=canvas.getContext('2d'), pose=tracks[canvasIndex][current];
    ctx.fillStyle='#202722';ctx.fillRect(0,0,480,315);
    for(const [view,axis] of [2,0].entries()){
      const [cx,cy,scale]=bounds[view];
      const project=p=>[120+240*view+(p[axis]-cx)*scale,163-(p[1]-cy)*scale];
      function line(a,b,color,width){
        ctx.strokeStyle=color;ctx.lineWidth=width;ctx.lineCap='round';
        ctx.beginPath();ctx.moveTo(...project(a));ctx.lineTo(...project(b));ctx.stroke();
      }
      if(view===0)line([0,0,0],[0,144*Math.cos(40*Math.PI/180),144*Math.sin(40*Math.PI/180)],'#9c977e',3);
      for(const [a,b] of pairs)line(pose[a],pose[b],b===8||b===14?'#e6aef1':b===5||b===11?'#85bcff':'#f7c695',4);
      for(const key of [2,5,8,11,14]){
        ctx.fillStyle=key===2?'#f7c695':key===5||key===11?'#85bcff':'#e6aef1';
        ctx.beginPath();ctx.arc(...project(pose[key]),key===2?6:3,0,Math.PI*2);ctx.fill();
      }
      ctx.fillStyle='#e1e5d6';ctx.font='15px system-ui';ctx.fillText(view?'Front':'Side',14+240*view,25);
    }
  }
}
let timer;
pos.addEventListener('input',draw);
move.addEventListener('change',()=>{pos.value=0;draw();});
play.addEventListener('click',()=>{if(timer){clearInterval(timer);timer=null;play.textContent='Play';return;}
  play.textContent='Pause';timer=setInterval(()=>{pos.value=(Number(pos.value)+1)%(steps+1);draw();},75);
});
draw();
</script>`);
console.log(file);

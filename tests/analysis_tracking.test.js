const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const Video = require('../analysis/video_player');

test('a queued presentation from before a seek cannot stamp the next frame',async()=>{
  const video=Object.assign(new EventTarget(),{currentTime:0,readyState:2,seeking:true});
  let present;
  video.requestVideoFrameCallback=fn=>{present=fn;return 1;};
  const result=Video.seekDecoded(video,1);
  present(0,{mediaTime:0});
  video.seeking=false;
  video.dispatchEvent(new Event('seeked'));
  present(0,{mediaTime:.98});
  assert.deepEqual(await result,{time:.98,presented:true});
});

test('stalled seeks expire and release the pending presentation callback',async()=>{
  let cancelled;
  const video=Object.assign(new EventTarget(),{currentTime:0,readyState:1,
    requestVideoFrameCallback:()=>3,cancelVideoFrameCallback:id=>{cancelled=id;}});
  await assert.rejects(Video.seekDecoded(video,1,null,{timeoutMs:5}),/could not decode/);
  assert.equal(cancelled,3);
});

test('abort while awaiting presentation clears the fallback timer',async()=>{
  const controller=new AbortController();
  const video=Object.assign(new EventTarget(),{currentTime:0,readyState:2,requestVideoFrameCallback:()=>1});
  const result=Video.seekDecoded(video,1,controller.signal);
  video.dispatchEvent(new Event('seeked'));
  controller.abort();
  await assert.rejects(result,{name:'AbortError'});
});

const source=readFileSync(require.resolve('../analysis/pose_tracker'),'utf8');
function fixture({protocol='https:',capture=async()=>({close(){}}),handle}={}) {
  const workers=[];
  class Worker {
    constructor(url){this.url=url;workers.push(this);}
    postMessage(data){
      if(handle)return handle(this,data);
      this.onmessage({data:{id:data.id,frame:{landmarks:[]}}});
    }
    terminate(){this.closed=true;}
  }
  const context={
    URL,DOMException,Worker,OffscreenCanvas:class {},createImageBitmap:capture,setTimeout,clearTimeout,
    document:{currentScript:{src:protocol+'//example.org/analysis/pose_tracker.js?v=13'},
      createElement:()=>({getContext:()=>({drawImage(){}})})},
    ClimbGenVideo:{seekDecoded:async(video,time)=>({time})},
    ClimbGenPoseSource:{selectClimber:()=>({landmarks},t)=>({t,landmarks})},
  };
  vm.runInNewContext(source,context);
  const tracker=context.ClimbGenPoseTracker;
  const controller=new AbortController();
  const analyze=(update=()=>{})=>tracker.analyze({videoWidth:320,videoHeight:240,duration:.16},controller.signal,update);
  return {workers,controller,tracker,analyze};
}

test('worker tracks increasing sample times and closes after a successful run',async()=>{
  const {workers,analyze}=fixture();
  const frames=await analyze();
  assert.deepEqual(Array.from(frames,f=>f.t),[0,1/12]);
  assert.equal(workers[0].url.href,'https://example.org/analysis/pose_worker.js?v=13');
  assert.equal(workers[0].closed,true);
});

test('file URLs skip workers and report unavailable models in an offline sandbox',async()=>{
  const {workers,tracker,analyze}=fixture({protocol:'file:'});
  assert.equal(tracker.supportsRefinement,false);
  // The VM has no dynamic import hook, so no model downloads can occur.
  await assert.rejects(analyze(),/could not load/);
  assert.equal(workers.length,0);
});

test('worker message failures fall back immediately and release the worker',async()=>{
  const {workers,analyze}=fixture({handle:worker=>worker.onmessageerror()});
  await assert.rejects(analyze(),/could not load/);
  assert.equal(workers[0].closed,true);
});

test('cancelling an unresolved capture closes the worker and any late bitmap',async()=>{
  let resolveBitmap,started,closed=false;
  const waiting=new Promise(resolve=>{started=resolve;});
  const {workers,controller,analyze}=fixture({capture:()=>new Promise(resolve=>{resolveBitmap=resolve;started();})});
  const pending=analyze();
  await waiting;
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(workers[0].closed,true);
  resolveBitmap({close(){closed=true;}});
  await Promise.resolve();
  assert.equal(closed,true);
});

test('synchronous seek without a seeked event can still provide a decoded frame',async()=>{
  const video=Object.assign(new EventTarget(),{currentTime:0,readyState:2,duration:2});
  const frame=await Video.seekDecoded(video,3,null,{timeoutMs:20});
  assert.deepEqual(frame,{time:2,presented:false});
});

test('cancelling worker startup does not start the main-thread fallback',async()=>{
  const {workers,controller,analyze}=fixture({handle:()=>{}});
  const updates=[];
  const result=analyze((...args)=>updates.push(args));
  controller.abort();
  await assert.rejects(result,{name:'AbortError'});
  assert.equal(workers[0].closed,true);
  assert.deepEqual(updates,[]);
});

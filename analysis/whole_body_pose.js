/* RTMLib crop and SimCC decoding adapted to normalized browser coordinates.
 * Source: https://github.com/Tau-J/rtmlib/tree/5ea82df885d6f2a66923f1de2d15c799af0ed732/rtmlib/tools
 * Licensed under Apache-2.0. See RTMLIB-LICENSE.txt.
 */
(function(root) {
  const width=192, height=256, landmarks=133;
  const runtime='https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
  const checkpoint='https://huggingface.co/RabbitDaisuke/RTMPose-Wholebody-onnx/resolve/9d7f318c43452baf33f1b39d39c1f8c03512aeb5/rtmpose-s-256x192-fp32.onnx';
  const certainty=p=>Math.min(p?.confidence??p?.visibility??0,p?.presence??1);

  function cropFor(pose,videoWidth,videoHeight) {
    const visible=pose?.filter(p=>certainty(p)>=.32 && Number.isFinite(p.x) && Number.isFinite(p.y));
    if(!visible || visible.length<6)return null;
    const xs=visible.map(p=>p.x*videoWidth),ys=visible.map(p=>p.y*videoHeight);
    const left=Math.min(...xs),right=Math.max(...xs),top=Math.min(...ys),bottom=Math.max(...ys);
    const cropWidth=1.3*Math.max(right-left,(bottom-top)*width/height,videoWidth*.07);
    const cropHeight=cropWidth*height/width;
    if(cropWidth>videoWidth*1.7 || cropHeight>videoHeight*1.7)return null;
    return {x:(left+right-cropWidth)/2,y:(top+bottom-cropHeight)/2,width:cropWidth,height:cropHeight,videoWidth,videoHeight};
  }

  function decode(xAxis,yAxis,crop) {
    const binsX=width*2,binsY=height*2;
    if(xAxis.length!==landmarks*binsX || yAxis.length!==landmarks*binsY)throw new Error('Unexpected whole-body landmark model output');
    function maximum(axis,offset,bins) {
      let best=0;
      for(let i=1;i<bins;i++)if(axis[offset+i]>axis[offset+best])best=i;
      return {bin:best,score:axis[offset+best]};
    }
    return Array.from({length:landmarks},(_,index)=>{
      const x=maximum(xAxis,index*binsX,binsX),y=maximum(yAxis,index*binsY,binsY);
      return {x:(crop.x+crop.width*x.bin/binsX)/crop.videoWidth,
        y:(crop.y+crop.height*y.bin/binsY)/crop.videoHeight,score:Math.min(x.score,y.score)};
    });
  }

  function contactPoints(primary,secondary,aspect) {
    const torso=[[11,5],[12,6],[23,11],[24,12]];
    const distance=(a,b)=>Math.hypot((a.x-b.x)*aspect,a.y-b.y);
    const torsoLength=Math.max(.035,(distance(primary[11],primary[23])+distance(primary[12],primary[24]))/2);
    const matches=torso.filter(([a,b])=>certainty(primary[a])>=.4 && secondary[b]?.score>=.35
      && distance(primary[a],secondary[b])<=torsoLength*.48).length;
    if(matches<3)return null;

    const endpoints={};
    for(const [limb,anchor,check,points,threshold,minPoints,primaryToe] of [
      ['leftHand',15,9,[99,103,107],.42,2],['rightHand',16,10,[120,124,128],.42,2],
      ['leftFoot',27,15,[17],.60,1,31],['rightFoot',28,16,[20],.60,1,32],
    ]) {
      // Keep reliable primary toe observations. The second model is most
      // useful for feet when the primary landmark has dropped in confidence.
      if(primaryToe!=null && certainty(primary[primaryToe])>=.55)continue;
      const reference=secondary[check];
      if(!(reference?.score>=.4) || (certainty(primary[anchor])>=.55 && distance(reference,primary[anchor])>torsoLength*.46))continue;
      const visible=points.map(index=>secondary[index]).filter(p=>p?.score>=threshold
        && p.x>=0 && p.y>=0 && p.x<=1 && p.y<=1 && distance(reference,p)<=torsoLength*.65);
      if(visible.length<minPoints)continue;
      const total=visible.reduce((sum,p)=>sum+p.score,0);
      endpoints[limb]={x:visible.reduce((sum,p)=>sum+p.x*p.score,0)/total,
        y:visible.reduce((sum,p)=>sum+p.y*p.score,0)/total,confidence:Math.min(.86,total/visible.length)};
    }
    return Object.keys(endpoints).length ? endpoints : null;
  }

  // Adapt RTMLib's channel-first normalization to the RGB checkpoint.
  function tensorData(rgba) {
    const pixels=width*height,data=new Float32Array(pixels*3);
    const mean=[123.675,116.28,103.53],deviation=[58.395,57.12,57.375];
    for(let channel=0;channel<3;channel++)for(let i=0;i<pixels;i++) {
      data[channel*pixels+i]=(rgba[4*i+channel]-mean[channel])/deviation[channel];
    }
    return data;
  }

  async function create() {
    const ort=await import(runtime+'ort.wasm.min.mjs');
    ort.env.wasm.numThreads=1;
    ort.env.wasm.wasmPaths=runtime;
    const session=await ort.InferenceSession.create(checkpoint,{executionProviders:['wasm']});
    return {
      async run(data,crop) {
        const outputs=await session.run({[session.inputNames[0]]:new ort.Tensor('float32',data,[1,3,height,width])});
        const values=Object.values(outputs);
        const x=values.find(t=>t.dims.at(-1)===width*2),y=values.find(t=>t.dims.at(-1)===height*2);
        if(!x || !y)throw new Error('Unsupported whole-body landmark model');
        return decode(x.data,y.data,crop);
      },
      close:()=>session.release(),
    };
  }

  const api={width,height,cropFor,decode,contactPoints,tensorData,create};
  root.ClimbGenWholeBodyPose=api;
  if(typeof module==='object' && module.exports)module.exports=api;
})(globalThis);

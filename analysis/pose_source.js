/* The Cruxes landmark cache adapter and trajectory helpers are adapted from
   https://github.com/tommyjtl/climbing-analysis-toolbox/tree/e7cb4c2 .

MIT License

Copyright (c) 2025 Tommy

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
/* Browser adapter for the Cruxes landmark cache and continuous pose selection. */
(function(root){
  const M=root.ClimbGenAnalysisModel || require('./analysis_model');

  // Cruxes body_trajectory.py exports matching image and optional world arrays.
  // https://github.com/tommyjtl/climbing-analysis-toolbox/blob/e7cb4c2/src/cruxes/utils/body_trajectory.py
  function importCruxes(payload,clip,range) {
    const {video,frames,world_frames:world}=payload??{};
    if (payload?.cache_version!==1 || !video || !Array.isArray(frames) || !frames.length || frames.length>100000
      || video.frame_count!==frames.length || (world!=null && (!Array.isArray(world) || world.length!==frames.length))
      || !Number.isFinite(video.fps) || !(video.fps>0 && video.fps<=240)) throw new Error('Choose a Cruxes landmarks JSON file exported with --export_landmarks.');
    if (video.file_name!==clip.name || video.file_size_bytes!==clip.size || video.width!==clip.width || video.height!==clip.height
      || Math.abs(frames.length/video.fps-clip.duration)>Math.max(.15,2/video.fps)) {
      throw new Error('This Cruxes file does not match the open video. Use the original clip and its landmark export.');
    }
    const points=landmarks=>{
      if(landmarks==null)return null;
      if(!Array.isArray(landmarks) || landmarks.length!==33 || landmarks.some(p=>!p
        || ![p.x,p.y,p.z].every(v=>Number.isFinite(v) && Math.abs(v)<100)
        || ![p.visibility,p.presence].every(v=>v==null || Number.isFinite(v)))) {
        throw new Error('The Cruxes file contains invalid pose landmarks.');
      }
      return landmarks.map(p=>({x:p.x,y:p.y,z:p.z,confidence:M.confidence(p)}));
    };
    const output=[];
    for(let i=Math.ceil(range.start*video.fps-1e-7);i<frames.length;i++) {
      const t=i/video.fps;
      if(t>range.end)break;
      output.push({t:Math.max(range.start,t),image:points(frames[i]),world:points(world?.[i])});
      // Keep the browser's contact and motion sampling close to its native 12 Hz.
      i=Math.max(i,Math.round((t+1/12)*video.fps)-1);
    }
    return output;
  }

  function selectClimber(board) {
    let last=null,previous=null;
    return ({landmarks=[],worldLandmarks=[]},t)=>{
      const candidates=landmarks.flatMap((image,i)=>{
        const torso=[11,12,23,24].map(k=>image[k]);
        if(torso.some(p=>!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)))return [];
        const quality=torso.reduce((n,p)=>n+M.confidence(p),0)/4;
        if(quality<.35)return [];
        const x=torso.reduce((n,p)=>n+p.x/4,0), y=torso.reduce((n,p)=>n+p.y/4,0);
        const scale=Math.max(.02,Math.hypot((torso[0].x+torso[1].x-torso[2].x-torso[3].x)/2,(torso[0].y+torso[1].y-torso[2].y-torso[3].y)/2));
        const step=last && previous ? Math.min(2,(t-last.t)/Math.max(.04,last.t-previous.t)) : 0;
        const predicted=last && {x:last.x+step*(last.x-(previous?.x??last.x)),y:last.y+step*(last.y-(previous?.y??last.y))};
        const drift=predicted ? Math.hypot(x-predicted.x,y-predicted.y) : 0;
        const allowance=last ? Math.max(.12,last.scale*.85)+Math.min(.22,(t-last.t)*.13) : Infinity;
        if(drift>allowance)return [];
        // As in TensorFlow.js's keypoint tracker, compare visible joints at
        // a person-relative scale. Center the shapes first to tolerate motion.
        const joints=[11,12,13,14,23,24,25,26].filter(k=>last && M.confidence(image[k])>=.6 && M.confidence(last.image[k])>=.6);
        const shape=joints.reduce((sum,k)=>{
          const a=image[k],b=last.image[k];
          const d=Math.hypot((a.x-x)/scale-(b.x-last.x)/last.scale,(a.y-y)/scale-(b.y-last.y)/last.scale);
          return sum+Math.exp(-2*d*d)/joints.length;
        },0);
        const onBoard=board && [15,16].some(k=>{
          const point=image[k];
          if(M.confidence(point)<.5)return false;
          const p=board.unproject(point.x,point.y);
          return Math.abs(p.x)<80 && p.y>=0 && p.y<=148;
        });
        const score=last ? quality+.30*shape-drift/(Math.max(.07,last.scale))-.30*Math.abs(Math.log(scale/last.scale))
          : quality+Math.min(.45,scale*1.5)-.25*Math.hypot(x-.5,y-.5)+.28*Number(Boolean(onBoard));
        return [{x,y,scale,score,t,image,world:worldLandmarks[i]??null}];
      });
      const match=candidates.sort((a,b)=>b.score-a.score)[0];
      if(!match)return {t,image:null,world:null};
      previous=last;last=match;
      return {t,image:match.image,world:match.world};
    };
  }

  // Adapted from Cruxes get_track_point_coords and velocity samples. Leave a
  // gap at low visibility, so a line never turns an occlusion into movement.
  function trackPoint(frame,key) {
    const points=frame?.image;
    if(!points)return null;
    const point=key==='torso' && points.neck && points.pelvis
      ? {x:(points.neck.x+points.pelvis.x)/2,y:(points.neck.y+points.pelvis.y)/2,
        confidence:Math.min(M.confidence(points.neck),M.confidence(points.pelvis))}
      : key==='center'?M.centerOfMass(points):points[key];
    return M.confidence(point)>=.6 ? point : null;
  }
  function trail(frames,key,time,aspect) {
    const video=root.ClimbGenVideo || require('./video_player');
    const first=video.lowerBound(frames,time-2,f=>f.t);
    const segments=[];
    let previous=null;
    for(let i=first;i<frames.length && frames[i].t<=time+.001;i++) {
      const frame=frames[i],point=trackPoint(frame,key);
      const dt=previous && frame.t-previous.time;
      if(point && previous && dt>0 && dt<=.21) {
        const dx=(point.x-previous.point.x)/dt,dy=(point.y-previous.point.y)/dt;
        segments.push({from:previous.point,to:point,time:frame.t,velocity:{x:dx,y:dy},speed:Math.hypot(dx*aspect,dy)});
      }
      previous=point ? {point,time:frame.t} : null;
    }
    return segments;
  }
  function coverage(frames,range) {
    let observed=0, hands=0, feet=0, start=null, gap=null;
    const good=(frame,keys)=>keys.every(key=>M.confidence(frame?.image?.[key])>=.6);
    const close=end=>{
      if(start!=null && end-start>=.35 && (!gap || end-start>gap.end-gap.start))gap={start,end};
      start=null;
    };
    let previous=range.start??frames[0]?.t??0;
    for(const frame of frames) {
      if(frame.t-previous>=.35) start??=previous;
      previous=frame.t;
      if(good(frame,['pelvis','neck'])) { observed++;close(frame.t); }
      else start??=frame.t;
      if(good(frame,['leftHand','rightHand']))hands++;
      if(good(frame,['leftFoot','rightFoot']))feet++;
    }
    if(range.end-previous>=.35) start??=previous;
    close(range.end);
    const percent=n=>Math.round(100*n/Math.max(1,frames.length));
    return {torso:percent(observed),hands:percent(hands),feet:percent(feet),gap};
  }

  const api={importCruxes,selectClimber,trail,coverage};
  root.ClimbGenPoseSource=api;
  if(typeof module==='object' && module.exports)module.exports=api;
})(globalThis);

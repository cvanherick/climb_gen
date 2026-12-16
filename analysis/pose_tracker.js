/* Lazy MediaPipe initialization. A worker receives only decoded bitmaps. */
(function (root) {
  const packageRoot = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21';
  const asset = name=>`https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${name}/float16/1/pose_landmarker_${name}.task`;
  const scriptURL = root.document?.currentScript?.src;
  // Standalone pages have no sibling scripts, and file URLs have opaque origins.
  const supportsRefinement=Boolean(/^https?:/.test(scriptURL) && root.Worker && root.createImageBitmap && root.OffscreenCanvas);
  async function createLandmarker(quality) {
    try {
      const { FilesetResolver, PoseLandmarker } = await import(packageRoot + '/vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks(packageRoot + '/wasm');
      return await PoseLandmarker.createFromOptions(files,{
        baseOptions:{ modelAssetPath:asset(quality), delegate:'CPU' }, runningMode:'VIDEO', numPoses:2,
        minPoseDetectionConfidence:.42, minPosePresenceConfidence:.42, minTrackingConfidence:.45,
      });
    } catch (error) {
      throw new Error('The pose tracker could not load. Check your internet connection and retry, or open a saved review.',{cause:error});
    }
  }
  // Both the WASM loader and createImageBitmap can outlive an interrupted run.
  function acquire(signal,create,timeoutMs,message) {
    return new Promise((resolve,reject)=>{
      let settled=false, timer;
      const finish=(error,model)=>{
        if (settled) { model?.close(); return; }
        settled=true;
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        if (error) reject(error);
        else resolve(model);
      };
      const abort=()=>finish(new DOMException('Cancelled','AbortError'));
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>finish(new DOMException(message,'TimeoutError')),timeoutMs);
      try { create().then(resource=>finish(null,resource),finish); }
      catch (error) { finish(error); }
    });
  }
  function workerClient(signal) {
    if (!supportsRefinement) return null;
    let worker;
    try {
      const url = new URL('./pose_worker.js',scriptURL);
      url.search = new URL(scriptURL).search;
      worker = new Worker(url);
    } catch { return null; }
    let request=0;
    const call = (message, transfer = [], timeout = 30000) => new Promise((resolve,reject) => {
      const id=++request;
      const clean = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
      };
      const fail = error => { clean(); reject(error); };
      const abort = () => fail(new DOMException('Cancelled','AbortError'));
      const timer = setTimeout(() => fail(new Error('The pose worker timed out.')),timeout);
      signal.addEventListener('abort',abort,{ once:true });
      if (signal.aborted) { abort(); return; }
      worker.onerror = worker.onmessageerror = () => fail(new Error('The pose worker could not process the request.'));
      worker.onmessage = ({data}) => {
        if(data.id!==id)return;
        clean();
        if (data.error) reject(new Error(data.error));
        else resolve(data.frame);
      };
      try { worker.postMessage({...message,id},transfer); } catch (error) { fail(error); }
    });
    const refinementScript=new URL('./whole_body_pose.js',scriptURL);
    refinementScript.search=new URL(scriptURL).search;
    return {
      start:quality=>call({packageRoot,modelAssetPath:asset(quality)},[],20000),
      startRefinement:()=>call({startRefinement:true,refinementScript:refinementScript.href},[],25000),
      read:(bitmap,t)=>call({bitmap,t},[bitmap],10000),
      refine:(tensor,crop)=>call({tensor,crop},[tensor.buffer],5000),
      close:()=>worker.terminate(),
    };
  }
  async function analyze(video, signal, update, bounds={start:0,end:video.duration}, board=null, refineContacts=false) {
    signal.throwIfAborted();
    if (!(video.videoWidth>0 && video.videoHeight>0 && Number.isFinite(bounds.end-bounds.start) && bounds.end>bounds.start)) {
      throw new Error('Wait for the video to load and choose a valid section.');
    }
    const frames = [];
    let currentWorker, model, refinementWorker, cropContext;
    let quality='full';
    const wholeBody=root.ClimbGenWholeBodyPose;
    const select=root.ClimbGenPoseSource.selectClimber(board);
    const canvas = document.createElement('canvas');
    const scale = Math.min(1,960/Math.max(video.videoWidth,video.videoHeight));
    canvas.width = Math.round(video.videoWidth*scale);
    canvas.height = Math.round(video.videoHeight*scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('The browser could not prepare the video canvas. Close other tabs and retry.');
    const step = 1/12;
    const expected = Math.max(1,Math.ceil((bounds.end-bounds.start)/step));
    async function loadModel() {
      update(frames.length,frames.length/expected,'loading main-thread tracker');
      const load=()=>acquire(signal,()=>createLandmarker(quality),35000,
        'The pose tracker timed out while loading. Retry when the connection is stable.');
      try { model=await load(); }
      catch(error) {
        signal.throwIfAborted();
        if(error.name==='TimeoutError' || quality==='lite')throw error;
        quality='lite';
        model=await load();
      }
    }
    try {
      currentWorker=workerClient(signal);
      if (currentWorker) {
        try { await currentWorker.start(quality); }
        catch { signal.throwIfAborted(); currentWorker.close(); currentWorker=null; }
      }
      if(!currentWorker)await loadModel();
      signal.throwIfAborted();
      if(refineContacts && wholeBody) refinementWorker=workerClient(signal);
      if(refinementWorker) {
        update(0,0,'loading contact tracker',quality);
        try {
          await refinementWorker.startRefinement();
          const cropCanvas=document.createElement('canvas');
          cropCanvas.width=wholeBody.width;cropCanvas.height=wholeBody.height;
          cropContext=cropCanvas.getContext('2d',{willReadFrequently:true});
        } catch {
          signal.throwIfAborted();
          refinementWorker.close();refinementWorker=null;
        }
      }
      for (let i=0; i<expected; i++) {
        signal.throwIfAborted();
        const target=Math.min(bounds.start+i*step,Math.max(bounds.start,bounds.end-.001));
        const decoded = await root.ClimbGenVideo.seekDecoded(video,target,signal,{presentationWaitMs:32});
        // Seeking onto a frame whose presentation starts just before the
        // selected range can display that frame at the first selected time.
        const t = Math.min(bounds.end,Math.max(bounds.start,decoded.time));
        if (frames.length && t <= frames.at(-1).t+.0001) continue;
        ctx.drawImage(video,0,0,canvas.width,canvas.height);
        let detections;
        if (currentWorker) {
          let bitmap;
          try {
            bitmap=await acquire(signal,()=>createImageBitmap(canvas),5000,'Video frame capture timed out.');
            detections=await currentWorker.read(bitmap,t);
            if(!Array.isArray(detections?.landmarks)) throw new Error('Invalid pose worker output.');
          } catch {
            bitmap?.close();
            currentWorker.close();
            currentWorker=null;
          }
        }
        signal.throwIfAborted();
        if (!currentWorker) {
          if (!model) await loadModel();
          signal.throwIfAborted();
          try { detections=model.detectForVideo(canvas,t*1000); }
          catch(error) {
            if(quality==='lite')throw new Error('Pose detection failed. Try a shorter clip or open a saved review.',{cause:error});
            model.close(); model=null;
            quality='lite';
            await loadModel();
            signal.throwIfAborted();
            detections=model.detectForVideo(canvas,t*1000);
          }
        }
        const frame=select(detections,t);
        const crop=refinementWorker && cropContext && wholeBody.cropFor(frame.image,video.videoWidth,video.videoHeight);
        if(crop) {
          const {width,height}=wholeBody;
          try {
            cropContext.fillStyle='#000';cropContext.fillRect(0,0,width,height);
            cropContext.drawImage(video,-crop.x*width/crop.width,-crop.y*height/crop.height,
              crop.videoWidth*width/crop.width,crop.videoHeight*height/crop.height);
            const pixels=cropContext.getImageData(0,0,width,height).data;
            const points=await refinementWorker.refine(wholeBody.tensorData(pixels),crop);
            frame.contactPoints=wholeBody.contactPoints(frame.image,points,crop.videoWidth/crop.videoHeight);
          } catch {
            signal.throwIfAborted();
            refinementWorker.close();refinementWorker=null;
          }
        }
        frames.push(frame);
        update(frames.length,(i+1)/expected,currentWorker ? 'worker' : 'main thread',quality);
        await new Promise(resolve => setTimeout(resolve,0));
      }
      signal.throwIfAborted();
      return frames;
    } finally {
      currentWorker?.close();
      refinementWorker?.close();
      model?.close();
    }
  }
  root.ClimbGenPoseTracker = { analyze, supportsRefinement };
})(globalThis);

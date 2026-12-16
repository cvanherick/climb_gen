/* Classic worker lets the pinned WASM loader use importScripts. */
let model,refiner;
self.onmessage = async ({data}) => {
  const send=result=>self.postMessage({...result,id:data.id});
  try {
    if (data.packageRoot) {
      const { FilesetResolver, PoseLandmarker } = await import(data.packageRoot + '/vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks(data.packageRoot + '/wasm');
      model = await PoseLandmarker.createFromOptions(files,{
        baseOptions:{ modelAssetPath:data.modelAssetPath, delegate:'CPU' }, runningMode:'VIDEO', numPoses:2,
        minPoseDetectionConfidence:.42, minPosePresenceConfidence:.42, minTrackingConfidence:.45,
      });
      send({});
    } else if(data.startRefinement) {
      importScripts(data.refinementScript);
      refiner=await self.ClimbGenWholeBodyPose.create();
      send({});
    } else if(data.crop) {
      send({frame:await refiner.run(data.tensor,data.crop)});
    } else {
      try {
        const {landmarks,worldLandmarks}=model.detectForVideo(data.bitmap,data.t*1000);
        send({frame:{landmarks,worldLandmarks}});
      } finally { data.bitmap.close(); }
    }
  } catch (error) { send({error:error?.message || 'The pose worker could not process the frame.'}); }
};

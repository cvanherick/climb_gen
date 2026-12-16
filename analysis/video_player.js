/* Present media timestamps drive every analysis view. */
(function (root) {
  function lowerBound(array, time, key = value => value) {
    let low = 0, high = array.length;
    while (low < high) {
      const middle = (low+high) >>> 1;
      if (key(array[middle]) < time) low = middle+1;
      else high = middle;
    }
    return low;
  }
  function loadMetadata(video,source,signal,timeoutMs=8000) {
    return new Promise((resolve,reject)=>{
      let timer;
      const cleanup=()=>{
        clearTimeout(timer);
        video.removeEventListener('loadedmetadata',ready);
        video.removeEventListener('error',failed);
        signal?.removeEventListener('abort',aborted);
      };
      const ready=()=>{cleanup();resolve();};
      const failed=()=>{cleanup();reject(new Error('The analysis decoder could not open this clip.'));};
      const aborted=()=>{cleanup();reject(new DOMException('Cancelled','AbortError'));};
      if (signal?.aborted) { aborted(); return; }
      video.addEventListener('loadedmetadata',ready,{once:true});
      video.addEventListener('error',failed,{once:true});
      signal?.addEventListener('abort',aborted,{once:true});
      timer=setTimeout(failed,timeoutMs);
      try { video.src=source; }
      catch { failed(); }
    });
  }
  function seekDecoded(video, time, signal, {presentationWaitMs=140,timeoutMs=8000}={}) {
    return new Promise((resolve, reject) => {
      let callback, deadline, presentationTimer, done=false;
      const cleanup = () => {
        done=true;
        clearTimeout(deadline);
        clearTimeout(presentationTimer);
        if (callback != null) video.cancelVideoFrameCallback?.(callback);
        video.removeEventListener('seeked', seeked);
        video.removeEventListener('loadeddata', seeked);
        video.removeEventListener('canplay', seeked);
        video.removeEventListener('error', failed);
        signal?.removeEventListener('abort', aborted);
      };
      const finish = mediaTime => { cleanup(); resolve({ time: mediaTime ?? video.currentTime, presented: mediaTime != null }); };
      const ready = () => !video.seeking && video.readyState>=2 && Math.abs(video.currentTime-time)<.05;
      const seeked = () => {
        if (!ready() || presentationTimer != null) return;
        if (!video.requestVideoFrameCallback) finish();
        else presentationTimer = setTimeout(() => {
          presentationTimer=null;
          if (ready()) finish();
        }, presentationWaitMs);
      };
      const failed = () => { cleanup(); reject(new Error('The browser could not decode this video. Try an H.264 MP4 or WebM clip.')); };
      const aborted = () => { cleanup(); reject(new DOMException('Cancelled', 'AbortError')); };
      if (signal?.aborted) { aborted(); return; }
      if (video.error || !Number.isFinite(time)) { failed(); return; }
      time=Math.max(0,Number.isFinite(video.duration) ? Math.min(time,video.duration) : time);
      if (Math.abs(video.currentTime-time)<.0005 && video.readyState>=2 && !video.seeking) {
        finish();
        return;
      }
      signal?.addEventListener('abort', aborted, { once:true });
      video.addEventListener('seeked', seeked);
      video.addEventListener('loadeddata',seeked);
      video.addEventListener('canplay',seeked);
      video.addEventListener('error', failed, { once:true });
      function presented(_now, metadata) {
        if (done) return;
        callback = null;
        // A queued callback from the previous frame may arrive mid-seek.
        if (ready() && Number.isFinite(metadata.mediaTime)) finish(metadata.mediaTime);
        else callback = video.requestVideoFrameCallback(presented);
      }
      deadline = setTimeout(failed, timeoutMs);
      try {
        callback = video.requestVideoFrameCallback?.(presented);
        video.currentTime = time;
        // Some decoders satisfy the assignment synchronously without an event.
        seeked();
      }
      catch { failed(); }
    });
  }
  function attach(video, draw) {
    let time = 0, presented = false, sampledStep = false, stepped = null, seekEpoch = 0, observedFrame = false;
    function render(t, exact, sampled = false) {
      time = t;
      presented = exact;
      sampledStep = sampled;
      observedFrame ||= exact;
      draw(t, { presented:exact, sampled });
    }
    function frame(_now, metadata) {
      if (!video.seeking && !stepped) render(metadata.mediaTime,true);
      video.requestVideoFrameCallback(frame);
    }
    video.requestVideoFrameCallback?.(frame);
    function refresh() {
      if (!stepped && (!presented || Math.abs(video.currentTime-time)>.15)) render(video.currentTime,false);
      else if (!stepped) draw(time,{presented,sampled:sampledStep});
    }
    video.addEventListener('seeked', () => { if (!stepped) render(video.currentTime,false); });
    video.addEventListener('timeupdate', () => { if (!video.requestVideoFrameCallback && !stepped) refresh(); });
    function cancelStep() {
      seekEpoch++;
      stepped?.abort();
      stepped=null;
    }
    video.addEventListener('play',cancelStep);
    // Discover the boundary of the adjacent decoded frame using the media
    // timestamps. The fallback uses the analyzed timestamps on older browsers.
    async function step(direction, samples) {
      video.pause();
      const epoch = ++seekEpoch;
      const original = time;
      stepped = new AbortController();
      const controller = stepped;
      const end = Math.max(0,video.duration-.001);
      let candidate;
      let near = 0, far = .001;
      try {
        const start = presented ? {time:original,presented:true} :
          await seekDecoded(video, original,controller.signal);
        const origin = start.time;
        if (video.requestVideoFrameCallback && observedFrame) {
          let previousTarget=null;
          while (far <= 1.024) {
            const target=Math.min(end,Math.max(0,origin+direction*far));
            if(target===previousTarget) break;
            previousTarget=target;
            const decoded = await seekDecoded(video,target,controller.signal);
            if (!decoded.presented) { if (near===0) { far*=2; continue; } break; }
            if ((decoded.time-origin)*direction>.0001) { candidate = decoded; break; }
            near = far;
            far *= 2;
          }
          if (candidate) {
            for (let i=0; i<10 && far-near>.001; i++) {
              const middle = (near+far)/2;
              const decoded = await seekDecoded(video,Math.min(end,Math.max(0,origin+direction*middle)),controller.signal);
              if (!decoded.presented) break;
              if ((decoded.time-origin)*direction>.0001) { candidate=decoded; far=middle; }
              else near=middle;
            }
          }
        }
        const fallback = samples[lowerBound(samples,original + (direction>0 ? .002 : -.002)) - (direction<0 ? 1 : 0)];
        const target = candidate ? candidate.time+.0005 : fallback ?? Math.min(end,Math.max(0,original + direction/12));
        const result = await seekDecoded(video,target,controller.signal);
        if (epoch===seekEpoch) render(candidate?.time ?? result.time,Boolean(candidate),!candidate);
      } finally { if (stepped === controller) stepped = null; }
    }
    return {
      get time() { return time; },
      refresh,
      reset() { cancelStep(); observedFrame=false; render(0,false); },
      seek(t) { cancelStep(); video.pause(); video.currentTime=t; render(t,false); },
      cancelStep,
      async step(direction,samples=[]) { if (!stepped) await step(direction,samples); },
    };
  }
  const api = { attach, loadMetadata, lowerBound, seekDecoded };
  root.ClimbGenVideo = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);

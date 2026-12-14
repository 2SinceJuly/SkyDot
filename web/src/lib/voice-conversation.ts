/** Observe the existing microphone stream without connecting it to speakers. */
export function finishOnSilence(stream: MediaStream, finish: () => void) {
  let context: AudioContext;
  try {
    context = new AudioContext();
  } catch {
    return () => {};
  } // The manual finish button remains available.
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  const source = context.createMediaStreamSource(stream);
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  let loudFrames = 0;
  let heard = false;
  let lastLoud = performance.now();
  const started = lastLoud;
  void context.resume().catch(() => {});
  const timer = window.setInterval(() => {
    if (context.state !== 'running') return;
    analyser.getFloatTimeDomainData(samples);
    let energy = 0;
    for (const value of samples) energy += value * value;
    const now = performance.now();
    if (Math.sqrt(energy / samples.length) > 0.013) {
      lastLoud = now;
      loudFrames++;
      if (loudFrames >= 2) heard = true;
    } else {
      loudFrames = 0;
      if ((heard && now - lastLoud > 1350) || (!heard && now - started > 10000))
        finish();
    }
  }, 100);
  return () => {
    clearInterval(timer);
    source.disconnect();
    analyser.disconnect();
    void context.close().catch(() => {});
  };
}

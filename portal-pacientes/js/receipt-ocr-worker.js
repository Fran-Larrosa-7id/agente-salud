/* global Tesseract, importScripts */
// An outer worker owns the engine even before it finishes initializing.
self.onmessage = async ({ data: image }) => {
  let worker;
  try {
    const vendor = new URL('./ocr-vendor/', self.location.href);
    importScripts(new URL('tesseract.min.js', vendor).href);
    worker = await Tesseract.createWorker('spa', 1, {
      workerPath: new URL('worker.min.js', vendor).href,
      corePath: vendor.href,
      langPath: vendor.href.replace(/\/$/, ''),
      workerBlobURL: false,
      cacheMethod: 'none',
      logger: ({ status, progress }) => self.postMessage({
        kind: 'progress', percent: status === 'recognizing text' ? 55 + Math.round(44 * (Number(progress) || 0)) : undefined,
      }),
      errorHandler: () => self.postMessage({ kind: 'error' }),
    });
    await worker.setParameters({ tessedit_pageseg_mode: '11' });
    const { data } = await worker.recognize(image, { rotateAuto: true });
    self.postMessage({ kind: 'result', text: data.confidence >= 35 ? data.text : '' });
  } catch {
    self.postMessage({ kind: 'error' });
  } finally {
    if (worker) await worker.terminate();
    self.close();
  }
};

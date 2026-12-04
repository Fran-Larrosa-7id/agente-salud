import { parseReceipt } from './receipt-ocr-parser.js';

// This component only reads image files locally and never submits a form.
export function mountReceiptOcr(container, { providerId, onResult, onManual, workerFactory = () => new Worker(new URL('./receipt-ocr-worker.js', import.meta.url)) }) {
  container.innerHTML = `<section class="receipt-ocr" aria-label="Escanear mi comprobante">
    <h2 tabindex="-1">Escanear mi comprobante</h2>
    <p>Usá una foto clara del comprobante. La imagen se lee en este dispositivo y no se envía.</p>
    <div class="receipt-ocr-actions" data-intake>
      <button type="button" class="btn btn-accent" data-camera>Usar cámara</button>
      <button type="button" class="btn btn-secondary" data-file>Elegir una imagen</button>
    </div>
    <input type="file" accept="image/*" capture="environment" data-camera-input hidden>
    <input type="file" accept="image/*" data-file-input hidden>
    <p role="status" data-status></p>
    <div data-progress-box hidden>
      <progress aria-label="Progreso del escaneo" max="100"></progress>
      <button type="button" class="btn btn-secondary" data-cancel>Cancelar escaneo</button>
    </div>
    <div data-review hidden>
      <h3 tabindex="-1">Revisá los datos de acceso</h3>
      <p>Verificá cada dato con tu comprobante. Completá lo que no se pudo leer.</p>
      <label>Usuario <input type="text" data-user autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="128"></label>
      <label>Contraseña <input type="password" data-pass autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="128"></label>
      <button type="button" class="btn btn-ghost" data-reveal>Mostrar contraseña</button>
      <button type="button" class="btn btn-accent" data-confirm>Continuar con estos datos</button>
    </div>
    <button type="button" class="btn btn-secondary" data-manual>Escribir mis datos</button>
  </section>`;
  const $ = (selector) => container.querySelector(selector);
  const camera = $('[data-camera-input]'), chooser = $('[data-file-input]');
  const intake = $('[data-intake]'), status = $('[data-status]');
  const progressBox = $('[data-progress-box]'), progress = $('progress');
  const review = $('[data-review]'), user = $('[data-user]'), pass = $('[data-pass]'), reveal = $('[data-reveal]');
  let worker, timer, disposed = false;
  function stop() {
    clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
    progressBox.hidden = true;
    intake.hidden = false;
    progress.removeAttribute('value');
  }
  function erase() {
    user.value = pass.value = '';
    pass.type = 'password';
    reveal.textContent = 'Mostrar contraseña';
    camera.value = chooser.value = '';
    review.hidden = true;
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    stop(); erase(); container.replaceChildren();
  }
  function failure() {
    stop();
    status.textContent = 'No pudimos leer la imagen. Probá con otra foto o escribí tus datos.';
    $('[data-file]').focus();
  }
  function scan(file) {
    if (disposed || !file) return;
    stop(); erase();
    if (!file.type.startsWith('image/') || file.size > 12 * 1024 * 1024) {
      status.textContent = 'Elegí una imagen de hasta 12 MB o escribí tus datos.';
      return;
    }
    status.textContent = 'Preparando el escaneo…';
    intake.hidden = true; progressBox.hidden = false;
    $('[data-cancel]').focus();
    try {
      const active = worker = workerFactory();
      timer = setTimeout(() => { if (worker === active) failure(); }, 90000);
      active.onerror = event => { event.preventDefault(); if (worker === active) failure(); };
      active.onmessage = ({ data }) => {
        if (worker !== active || disposed) return;
        if (data.kind === 'progress' && Number.isFinite(data.percent)) {
          if (status.textContent !== 'Leyendo la imagen…') status.textContent = 'Leyendo la imagen…';
          progress.value = Math.max(0, Math.min(100, data.percent));
        } else if (data.kind === 'result') {
          const fields = parseReceipt(providerId, data.text);
          stop();
          user.value = fields.username; pass.value = fields.password;
          status.textContent = user.value && pass.value ? 'Encontramos datos para revisar.' : 'La lectura está incompleta. Completá los campos que faltan.';
          review.hidden = false; review.querySelector('h3').focus();
        } else if (data.kind === 'error') failure();
      };
      active.postMessage(file);
    } catch { failure(); }
  }
  for (const input of [camera, chooser]) {
    input.onchange = () => { const file = input.files[0]; input.value = ''; scan(file); };
    input.oncancel = () => { if (!worker) status.textContent = 'No se eligió una foto. Podés intentar de nuevo o escribir tus datos.'; };
  }
  $('[data-camera]').onclick = () => camera.click();
  $('[data-file]').onclick = () => chooser.click();
  $('[data-cancel]').onclick = () => {
    stop(); erase(); status.textContent = 'Escaneo cancelado.'; $('[data-camera]').focus();
  };
  reveal.onclick = () => {
    pass.type = pass.type === 'password' ? 'text' : 'password';
    reveal.textContent = pass.type === 'password' ? 'Mostrar contraseña' : 'Ocultar contraseña';
  };
  $('[data-confirm]').onclick = () => {
    const credentials = { username: user.value, password: pass.value };
    dispose(); onResult(credentials);
  };
  $('[data-manual]').onclick = () => { dispose(); onManual(); };
  $('h2').focus();
  return dispose;
}

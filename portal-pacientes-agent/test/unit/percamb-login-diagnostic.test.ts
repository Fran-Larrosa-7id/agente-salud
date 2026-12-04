import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Frame, Page, Request, Response } from 'playwright';
import { createPercambDiagnosticInbox, PercambLoginObservation } from '../../src/browser/percamb-login-diagnostic.js';
import { percamb } from '../../src/providers/percamb/percamb.provider.js';
import { snap } from '../helpers.js';

const loginUrl = percamb.loginUrl;
const resultsUrl = new URL('/lwcloud/percamb/rol', loginUrl).href;
const protectedPage = snap({ url: resultsUrl, headings: ['RESULTADOS ONLINE'] });

function fixture() {
  let url = loginUrl;
  const frame = { url: () => url } as Frame;
  const page = { mainFrame: () => frame } as Page;
  const observer = new PercambLoginObservation(page, percamb, value => new URL(value).origin === new URL(loginUrl).origin);
  const stamp = (value: ReturnType<typeof snap>, principal = value) =>
    observer.stamp(page, value, observer.snapshotRevision(), observer.mainFrameEvidence(principal));
  const post = (method = 'POST', destination = loginUrl, previous: Request | null = null) => ({
    isNavigationRequest: () => true, method: () => method, url: () => destination, frame: () => frame, redirectedFrom: () => previous,
  }) as unknown as Request;
  const response = (request: Request, status: number) => observer.response({ request: () => request, status: () => status } as Response);
  const commit = (destination: string) => { url = destination; observer.navigated(frame); };
  const arm = () => {
    const loginForm = snap({ hasPasswordField: true, url: loginUrl });
    stamp(loginForm);
    observer.beforeSubmit(loginForm, false);
    observer.arm(frame);
    observer.submission(true);
  };
  const results = (root: Request | null, principal = protectedPage) => {
    const request = post('GET', resultsUrl, root);
    observer.request(request);
    response(request, 200);
    commit(resultsUrl);
    stamp(protectedPage, principal);
    observer.confirm(protectedPage, true);
  };
  const send = () => {
    const request = post();
    observer.request(request);
    response(request, 302);
    return request;
  };
  return { observer, frame, post, response, commit, arm, send, results, stamp };
}

test('diagnóstico liga el POST y el documento confirmado por identidad de Request', () => {
  const f = fixture();
  f.arm();
  f.results(f.send());
  const inbox = createPercambDiagnosticInbox();
  inbox.receive(f.observer.finish('authenticated'));
  assert.deepEqual(inbox.take(), {
    contexto_nuevo: true, envio_unico: true, respuesta_correlacionada: true, resultados_confirmados: true,
    sin_fallback: true, veredicto: 'compatible_con_aceptacion',
  });
  assert.equal(inbox.take(), undefined);
});

test('rechazo HTTP 200 se atribuye únicamente al documento del POST observado', () => {
  const f = fixture();
  f.arm();
  const post = f.post();
  f.observer.request(post);
  f.response(post, 200);
  f.commit(loginUrl);
  f.stamp(snap({ url: loginUrl, loginRejected: true }));
  const result = f.observer.finish('rejected');
  assert.equal(result.veredicto, 'rechazo');
  assert.equal(result.respuesta_correlacionada, true);
  assert.equal(result.resultados_confirmados, false);
});

test('el rechazo o listado que solo aporta un iframe no se atribuye al documento principal', () => {
  const iframeRejection = fixture();
  iframeRejection.arm();
  const post = iframeRejection.post();
  iframeRejection.observer.request(post);
  iframeRejection.response(post, 200);
  iframeRejection.commit(loginUrl);
  iframeRejection.stamp(snap({ url: loginUrl, loginRejected: true }), snap({ url: loginUrl }));
  assert.equal(iframeRejection.observer.finish('rejected').veredicto, 'inconcluso');

  const iframeResults = fixture();
  iframeResults.arm();
  iframeResults.results(iframeResults.send(), snap({ url: resultsUrl }));
  const diagnostic = iframeResults.observer.finish('authenticated');
  assert.equal(diagnostic.respuesta_correlacionada, true);
  assert.equal(diagnostic.resultados_confirmados, false);
  assert.equal(diagnostic.veredicto, 'inconcluso');
});

test('sesión previa o falta de lectura estable impiden comprobar un inicio no autenticado', () => {
  const prior = fixture();
  prior.observer.beforeSubmit(protectedPage, true);
  const noSnapshot = fixture();
  noSnapshot.observer.arm(noSnapshot.frame);
  for (const f of [prior, noSnapshot]) {
    const report = f.observer.finish('incomplete');
    assert.equal(report.contexto_nuevo, false);
    assert.equal(report.veredicto, 'inconcluso');
  }
});

test('POST ausente, duplicado o previo al click y respuestas/cadenas ajenas quedan inconclusos', () => {
  const absent = fixture();
  absent.arm();
  absent.results(null);
  assert.equal(absent.observer.finish('authenticated').envio_unico, false);

  const duplicate = fixture();
  duplicate.arm();
  const root = duplicate.send();
  duplicate.observer.request(duplicate.post());
  duplicate.results(root);
  assert.equal(duplicate.observer.finish('authenticated').envio_unico, false);

  const premature = fixture();
  premature.observer.request(premature.post());
  premature.arm();
  premature.results(premature.send());
  assert.equal(premature.observer.finish('authenticated').respuesta_correlacionada, false);

  const foreignResponse = fixture();
  foreignResponse.arm();
  const request = foreignResponse.post();
  foreignResponse.observer.request(request);
  foreignResponse.response(foreignResponse.post(), 302);
  foreignResponse.results(request);
  assert.equal(foreignResponse.observer.finish('authenticated').respuesta_correlacionada, false);

  const foreignChain = fixture();
  foreignChain.arm();
  foreignChain.send();
  foreignChain.results(foreignChain.post());
  const result = foreignChain.observer.finish('authenticated');
  assert.equal(result.resultados_confirmados, true);
  assert.equal(result.veredicto, 'inconcluso');
});

test('aun con la misma URL, un commit sin respuesta previa o posterior al confirmado invalida', () => {
  const lateResponse = fixture();
  lateResponse.arm();
  const redirected = lateResponse.post('GET', resultsUrl, lateResponse.send());
  lateResponse.observer.request(redirected);
  lateResponse.commit(resultsUrl);
  lateResponse.response(redirected, 200);
  lateResponse.stamp(protectedPage);
  lateResponse.observer.confirm(protectedPage, true);
  assert.equal(lateResponse.observer.finish('authenticated').veredicto, 'inconcluso');

  const reload = fixture();
  reload.arm();
  reload.results(reload.send());
  reload.commit(resultsUrl);
  assert.equal(reload.observer.finish('authenticated').veredicto, 'inconcluso');
});

test('MFA y CAPTCHA observados, incluso en otra página, impiden clasificar aceptación tras intervención', () => {
  for (const challenge of [{ otp: true, explicitOtp: true }, { captcha: true }]) {
    const f = fixture();
    f.arm();
    f.observer.stamp({} as Page, snap(challenge), f.observer.snapshotRevision(), undefined);
    f.observer.handoff();
    f.results(f.send());
    const result = f.observer.finish('authenticated');
    assert.equal(result.sin_fallback, false);
    assert.equal(result.veredicto, 'desafio');
  }
  const timeout = fixture();
  timeout.arm();
  assert.equal(timeout.observer.finish('timeout').veredicto, 'inconcluso');
  const aborted = fixture();
  aborted.arm();
  aborted.results(aborted.send());
  assert.equal(aborted.observer.finish('incomplete').veredicto, 'inconcluso');
});

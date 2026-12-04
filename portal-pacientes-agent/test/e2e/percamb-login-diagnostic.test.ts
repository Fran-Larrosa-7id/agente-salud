import assert from 'node:assert/strict';
import type { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright';
import { BrowserHost } from '../../src/browser/browser-host.js';
import { createPercambDiagnosticInbox, type PercambLoginDiagnostic } from '../../src/browser/percamb-login-diagnostic.js';
import { agentRunnerFactory } from '../../src/jobs/agent-runner.js';
import { JobManager } from '../../src/jobs/job-manager.js';
import { JobState as S } from '../../src/jobs/states.js';
import { RulesModel } from '../../src/llm/rules.js';
import { percamb } from '../../src/providers/percamb/percamb.provider.js';
import { createLogger } from '../../src/security/logger.js';
import { testBrowserChannel, testChromiumSandbox } from '../browser-channel.js';
import { FAKE_USER, startFakePortal } from '../fixtures/fake-portal.js';
import { testConfig, waitFor } from '../helpers.js';

test('Pérez Cambet: diagnóstico local con JobManager, sin alterar las solicitudes ni imprimir el resultado', { timeout: 45_000 }, async t => {
  const portal = await startFakePortal();
  const requests: string[] = [];
  let currentContext: BrowserContext;
  let currentPage: Page;
  class ObservedHost extends BrowserHost {
    override async newContext(...args: Parameters<BrowserHost['newContext']>) {
      const context = await super.newContext(...args);
      currentContext = context;
      context.on('page', page => { currentPage = page; });
      context.on('request', request => requests.push(request.method() + ' ' + new URL(request.url()).pathname));
      return context;
    }
  }
  const host = new ObservedHost({ headless: true, channel: testBrowserChannel, chromiumSandbox: testChromiumSandbox, debugArtifacts: false, debugDir: '' });
  t.after(async () => { await host.close(); await portal.close(); });
  const config = testConfig({ loginTimeoutMs: 4_000 });
  const logs: string[] = [];
  const inbox = createPercambDiagnosticInbox();
  const count = (emitter: BrowserContext | Page, event: string) =>
    (emitter as unknown as Pick<EventEmitter, 'listenerCount'>).listenerCount(event);
  const run = async (enabled: boolean, mode: 'normal' | 'alert' | 'alert-dom' | 'iframe-rejection' | 'iframe-results' | 'verify' | 'unavailable',
    receiverError?: 'throw' | 'reject') => {
    requests.length = 0;
    const provider = { ...percamb, allowedHosts: ['127.0.0.1'], requireHttps: false, loginUrl: portal.url + '/lwcloud/percamb/login?mode=' + mode };
    const manager = new JobManager({ config, providers: { percamb: provider }, log: createLogger('debug', line => logs.push(line)),
      runnerFactory: agentRunnerFactory({ host, createModel: () => new RulesModel(), loginPollMs: 40,
        ...(enabled ? { percambLoginDiagnostic: (report: Readonly<PercambLoginDiagnostic>) => {
          inbox.receive(report);
          if (receiverError === 'throw') throw new Error('synthetic receiver error');
          if (receiverError === 'reject') return Promise.reject(new Error('synthetic receiver rejection'));
        } } : {}) }),
    });
    try {
      const rejected = mode === 'alert' || mode === 'alert-dom' || mode === 'iframe-rejection';
      const job = manager.create('percamb', 'test', 'desktop', {
        username: FAKE_USER.usuario, password: rejected ? 'fixture-invalid-secret' : FAKE_USER.pass,
      });
      if (mode === 'verify') {
        await waitFor(() => job.state === S.HUMAN_ACTION_REQUIRED);
        await manager.cancel(job.id);
      } else {
        await waitFor(() => job.state === (rejected ? S.ERROR : mode === 'unavailable' ? S.PROVIDER_UNAVAILABLE : S.WAITING_SELECTION));
      }
      let report: Readonly<PercambLoginDiagnostic> | undefined;
      if (enabled) await waitFor(() => (report = inbox.take()) !== undefined);
      else assert.equal(inbox.take(), undefined);
      const listeners = [count(currentContext, 'request'), count(currentContext, 'requestfailed'), count(currentPage, 'framenavigated')];
      return { report, requests: [...requests], listeners };
    } finally {
      await manager.shutdown();
      assert.equal(host.openContexts, 0);
      assert.equal(inbox.take(), undefined, 'each attempt publishes at most once');
    }
  };

  const baseline = await run(false, 'normal');
  const success = await run(true, 'normal');
  assert.deepEqual(success.requests, baseline.requests);
  assert.deepEqual(baseline.listeners, [1, 0, 0]);
  assert.deepEqual(success.listeners, baseline.listeners);
  assert.deepEqual(success.report, {
    contexto_nuevo: true, envio_unico: true, respuesta_correlacionada: true, resultados_confirmados: true,
    sin_fallback: true, veredicto: 'compatible_con_aceptacion',
  });
  const rejected = await run(true, 'alert-dom');
  assert.equal(rejected.report?.veredicto, 'rechazo');
  for (const mode of ['alert', 'iframe-rejection'] as const) {
    const unattributed = await run(true, mode);
    assert.equal(unattributed.report?.respuesta_correlacionada, true);
    assert.equal(unattributed.report?.veredicto, 'inconcluso');
  }
  const iframeResults = await run(true, 'iframe-results');
  assert.equal(iframeResults.report?.respuesta_correlacionada, true);
  assert.equal(iframeResults.report?.resultados_confirmados, false);
  assert.equal(iframeResults.report?.veredicto, 'inconcluso');
  const cancelled = await run(true, 'verify');
  assert.equal(cancelled.report?.veredicto, 'inconcluso');
  assert.equal(cancelled.report?.sin_fallback, false);
  const failed = await run(true, 'unavailable');
  assert.equal(failed.report?.veredicto, 'inconcluso');
  for (const attempt of [rejected, cancelled, failed]) {
    assert.deepEqual(attempt.listeners, baseline.listeners);
  }
  for (const receiverError of ['throw', 'reject'] as const) {
    const attempt = await run(true, 'normal', receiverError);
    assert.deepEqual(attempt.report, success.report);
    assert.deepEqual(attempt.requests, baseline.requests);
    assert.deepEqual(attempt.listeners, baseline.listeners);
  }
  const contents = JSON.stringify([success.report, rejected.report, cancelled.report, failed.report, ...logs]);
  for (const marker of [FAKE_USER.usuario, FAKE_USER.pass, 'fixture-invalid-secret', 'qa-dialog-private-marker', 'sid=ok']) {
    assert.equal(contents.includes(marker), false);
  }
  assert.ok(logs.every(line => !line.includes('respuesta_correlacionada') && !line.includes('veredicto')));
});

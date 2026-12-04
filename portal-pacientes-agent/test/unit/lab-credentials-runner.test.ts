import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserHost } from '../../src/browser/browser-host.js';
import { BrowserSession } from '../../src/browser/session.js';
import { evaluateLogin } from '../../src/browser/login-detector.js';
import { loadConfig } from '../../src/config.js';
import { AgentImportRunner } from '../../src/jobs/agent-runner.js';
import { JobFileStore } from '../../src/jobs/file-store.js';
import { ImportJob } from '../../src/jobs/job.js';
import { OneUseLogin } from '../../src/jobs/login-credentials.js';
import { JobState } from '../../src/jobs/states.js';
import { RulesModel } from '../../src/llm/rules.js';
import { centroDm } from '../../src/providers/centrodm/centrodm.provider.js';
import { percamb } from '../../src/providers/percamb/percamb.provider.js';
import { rdcChacabuco } from '../../src/providers/rdcchacabuco/rdcchacabuco.provider.js';
import { silentLogger } from '../../src/security/logger.js';
import { el, snap } from '../helpers.js';

const results = {
  centrodm: snap({ url: centroDm.loginUrl, centroDmResponsiveStudyList: true }),
  percamb: snap({ url: new URL('/lwcloud/percamb/rol', percamb.loginUrl).href, headings: ['RESULTADOS ONLINE'] }),
  rdcchacabuco: snap({ url: rdcChacabuco.loginUrl + '#/grilla', hintHits: ['SUS ESTUDIOS REALIZADOS'],
    elements: [el('logout', 'Cerrar sesión')], collections: [{ id: 'synthetic', kind: 'table', frame: 0, headers: [], rows: [], rowCount: 0 }] }),
};
const fields = { username: 'synthetic-user', password: 'synthetic-secret' };
const cases = [
  { provider: percamb, name: 'respuesta 200 sin atribución al envío', responseStatus: 200 },
  { provider: rdcChacabuco, name: 'resultados sin respuesta observada', responseStatus: 0 },
  { provider: centroDm, name: 'sesión previa', alreadySignedIn: true },
  { provider: centroDm, name: 'señal de rechazo en la lectura final', latest: { loginRejected: true } },
  { provider: rdcChacabuco, name: 'términos pendientes en la lectura final', latest: { termsRequired: true } },
  { provider: percamb, name: 'corrección manual durante MFA', manual: true },
  { provider: percamb, name: 'desafío incompleto hasta timeout', timedOut: true },
];

for (const scenario of cases) {
  test(`el runner no guarda credenciales ante ${scenario.name}`, { timeout: 3000 }, async t => {
    const { provider } = scenario;
    const result = results[provider.id as keyof typeof results];
    const challenge = snap({ url: provider.loginUrl, otp: true, explicitOtp: true });
    const config = { ...loadConfig({}, []), loginTimeoutMs: scenario.timedOut ? 30 : 1000 };
    const job = new ImportJob(provider.id, provider.name);
    const files = new JobFileStore(config.tmpDir, job.id);
    let saves = 0;
    let submissions = 0;
    let page = scenario.alreadySignedIn ? result : snap({ url: provider.loginUrl, hasPasswordField: true });
    const ticket = new OneUseLogin(fields, () => { saves++; });
    const opener = t.mock.method(BrowserSession, 'open', async () => ({
      provider,
      gotoLogin: async () => {},
      loginSnapshot: async () => page,
      submitLogin: async (input: OneUseLogin) => {
        assert.deepEqual(input.take(), fields);
        submissions++;
        page = scenario.manual || scenario.timedOut ? challenge : result;
        return { submitted: true, clear: async () => {} };
      },
      watchLoginResponses: () => ({ status: () => scenario.responseStatus ?? 200, rejected: () => false, stop: () => {} }),
      confirmLogin: async () => evaluateLogin({ ...page, ...scenario.latest }, provider).authenticated,
      activePage: () => ({ bringToFront: async () => { if (scenario.manual) page = result; } }),
      isPercambResultsPage: async () => true,
      listStudies: async () => ({ studies: [] }),
    }) as unknown as BrowserSession);
    const host = new BrowserHost({ headless: true, chromiumSandbox: true, debugArtifacts: false, debugDir: config.tmpDir });
    const runner = new AgentImportRunner(job, { config, provider, files, log: silentLogger },
      { host, createModel: () => new RulesModel(), loginPollMs: 1 });

    await runner.start(ticket);
    assert.equal(opener.mock.callCount(), 1);
    assert.equal(job.state, scenario.timedOut ? JobState.AUTH_TIMEOUT : JobState.WAITING_SELECTION);
    assert.equal(submissions, scenario.alreadySignedIn ? 0 : 1);
    assert.equal(job.eventsSince(0).some(event => event.state === JobState.HUMAN_ACTION_REQUIRED), !!(scenario.manual || scenario.timedOut));
    assert.equal(saves, 0);
    ticket.confirmAuthentication();
    assert.equal(saves, 0, 'the transient credential ticket was revoked');
  });
}

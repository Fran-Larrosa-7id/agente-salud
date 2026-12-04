import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { IncomingMessage } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { loadConfig } from '../../src/config.js';
import { JobManager } from '../../src/jobs/job-manager.js';
import type { LoginCredentials } from '../../src/jobs/login-credentials.js';
import { JobState } from '../../src/jobs/states.js';
import { PROVIDERS } from '../../src/providers/index.js';
import { createLogger } from '../../src/security/logger.js';
import { createApp } from '../../src/server/app.js';
import { createGoogleServices } from '../../src/server/google-services.js';
import { allowsLabTrialRequest } from '../../src/server/portal-auth.js';

function trialEnv(origin = 'http://127.0.0.1:8123') {
  return { NODE_ENV: 'test', AUTH_MODE: 'google', STORAGE_PROVIDER: 'local', PUBLIC_BASE_URL: origin,
    PORT: '8123',
    GOOGLE_CLIENT_ID: 'synthetic', GOOGLE_CLIENT_SECRET: 'synthetic', GOOGLE_REDIRECT_URI: origin + '/api/auth/google/callback',
    SESSION_SECRET: 'A'.repeat(45), TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    DATABASE_PATH: process.cwd() + '/private/local-test-unused.sqlite', LAB_CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64') };
}

test('lab vault configuration is off by default and restricted to a loopback test listener', () => {
  const env = trialEnv();
  assert.equal(loadConfig(env, []).labCredentialsEncryptionKey, undefined);
  const enabled = { ...env, LAB_CREDENTIALS_ENABLED: 'true' };
  for (const NODE_ENV of [undefined, '', 'development', 'production', 'TEST', 'unexpected']) {
    assert.throws(() => loadConfig({ ...enabled, NODE_ENV }, []), /NODE_ENV=test/);
  }
  assert.throws(() => loadConfig(enabled, ['--fake']), /runner agent/);
  assert.throws(() => loadConfig({ ...enabled, HOST: '0.0.0.0' }, []), /HOST loopback/);
  assert.throws(() => loadConfig({ ...enabled, HOST: '::' }, []), /HOST loopback/);
  assert.throws(() => loadConfig({ ...enabled, HOST: '::1' }, []), /HOST loopback/);
  assert.throws(() => loadConfig({ ...enabled, PORT: '8787' }, []), /mismo PORT/);
  for (const origin of ['https://portal.example.test', 'https://localhost.example.test', 'https://127.0.0.2:8123']) {
    assert.throws(() => loadConfig({ ...trialEnv(origin), LAB_CREDENTIALS_ENABLED: 'true' }, []), /PUBLIC_BASE_URL y HOST loopback/);
  }
  assert.throws(() => loadConfig({ ...trialEnv('https://127.0.0.1:8123'), LAB_CREDENTIALS_ENABLED: 'true' }, []), /HTTP directo/);
  for (const origin of ['http://localhost:8123', 'http://127.0.0.1:8123']) {
    assert.ok(loadConfig({ ...trialEnv(origin), LAB_CREDENTIALS_ENABLED: 'true' }, []).labCredentialsEncryptionKey);
  }
  assert.ok(loadConfig({ ...trialEnv('http://[::1]:8123'), HOST: '::1', LAB_CREDENTIALS_ENABLED: 'true' }, []).labCredentialsEncryptionKey);
  assert.throws(() => loadConfig({ ...env, LAB_CREDENTIALS_ENABLED: 'true', LAB_CREDENTIALS_ENCRYPTION_KEY: env.TOKEN_ENCRYPTION_KEY }, []), /independiente/);
});

test('lab vault request gate requires a direct loopback socket and matching authority', () => {
  const config = loadConfig({ ...trialEnv(), LAB_CREDENTIALS_ENABLED: 'true' }, []);
  const request = ({ remoteAddress = '127.0.0.1', localAddress = '127.0.0.1', localPort = 8123,
    host = '127.0.0.1:8123', duplicateHost = false, headers = {} as Record<string, string> } = {}) => {
    const socket = new Socket();
    Object.defineProperties(socket, {
      remoteAddress: { value: remoteAddress }, localAddress: { value: localAddress }, localPort: { value: localPort },
    });
    const req = new IncomingMessage(socket);
    req.headers = { host, ...headers };
    Object.defineProperty(req, 'headersDistinct', { value: { host: duplicateHost ? [host, 'portal.example.test'] : [host] } });
    return req;
  };
  assert.equal(allowsLabTrialRequest(request(), config), true);
  assert.equal(allowsLabTrialRequest(request({ remoteAddress: '::ffff:127.0.0.1' }), config), true);
  for (const req of [
    request({ remoteAddress: '192.0.2.1' }), request({ localAddress: '192.0.2.2' }), request({ localPort: 8124 }),
    request({ host: 'portal.example.test' }), request({ duplicateHost: true }),
    request({ headers: { forwarded: 'for=127.0.0.1' } }), request({ headers: { 'x-forwarded-host': '127.0.0.1:8123' } }),
  ]) assert.equal(allowsLabTrialRequest(req, config), false);
  assert.equal(allowsLabTrialRequest(request({ remoteAddress: '192.0.2.1' }), loadConfig(trialEnv(), [])), true);
});

test('lab vault HTTP: consent, opt-in, isolation, abuse protection, no secrets and forget during login', { timeout: 15000 }, async () => {
  const env = trialEnv();
  const config = loadConfig({ ...env, LAB_CREDENTIALS_ENABLED: 'true' }, []);
  config.databasePath = ':memory:';
  const google = createGoogleServices(config, async () => { throw Error('External network forbidden'); })!;
  const logs: string[] = [];
  const received: (LoginCredentials | undefined)[] = [];
  const creds = { username: 'synthetic-person-07', password: 'synthetic-secret-value' };
  let pending: (() => void) | undefined;
  // The synthetic institution returns the same request object only after
  // accepting both exact fields. No production institution implements this contract.
  const authenticate = (request: { fields: LoginCredentials }) => ({
    request,
    accepted: request.fields.username === creds.username &&
      [creds.password, 'synthetic-delay'].includes(request.fields.password) &&
      request.fields.providerTermsAccepted === true,
  });
  const manager = new JobManager({ config, providers: PROVIDERS, log: createLogger('debug', line => logs.push(line)), runnerFactory: job => ({
    async start(ticket) {
      const input = ticket?.take(); received.push(input);
      if (input) {
        const request = { fields: input };
        const response = authenticate(request);
        if (response.request === request && response.accepted) {
          if (input.password === 'synthetic-delay') await new Promise<void>(resolve => { pending = resolve; });
          ticket?.confirmAuthentication();
        }
      }
      job.fail(JobState.ERROR, 'SYNTHETIC_DONE');
    },
    async importSelected() { throw Error('not used'); }, async dispose() {},
  }) });
  const app = createApp({ config, manager, providers: PROVIDERS, google, legalPages: false,
    canConfirmLabCredentials: provider => provider.id === 'rdcchacabuco', info: { runner: 'agent', model: 'rules', modelReady: true } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  config.publicBaseUrl = base;
  function login(sub: string) {
    const { id } = google.db.upsertUser(sub, sub + '@example.test');
    const raw = randomBytes(32).toString('hex');
    google.db.createSession(createHmac('sha256', config.google!.sessionSecret).update(raw).digest('hex'), id, Date.now() + 60_000);
    return 'portal_session=' + raw;
  }
  const owner = login('synthetic-owner'), other = login('other-owner');
  const api = (endpoint: string, { cookie = owner, method = 'GET', origin = base, credentials, headers = {} }: {
    cookie?: string; method?: string; origin?: string; credentials?: unknown; headers?: Record<string, string>;
  } = {}) => fetch(base + endpoint, { method, headers: { 'cookie': cookie, 'origin': origin, 'content-type': 'application/json', ...headers },
    body: credentials !== undefined ? JSON.stringify({ credentials }) : undefined });
  const loc = '/api/lab-credentials/rdcchacabuco', imports = '/api/imports/rdcchacabuco';
  const manual = { ...creds, consent: true, providerTermsAccepted: true };
  const post = (credentials: unknown) => api(imports, { method: 'POST', credentials });
  try {
    assert.equal((await api(loc, { cookie: '' })).status, 401);
    assert.equal((await api(loc, { origin: 'https://other.test' })).status, 403);
    assert.equal((await api(loc, { method: 'DELETE', origin: 'https://other.test' })).status, 403);
    assert.equal((await api(loc, { headers: { 'X-Forwarded-For': '127.0.0.1' } })).status, 403);
    assert.deepEqual(await (await api(loc)).json(), { enabled: true, saved: null });
    assert.equal((await post({ useSaved: true, providerTermsAccepted: true })).status, 400);
    assert.equal((await post({ useSaved: true, consent: true })).status, 400);
    assert.equal((await post({ useSaved: true, consent: true, providerTermsAccepted: true })).status, 409);
    assert.equal((await post(manual)).status, 201);
    assert.deepEqual(await (await api(loc)).json(), { enabled: true, saved: null });
    assert.equal((await post({ ...manual, remember: true })).status, 201);
    assert.deepEqual(await (await api(loc)).json(), { enabled: true, saved: { maskedUsername: '••••07' } });
    assert.deepEqual(await (await api(loc, { cookie: other })).json(), { enabled: true, saved: null });
    assert.deepEqual(await (await api('/api/lab-credentials/centrodm')).json(), { enabled: false, saved: null });
    const res = await post({ useSaved: true, consent: true, providerTermsAccepted: true });
    assert.equal(res.status, 201);
    const exposed = [await res.text(), ...logs].join('\n');
    assert.ok(!exposed.includes(creds.username) && !exposed.includes(creds.password));
    assert.deepEqual(received.at(-1), { ...creds, providerTermsAccepted: true });
    assert.equal((await post({ ...manual, username: 'synthetic-other-person', remember: true })).status, 201);
    assert.deepEqual(await (await api(loc)).json(), { enabled: true, saved: { maskedUsername: '••••07' } });
    assert.equal((await post({ ...manual, password: 'synthetic-invalid', remember: true })).status, 201);
    assert.deepEqual(await (await api(loc)).json(), { enabled: true, saved: { maskedUsername: '••••07' } });
    assert.equal((await post({ ...manual, password: 'synthetic-delay', remember: true })).status, 201);
    assert.equal((await api(loc, { method: 'DELETE' })).status, 204);
    assert.ok(pending); pending();
    assert.deepEqual(await (await api(loc)).json(), { enabled: true, saved: null });
  } finally {
    pending?.(); await manager.shutdown(); google.db.close(); server.closeAllConnections(); server.close();
  }
});

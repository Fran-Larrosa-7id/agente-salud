import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { AGENT_ROOT, type Config } from '../../src/config.js';
import { JobManager } from '../../src/jobs/job-manager.js';
import { fakeRunnerFactory } from '../../src/jobs/fake-runner.js';
import { PROVIDERS } from '../../src/providers/index.js';
import { createApp } from '../../src/server/app.js';
import { silentLogger } from '../../src/security/logger.js';
import { testConfig } from '../helpers.js';
import { testBrowserChannel } from '../browser-channel.js';

async function serve(over: Partial<Config> = {}, legalPages?: boolean) {
  const config = testConfig({ portalDir: path.resolve(AGENT_ROOT, '../portal-pacientes'), ...over });
  const manager = new JobManager({ config, providers: PROVIDERS, log: silentLogger, runnerFactory: fakeRunnerFactory() });
  const server = createApp({ config, manager, providers: PROVIDERS, info: { runner: 'fake', model: 'rules', modelReady: true },
    ...(legalPages === undefined ? {} : { legalPages }) }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: async () => { await manager.shutdown(); await new Promise(resolve => server.close(resolve)); } };
}

test('Privacidad y Términos son públicos: 200 sin sesión, borrador visible, sin recursos externos ni datos del servidor', async () => {
  // Con acceso privado activo: el resto de la API sigue exigiendo sesión.
  const app = await serve({ portalAuth: { username: 'qa', password: 'clave-de-prueba' } });
  try {
    for (const page of ['privacidad', 'terminos']) {
      for (const url of [app.base + '/' + page, app.base + '/' + page + '/']) {
        const response = await fetch(url, { redirect: 'manual' });
        assert.equal(response.status, 200, url);
        assert.match(response.headers.get('content-type') || '', /text\/html/);
        assert.match(response.headers.get('content-security-policy') || '', /default-src 'none'/);
        assert.match(response.headers.get('x-robots-tag') || '', /noindex/);
        assert.equal(response.headers.get('set-cookie'), null);
        const html = await response.text();
        assert.match(html, /Borrador para revisión legal\. Todavía no está vigente\./);
        assert.match(html, /<dt>Versión:<\/dt>/);
        assert.match(html, /Volver al Portal/);
        for (const [, ref] of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.match(ref, /^(?:\/|#|data:image\/svg\+xml,)/, 'recurso externo: ' + ref);
        assert.doesNotMatch(html, /<script|<iframe|fonts\.googleapis|portal-pacientes-agent|\/var\/lib|[A-Z]:\\/i);
        assert.ok(!html.includes(AGENT_ROOT));
      }
      assert.equal((await fetch(app.base + '/' + page, { method: 'HEAD' })).status, 200);
    }
    const privacy = await (await fetch(app.base + '/privacidad')).text();
    assert.match(privacy, /<h1>Política de Privacidad<\/h1>/);
    assert.match(privacy, /1\.0 — Borrador para revisión legal/);
    assert.match(privacy, /16\. Contacto/);
    const terms = await (await fetch(app.base + '/terminos')).text();
    assert.match(terms, /<h1>Términos y Condiciones de Uso<\/h1>/);
    assert.match(terms, /1\.0 — Borrador para revisión legal/);
    assert.match(terms, /17\. Contacto/);
    const css = await fetch(app.base + '/legal-assets/legal.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') || '', /text\/css/);
    assert.doesNotMatch(await css.text(), /@import|url\(/);
    assert.equal((await fetch(app.base + '/api/health')).status, 401);
  } finally { await app.close(); }
});

test('Fuera de desarrollo (borradores deshabilitados) las páginas legales responden 404', async () => {
  const app = await serve({}, false);
  try {
    for (const url of ['/privacidad', '/terminos', '/legal-assets/legal.css']) {
      const response = await fetch(app.base + url);
      assert.equal(response.status, 404, url);
      assert.doesNotMatch(await response.text(), /Política|Términos/);
    }
  } finally { await app.close(); }
});

test('Páginas legales responsive y enlazadas desde el login y Ayuda', { timeout: 90_000 }, async () => {
  const app = await serve();
  const browser = await chromium.launch({ headless: true, ...(testBrowserChannel ? { channel: testBrowserChannel } : {}) });
  try {
    for (const [width, height] of [[320, 640], [390, 844], [768, 1024], [1366, 900]]) {
      const page = await browser.newPage({ viewport: { width, height } });
      const problems: string[] = [];
      page.on('pageerror', error => problems.push(error.message));
      page.on('console', message => { if (message.type() === 'error') problems.push(message.text()); });
      page.on('request', request => { if (new URL(request.url()).origin !== app.base) problems.push('externo: ' + request.url()); });
      for (const doc of ['privacidad', 'terminos']) {
        await page.goto(app.base + '/' + doc);
        // Como texto: tsx agrega helpers (__name) a las funciones con nombre, que no existen en la página.
        const m = await page.evaluate(`(() => {
          const rect = (selector) => [...document.querySelectorAll(selector)].map(el => el.getBoundingClientRect());
          return {
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            font: parseFloat(getComputedStyle(document.querySelector('.doc p')).fontSize),
            text: Math.max(...rect('.doc p').map(r => r.width)),
            h1: document.querySelectorAll('h1').length,
            targets: rect('.top a, .docnav a, .foot a').map(r => Math.min(r.height, r.width)),
            back: rect('a.btn[href="/"]').filter(r => r.width > 0).length,
          };
        })()`) as { overflow: number; font: number; text: number; h1: number; targets: number[]; back: number };
        const label = `${doc} ${width}px`;
        assert.equal(m.overflow, 0, label + ': desborde horizontal');
        assert.ok(m.font >= 16, label + ': letra chica');
        assert.ok(m.text <= 720, label + ': renglón demasiado largo (' + m.text + 'px)');
        assert.equal(m.h1, 1, label);
        assert.ok(m.targets.every(size => size >= 44), label + ': objetivo táctil menor a 44px');
        assert.equal(m.back, 2, label + ': faltan botones para volver al Portal');
      }
      assert.deepEqual(problems, []);
      await page.close();
    }

    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(app.base + '/#/login');
    const footLink = page.locator('.auth-foot .legal-links a[href="/privacidad"]');
    await footLink.waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    await footLink.click();
    await page.waitForURL(app.base + '/privacidad');
    assert.equal(await page.locator('h1').innerText(), 'Política de Privacidad');
    await page.click('.foot a.btn[href="/"]');
    await page.waitForSelector('#login-form');
    await page.click('#login-form [type=submit]');
    await page.waitForSelector('.home-head');
    await page.goto(app.base + '/#/ayuda');
    const helpLink = page.locator('.help-legal a[href="/terminos"]');
    await helpLink.waitFor({ state: 'visible' });
    await helpLink.click();
    await page.waitForURL(app.base + '/terminos');
    assert.equal(await page.locator('h1').innerText(), 'Términos y Condiciones de Uso');
  } finally { await browser.close(); await app.close(); }
});

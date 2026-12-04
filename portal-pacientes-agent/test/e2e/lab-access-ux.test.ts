import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import path from 'node:path';
import express from 'express';
import { chromium } from 'playwright';

const portal = fileURLToPath(new URL('../../../portal-pacientes/', import.meta.url));
test('parsers: leading zeros, independent provider labels, ambiguous or missing values', async () => {
  const { parseReceipt } = await import(new URL('../../../portal-pacientes/js/receipt-ocr-parser.js', import.meta.url).href);
  assert.deepEqual(parseReceipt('percamb', 'DNI: 001234\nContraseña: z0O-Dl'), { username: '001234', password: 'z0O-Dl' });
  assert.deepEqual(parseReceipt('centrodm', 'Número de acceso: 0012\nClave: Dm0a1'), { username: '0012', password: 'Dm0a1' });
  assert.deepEqual(parseReceipt('rdcchacabuco', 'Documento: 001234\nNúmero de acceso: R0cAa29'), { username: '001234', password: 'R0cAa29' });
  assert.deepEqual(parseReceipt('percamb', 'DNI: 1000\nDNI: 2000\nClave: no clara'), { username: '', password: '' });
});

test('Portal: opt-in, saved access with consent, and synthetic local OCR', { timeout: 95000 }, async t => {
  const app = express();
  app.use(express.json());
  const requests: Record<string, unknown>[] = [];
  let saved = false, enabled = false;
  app.get('/api/auth/session', (_req, res) => res.json({
    mode: 'google', enabled: true, authenticated: true, storageProvider: 'local', drive: 'connected',
    user: { id: 'a'.repeat(64), email: 'qa@example.test' },
    labLoginForms: { percamb: 'Usuario o DNI', centrodm: 'Usuario', rdcchacabuco: 'E-mail o DNI' },
    labLoginTerms: { rdcchacabuco: '/terms-synthetic' },
  }));
  app.get('/api/studies', (_req, res) => res.json({ studies: [] }));
  app.get('/api/lab-credentials/:provider', (_req, res) => res.json({ enabled, saved: saved ? { maskedUsername: '••••34' } : null }));
  app.delete('/api/lab-credentials/:provider', (_req, res) => { saved = false; res.sendStatus(204); });
  app.post('/api/imports/:provider', (req, res) => { requests.push(req.body.credentials); res.status(409).json({ error: 'TOO_MANY_JOBS' }); });
  app.use(express.static(portal));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, reducedMotion: 'reduce' });
  const fetched: string[] = [], outside: string[] = [];
  await page.context().route('**/*', async route => {
    const url = route.request().url();
    if (!url.startsWith(base + '/')) { outside.push(url); await route.abort(); return; }
    fetched.push(url);
    await route.continue();
  });
  const snapDir = process.env.LAB_QA_SCREENSHOTS;
  if (snapDir) await mkdir(snapDir, { recursive: true });
  const snap = async (name: string) => { if (snapDir) await page.screenshot({ path: path.join(snapDir, name), fullPage: true }); };
  const choose = async () => {
    await page.getByRole('button', { name: 'Escribir mis datos', exact: true }).click();
  };
  await page.goto(base + '/#/traer?inst=pc');
  await page.getByRole('button', { name: 'Escanear mi comprobante' }).waitFor();
  assert.ok(!fetched.some(url => url.includes('ocr-vendor')));
  for (const width of [360, 390, 820, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overflow at ' + width);
  }
  await snap('acceso-desktop.png');
  await choose();
  assert.equal(await page.getByText('Recordar mis datos para la próxima vez').isVisible(), false);
  await page.locator('#lab-username').fill('001234');
  await page.locator('#lab-password').fill('synthetic');
  await page.getByRole('button', { name: 'Mostrar contraseña' }).click();
  assert.equal(await page.locator('#lab-password').getAttribute('type'), 'text');
  await page.getByRole('button', { name: 'Ocultar contraseña' }).click();
  await page.getByRole('button', { name: 'Conectar y buscar estudios' }).click();
  assert.equal(requests.length, 0);

  saved = enabled = true;
  await page.goto(base + '/#/traer?inst=rdc');
  await page.reload();
  await page.getByRole('button', { name: 'Usar mis datos guardados' }).click();
  assert.equal(await page.locator('#lab-password').isVisible(), false);
  await page.locator('#lab-consent').check();
  const submit = page.getByRole('button', { name: 'Conectar y buscar estudios' });
  await submit.click();
  assert.equal(requests.length, 0, 'still requires RDC terms');
  await page.locator('#lab-terms').check();
  await submit.click();
  await page.locator('#live-open-error [role=alert]').waitFor();
  assert.deepEqual(requests[0], { useSaved: true, consent: true, providerTermsAccepted: true });
  await page.getByRole('button', { name: 'Actualizar mis datos' }).click();
  const remember = page.locator('#lab-remember');
  assert.equal(await remember.isChecked(), false);
  await remember.check();
  await page.locator('#lab-username').fill('001234');
  await page.locator('#lab-password').fill('synthetic-update');
  await page.locator('#lab-consent').check();
  await page.locator('#lab-terms').check();
  await submit.click();
  await page.locator('#live-open-error [role=alert]').waitFor();
  assert.deepEqual(requests[1], { username: '001234', password: 'synthetic-update', consent: true, providerTermsAccepted: true, remember: true });
  await page.locator('#lab-forget').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Olvidar mis datos' }).click();
  await page.getByText('Borramos los datos guardados de esta institución.').waitFor();
  assert.equal(await page.locator('#lab-use-saved').isVisible(), false);

  await page.goto(base + '/#/traer?inst=pc'); await page.reload();
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole('button', { name: 'Escanear mi comprobante' }).click();
  await page.getByRole('button', { name: 'Usar cámara' }).waitFor();
  assert.equal(await page.locator('[capture=environment]').count(), 1);
  assert.ok(!fetched.some(url => url.includes('ocr-vendor')), 'only load OCR when given an image');
  await snap('escaneo-mobile.png');
  const buffer = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 1050; canvas.height = 280;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 1050, 280); ctx.fillStyle = '#111'; ctx.font = '48px Arial';
    ctx.fillText('Usuario: 001234', 30, 85); ctx.fillText('Clave: Abc123', 30, 180);
    return canvas.toDataURL('image/png').split(',')[1];
  }), 'base64');
  const fixture = { name: 'sintetico.png', mimeType: 'image/png', buffer };
  await page.locator('[data-file-input]').setInputFiles(fixture);
  await page.getByRole('button', { name: 'Cancelar escaneo' }).click();
  await page.getByText('Escaneo cancelado.').waitFor();
  await page.locator('[data-camera-input]').dispatchEvent('cancel');
  await page.getByText(/No se eligió una foto/).waitFor();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const scanStarted = performance.now();
  await page.locator('[data-file-input]').setInputFiles(fixture);
  await page.getByRole('heading', { name: 'Revisá los datos de acceso' }).waitFor({ timeout: 45000 });
  t.diagnostic('OCR fixture in Chrome with 4x CPU throttling: ' + Math.round(performance.now() - scanStarted) + ' ms');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await cdp.detach();
  assert.equal(await page.locator('[data-user]').inputValue(), '001234');
  assert.equal(await page.locator('[data-pass]').inputValue(), 'Abc123');
  assert.equal(requests.length, 2);
  await snap('revision-mobile.png');
  await page.locator('[data-pass]').fill('synthetic-edited');
  await page.getByRole('button', { name: 'Continuar con estos datos' }).click();
  assert.equal(await page.locator('#lab-password').inputValue(), 'synthetic-edited');
  assert.equal(await page.locator('#lab-consent').isChecked(), false);
  assert.equal(await remember.isChecked(), false);
  assert.equal(requests.length, 2);
  assert.ok(outside.every(url => url.startsWith('https://fonts.googleapis.com/')));
});
import { createReadStream, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express, { type NextFunction, type Request, type Response } from 'express';
import { AGENT_ROOT, type Config } from '../config.js';
import path from 'node:path';
import { isUuid } from '../jobs/file-store.js';
import { SelectionError } from '../jobs/job.js';
import { ManagerError, type JobManager } from '../jobs/job-manager.js';
import type { LoginCredentials } from '../jobs/login-credentials.js';
import type { ProviderConfig } from '../providers/types.js';
import { streamJobEvents } from './sse.js';
import { desktopHtml, interactive, type RemoteDesktop } from './remote-desktop.js';
import { allowsLabTrialRequest, installPortalAuth, isSecureRequest, requestOrigin } from './portal-auth.js';
import { installLegalPages, legalPagesEnabled } from './legal-pages.js';
import type { GoogleServices } from './google-services.js';
import { CloudError } from '../storage/errors.js';
import type { StoredStudy } from '../storage/database.js';

export interface AppDeps {
  config: Config;
  manager: JobManager;
  providers: Record<string, ProviderConfig>;
  desktop?: RemoteDesktop;
  google?: GoogleServices;
  /** An injected runner with proof of the exact credential attempt may opt in for its providers. */
  canConfirmLabCredentials?: (provider: ProviderConfig) => boolean;
  /** Páginas legales: siempre publicadas salvo que se pase false. */
  legalPages?: boolean;
  info: {
    runner: string;
    model: string;
    modelReady: boolean;
    browserReady?: boolean | null;
    browserChannel?: string;
  };
}

export function createApp({ config, manager, providers, info, desktop, google, canConfirmLabCredentials, legalPages = legalPagesEnabled() }: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use((req, res, next) => {
    if (!allowsLabTrialRequest(req, config)) {
      return void res.set('cache-control', 'no-store').status(403).json({ error: 'LAB_TRIAL_REQUIRES_DIRECT_LOOPBACK' });
    }
    next();
  });
  app.get('/health', (_req, res) => res.set('cache-control', 'no-store').json({ ok: true }));
  // Públicas, sin sesión: se registran antes de la autenticación del Portal.
  installLegalPages(app, legalPages);
  const labLoginForms = info.runner === 'agent' && (config.authMode === 'google' || config.portalAuth) ? Object.fromEntries(
    Object.values(providers).filter(p => p.loginForm).map(p => [p.id, p.loginForm!.usernameLabel]),
  ) : undefined;
  const termsEntries = labLoginForms ? Object.values(providers).flatMap(p =>
    p.loginForm?.termsUrl ? [[p.id, p.loginForm.termsUrl] as const] : []) : [];
  const labLoginTerms: Record<string, string> | undefined = termsEntries.length ? Object.fromEntries(termsEntries) : undefined;
  const access = installPortalAuth(app, config, manager, google, labLoginForms, labLoginTerms);
  app.locals.portalAccess = access;
  desktop?.authorizeWith(access, config);

  // CORS con lista blanca de orígenes del frontend.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (config.authMode !== 'google' && origin && config.allowedOrigins.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type');
      res.setHeader('access-control-expose-headers', 'x-content-sha256, x-artifact-kind');
      res.setHeader('access-control-max-age', '600');
    }
    if (req.method === 'OPTIONS') return void res.status(204).end();
    next();
  });

  app.use('/api', (_req, res, next) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    next();
  });
  app.use('/api', express.json({ limit: '8kb' }));

  const jobParam = (req: Request, res: Response) => {
    const id = String(req.params.jobId);
    const job = isUuid(id) ? manager.getForOwner(id, access.owner(req)) : undefined;
    if (!job) res.status(404).json({ error: 'JOB_NOT_FOUND' });
    return job;
  };

  if (desktop && config.remoteLogin) {
    app.get('/remote-assets/portal-login.js', (_req, res) => {
      res.set('cache-control', 'no-store').sendFile(path.join(AGENT_ROOT, 'src/server/remote-client.js'));
    });
    app.get('/remote-assets/portal-keyboard.js', (_req, res) => {
      res.set('cache-control', 'no-store').sendFile(path.join(AGENT_ROOT, 'src/server/remote-keyboard.js'));
    });
    app.get('/remote-assets/portal-view.css', (_req, res) => {
      res.set('cache-control', 'no-store').sendFile(path.join(AGENT_ROOT, 'src/server/remote-view.css'));
    });
    app.use('/remote-assets', (_req, res, next) => { res.set('cache-control', 'no-store'); next(); }, express.static('/usr/share/novnc', { etag: false, maxAge: 0 }));
    app.get('/remote/:jobId', async (req, res) => {
        const id = String(req.params.jobId);
        const job = isUuid(id) ? manager.getForOwner(id, access.owner(req)) : undefined;
        const nonce = randomBytes(16).toString('hex');
        res.set('cache-control', 'no-store');
        res.set('referrer-policy', 'no-referrer');
        // noVNC decodifica tiles PNG/JPEG en imágenes data: antes de dibujarlos en el canvas.
        const pageOrigin = requestOrigin(req, config);
        const websocketOrigin = pageOrigin ? new URL(pageOrigin) : null;
        if (websocketOrigin) websocketOrigin.protocol = isSecureRequest(req, config) ? 'wss:' : 'ws:';
        res.set('content-security-policy', `default-src 'self'; img-src 'self' data:; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; connect-src 'self'${websocketOrigin ? ` ${websocketOrigin.origin}` : ''}; frame-ancestors 'self'`);
        res.status(job ? 200 : 404).type('html').send(desktopHtml(id, nonce, job?.providerName, job?.provider, !job, req.query.aux === '1'));
    });
    app.post('/api/imports/:jobId/desktop', async (req, res) => {
      const job = jobParam(req, res);
      if (!job) return;
      if (!interactive(job)) return void res.status(409).json({ error: job.isTerminal ? 'JOB_TERMINAL' : 'DESKTOP_PREPARING' });
      try {
        if (req.body?.layout !== undefined) {
          if (!['mobile', 'desktop'].includes(req.body.layout) || ['width', 'height'].some(key => req.body[key] !== undefined && (!Number.isFinite(req.body[key]) || req.body[key] < 1 || req.body[key] > 2000))) return void res.status(400).json({ error: 'INVALID_DISPLAY' });
          await desktop.configure(job, manager.remotePage(job.id), req.body.layout, req.body.width, req.body.height);
        }
        const token = await desktop.start(job);
        if (access.owner(req) !== job.ownerUserId) { await desktop.stop(job.id); return void res.status(401).json({ error: 'SESSION_EXPIRED' }); }
        if (!interactive(job)) return void res.status(409).json({ error: 'JOB_TERMINAL' });
        res.cookie('portal_remote', token, { httpOnly: true, sameSite: 'strict', secure: isSecureRequest(req, config), path: `/remote/${job.id}/`, maxAge: config.loginTimeoutMs });
        res.json({ ready: true, display: desktop.displayInfo(job, manager.remotePage(job.id)) });
      } catch { res.status(503).json({ error: 'DESKTOP_UNAVAILABLE' }); }
    });
    app.get('/api/imports/:jobId/display', async (req, res) => {
      const job = jobParam(req, res); if (!job) return;
      if (!interactive(job)) return void res.status(409).json({ error: 'DESKTOP_NOT_AVAILABLE' });
      const display = await desktop.refresh(job, manager.remotePage(job.id));
      if (access.owner(req) !== job.ownerUserId) return void res.status(401).json({ error: 'SESSION_EXPIRED' });
      res.json(display);
    });
    app.post('/api/imports/:jobId/navigation', async (req, res) => {
      const job = jobParam(req, res); if (!job) return;
      if (!interactive(job)) return void res.status(409).json({ error: 'DESKTOP_NOT_AVAILABLE' });
      if (!['back', 'forward'].includes(req.body?.action)) return void res.status(400).json({ error: 'INVALID_NAVIGATION' });
      const page = manager.remotePage(job.id); if (!page) return void res.status(409).json({ error: 'DESKTOP_NOT_AVAILABLE' });
      await (req.body.action === 'back' ? page.goBack({ waitUntil: 'commit', timeout: 5000 }) : page.goForward({ waitUntil: 'commit', timeout: 5000 })).catch(() => {});
      if (access.owner(req) !== job.ownerUserId) return void res.status(401).json({ error: 'SESSION_EXPIRED' });
      res.json({ accepted: true });
    });
    app.post('/api/imports/:jobId/resume', async (req, res) => {
      const job = jobParam(req, res);
      if (!job) return;
      try {
        await manager.resume(job.id, () => desktop.stop(job.id));
        res.json({ accepted: true });
      } catch (error) {
        if (error instanceof ManagerError) return void res.status(error.status).json({ error: error.code });
        throw error;
      }
    });
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      runner: info.runner,
      model: info.model,
      modelReady: info.modelReady,
      headless: config.headless,
      remoteLogin: config.remoteLogin,
      browserReady: info.browserReady ?? null,
      browserChannel: info.browserChannel || null,
      providers: Object.values(providers).map((p) => ({ id: p.id, name: p.name })),
    });
  });

  const credentialVault = (provider: string) =>
    labLoginForms && Object.hasOwn(labLoginForms, provider) ? google?.labCredentials : undefined;
  const canRemember = (provider: string) => canConfirmLabCredentials?.(providers[provider]) === true;
  app.get('/api/lab-credentials/:provider', (req, res) => {
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin && req.headers.origin !== requestOrigin(req, config))) {
      return void res.status(403).json({ error: 'ORIGIN_NOT_ALLOWED' });
    }
    const provider = String(req.params.provider);
    const vault = credentialVault(provider);
    res.json({ enabled: !!vault && canRemember(provider), saved: vault?.metadata(access.owner(req)!, provider) ?? null });
  });
  app.delete('/api/lab-credentials/:provider', (req, res) => {
    const provider = String(req.params.provider);
    const vault = credentialVault(provider);
    if (!vault) return void res.status(404).json({ error: 'LAB_CREDENTIALS_UNAVAILABLE' });
    vault.forget(access.owner(req)!, provider);
    res.status(204).end();
  });

  app.post('/api/imports/:provider', (req, res) => {
    const provider = String(req.params.provider);
    const credentials = req.body?.credentials;
    if (req.body && typeof req.body === 'object') delete req.body.credentials;
    try {
      const owner = access.owner(req)!;
      if (credentials !== undefined) {
        if (!labLoginForms || !Object.hasOwn(labLoginForms, provider)) return void res.status(400).json({ error: 'LAB_LOGIN_UNAVAILABLE' });
        const origin = requestOrigin(req, config);
        const local = origin && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname) &&
          (config.publicBaseUrl === origin || req.headers.origin === origin || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || ''));
        if (!(req.secure || config.publicBaseUrl?.startsWith('https:') || local)) return void res.status(403).json({ error: 'LAB_LOGIN_REQUIRES_HTTPS' });
        if (process.env.PWDEBUG && process.env.PWDEBUG !== '0' || process.env.DEBUG?.split(/[\s,]+/).some(value => value.includes('*') || value.startsWith('pw:'))) {
          return void res.status(503).json({ error: 'LAB_LOGIN_UNAVAILABLE' });
        }
        if (credentials?.consent !== true) return void res.status(400).json({ error: 'LAB_LOGIN_CONSENT_REQUIRED' });
        if (labLoginTerms && Object.hasOwn(labLoginTerms, provider) && credentials.providerTermsAccepted !== true) {
          return void res.status(400).json({ error: 'LAB_TERMS_REQUIRED' });
        }
        if (credentials.useSaved === true) {
          if (credentials.username !== undefined || credentials.password !== undefined || credentials.remember === true) {
            return void res.status(400).json({ error: 'INVALID_LAB_LOGIN' });
          }
        } else if (typeof credentials.username !== 'string' || !credentials.username.trim() || credentials.username.length > 256 ||
            typeof credentials.password !== 'string' || !credentials.password || credentials.password.length > 512) {
          return void res.status(400).json({ error: 'INVALID_LAB_LOGIN' });
        }
      }
      if (config.storageProvider === 'google_drive') {
        const status = google!.db.connection(owner).status;
        if (status === 'disconnected') return void res.status(409).json({ error: 'DRIVE_NOT_CONNECTED' });
        if (status === 'reconnect_required') return void res.status(409).json({ error: 'DRIVE_TOKEN_EXPIRED' });
      }
      if (req.body?.layout !== undefined && !['mobile', 'desktop'].includes(req.body.layout)) return void res.status(400).json({ error: 'INVALID_DISPLAY' });
      let login: LoginCredentials | undefined;
      let onLoginConfirmed: (() => void) | undefined;
      if (credentials !== undefined) {
        const vault = credentialVault(provider);
        if (credentials.useSaved === true) {
          if (!vault) return void res.status(404).json({ error: 'LAB_CREDENTIALS_UNAVAILABLE' });
          const saved = vault.forAuthorizedSearch(owner, provider);
          if (!saved) return void res.status(409).json({ error: 'LAB_CREDENTIALS_NOT_FOUND' });
          login = saved;
        } else {
          login = { username: credentials.username, password: credentials.password };
          if (credentials.remember === true && vault && canRemember(provider)) onLoginConfirmed = vault.prepare(owner, provider, login);
        }
        if (labLoginTerms && Object.hasOwn(labLoginTerms, provider)) login.providerTermsAccepted = true;
      }
      const job = manager.create(provider, owner, req.body?.layout === 'mobile' ? 'mobile' : 'desktop', login, onLoginConfirmed);
      res.status(201).json({ jobId: job.id, remoteLogin: config.remoteLogin, storageBackend: config.storageProvider });
    } catch (e) {
      if (e instanceof ManagerError) {
        if (e.code === 'TOO_MANY_JOBS' && config.authMode === 'google') return void res.status(e.status).json({ error: 'IMPORT_BUSY' });
        return void res.status(e.status).json({ error: e.code, ...(e.code === 'TOO_MANY_JOBS' ? { activeJobId: manager.activeJobs().find(job => job.ownerUserId === access.owner(req))?.id } : {}) });
      }
      throw e;
    }
  });

  app.get('/api/imports/:jobId', (req, res) => {
    const job = jobParam(req, res);
    if (job) res.json({ ...job.snapshot(), remoteLogin: config.remoteLogin });
  });

  app.get('/api/imports/:jobId/events', (req, res) => {
    const job = jobParam(req, res);
    if (job) {
      const guard = setInterval(() => { if (access.owner(req) !== job.ownerUserId) res.end(); }, 1000);
      guard.unref(); res.once('close', () => clearInterval(guard));
      streamJobEvents(req, res, job, () => access.owner(req) === job.ownerUserId);
    }
  });

  app.post('/api/imports/:jobId/retry-storage', async (req, res) => {
    const job = jobParam(req, res); if (!job) return;
    await manager.retryStorage(job.id); res.status(202).json({ accepted: true });
  });

  app.get('/api/imports/:jobId/studies', (req, res) => {
    const job = jobParam(req, res);
    if (job) res.json({ state: job.state, studies: job.studies });
  });

  app.post('/api/imports/:jobId/retry-discovery', async (req, res) => {
    const job = jobParam(req, res);
    if (!job) return;
    try {
      const retried = await manager.retryDiscovery(job.id);
      res.status(202).json({ accepted: true, state: retried.state });
    } catch (e) {
      if (e instanceof ManagerError) return void res.status(e.status).json({ error: e.code });
      throw e;
    }
  });

  app.post('/api/imports/:jobId/import', (req, res) => {
    const job = jobParam(req, res);
    if (!job) return;
    try {
      const body = req.body as { studyIds?: unknown; importedSourceKeys?: unknown } | undefined;
      const ids = manager.select(job.id, body?.studyIds, body?.importedSourceKeys);
      res.status(202).json({ accepted: ids });
    } catch (e) {
      if (e instanceof SelectionError) return void res.status(e.code === 'NOT_WAITING_SELECTION' || e.code === 'ALREADY_IMPORTED' ? 409 : 400).json({ error: e.code });
      if (e instanceof ManagerError) return void res.status(e.status).json({ error: e.code });
      throw e;
    }
  });

  app.post('/api/imports/:jobId/files/:fileId/ack', async (req, res) => {
    const job = jobParam(req, res);
    if (!job) return;
    const fileId = String(req.params.fileId);
    const body = req.body as { studyId?: unknown; persisted?: unknown } | undefined;
    if (!isUuid(fileId) || typeof body?.studyId !== 'string' || typeof body.persisted !== 'boolean') {
      return void res.status(400).json({ error: 'INVALID_FILE_ACK' });
    }
    try {
      const updated = await manager.acknowledgePortalImport(job.id, fileId, body.studyId, body.persisted);
      res.status(202).json({ accepted: true, state: updated.state, errorCode: updated.errorCode ?? null });
    } catch (e) {
      if (e instanceof ManagerError) return void res.status(e.status).json({ error: e.code });
      throw e;
    }
  });

  app.get('/api/imports/:jobId/files/:fileId', (req, res) => {
    const job = jobParam(req, res);
    if (!job) return;
    const file = manager.file(job.id, String(req.params.fileId));
    if (!file || !existsSync(file.path)) return void res.status(404).json({ error: 'FILE_NOT_FOUND' });
    res.setHeader('content-type', file.mimeType);
    res.setHeader('content-length', String(file.bytes));
    res.setHeader('content-disposition', file.kind === 'PDF'
      ? 'inline; filename="estudio.pdf"'
      : 'attachment; filename="estudio-dicom.zip"');
    res.setHeader('x-content-sha256', file.sha256);
    res.setHeader('x-artifact-kind', file.kind);
    const stream = createReadStream(file.path);
    stream.on('error', () => res.destroy());
    res.on('finish', () => void manager.markDelivered(job.id, file.id));
    stream.pipe(res);
  });

  app.delete('/api/imports/:jobId', async (req, res) => {
    const job = jobParam(req, res);
    if (!job) return;
    await manager.cancel(job.id);
    res.json({ state: job.state, errorCode: job.errorCode ?? null });
  });

  if (google) {
    const owner = (req: Request) => access.owner(req)!;
    const publicStudy = ({ ownerUserId: _owner, remoteFileId: _remote, remoteFolderId: _folder, availabilityRevision: _revision, ...record }: StoredStudy) => record;
    app.get('/api/drive', (req, res) => res.json({ status: google.db.connection(owner(req)).status }));
    app.post('/api/drive/organization/dry-run', async (req, res) => {
      if (req.body?.provider !== undefined && typeof req.body.provider !== 'string') return void res.status(400).json({ error: 'DRIVE_PROVIDER_INVALID' });
      res.json(await google.drive.organizationDryRun(owner(req), req.body?.provider));
    });
    app.post('/api/drive/organization/execute', async (req, res) => {
      if (typeof req.body?.planId !== 'string' || typeof req.body?.confirmation !== 'string') return void res.status(400).json({ error: 'CONFIRMATION_REQUIRED' });
      res.json(await google.drive.executeOrganization(owner(req), req.body.planId, req.body.confirmation));
    });
    app.post('/api/drive/disconnect', async (req, res) => {
      const userId = owner(req);
      await Promise.all(manager.activeJobs().filter(job => job.ownerUserId === userId).map(job => manager.cancel(job.id)));
      let revocationConfirmed = true;
      let credentials; try { credentials = google.db.credentials(userId); } catch { credentials = null; revocationConfirmed = false; }
      google.drive.forgetAuthorization(userId); google.db.disconnect(userId);
      const token = credentials?.refreshToken || credentials?.accessToken;
      if (token) await google.oauth.revoke(token).catch(() => { revocationConfirmed = false; });
      res.json({ status: 'disconnected', revocationConfirmed });
    });
    app.get('/api/studies', async (req, res) => {
      let syncError: string | null = null;
      if (req.query.sync === '1') {
        try { await google.drive.reconcile(owner(req)); }
        catch (error) { syncError = error instanceof CloudError ? error.code : 'DRIVE_UPLOAD_FAILED'; }
      }
      if (!access.owner(req)) return void res.status(401).json({ error: 'SESSION_EXPIRED' });
      res.json({ studies: google.drive.list(owner(req)).map(publicStudy), syncError, drive: google.db.connection(owner(req)).status });
    });
    app.get('/api/studies/:id', async (req, res) => res.json(publicStudy(await google.drive.getMetadata(owner(req), String(req.params.id)))));
    app.post('/api/studies/:id/visibility', (req, res) => {
      if (typeof req.body?.hidden !== 'boolean') return void res.status(400).json({ error: 'INVALID_VISIBILITY' });
      if (req.body.hidden && req.body.confirm !== true) return void res.status(400).json({ error: 'CONFIRMATION_REQUIRED' });
      const study = google.db.setHidden(owner(req), String(req.params.id), req.body.hidden);
      if (!study) return void res.status(404).json({ error: 'FILE_MISSING' });
      res.json(publicStudy(study));
    });
    app.get('/api/studies/:id/open', async (req, res) => {
      const url = await google.drive.open(owner(req), String(req.params.id));
      if (!access.owner(req)) return void res.status(401).json({ error: 'SESSION_EXPIRED' });
      res.redirect(303, url);
    });
    app.get('/api/studies/:id/download', async (req, res) => {
      const { study, response } = await google.drive.download(owner(req), String(req.params.id));
      if (!access.owner(req)) { await response.body?.cancel(); return void res.status(401).json({ error: 'SESSION_EXPIRED' }); }
      if (!response.body) throw new CloudError('FILE_MISSING', 404);
      res.set('content-type', study.mimeType); res.set('content-length', String(study.bytes));
      res.set('content-disposition', 'attachment; filename="estudio-' + study.id + (study.kind === 'PDF' ? '.pdf' : '.zip') + '"');
      res.set('x-content-sha256', study.sha256); res.set('x-artifact-kind', study.kind);
      const guard = setInterval(() => { if (!access.owner(req)) res.destroy(); }, 1000);
      guard.unref(); res.once('close', () => clearInterval(guard));
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>), res).catch(() => res.destroy());
    });
    app.delete('/api/studies/:id', async (req, res) => {
      if (req.body?.confirm !== true) return void res.status(400).json({ error: 'CONFIRMATION_REQUIRED' });
      await google.drive.trash(owner(req), String(req.params.id)); res.json({ trashed: true });
    });
  }

  app.use('/api', (_req, res) => void res.status(404).json({ error: 'NOT_FOUND' }));

  // Frontend (opcional): sirve ../portal-pacientes para tener todo en un solo origen.
  if (config.portalDir && existsSync(config.portalDir)) {
    app.use(express.static(config.portalDir, { index: 'index.html', etag: false, maxAge: 0 }));
  }

  // Errores: respuesta genérica, sin detalles internos ni datos.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (!res.headersSent) res.status(error instanceof CloudError || error instanceof ManagerError ? error.status : 500).json({ error: error instanceof CloudError || error instanceof ManagerError ? error.code : 'INTERNAL' });
  });

  return app;
}

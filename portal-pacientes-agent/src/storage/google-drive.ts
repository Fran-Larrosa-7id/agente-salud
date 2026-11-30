import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { GoogleOAuth } from '../server/google-oauth.js';
import { PortalDatabase, type StoredStudy, type StudyIdentity } from './database.js';
import { CloudError } from './errors.js';
import type { CloudStorageProvider, UploadInput } from './provider.js';
import { driveFilenameCandidates, studyFilenameDate } from './drive-filename.js';
import { DRIVE_APP, FOLDER_MIME, INSTITUTION_FOLDERS, isAppFolder, isDriveProvider, isMedicalOriginal, matchesCandidate, privateAppFile,
  MOVE_CONFIRMATION, type DriveProvider, type DriveMovePlan, type RemoteFile } from './drive-organization.js';

const API = 'https://www.googleapis.com/drive/v3/files';
const APP = DRIVE_APP;
const FIELDS = 'id,name,size,mimeType,appProperties,trashed,parents,shared,ownedByMe,md5Checksum,createdTime';
const CHUNK = 8 * 1024 * 1024; // Multiple of Drive's 256 KiB requirement, bounded memory.
export interface DriveDiagnostic { stage: string; status?: number; reason: string; bytes: number; totalBytes: number; retryCount: number; sessionState: string; transient: boolean }
const SAFE_REASONS = new Set(['storageQuotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'insufficientPermissions', 'authError', 'forbidden', 'notFound', 'fileNotFound', 'backendError', 'internalError', 'invalid', 'badRequest', 'appNotAuthorizedToFile', 'accessNotConfigured', 'domainPolicy']);
const SAFE_NETWORK_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']);

export class GoogleDriveStorage implements CloudStorageProvider {
  readonly kind = 'google_drive' as const;
  private readonly refreshes = new Map<string, Promise<string>>();
  private readonly reconciliations = new Map<string, Promise<void>>();
  private readonly metadataChecks = new Map<string, Promise<StoredStudy | null>>();
  private readonly epochs = new Map<string, number>();
  private readonly uploads = new Map<string, { identity: string; promise: Promise<StoredStudy> }>();
  private readonly reservedNames = new Map<string, string>();
  private readonly context = new AsyncLocalStorage<{ jobId: string; stage: string; bytes: number; totalBytes: number; retryCount: number; sessionState: string; lastTransient?: boolean }>();
  constructor(readonly db: PortalDatabase, readonly oauth: GoogleOAuth, private readonly transport: typeof fetch = fetch,
    private readonly pause: (ms: number, signal?: AbortSignal) => Promise<unknown> = (ms, signal) => delay(ms, undefined, { signal }),
    private readonly diagnostic: (jobId: string | null, fields: DriveDiagnostic) => void = () => {}) {}

  private stage(stage: string): void { const ctx = this.context.getStore(); if (ctx) ctx.stage = stage; }
  private report(reason: string, transient = false, status?: number): void {
    const ctx = this.context.getStore();
    if (ctx && reason !== 'response') ctx.lastTransient = transient;
    this.diagnostic(ctx?.jobId || null, { stage: ctx?.stage || 'drive_request', bytes: ctx?.bytes || 0, totalBytes: ctx?.totalBytes || 0,
      retryCount: ctx?.retryCount || 0, sessionState: ctx?.sessionState || 'none', reason, transient, ...(status === undefined ? {} : { status }) });
  }

  forgetAuthorization(owner: string): void { this.epochs.set(owner, (this.epochs.get(owner) || 0) + 1); }
  private async accessToken(owner: string, force = false): Promise<string> {
    const status = this.db.connection(owner).status;
    if (status === 'disconnected') throw new CloudError('DRIVE_NOT_CONNECTED', 409);
    if (status === 'reconnect_required') throw new CloudError('DRIVE_TOKEN_EXPIRED', 409);
    let credentials;
    try { credentials = this.db.credentials(owner); } catch { this.db.driveStatus(owner, 'reconnect_required'); throw new CloudError('DRIVE_TOKEN_EXPIRED', 409); }
    if (!credentials) throw new CloudError('DRIVE_NOT_CONNECTED', 409);
    if (!force && credentials.accessToken && (credentials.expiresAt || 0) > Date.now() + 60_000) return credentials.accessToken;
    const pending = this.refreshes.get(owner); if (pending) return pending;
    if (!credentials.refreshToken) { this.db.driveStatus(owner, 'reconnect_required'); throw new CloudError('DRIVE_TOKEN_EXPIRED', 409); }
    const epoch = this.epochs.get(owner) || 0;
    const refreshed = this.oauth.refresh(credentials.refreshToken).then(tokens => {
      if (epoch !== (this.epochs.get(owner) || 0) || this.db.connection(owner).status === 'disconnected') throw new CloudError('DRIVE_NOT_CONNECTED', 409);
      this.db.saveCredentials(owner, tokens); return tokens.accessToken!;
    }).catch(error => {
      if (error instanceof CloudError && error.code === 'DRIVE_TOKEN_EXPIRED') this.db.driveStatus(owner, 'reconnect_required');
      throw error;
    }).finally(() => this.refreshes.delete(owner));
    this.refreshes.set(owner, refreshed); return refreshed;
  }
  private async request(owner: string, url: string, init: RequestInit = {}, options: { signal?: AbortSignal; retry?: boolean; accepted?: number[] } = {}): Promise<Response> {
    const target = new URL(url);
    if (target.origin !== 'https://www.googleapis.com' || target.username || target.password || !/^\/(?:upload\/)?drive\/v3\/files(?:\/|$)/.test(target.pathname)) throw new CloudError('DRIVE_UPLOAD_FAILED');
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      const token = await this.accessToken(owner, refreshed);
      let response: Response;
      try {
        // Undici rejects HTTP 308 in redirect:error BEFORE accepted statuses can be checked.
        // Drive uses 308 Resume Incomplete, not a navigation. Never follow Location headers.
        response = await this.transport(url, { ...init, redirect: 'manual', headers: { ...Object.fromEntries(new Headers(init.headers)), authorization: 'Bearer ' + token },
          signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000) });
      } catch (error) {
        options.signal?.throwIfAborted();
        const code = (error as { cause?: { code?: string } })?.cause?.code;
        const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : code && SAFE_NETWORK_CODES.has(code) ? code : 'network_error';
        this.report(reason, true);
        if (options.retry !== false && attempt < 3) { const ctx = this.context.getStore(); if (ctx) ctx.retryCount++; await this.pause(500 * 2 ** attempt, options.signal); continue; }
        throw new CloudError('DRIVE_UPLOAD_FAILED', 503, true);
      }
      if (response.ok || options.accepted?.includes(response.status)) { this.report('response', false, response.status); return response; }
      if (response.status === 401 && !refreshed) { const ctx = this.context.getStore(); if (ctx) ctx.retryCount++; this.report('access_token_refresh', true, 401); refreshed = true; attempt--; continue; }
      const body = await response.json().catch(() => ({})) as { error?: { errors?: { reason?: string }[] } };
      const reasons = body.error?.errors?.map(item => item.reason) || [];
      const reason = reasons.find(value => SAFE_REASONS.has(value || '')) || 'other';
      this.report(reason, response.status === 429 || response.status >= 500 || ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'].includes(reason), response.status);
      if (reasons.includes('storageQuotaExceeded')) { this.db.driveStatus(owner, 'storage_full'); throw new CloudError('DRIVE_STORAGE_FULL', 409); }
      const limited = response.status === 429 || reasons.some(reason => ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'].includes(reason || ''));
      if ((limited || response.status >= 500) && options.retry !== false && attempt < 3) {
        const ctx = this.context.getStore(); if (ctx) ctx.retryCount++;
        const retryAfter = Number(response.headers.get('retry-after'));
        await this.pause(Math.min(10_000, retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt), options.signal); continue;
      }
      if (response.status === 404 || response.status === 410) throw new CloudError('FILE_MISSING', 404);
      if (response.status === 401 || response.status === 403 && !limited) { this.db.driveStatus(owner, 'reconnect_required'); throw new CloudError('DRIVE_TOKEN_EXPIRED', 409); }
      throw new CloudError(limited ? 'DRIVE_RATE_LIMIT' : 'DRIVE_UPLOAD_FAILED', 503, limited || response.status >= 500);
    }
  }
  private async remote(owner: string, id: string, signal?: AbortSignal): Promise<RemoteFile> {
    return await (await this.request(owner, API + '/' + encodeURIComponent(id) + '?fields=' + encodeURIComponent(FIELDS), {}, { signal })).json() as RemoteFile;
  }
  private async generateId(owner: string, signal?: AbortSignal): Promise<string> {
    const result = await (await this.request(owner, API + '/generateIds?count=1&space=drive&type=files', {}, { signal })).json() as { ids?: string[] };
    if (!result.ids?.[0] || !/^[\w-]{1,200}$/.test(result.ids[0])) throw new CloudError('DRIVE_UPLOAD_FAILED');
    return result.ids[0];
  }
  private async maybeRemote(owner: string, id: string, signal?: AbortSignal): Promise<RemoteFile | null> {
    return this.remote(owner, id, signal).catch(error => { if (error instanceof CloudError && error.code === 'FILE_MISSING') return null; throw error; });
  }
  private async search(owner: string, query: string, signal?: AbortSignal): Promise<RemoteFile[]> {
    let pageToken = ''; const seen = new Set<string>(), files: RemoteFile[] = [];
    do {
      const data = await (await this.request(owner, API + '?' + new URLSearchParams({ q: query, spaces: 'drive', pageSize: '100',
        fields: 'nextPageToken,files(' + FIELDS + ')', ...(pageToken ? { pageToken } : {}) }), {}, { signal })).json() as { files?: RemoteFile[]; nextPageToken?: string };
      files.push(...data.files || []); pageToken = data.nextPageToken || '';
      if (pageToken && seen.has(pageToken)) throw new CloudError('DRIVE_UPLOAD_FAILED');
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
    return files;
  }
  /** Read-only discovery: used by dry-run; never creates folders or patches legacy metadata. */
  private async findFolder(owner: string, provider?: DriveProvider, parent?: string, signal?: AbortSignal): Promise<RemoteFile | null> {
    const scope = provider ? parent + ':' + provider : 'root';
    const cached = this.db.driveFolder(owner, scope);
    const ids = new Set([cached?.id, ...(!provider ? [this.db.connection(owner).folderId] : [])]);
    for (const id of ids) if (id) {
      const file = await this.maybeRemote(owner, id, signal);
      if (file && isAppFolder(file, owner, provider, parent)) return file;
    }
    const query = `trashed=false and mimeType='${FOLDER_MIME}' and appProperties has { key='pp_app' and value='${APP}' } and appProperties has { key='pp_owner' and value='${owner}' }`;
    const found = (await this.search(owner, query, signal)).filter(file => isAppFolder(file, owner, provider, parent));
    // Existing duplicates are not deleted or merged; choose a stable ID on fresh SQLite.
    return found.sort((a, b) => a.id.localeCompare(b.id))[0] || null;
  }
  private async folder(owner: string, signal?: AbortSignal, provider?: DriveProvider, parent?: string): Promise<string> {
    const scope = provider ? parent + ':' + provider : 'root';
    let reservation = this.db.driveFolder(owner, scope);
    if (reservation) {
      const file = await this.maybeRemote(owner, reservation.id, signal);
      if (file && isAppFolder(file, owner, provider, parent)) {
        this.db.folderReady(owner, scope, file.id);
        if (!provider) this.db.folder(owner, file.id);
        return file.id;
      }
      if (file || reservation.ready) { this.db.forgetFolder(owner, scope, reservation.id); reservation = null; }
    }
    if (!reservation) {
      const found = await this.findFolder(owner, provider, parent, signal);
      const id = found?.id || await this.generateId(owner, signal);
      const reserved = this.db.reserveFolder(owner, scope, id);
      if (found && reserved === found.id) this.db.folderReady(owner, scope, reserved);
      reservation = this.db.driveFolder(owner, scope)!;
    }
    // Persist the generated ID before creation. Concurrent workers/restarts reuse the ID;
    // Drive's 409 is an acknowledgement, never a reason to create a different folder.
    let file = await this.maybeRemote(owner, reservation.id, signal);
    if (!file) {
      await this.request(owner, API + '?fields=id', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: reservation.id, name: provider ? INSTITUTION_FOLDERS[provider] : 'Portal Pacientes', mimeType: FOLDER_MIME,
          ...(provider ? { parents: [parent] } : {}), appProperties: { pp_app: APP, pp_owner: owner,
            pp_role: provider ? 'institution' : 'root', ...(provider ? { pp_provider: provider, pp_parent: parent } : {}) } }) }, { signal, accepted: [409] });
      file = await this.remote(owner, reservation.id, signal);
    }
    if (!isAppFolder(file, owner, provider, parent)) throw new CloudError('DRIVE_FOLDER_INVALID', 409);
    this.db.folderReady(owner, scope, file.id);
    if (!provider) this.db.folder(owner, file.id);
    return file.id;
  }
  private async institutionFolder(owner: string, provider: string, signal?: AbortSignal): Promise<string> {
    if (!isDriveProvider(provider)) throw new CloudError('DRIVE_PROVIDER_INVALID', 400);
    const root = await this.folder(owner, signal);
    return this.folder(owner, signal, provider, root);
  }
  private async verifiedParent(owner: string, file: RemoteFile, signal?: AbortSignal): Promise<string> {
    if (file.parents?.length !== 1) throw new CloudError('DRIVE_FOLDER_INVALID', 409);
    const parent = await this.remote(owner, file.parents[0], signal);
    if (isAppFolder(parent, owner)) return parent.id;
    const provider = file.appProperties?.pp_provider || '', rootId = parent.appProperties?.pp_parent;
    if (isDriveProvider(provider) && rootId && isAppFolder(parent, owner, provider, rootId) &&
      isAppFolder(await this.remote(owner, rootId, signal), owner)) return parent.id;
    throw new CloudError('DRIVE_FOLDER_INVALID', 409);
  }
  private verifyRemote(value: RemoteFile, input: UploadInput, md5: string): void {
    const { file, ownerUserId } = input;
    if (!privateAppFile(value, ownerUserId) || Number(value.size) !== file.bytes || value.mimeType !== file.mimeType ||
      value.appProperties?.pp_app !== APP || value.appProperties?.pp_owner !== ownerUserId || value.appProperties?.pp_sha256 !== file.sha256 ||
      value.md5Checksum && value.md5Checksum !== md5) throw new CloudError('DRIVE_UPLOAD_FAILED');
  }
  private async uploadName(input: UploadInput, folderId: string, remoteId: string): Promise<string> {
    const uploadKey = input.ownerUserId + ':' + input.file.sha256;
    const date = studyFilenameDate(input.study.studyDate) || studyFilenameDate(input.study.date);
    const knownNames = new Set<string>(), checkedIds = new Set<string>();
    // Search indexing can lag a completed upload. Direct lookup of the user's matching
    // catalog entries protects same-day collisions even immediately after restart.
    for (const stored of this.db.list(input.ownerUserId)) {
      const storedDate = studyFilenameDate(stored.date);
      if (stored.remoteFolderId !== folderId || stored.remoteFileId === remoteId || checkedIds.has(stored.remoteFileId) ||
        stored.providerId !== input.study.provider || stored.kind !== input.file.kind || storedDate !== null && storedDate !== date) continue;
      checkedIds.add(stored.remoteFileId);
      const existing = await this.remote(input.ownerUserId, stored.remoteFileId, input.signal).catch(error => {
        if (error instanceof CloudError && error.code === 'FILE_MISSING') return null;
        throw error;
      });
      if (existing && !existing.trashed && existing.parents?.includes(folderId) && existing.name) knownNames.add(existing.name);
    }
    const quote = (value: string) => "'" + value.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
    for (const name of driveFilenameCandidates(input.study, input.file)) {
      if (knownNames.has(name)) continue;
      const reservation = input.ownerUserId + ':' + folderId + ':' + name;
      const holder = this.reservedNames.get(reservation);
      if (holder && holder !== uploadKey) continue;
      if (holder === uploadKey) return name;
      // Reserve BEFORE awaiting the query: parallel uploads cannot choose the same name.
      this.reservedNames.set(reservation, uploadKey);
      const query = `trashed=false and ${quote(folderId)} in parents and name=${quote(name)}`;
      let pageToken = '', occupied = false;
      const seen = new Set<string>();
      do {
        const response = await this.request(input.ownerUserId, API + '?' + new URLSearchParams({ q: query, spaces: 'drive',
          fields: 'nextPageToken,files(id)', pageSize: '100', ...(pageToken ? { pageToken } : {}) }), {}, { signal: input.signal });
        const data = await response.json() as { files?: { id: string }[]; nextPageToken?: string };
        occupied = (data.files || []).some(file => file.id !== remoteId);
        if (occupied) break;
        pageToken = data.nextPageToken || '';
        if (pageToken && seen.has(pageToken)) throw new CloudError('DRIVE_UPLOAD_FAILED');
        if (pageToken) seen.add(pageToken);
      } while (pageToken);
      if (!occupied) return name;
      this.reservedNames.delete(reservation);
    }
    throw new CloudError('DRIVE_UPLOAD_FAILED');
  }
  upload(input: UploadInput): Promise<StoredStudy> {
    const key = input.ownerUserId + ':' + input.file.sha256;
    const source: StudyIdentity = { providerId: input.study.provider, sourceStudyKey: input.study.sourceKey, sha256: input.file.sha256,
      date: input.study.studyDate || input.study.date || '', title: input.study.title || '' };
    const identity = JSON.stringify([source.providerId, source.sourceStudyKey || [source.date, source.title]]);
    const pending = this.uploads.get(key);
    if (pending) {
      if (pending.identity === identity) return pending.promise.then(study => { input.signal.throwIfAborted(); return study; });
      return pending.promise.catch(() => {}).then(() => { input.signal.throwIfAborted(); return this.upload(input); });
    }
    const promise = this.context.run({ jobId: input.jobId, stage: 'local_verify', bytes: 0, totalBytes: input.file.bytes, retryCount: 0, sessionState: 'none' }, async () => {
      try { return await this.uploadOne(input, source); } catch (error) {
      this.report(error instanceof CloudError ? error.code : 'local_or_catalog_error', error instanceof CloudError ? !!this.context.getStore()?.lastTransient : false);
      if (error instanceof CloudError && !['FILE_MISSING', 'DRIVE_TOKEN_EXPIRED', 'DRIVE_NOT_CONNECTED', 'DRIVE_STORAGE_FULL'].includes(error.code)) this.db.driveStatus(input.ownerUserId, 'temporary_error');
      throw error;
      }
    }).finally(() => {
      this.uploads.delete(key);
      for (const [name, holder] of this.reservedNames) if (holder === key) this.reservedNames.delete(name);
    });
    this.uploads.set(key, { identity, promise }); return promise;
  }
  private async preferAvailable(input: UploadInput, source: StudyIdentity): Promise<{ saved?: StoredStudy; expected: StoredStudy | null }> {
    const { ownerUserId: owner, file, signal } = input;
    for (let attempt = 0; attempt < 4; attempt++) {
      signal.throwIfAborted();
      const exact = this.db.bySource(owner, source);
      const existing = exact || this.db.byHash(owner, file.sha256);
      if (!existing) return { expected: null };
      this.stage('remote_verify');
      const verified = await this.getMetadata(owner, existing.id, signal).catch(error => {
        if (error instanceof CloudError && error.code === 'FILE_MISSING') return null;
        throw error; // An outage or expired authorization never creates a replacement.
      });
      signal.throwIfAborted();
      if (verified) {
        if (verified.kind !== file.kind || verified.mimeType !== file.mimeType || verified.bytes !== file.bytes) throw new CloudError('ARTIFACT_INTEGRITY_FAILED', 409);
        const saved = this.db.commitUpload({ ...verified, ...source }, exact ? verified : null);
        if (saved) return { saved: this.finishUpload(saved), expected: saved };
        continue;
      }
      const latest = this.db.bySource(owner, source);
      if (latest && (latest.status === 'stored' || latest.remoteFileId !== existing.remoteFileId)) continue;
      return { expected: latest };
    }
    throw new CloudError('DRIVE_UPLOAD_FAILED', 503, true);
  }
  private finishUpload(saved: StoredStudy): StoredStudy {
    const ctx = this.context.getStore()!;
    ctx.bytes = saved.bytes; ctx.sessionState = 'complete';
    this.stage('catalog_commit'); this.db.driveStatus(saved.ownerUserId, 'connected'); this.report('stored');
    return saved;
  }
  private async uploadOne(input: UploadInput, source: StudyIdentity): Promise<StoredStudy> {
    const { ownerUserId: owner, file, signal } = input;
    const initial = await this.preferAvailable(input, source);
    if (initial.saved) return initial.saved;
    const previous = initial.expected || this.db.byHash(owner, file.sha256);
    if (previous) this.db.resetMissingUpload(owner, file.sha256, previous.remoteFileId);
    if ((await stat(file.path)).size !== file.bytes) throw new CloudError('ARTIFACT_INTEGRITY_FAILED', 409);
    const sha = createHash('sha256'), md = createHash('md5');
    for await (const chunk of createReadStream(file.path, { signal })) { sha.update(chunk); md.update(chunk); }
    if (sha.digest('hex') !== file.sha256) throw new CloudError('ARTIFACT_INTEGRITY_FAILED', 409);
    const md5 = md.digest('hex');
    let record = this.db.upload(owner, file.sha256);
    if (!record) {
      this.stage('reserve_id');
      const id = await this.generateId(owner, signal);
      this.db.saveUpload(owner, file.sha256, id, input.jobId); record = this.db.upload(owner, file.sha256)!;
    }
    this.stage('remote_lookup');
    let remote = await this.remote(owner, record.remoteId, signal).catch(error => { if (error instanceof CloudError && error.code === 'FILE_MISSING') return null; throw error; });
    this.stage('folder_lookup');
    // A pre-upgrade session already has its parent fixed by Drive. Preserve it.
    const selectedFolder = remote ? await this.verifiedParent(owner, remote, signal) : record.folderId ||
      (record.session ? await this.folder(owner, signal) : await this.institutionFolder(owner, input.study.provider, signal));
    // A different worker may have bound this remote ID while we were resolving folders.
    const reservedFolder = this.db.uploadFolder(owner, record.remoteId, selectedFolder);
    const folderId = remote ? selectedFolder : reservedFolder;
    if (!remote) {
      const handle = await open(file.path, 'r');
      try {
        let complete = false;
        for (let sessionAttempt = 0; sessionAttempt < 2 && !complete; sessionAttempt++) {
          let session = record.session;
          if (!session) {
            this.stage('filename_lookup');
            const name = await this.uploadName(input, folderId, record.remoteId);
            const preferred = await this.preferAvailable(input, source);
            if (preferred.saved) return preferred.saved;
            this.stage('session_create');
            this.context.getStore()!.sessionState = 'creating';
            const response = await this.request(owner, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', { method: 'POST', headers: {
              'content-type': 'application/json', 'x-upload-content-type': file.mimeType, 'x-upload-content-length': String(file.bytes),
            }, body: JSON.stringify({ id: record.remoteId, name, mimeType: file.mimeType, parents: [folderId],
              appProperties: { pp_app: APP, pp_owner: owner, pp_sha256: file.sha256, pp_md5: md5, pp_kind: file.kind, pp_provider: input.study.provider,
                ...(input.study.sourceKey ? { pp_source: input.study.sourceKey } : {}) } }) }, { signal, retry: false, accepted: [409] });
            if (response.status === 409) { remote = await this.remote(owner, record.remoteId, signal); complete = true; break; }
            session = response.headers.get('location') || undefined;
            if (!session) throw new CloudError('DRIVE_UPLOAD_FAILED');
            this.db.saveUpload(owner, file.sha256, record.remoteId, input.jobId, session);
          }
          const preferred = await this.preferAvailable(input, source);
          if (preferred.saved) return preferred.saved;
          let offset = 0, failures = 0;
          const ctx = this.context.getStore()!; ctx.sessionState = record.session ? 'resuming' : 'active';
          let probe = true;
          while (!complete) {
            signal.throwIfAborted();
            let response: Response;
            try {
              this.stage(probe ? 'session_probe' : 'chunk_transfer');
              if (probe) response = await this.request(owner, session, { method: 'PUT', headers: { 'content-length': '0', 'content-range': 'bytes */' + file.bytes } }, { signal, retry: false, accepted: [308, 404, 410] });
              else {
                const buffer = Buffer.alloc(Math.min(CHUNK, file.bytes - offset));
                let read = 0;
                while (read < buffer.length) { const part = await handle.read(buffer, read, buffer.length - read, offset + read); if (!part.bytesRead) throw new CloudError('ARTIFACT_INTEGRITY_FAILED', 409); read += part.bytesRead; }
                response = await this.request(owner, session, { method: 'PUT', headers: { 'content-type': file.mimeType, 'content-length': String(buffer.length),
                  'content-range': `bytes ${offset}-${offset + buffer.length - 1}/${file.bytes}` }, body: buffer as unknown as BodyInit }, { signal, retry: false, accepted: [308, 404, 410] });
              }
            } catch (error) {
              if (signal.aborted || !(error instanceof CloudError) || error.retryable === false || !['DRIVE_UPLOAD_FAILED', 'DRIVE_RATE_LIMIT'].includes(error.code) || ++failures > 4) throw error;
              ctx.retryCount++; this.report('retry_scheduled', true);
              await this.pause(Math.min(8000, 500 * 2 ** failures), signal); probe = true; continue;
            }
            if ([404, 410].includes(response.status)) { ctx.sessionState = 'expired'; this.report('session_expired', true, response.status); this.db.saveUpload(owner, file.sha256, record.remoteId, input.jobId); record = this.db.upload(owner, file.sha256)!; break; }
            if (response.status === 200 || response.status === 201) { complete = true; ctx.bytes = file.bytes; ctx.sessionState = 'complete'; this.report('transfer_complete', false, response.status); input.onProgress?.(file.bytes, file.bytes); break; }
            if (response.status !== 308) throw new CloudError('DRIVE_UPLOAD_FAILED');
            const rawRange = response.headers.get('range');
            const range = /^bytes=0-(\d+)$/.exec(rawRange || '');
            if (rawRange && !range) throw new CloudError('DRIVE_UPLOAD_FAILED');
            const received = range ? Number(range[1]) + 1 : 0;
            if (!Number.isSafeInteger(received) || received < 0 || received >= file.bytes || (!probe && received <= offset && ++failures > 4)) throw new CloudError('DRIVE_UPLOAD_FAILED');
            offset = received; ctx.bytes = offset; ctx.sessionState = 'active'; this.report('confirmed', false, 308); input.onProgress?.(offset, file.bytes); probe = false;
          }
        }
        if (!complete) throw new CloudError('DRIVE_UPLOAD_FAILED');
      } finally { await handle.close(); }
      this.stage('remote_verify'); remote = await this.remote(owner, record.remoteId, signal);
    }
    signal.throwIfAborted();
    this.stage('remote_verify'); this.verifyRemote(remote, input, md5);
    if (remote.id !== record.remoteId || !remote.parents?.includes(folderId)) throw new CloudError('DRIVE_UPLOAD_FAILED');
    for (let attempt = 0; attempt < 4; attempt++) {
      const preferred = await this.preferAvailable(input, source);
      if (preferred.saved) return preferred.saved;
      signal.throwIfAborted();
      const saved = this.db.commitUpload({ ...source, ownerUserId: owner, kind: file.kind, bytes: file.bytes, mimeType: file.mimeType,
        remoteFileId: remote.id, remoteFolderId: folderId, storageBackend: 'google_drive',
        createdAt: new Date().toISOString(), status: 'stored', md5Checksum: md5 }, preferred.expected);
      if (saved) return this.finishUpload(saved);
    }
    throw new CloudError('DRIVE_UPLOAD_FAILED', 503, true);
  }
  list(owner: string): StoredStudy[] { return this.db.list(owner); }
  private availability(stored: StoredStudy, remote: RemoteFile | null): { folderId: string } | { reason: 'trashed' | 'inaccessible' } {
    if (!remote || !privateAppFile({ ...remote, trashed: false }, stored.ownerUserId) || remote.id !== stored.remoteFileId ||
      remote.appProperties?.pp_sha256 !== stored.sha256 || Number(remote.size) !== stored.bytes || remote.mimeType !== stored.mimeType ||
      remote.md5Checksum && [stored.md5Checksum, remote.appProperties?.pp_md5].some(checksum => checksum && checksum !== remote.md5Checksum)) {
      return { reason: 'inaccessible' };
    }
    return remote.trashed ? { reason: 'trashed' } : { folderId: remote.parents?.[0] || '' };
  }
  private async checkMetadata(stored: StoredStudy, signal?: AbortSignal): Promise<StoredStudy | null> {
    const remote = await this.maybeRemote(stored.ownerUserId, stored.remoteFileId, signal);
    signal?.throwIfAborted();
    return this.db.observeAvailability(stored, this.availability(stored, remote));
  }
  async getMetadata(owner: string, id: string, signal?: AbortSignal): Promise<StoredStudy> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const stored = this.db.study(owner, id); if (!stored) throw new CloudError('FILE_MISSING', 404);
      const key = JSON.stringify([owner, id, stored.availabilityRevision]);
      // A cancellable upload must own its request and may need a fresher observation.
      let check = signal ? undefined : this.metadataChecks.get(key);
      if (!check) {
        check = this.checkMetadata(stored, signal);
        if (!signal) {
          check = check.finally(() => this.metadataChecks.delete(key));
          this.metadataChecks.set(key, check);
        }
      }
      const observed = await check;
      if (!observed) continue; // The catalog changed while Drive was answering.
      if (observed.status === 'remote_missing') throw new CloudError('FILE_MISSING', 404);
      return observed;
    }
    throw new CloudError('DRIVE_UPLOAD_FAILED', 503, true);
  }
  async open(owner: string, id: string): Promise<string> { const file = await this.getMetadata(owner, id); return 'https://drive.google.com/file/d/' + encodeURIComponent(file.remoteFileId) + '/view'; }
  async download(owner: string, id: string): Promise<{ study: StoredStudy; response: Response }> {
    const study = await this.getMetadata(owner, id);
    const response = await this.request(owner, API + '/' + encodeURIComponent(study.remoteFileId) + '?alt=media');
    return { study, response };
  }
  async trash(owner: string, id: string): Promise<void> {
    const file = await this.getMetadata(owner, id);
    await this.request(owner, API + '/' + encodeURIComponent(file.remoteFileId), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
    this.db.markTrashed(owner, file.remoteFileId);
  }
  /** Explicit maintenance preview. GETs only on Drive; the plan is local and account-bound. */
  async organizationDryRun(owner: string, provider?: string) {
    if (provider !== undefined && !isDriveProvider(provider)) throw new CloudError('DRIVE_PROVIDER_INVALID', 400);
    const root = await this.findFolder(owner);
    const plan: DriveMovePlan = { rootId: root?.id || null, files: [] };
    let skipped = 0; const names = new Map<string, string>();
    if (root) {
      const files = await this.search(owner, `trashed=false and '${root.id}' in parents and appProperties has { key='pp_app' and value='${APP}' } and appProperties has { key='pp_owner' and value='${owner}' }`);
      for (const file of files) {
        if (file.mimeType === FOLDER_MIME) continue;
        if (!isMedicalOriginal(file, owner) || file.parents?.length !== 1 || file.parents[0] !== root.id) { skipped++; continue; }
        const props = file.appProperties!;
        if (provider && props.pp_provider !== provider) continue;
        names.set(file.id, file.name || '');
        plan.files.push({ id: file.id, provider: props.pp_provider as DriveProvider,
          sha256: props.pp_sha256, kind: props.pp_kind, mimeType: file.mimeType, bytes: Number(file.size), md5: file.md5Checksum });
      }
    }
    plan.files.sort((a, b) => a.id.localeCompare(b.id));
    const saved = this.db.saveMovePlan(owner, plan);
    return { ...saved, dryRun: true, rootId: plan.rootId, skipped, files: plan.files.map(file => ({ ...file, name: names.get(file.id) || '',
      destination: 'Portal Pacientes/' + INSTITUTION_FOLDERS[file.provider] })), confirmationRequired: MOVE_CONFIRMATION };
  }
  /** Never invoked by login, reconciliation or upload. Retry this same plan after partial failure. */
  async executeOrganization(owner: string, planId: string, confirmation: string) {
    if (confirmation !== MOVE_CONFIRMATION) throw new CloudError('CONFIRMATION_REQUIRED', 400);
    const plan = this.db.movePlan<DriveMovePlan>(owner, planId);
    if (!plan) throw new CloudError('DRIVE_MOVE_PLAN_INVALID', 404);
    const results: { id: string; status: 'moved' | 'already_organized' | 'skipped' | 'error'; error?: string }[] = [];
    if (!plan.rootId) return { planId, results };
    if (!isAppFolder(await this.remote(owner, plan.rootId), owner)) throw new CloudError('DRIVE_FOLDER_INVALID', 409);
    for (const candidate of plan.files) {
      try {
        const file = await this.maybeRemote(owner, candidate.id);
        if (!file || !matchesCandidate(file, owner, candidate) || file.parents?.length !== 1) {
          results.push({ id: candidate.id, status: 'skipped' }); continue;
        }
        if (file.parents[0] !== plan.rootId) {
          // A lost PATCH response or SQLite failure is repaired without moving again.
          const parent = await this.maybeRemote(owner, file.parents[0]);
          if (parent && isAppFolder(parent, owner, candidate.provider, plan.rootId)) {
            this.db.updateRemoteFolder(owner, file.id, parent.id);
            results.push({ id: file.id, status: 'already_organized' });
          } else results.push({ id: file.id, status: 'skipped' });
          continue;
        }
        const target = await this.folder(owner, undefined, candidate.provider, plan.rootId);
        // Recheck after folder creation/network waits. Never move a stale listing entry.
        const current = await this.remote(owner, candidate.id);
        if (!matchesCandidate(current, owner, candidate) || current.parents?.length !== 1 || current.parents[0] !== plan.rootId) {
          results.push({ id: file.id, status: 'skipped' }); continue;
        }
        let moveError: unknown;
        try {
          await this.request(owner, API + '/' + encodeURIComponent(file.id) + '?' + new URLSearchParams({
            addParents: target, removeParents: plan.rootId, fields: FIELDS }),
          { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' }, { retry: false });
        } catch (error) { moveError = error; }
        // Remote verification also resolves a timeout after Drive applied the move.
        const moved = await this.remote(owner, file.id);
        if (!matchesCandidate(moved, owner, candidate) || moved.parents?.length !== 1 || moved.parents[0] !== target) {
          throw moveError || new CloudError('DRIVE_MOVE_FAILED', 503, true);
        }
        this.db.updateRemoteFolder(owner, file.id, target);
        results.push({ id: file.id, status: 'moved' });
      } catch (error) {
        results.push({ id: candidate.id, status: 'error', error: error instanceof CloudError ? error.code : 'DRIVE_MOVE_FAILED' });
      }
    }
    return { planId, results };
  }
  /** Only files created by this app and account; never enumerates the rest of the patient's Drive. */
  reconcile(owner: string): Promise<void> {
    const pending = this.reconciliations.get(owner);
    if (pending) return pending;
    const check = this.reconcileCatalog(owner).finally(() => this.reconciliations.delete(owner));
    this.reconciliations.set(owner, check);
    return check;
  }
  private async reconcileCatalog(owner: string): Promise<void> {
    const before = this.db.list(owner);
    let pageToken = ''; const seen = new Set<string>(); const collected: RemoteFile[] = [];
    do {
      const query = `trashed=false and appProperties has { key='pp_app' and value='${APP}' } and appProperties has { key='pp_owner' and value='${owner}' }`;
      const data = await (await this.request(owner, API + '?' + new URLSearchParams({ q: query, spaces: 'drive', pageSize: '100', fields: 'nextPageToken,files(' + FIELDS + ')', ...(pageToken ? { pageToken } : {}) }))).json() as { files?: RemoteFile[]; nextPageToken?: string };
      collected.push(...(data.files || []));
      if (data.nextPageToken && seen.has(data.nextPageToken)) throw new CloudError('DRIVE_UPLOAD_FAILED');
      pageToken = data.nextPageToken || ''; if (pageToken) seen.add(pageToken);
    } while (pageToken);
    const byId = new Map(collected.map(file => [file.id, file]));
    const knownIds = new Set(before.map(study => study.remoteFileId));
    // A list can lag an upload or a trash operation. Use it only to confirm an unchanged,
    // already available row. Resolve missing files and contradictory observations individually.
    for (const study of before) {
      const result = this.availability(study, byId.get(study.remoteFileId) || null);
      if (study.status === 'stored' && 'folderId' in result && this.db.observeAvailability(study, result)) continue;
      try { await this.getMetadata(owner, study.id); }
      catch (error) { if (!(error instanceof CloudError && error.code === 'FILE_MISSING')) throw error; }
    }
    for (const file of collected) {
      const props = file.appProperties || {};
      if (knownIds.has(file.id) || !privateAppFile(file, owner) || !/^[a-f0-9]{64}$/.test(props.pp_sha256 || '') || !['percamb', 'centrodm', 'rdcchacabuco'].includes(props.pp_provider) ||
        !['PDF', 'DICOM_ZIP'].includes(props.pp_kind) || file.mimeType !== (props.pp_kind === 'PDF' ? 'application/pdf' : 'application/zip') || !(Number(file.size) > 0)) continue;
      if (props.pp_md5 && file.md5Checksum && props.pp_md5 !== file.md5Checksum) continue;
      const previous = this.db.byHash(owner, props.pp_sha256);
      this.db.discoverStudy({ ownerUserId: owner, sha256: props.pp_sha256, kind: props.pp_kind as StoredStudy['kind'], mimeType: file.mimeType, bytes: Number(file.size),
        remoteFileId: file.id, remoteFolderId: file.parents?.[0] || '', storageBackend: 'google_drive', providerId: props.pp_provider,
        sourceStudyKey: /^[a-f0-9]{64}$/.test(props.pp_source || '') ? props.pp_source : previous?.sourceStudyKey,
        date: previous?.date || '', title: previous?.title || '', createdAt: previous?.createdAt || file.createdTime || new Date().toISOString(), status: 'stored',
        md5Checksum: /^[a-f0-9]{32}$/.test(props.pp_md5 || '') ? props.pp_md5 : previous?.md5Checksum });
    }
    this.db.driveStatus(owner, 'connected');
  }
}

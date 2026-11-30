import { DatabaseSync } from 'node:sqlite';
import { accessSync, chmodSync, constants, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';

export interface Patient { id: string; googleSub: string; email: string; displayName: string }
export interface DriveCredentials { accessToken?: string; refreshToken?: string; expiresAt?: number; scope?: string }
export type DriveStatus = 'disconnected' | 'connected' | 'reconnect_required' | 'storage_full' | 'temporary_error';
export interface StoredStudy {
  id: string; ownerUserId: string; providerId: string; sourceStudyKey?: string;
  sha256: string; kind: 'PDF' | 'DICOM_ZIP'; bytes: number; mimeType: string;
  remoteFileId: string; remoteFolderId: string; storageBackend: 'google_drive';
  date: string; title: string; createdAt: string; status: 'stored' | 'remote_missing';
  md5Checksum?: string;
  unavailableReason?: 'trashed' | 'inaccessible';
  availabilityRevision?: string;
  /** Resultado transitorio de commitUpload, fuera del registro persistido. */
  catalogCreated?: boolean;
  hidden?: boolean;
}
export interface OAuthAttempt { purpose: 'login' | 'drive'; nonce: string; verifier: string; ownerId?: string; sessionHash?: string; jobId?: string }
type StudyWrite = Omit<StoredStudy, 'id'> & { id?: string };
export type StudyIdentity = Pick<StoredStudy, 'providerId' | 'sourceStudyKey' | 'date' | 'title' | 'sha256'>;
export interface UploadRecord { remoteId: string; session?: string; status: string; folderId?: string }

/** AES-GCM binds each ciphertext to its user and purpose, preventing row swapping. */
export class TokenCipher {
  constructor(private readonly key: Buffer) { if (key.length !== 32) throw new Error('INVALID_ENCRYPTION_KEY'); }
  seal(value: unknown, context: string): string {
    const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
  }
  open<T>(value: string, context: string): T {
    try {
      const [version, iv, tag, body] = value.split('.');
      if (version !== 'v1' || !iv || !tag || !body) throw new Error();
      const cipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
      cipher.setAAD(Buffer.from(context)); cipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return JSON.parse(Buffer.concat([cipher.update(Buffer.from(body, 'base64url')), cipher.final()]).toString('utf8')) as T;
    } catch { throw new Error('CREDENTIALS_UNREADABLE'); }
  }
}

/** Private catalog only: never stores medical document bytes. Node's bundled SQLite needs no native addon. */
export class PortalDatabase {
  readonly sql: DatabaseSync;
  constructor(filename: string, private readonly cipher: TokenCipher) {
    let opened: DatabaseSync | undefined;
    try {
      if (filename !== ':memory:') {
        const directory = path.dirname(filename);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        // SQLite must create WAL/SHM alongside the DB, even when the DB already exists.
        accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK);
      }
      opened = new DatabaseSync(filename);
      if (filename !== ':memory:') chmodSync(filename, 0o600);
    } catch {
      opened?.close();
      throw new Error('DATABASE_STORAGE_UNAVAILABLE: revisar DATABASE_PATH y el volumen persistente; el directorio SQLite, DB, WAL y SHM deben ser escribibles por UID/GID ' +
        (process.getuid?.() ?? 'actual') + '/' + (process.getgid?.() ?? 'actual') + '. No usar tmpfs ni regenerar secretos.');
    }
    this.sql = opened;
    try {
    if (this.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get() && Number(this.sql.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version || 0) > 1) {
      throw new Error('DATABASE_SCHEMA_UNSUPPORTED');
    }
    this.sql.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, google_sub TEXT UNIQUE NOT NULL, email TEXT NOT NULL, display_name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS oauth_states(hash TEXT PRIMARY KEY, binder_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS google_drive_connections(owner_id TEXT PRIMARY KEY REFERENCES users(id), credentials TEXT, status TEXT NOT NULL, folder_id TEXT);
      CREATE TABLE IF NOT EXISTS file_uploads(owner_id TEXT NOT NULL REFERENCES users(id), idempotency_key TEXT NOT NULL, remote_id TEXT NOT NULL,
        session_cipher TEXT, status TEXT NOT NULL, job_id TEXT NOT NULL, PRIMARY KEY(owner_id,idempotency_key));
      CREATE TABLE IF NOT EXISTS studies(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), sha256 TEXT NOT NULL, remote_id TEXT NOT NULL,
        source_identity TEXT NOT NULL, record TEXT NOT NULL, UNIQUE(owner_id,source_identity,sha256));
      CREATE INDEX IF NOT EXISTS sessions_owner ON sessions(owner_id);
      CREATE INDEX IF NOT EXISTS studies_owner ON studies(owner_id);
      CREATE INDEX IF NOT EXISTS studies_hash ON studies(owner_id,sha256);
      CREATE TABLE IF NOT EXISTS study_preferences(owner_id TEXT NOT NULL REFERENCES users(id), study_id TEXT NOT NULL REFERENCES studies(id),
        hidden INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner_id,study_id));
      CREATE TABLE IF NOT EXISTS study_originals(owner_id TEXT NOT NULL REFERENCES users(id), study_id TEXT NOT NULL REFERENCES studies(id),
        remote_id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(owner_id,study_id,remote_id));
      CREATE TABLE IF NOT EXISTS drive_folders(owner_id TEXT NOT NULL REFERENCES users(id), scope TEXT NOT NULL,
        remote_id TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner_id,scope));
      CREATE TABLE IF NOT EXISTS upload_folders(owner_id TEXT NOT NULL REFERENCES users(id), remote_id TEXT NOT NULL,
        folder_id TEXT NOT NULL, PRIMARY KEY(owner_id,remote_id));
      CREATE TABLE IF NOT EXISTS drive_move_plans(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
        expires_at INTEGER NOT NULL, payload TEXT NOT NULL);
      INSERT OR IGNORE INTO schema_migrations VALUES(1,datetime('now'));
      COMMIT;`);
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }
  close(): void { this.sql.close(); }
  upsertUser(sub: string, email: string, name = ''): Patient {
    // Stable opaque ID also lets a patient reconstruct their app-created Drive catalog after DB loss.
    const id = createHash('sha256').update('portal-google:' + sub).digest('hex');
    this.sql.prepare('INSERT INTO users VALUES(?,?,?,?) ON CONFLICT(google_sub) DO UPDATE SET email=excluded.email,display_name=excluded.display_name').run(id, sub, email, name);
    return { id, googleSub: sub, email, displayName: name };
  }
  user(id: string): Patient | null {
    const row = this.sql.prepare('SELECT * FROM users WHERE id=?').get(id);
    return row ? { id: String(row.id), googleSub: String(row.google_sub), email: String(row.email), displayName: String(row.display_name) } : null;
  }
  createSession(hash: string, userId: string, expiresAt: number): void {
    this.sql.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now());
    this.sql.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hash, userId, expiresAt);
  }
  session(hash: string): Patient | null {
    const row = this.sql.prepare('SELECT owner_id FROM sessions WHERE hash=? AND expires_at>?').get(hash, Date.now());
    return row ? this.user(String(row.owner_id)) : null;
  }
  revokeSession(hash: string): void { this.sql.prepare('DELETE FROM sessions WHERE hash=?').run(hash); }
  putOAuth(hash: string, binderHash: string, attempt: OAuthAttempt): void {
    this.sql.prepare('DELETE FROM oauth_states WHERE expires_at<=?').run(Date.now());
    this.sql.prepare('INSERT INTO oauth_states VALUES(?,?,?,?)').run(hash, binderHash, Date.now() + 600_000, this.cipher.seal(attempt, 'oauth:' + hash));
  }
  takeOAuth(hash: string, binderHash: string): OAuthAttempt | null {
    const row = this.sql.prepare('DELETE FROM oauth_states WHERE hash=? RETURNING *').get(hash);
    if (!row || row.binder_hash !== binderHash || Number(row.expires_at) <= Date.now()) return null;
    return this.cipher.open<OAuthAttempt>(String(row.payload), 'oauth:' + hash);
  }
  connection(userId: string): { status: DriveStatus; folderId?: string } {
    const row = this.sql.prepare('SELECT status,folder_id FROM google_drive_connections WHERE owner_id=?').get(userId);
    return { status: (row?.status as DriveStatus) || 'disconnected', folderId: row?.folder_id ? String(row.folder_id) : undefined };
  }
  credentials(userId: string): DriveCredentials | null {
    const row = this.sql.prepare('SELECT credentials FROM google_drive_connections WHERE owner_id=?').get(userId);
    return row?.credentials ? this.cipher.open<DriveCredentials>(String(row.credentials), 'drive:' + userId) : null;
  }
  saveCredentials(userId: string, credentials: DriveCredentials): void {
    const previous = this.credentials(userId);
    const merged: DriveCredentials = { accessToken: credentials.accessToken || previous?.accessToken, expiresAt: credentials.expiresAt || previous?.expiresAt,
      scope: credentials.scope || previous?.scope, refreshToken: credentials.refreshToken || previous?.refreshToken };
    this.sql.prepare(`INSERT INTO google_drive_connections(owner_id,credentials,status) VALUES(?,?,'connected')
      ON CONFLICT(owner_id) DO UPDATE SET credentials=excluded.credentials,status='connected'`).run(userId, this.cipher.seal(merged, 'drive:' + userId));
  }
  driveStatus(userId: string, status: DriveStatus): void { this.sql.prepare('UPDATE google_drive_connections SET status=? WHERE owner_id=? AND (credentials IS NOT NULL OR ?=\'disconnected\')').run(status, userId, status); }
  folder(userId: string, folderId: string): void { this.sql.prepare('UPDATE google_drive_connections SET folder_id=? WHERE owner_id=?').run(folderId, userId); }
  driveFolder(owner: string, scope: string): { id: string; ready: boolean } | null {
    const row = this.sql.prepare('SELECT remote_id,ready FROM drive_folders WHERE owner_id=? AND scope=?').get(owner, scope);
    return row ? { id: String(row.remote_id), ready: row.ready === 1 } : null;
  }
  reserveFolder(owner: string, scope: string, id: string): string {
    this.sql.prepare('INSERT OR IGNORE INTO drive_folders(owner_id,scope,remote_id) VALUES(?,?,?)').run(owner, scope, id);
    return this.driveFolder(owner, scope)!.id;
  }
  folderReady(owner: string, scope: string, id: string): void {
    this.sql.prepare('UPDATE drive_folders SET ready=1 WHERE owner_id=? AND scope=? AND remote_id=?').run(owner, scope, id);
  }
  forgetFolder(owner: string, scope: string, id: string): void {
    this.sql.prepare('DELETE FROM drive_folders WHERE owner_id=? AND scope=? AND remote_id=?').run(owner, scope, id);
  }
  uploadFolder(owner: string, remoteId: string, folderId: string): string {
    this.sql.prepare('INSERT OR IGNORE INTO upload_folders VALUES(?,?,?)').run(owner, remoteId, folderId);
    return String(this.sql.prepare('SELECT folder_id FROM upload_folders WHERE owner_id=? AND remote_id=?').get(owner, remoteId)!.folder_id);
  }
  saveMovePlan(owner: string, payload: unknown): { planId: string; expiresAt: number } {
    this.sql.prepare('DELETE FROM drive_move_plans WHERE expires_at<=?').run(Date.now());
    const planId = randomUUID(), expiresAt = Date.now() + 24 * 3600_000;
    this.sql.prepare('INSERT INTO drive_move_plans VALUES(?,?,?,?)').run(planId, owner, expiresAt, JSON.stringify(payload));
    return { planId, expiresAt };
  }
  movePlan<T>(owner: string, id: string): T | null {
    const row = this.sql.prepare('SELECT payload FROM drive_move_plans WHERE owner_id=? AND id=? AND expires_at>?').get(owner, id, Date.now());
    return row ? JSON.parse(String(row.payload)) as T : null;
  }
  /** Folder metadata only; preserve aliases, missing status, preferences and upload checkpoints. */
  updateRemoteFolder(owner: string, remoteId: string, folderId: string): void {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      this.sql.prepare("UPDATE studies SET record=json_set(record,'$.remoteFolderId',?,'$.availabilityRevision',?) WHERE owner_id=? AND remote_id=?")
        .run(folderId, randomUUID(), owner, remoteId);
      this.sql.prepare("UPDATE study_originals SET record=json_set(record,'$.remoteFolderId',?) WHERE owner_id=? AND remote_id=?").run(folderId, owner, remoteId);
      this.sql.exec('COMMIT');
    } catch (error) { this.sql.exec('ROLLBACK'); throw error; }
  }
  disconnect(userId: string): void {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      this.sql.prepare("UPDATE google_drive_connections SET credentials=NULL,status='disconnected' WHERE owner_id=?").run(userId);
      this.sql.prepare('UPDATE file_uploads SET session_cipher=NULL WHERE owner_id=?').run(userId);
      this.sql.exec('COMMIT');
    } catch (error) { this.sql.exec('ROLLBACK'); throw error; }
  }
  upload(userId: string, key: string): UploadRecord | null {
    const row = this.sql.prepare('SELECT * FROM file_uploads WHERE owner_id=? AND idempotency_key=?').get(userId, key);
    return row ? { remoteId: String(row.remote_id), status: String(row.status), session: row.session_cipher ? this.cipher.open<string>(String(row.session_cipher), 'upload:' + userId + ':' + key) : undefined,
      folderId: this.sql.prepare('SELECT folder_id FROM upload_folders WHERE owner_id=? AND remote_id=?').get(userId, String(row.remote_id))?.folder_id as string | undefined } : null;
  }
  saveUpload(userId: string, key: string, remoteId: string, jobId: string, session?: string): void {
    this.sql.prepare(`INSERT INTO file_uploads VALUES(?,?,?,?,'uploading',?) ON CONFLICT(owner_id,idempotency_key)
      DO UPDATE SET session_cipher=excluded.session_cipher WHERE file_uploads.remote_id=excluded.remote_id AND file_uploads.status='uploading'`)
      .run(userId, key, remoteId, session ? this.cipher.seal(session, 'upload:' + userId + ':' + key) : null, jobId);
  }
  byHash(userId: string, sha256: string): StoredStudy | null {
    const row = this.sql.prepare('SELECT record FROM studies WHERE owner_id=? AND sha256=? ORDER BY json_extract(record,\'$.status\')=\'stored\' DESC,rowid DESC').get(userId, sha256);
    return row ? JSON.parse(String(row.record)) as StoredStudy : null;
  }
  study(userId: string, id: string): StoredStudy | null {
    const row = this.sql.prepare('SELECT record FROM studies WHERE owner_id=? AND id=?').get(userId, id);
    return row ? this.withPreference(userId, JSON.parse(String(row.record)) as StoredStudy) : null;
  }
  list(userId: string): StoredStudy[] {
    return this.sql.prepare('SELECT record FROM studies WHERE owner_id=? ORDER BY rowid DESC').all(userId).map(row => this.withPreference(userId, JSON.parse(String(row.record)) as StoredStudy));
  }
  private withPreference(userId: string, record: StoredStudy): StoredStudy {
    return { ...record, hidden: this.sql.prepare('SELECT hidden FROM study_preferences WHERE owner_id=? AND study_id=?').get(userId, record.id)?.hidden === 1 };
  }
  setHidden(userId: string, id: string, hidden: boolean): StoredStudy | null {
    if (!this.study(userId, id)) return null;
    this.sql.prepare('INSERT INTO study_preferences VALUES(?,?,?) ON CONFLICT(owner_id,study_id) DO UPDATE SET hidden=excluded.hidden').run(userId, id, hidden ? 1 : 0);
    return this.study(userId, id);
  }
  resetMissingUpload(userId: string, sha256: string, remoteId: string): void {
    // Only retire the confirmed unavailable generation, never a newly reserved retry.
    this.sql.prepare('DELETE FROM file_uploads WHERE owner_id=? AND idempotency_key=? AND remote_id=?').run(userId, sha256, remoteId);
  }
  wasReplaced(userId: string, remoteId: string): boolean {
    return !!this.sql.prepare('SELECT 1 FROM study_originals WHERE owner_id=? AND remote_id=?').get(userId, remoteId);
  }
  private sourceIdentity(record: StudyIdentity): string {
    return createHash('sha256').update(JSON.stringify([record.providerId, record.sourceStudyKey || [record.date, record.title]])).digest('hex');
  }
  bySource(userId: string, identity: StudyIdentity): StoredStudy | null {
    const row = this.sql.prepare('SELECT record FROM studies WHERE owner_id=? AND source_identity=? AND sha256=?')
      .get(userId, this.sourceIdentity(identity), identity.sha256);
    return row ? JSON.parse(String(row.record)) as StoredStudy : null;
  }
  commitStudy(record: StudyWrite): StoredStudy { return this.writeStudy(record)!; }
  commitUpload(record: StudyWrite, expected: StoredStudy | null): StoredStudy | null {
    return this.writeStudy(record, { expected });
  }
  discoverStudy(record: StudyWrite): void { this.writeStudy(record, { discovery: true }); }
  private writeStudy(record: StudyWrite, options?: { expected: StoredStudy | null } | { discovery: true }): StoredStudy | null {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const owner = record.ownerUserId;
      const previous = this.bySource(owner, record);
      const upload = options && this.sql.prepare('SELECT remote_id,status FROM file_uploads WHERE owner_id=? AND idempotency_key=?').get(owner, record.sha256);
      if (options && ('discovery' in options
        ? previous || this.wasReplaced(owner, record.remoteFileId) || upload?.status === 'uploading' && upload.remote_id === record.remoteFileId
        : previous?.id !== options.expected?.id || previous?.availabilityRevision !== options.expected?.availabilityRevision)) {
        this.sql.exec('COMMIT'); return null;
      }
      const saved: StoredStudy = { ...record, id: previous?.id || randomUUID(), availabilityRevision: randomUUID() };
      if (previous && saved.status === 'stored') {
        saved.date = previous.date || saved.date;
        saved.title = previous.title || saved.title;
        saved.createdAt = previous.createdAt;
      }
      if (previous && previous.remoteFileId !== saved.remoteFileId) this.sql.prepare('INSERT OR IGNORE INTO study_originals VALUES(?,?,?,?)')
        .run(saved.ownerUserId, saved.id, previous.remoteFileId, JSON.stringify(previous));
      this.sql.prepare(`INSERT INTO studies VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,source_identity,sha256)
        DO UPDATE SET remote_id=excluded.remote_id,record=excluded.record`).run(saved.id, saved.ownerUserId, saved.sha256, saved.remoteFileId, this.sourceIdentity(record), JSON.stringify(saved));
      // Track the unused reservation even if Drive never finished creating the file.
      if (options && 'expected' in options && upload?.status === 'uploading' && upload.remote_id !== saved.remoteFileId) {
        this.sql.prepare('INSERT OR IGNORE INTO study_originals VALUES(?,?,?,?)').run(owner, saved.id, String(upload.remote_id),
          JSON.stringify({ remoteFileId: upload.remote_id, reason: 'unused_reimport' }));
      }
      if (options && 'expected' in options) this.sql.prepare("UPDATE file_uploads SET remote_id=?,status='stored',session_cipher=NULL WHERE owner_id=? AND idempotency_key=?")
        .run(saved.remoteFileId, owner, saved.sha256);
      this.sql.exec('COMMIT');
      const result = this.withPreference(owner, saved);
      return options && 'expected' in options ? { ...result, catalogCreated: !previous } : result;
    } catch (error) { this.sql.exec('ROLLBACK'); throw error; }
  }
  observeAvailability(expected: StoredStudy, result: { folderId: string } | { reason: 'trashed' | 'inaccessible' }): StoredStudy | null {
    const patch = 'folderId' in result
      ? { status: 'stored', remoteFolderId: result.folderId, unavailableReason: null }
      : { status: 'remote_missing', unavailableReason: result.reason };
    const row = this.sql.prepare(`UPDATE studies SET record=json_patch(record,?) WHERE owner_id=? AND id=? AND remote_id=?
      AND json_extract(record,'$.availabilityRevision') IS ? RETURNING record`).get(JSON.stringify({ ...patch, availabilityRevision: randomUUID() }),
      expected.ownerUserId, expected.id, expected.remoteFileId, expected.availabilityRevision ?? null);
    return row ? this.withPreference(expected.ownerUserId, JSON.parse(String(row.record)) as StoredStudy) : null;
  }
  markTrashed(owner: string, remoteId: string): void {
    this.sql.prepare("UPDATE studies SET record=json_patch(record,?) WHERE owner_id=? AND remote_id=?")
      .run(JSON.stringify({ status: 'remote_missing', unavailableReason: 'trashed', availabilityRevision: randomUUID() }), owner, remoteId);
  }
}

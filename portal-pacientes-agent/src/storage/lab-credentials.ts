import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LoginCredentials } from '../jobs/login-credentials.js';
import { TokenCipher } from './database.js';

type Secrets = Pick<LoginCredentials, 'username' | 'password'>;

/** Each write, even a forget, advances the generation. In-flight saves cannot resurrect a forgotten entry. */
export class LabCredentialVault {
  readonly #cipher: TokenCipher;
  readonly #keyId: string;

  constructor(private readonly sql: DatabaseSync, key: Buffer) {
    this.#cipher = new TokenCipher(key);
    this.#keyId = createHash('sha256').update('portal-lab-vault-key-id-v1\0').update(key).digest('base64url');
    sql.exec(`CREATE TABLE IF NOT EXISTS lab_credentials (
      owner_id TEXT NOT NULL REFERENCES users(id), provider_id TEXT NOT NULL,
      generation TEXT NOT NULL, key_id TEXT, payload TEXT, masked_username TEXT,
      PRIMARY KEY (owner_id, provider_id)
    )`);
  }

  private row(owner: string, provider: string) {
    return this.sql.prepare('SELECT generation,key_id,payload,masked_username FROM lab_credentials WHERE owner_id=? AND provider_id=?')
      .get(owner, provider);
  }

  private context(owner: string, provider: string, generation: string) {
    return JSON.stringify(['portal-lab-credentials-v1', owner, provider, generation]);
  }

  metadata(owner: string, provider: string): { maskedUsername: string } | null {
    const row = this.row(owner, provider);
    return row?.key_id === this.#keyId && typeof row.masked_username === 'string'
      ? { maskedUsername: row.masked_username } : null;
  }

  /** Call only after authenticating and checking the owner's consent for this search. */
  forAuthorizedSearch(owner: string, provider: string): Secrets | null {
    const row = this.row(owner, provider);
    if (row?.key_id !== this.#keyId || typeof row.payload !== 'string') return null;
    try {
      return this.#cipher.open<Secrets>(row.payload, this.context(owner, provider, String(row.generation)));
    } catch {
      return null;
    }
  }

  /** Capture ciphertext only. The callback belongs exclusively to the one-use runner. */
  prepare(owner: string, provider: string, { username, password }: Secrets): () => void {
    const previous = this.row(owner, provider)?.generation;
    const generation = randomBytes(16).toString('hex');
    const payload = this.#cipher.seal({ username, password }, this.context(owner, provider, generation));
    // Leave short identifiers completely masked; show only two safe characters otherwise.
    const trimmed = username.trim();
    const masked = trimmed.length >= 6 && /[a-z0-9]{2}$/i.test(trimmed) ? '••••' + trimmed.slice(-2) : '••••';
    if (previous == null) {
      return () => {
        this.sql.prepare(`INSERT INTO lab_credentials VALUES(?,?,?,?,?,?)
          ON CONFLICT(owner_id,provider_id) DO NOTHING`).run(owner, provider, generation, this.#keyId, payload, masked);
      };
    }
    return () => {
      this.sql.prepare(`UPDATE lab_credentials SET generation=?,key_id=?,payload=?,masked_username=?
        WHERE owner_id=? AND provider_id=? AND generation=?`)
        .run(generation, this.#keyId, payload, masked, owner, provider, previous);
    };
  }

  forget(owner: string, provider: string): void {
    const generation = randomBytes(16).toString('hex');
    this.sql.prepare(`INSERT INTO lab_credentials VALUES(?,?,?,NULL,NULL,NULL)
      ON CONFLICT(owner_id,provider_id) DO UPDATE
      SET generation=excluded.generation,key_id=NULL,payload=NULL,masked_username=NULL`).run(owner, provider, generation);
  }
}

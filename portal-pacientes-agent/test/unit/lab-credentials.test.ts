import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { OneUseLogin } from '../../src/jobs/login-credentials.js';
import { PortalDatabase, TokenCipher } from '../../src/storage/database.js';
import { LabCredentialVault } from '../../src/storage/lab-credentials.js';

const key = Buffer.alloc(32, 17);
const login = { username: '0100A02', password: 'synthetic-password-0Z' };
test('vault persists only on confirmation, masks metadata, isolates accounts and providers, and survives restart', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lab-vault-test-'));
  const db = () => new PortalDatabase(path.join(dir, 'catalog.sqlite'), new TokenCipher(Buffer.alloc(32, 8)));
  let sql = db();
  try {
    let vault = new LabCredentialVault(sql.sql, key);
    const a = sql.upsertUser('owner-a', 'a@example.test').id;
    const b = sql.upsertUser('owner-b', 'b@example.test').id;
    new OneUseLogin(login, vault.prepare(a, 'centrodm', login)).confirmAuthentication();
    assert.equal(vault.metadata(a, 'centrodm'), null);
    const ticket = new OneUseLogin(login, vault.prepare(a, 'centrodm', login));
    assert.deepEqual(ticket.take(), login);
    assert.equal(ticket.take(), undefined);
    assert.equal(vault.metadata(a, 'centrodm'), null);
    ticket.confirmAuthentication();
    assert.deepEqual(vault.metadata(a, 'centrodm'), { maskedUsername: '••••02' });
    assert.equal(vault.metadata(b, 'centrodm'), null);
    assert.equal(vault.metadata(a, 'percamb'), null);
    const atRest = JSON.stringify(sql.sql.prepare('SELECT * FROM lab_credentials').all());
    assert.ok(!atRest.includes(login.username) && !atRest.includes(login.password));
    sql.close();
    sql = db();
    vault = new LabCredentialVault(sql.sql, key);
    assert.deepEqual(vault.forAuthorizedSearch(a, 'centrodm'), login);
    assert.equal(new LabCredentialVault(sql.sql, Buffer.alloc(32, 18)).forAuthorizedSearch(a, 'centrodm'), null);
    sql.sql.prepare("UPDATE lab_credentials SET owner_id=?,provider_id='percamb' WHERE owner_id=?").run(b, a);
    assert.equal(vault.forAuthorizedSearch(b, 'percamb'), null);
  } finally {
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('failed logins cannot replace; forget wins against outstanding saves and updates', () => {
  const db = new PortalDatabase(':memory:', new TokenCipher(Buffer.alloc(32, 8)));
  try {
    const a = db.upsertUser('owner-a', 'a@example.test').id;
    const vault = new LabCredentialVault(db.sql, key);
    const attempt = (password: string) => {
      const incoming = { ...login, password };
      const one = new OneUseLogin(incoming, vault.prepare(a, 'rdcchacabuco', incoming));
      one.take();
      return one;
    };
    const pending = attempt('unconfirmed');
    vault.forget(a, 'rdcchacabuco');
    pending.confirmAuthentication();
    assert.equal(vault.metadata(a, 'rdcchacabuco'), null);
    attempt(login.password).confirmAuthentication();
    const wrong = attempt('incorrect');
    wrong.cancel(); wrong.confirmAuthentication();
    assert.deepEqual(vault.forAuthorizedSearch(a, 'rdcchacabuco'), login);
    attempt('correct-update').confirmAuthentication();
    assert.equal(vault.forAuthorizedSearch(a, 'rdcchacabuco')?.password, 'correct-update');
    const outstandingUpdate = attempt('would-resurrect');
    vault.forget(a, 'rdcchacabuco');
    outstandingUpdate.confirmAuthentication();
    assert.equal(vault.forAuthorizedSearch(a, 'rdcchacabuco'), null);
    assert.deepEqual({ ...db.sql.prepare('SELECT payload,masked_username FROM lab_credentials').get() }, { payload: null, masked_username: null });
  } finally { db.close(); }
});

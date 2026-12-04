import type { Config } from '../config.js';
import { PortalDatabase, TokenCipher } from '../storage/database.js';
import { GoogleDriveStorage } from '../storage/google-drive.js';
import { GoogleOAuth } from './google-oauth.js';
import { createLogger } from '../security/logger.js';

import { LabCredentialVault } from '../storage/lab-credentials.js';

export interface GoogleServices { db: PortalDatabase; oauth: GoogleOAuth; drive: GoogleDriveStorage; labCredentials?: LabCredentialVault }
export function createGoogleServices(config: Config, transport: typeof fetch = fetch): GoogleServices | undefined {
  if (config.authMode !== 'google') return undefined;
  if (!config.google) throw new Error('GOOGLE_NOT_CONFIGURED');
  const db = new PortalDatabase(config.databasePath, new TokenCipher(Buffer.from(config.google.encryptionKey, 'base64')));
  const oauth = new GoogleOAuth(config.google, transport);
  const log = createLogger(config.logLevel);
  try {
    const labCredentials = config.labCredentialsEncryptionKey
      ? new LabCredentialVault(db.sql, Buffer.from(config.labCredentialsEncryptionKey, 'base64')) : undefined;
    return { db, oauth, labCredentials, drive: new GoogleDriveStorage(db, oauth, transport, undefined, (jobId, fields) => log.info(jobId, 'drive_upload', fields)) };
  } catch (error) {
    db.close();
    throw error;
  }
}

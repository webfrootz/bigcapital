import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { SimplefinError } from './SimplefinClient';

export class SimplefinCredentials {
  constructor(private readonly encodedKey: string) {}

  get configured() {
    return (
      /^[A-Za-z0-9+/]{43}=$/.test(this.encodedKey || '') &&
      Buffer.from(this.encodedKey, 'base64').length === 32
    );
  }

  private key() {
    if (!this.configured) throw new SimplefinError('not_configured');
    return Buffer.from(this.encodedKey, 'base64');
  }

  encrypt(access: string, organizationId: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    cipher.setAAD(Buffer.from(`simplefin:${organizationId}`));
    const data = Buffer.concat([cipher.update(access, 'utf8'), cipher.final()]);
    return [
      'v1',
      iv.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      data.toString('base64'),
    ].join('.');
  }

  decrypt(encrypted: string, organizationId: string): string {
    const key = this.key();
    try {
      const [version, iv, tag, data] = encrypted.split('.');
      if (version !== 'v1') throw new Error();
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(iv, 'base64'),
      );
      decipher.setAAD(Buffer.from(`simplefin:${organizationId}`));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(data, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new SimplefinError('credential_error');
    }
  }
}

import { SimplefinClient, SimplefinError } from './SimplefinClient';
import { SimplefinCredentials } from './SimplefinCredentials';

describe('SimpleFIN protocol boundary', () => {
  it('rejects a setup token pointing at an internal server before making a request', async () => {
    const request = jest.fn();
    const client = new SimplefinClient(request);
    const token = Buffer.from('https://127.0.0.1/claim/secret').toString(
      'base64',
    );
    await expect(client.claim(token)).rejects.toMatchObject({
      code: 'invalid_token',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('encrypts access URLs and prevents using another organization credential', () => {
    const vault = new SimplefinCredentials(
      Buffer.alloc(32, 7).toString('base64'),
    );
    const access =
      'https://user:private-password@bridge.simplefin.org/simplefin';
    const encrypted = vault.encrypt(access, 'organization-one');
    expect(encrypted).not.toContain('private-password');
    expect(vault.decrypt(encrypted, 'organization-one')).toBe(access);
    expect(() => vault.decrypt(encrypted, 'organization-two')).toThrow(
      SimplefinError,
    );
  });

  it.each([
    'http://bridge.simplefin.org/simplefin/claim/a',
    'https://bridge.simplefin.org.evil.test/simplefin/claim/a',
    'https://bridge.simplefin.org:8443/simplefin/claim/a',
    'https://user:pass@bridge.simplefin.org/simplefin/claim/a',
    'https://bridge.simplefin.org/simplefin/claim/a?redirect=1',
  ])('rejects unsafe claim URL %s', async (url) => {
    const request = jest.fn();
    await expect(
      new SimplefinClient(request).claim(Buffer.from(url).toString('base64')),
    ).rejects.toMatchObject({ code: 'invalid_token' });
    expect(request).not.toHaveBeenCalled();
  });

  it('claims the one-time token with redirects disabled', async () => {
    const request = jest
      .fn()
      .mockResolvedValue({
        data: 'https://user:secret@bridge.simplefin.org/simplefin',
      });
    const client = new SimplefinClient(request);
    await expect(
      client.claim(
        Buffer.from(
          'https://bridge.simplefin.org/simplefin/claim/test',
        ).toString('base64'),
      ),
    ).resolves.toBe('https://user:secret@bridge.simplefin.org/simplefin');
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        maxRedirects: 0,
        proxy: false,
      }),
    );
  });

  it('rejects a claim response that would send credentials to another host', async () => {
    const client = new SimplefinClient(async () => ({
      data: 'https://user:secret@evil.test/simplefin',
    }));
    await expect(
      client.claim(
        Buffer.from(
          'https://bridge.simplefin.org/simplefin/claim/test',
        ).toString('base64'),
      ),
    ).rejects.toMatchObject({ code: 'claim_failed' });
  });

  it.each([
    [403, 'revoked'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
  ])(
    'handles provider HTTP %s without exposing its response',
    async (status, code) => {
      const client = new SimplefinClient(async () => {
        throw {
          response: { status, data: 'private bank details' },
          config: { auth: 'secret' },
        };
      });
      await expect(
        client.accounts(
          'https://user:secret@bridge.simplefin.org/simplefin',
          new Date(),
          new Date(),
        ),
      ).rejects.toMatchObject({ code });
    },
  );

  it('uses basic authentication and date bounds without putting credentials in the request URL', async () => {
    const request = jest
      .fn()
      .mockResolvedValue({ data: { accounts: [], errlist: [] } });
    const client = new SimplefinClient(request);
    await client.accounts(
      'https://user:secret@bridge.simplefin.org/simplefin',
      new Date('2026-08-03T00:00:00Z'),
      new Date('2026-09-02T00:00:00Z'),
    );
    const config = request.mock.calls[0][0];
    expect(config.auth).toEqual({ username: 'user', password: 'secret' });
    expect(config.url).not.toContain('secret');
    expect(new URL(config.url).searchParams.get('version')).toBe('2');
    expect(new URL(config.url).searchParams.get('start-date')).toBe(
      '1785715200',
    );
  });

  it('rejects missing accounts and malformed amounts instead of silently losing transactions', async () => {
    const client = new SimplefinClient(async () => ({
      data: {
        accounts: [
          {
            id: 'a',
            name: 'Bank',
            currency: 'USD',
            balance: 'NaN',
            'balance-date': 1,
          },
        ],
      },
    }));
    await expect(
      client.accounts(
        'https://user:secret@bridge.simplefin.org/simplefin',
        new Date(),
        new Date(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_data' });
  });

  it('rejects missing or incorrect encryption keys', () => {
    expect(() =>
      new SimplefinCredentials('').encrypt('access', 'tenant'),
    ).toThrow(SimplefinError);
    const encrypted = new SimplefinCredentials(
      Buffer.alloc(32, 7).toString('base64'),
    ).encrypt('access', 'tenant');
    expect(() =>
      new SimplefinCredentials(Buffer.alloc(32, 8).toString('base64')).decrypt(
        encrypted,
        'tenant',
      ),
    ).toThrow(SimplefinError);
  });
});

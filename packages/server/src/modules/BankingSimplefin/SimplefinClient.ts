import axios, { AxiosRequestConfig } from 'axios';
import { createHash } from 'crypto';
import { z } from 'zod';

export const SIMPLEFIN_MESSAGES = {
  invalid_token: 'Use a setup token from SimpleFIN Bridge.',
  claim_failed:
    'The setup token could not be claimed. Disable it in SimpleFIN Bridge and create a new token.',
  revoked:
    'SimpleFIN access was revoked. Create a new setup token to reconnect.',
  unavailable:
    'SimpleFIN is unavailable. Try again after the next allowed sync.',
  rate_limited: 'SimpleFIN has limited requests. Wait before syncing again.',
  incomplete:
    'SimpleFIN reported incomplete account data. Check your connections in SimpleFIN Bridge; no transactions were imported.',
  invalid_data:
    'SimpleFIN returned unsupported or invalid data. No transactions were imported.',
  not_configured: 'SimpleFIN encryption is not configured on this server.',
  credential_error:
    'The saved SimpleFIN credential could not be read. Check the server encryption key.',
  not_connected: 'Connect SimpleFIN first.',
  paused: 'Resume SimpleFIN in Bank connections first.',
  busy: 'A SimpleFIN request is already running.',
  cooldown:
    'SimpleFIN can be refreshed once per hour. Check the next allowed sync time.',
  mapping:
    'Choose an active bank or credit card account with the same currency and no other bank feed.',
  already_mapped:
    'This SimpleFIN account is already mapped. Disconnect its bank account before changing the mapping.',
  missing_account:
    'A mapped account is missing or changed currency. Check your SimpleFIN Bridge account selection.',
  sync_failed:
    'The import could not finish. No transactions were committed. Try again at the next allowed sync.',
} as const;
export type SimplefinErrorCode = keyof typeof SIMPLEFIN_MESSAGES;

// Only safe, fixed messages cross the HTTP boundary. Axios errors carry secrets.
export class SimplefinError extends Error {
  constructor(public readonly code: SimplefinErrorCode) {
    super(SIMPLEFIN_MESSAGES[code]);
  }
}

const hosts = new Set(['bridge.simplefin.org', 'beta-bridge.simplefin.org']);
const decimal = z.string().regex(/^-?\d{1,10}(\.\d{1,5})?$/);
const timestamp = z.number().int().nonnegative().max(253402300799);
const identifier = z.string().min(1).max(1024);
const transactionSchema = z.object({
  id: identifier,
  posted: timestamp,
  amount: decimal,
  description: z.string().max(10000),
  pending: z.boolean().optional(),
});
const accountSchema = z.object({
  id: identifier,
  conn_id: identifier.optional(),
  org: z
    .object({ id: z.string().optional(), domain: z.string().optional() })
    .passthrough()
    .optional(),
  name: z.string().min(1).max(255),
  currency: z.string().regex(/^[A-Z]{3}$/),
  balance: decimal,
  'balance-date': timestamp,
  transactions: z.array(transactionSchema).max(100000).default([]),
});
export type SimplefinAccount = z.infer<typeof accountSchema>;
export type SimplefinAccountSet = { accounts: SimplefinAccount[] };
export type SimplefinRequest = (
  config: AxiosRequestConfig,
) => Promise<{ data: unknown }>;

export function simplefinAccountKey(account: SimplefinAccount) {
  // v1 account IDs are server-unique; v2 IDs are unique within a connection.
  return createHash('sha256')
    .update(JSON.stringify([account.conn_id || '', account.id]))
    .digest('hex');
}

export class SimplefinClient {
  constructor(
    private readonly request: SimplefinRequest = (config) =>
      axios.request(config),
  ) {}

  private url(value: string, claim = false): URL {
    try {
      const url = new URL(value);
      if (
        url.protocol !== 'https:' ||
        !hosts.has(url.hostname) ||
        url.port ||
        url.search ||
        url.hash ||
        (claim
          ? url.username ||
            url.password ||
            !/^\/simplefin\/claim\/[^/]+$/.test(url.pathname)
          : !url.username ||
            !url.password ||
            !/^\/simplefin\/?$/.test(url.pathname))
      ) {
        throw new Error();
      }
      return url;
    } catch {
      throw new SimplefinError(claim ? 'invalid_token' : 'credential_error');
    }
  }

  validateToken(token: string): URL {
    const input = token.trim();
    if (input.length > 8192 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input))
      throw new SimplefinError('invalid_token');
    return this.url(Buffer.from(input, 'base64').toString('utf8'), true);
  }

  async claim(token: string): Promise<string> {
    const url = this.validateToken(token);
    try {
      const response = await this.request({
        method: 'POST',
        url: url.href,
        timeout: 30000,
        maxRedirects: 0,
        maxContentLength: 8192,
        responseType: 'text',
        proxy: false,
      });
      const access = String(response.data).trim();
      this.url(access);
      return access;
    } catch {
      throw new SimplefinError('claim_failed');
    }
  }

  async accounts(
    access: string,
    start: Date,
    end: Date,
  ): Promise<SimplefinAccountSet> {
    const url = this.url(access);
    const auth = {
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
    url.username = '';
    url.password = '';
    url.pathname = '/simplefin/accounts';
    url.searchParams.set('version', '2');
    url.searchParams.set(
      'start-date',
      String(Math.floor(start.getTime() / 1000)),
    );
    url.searchParams.set('end-date', String(Math.floor(end.getTime() / 1000)));
    url.searchParams.set('pending', '0');
    let data: any;
    try {
      ({ data } = await this.request({
        method: 'GET',
        url: url.href,
        auth,
        timeout: 60000,
        maxRedirects: 0,
        maxContentLength: 32 * 1024 * 1024,
        responseType: 'json',
        proxy: false,
      }));
    } catch (error) {
      const status = error?.response?.status;
      throw new SimplefinError(
        status === 403
          ? 'revoked'
          : status === 429
            ? 'rate_limited'
            : 'unavailable',
      );
    }
    // Conservatively retry the entire batch when any institution reports a problem.
    // Raw error text is untrusted and may contain credentials or financial details.
    if (data?.errlist?.length || data?.errors?.length)
      throw new SimplefinError('incomplete');
    const parsed = z
      .object({
        accounts: z.array(accountSchema).max(1000),
        errors: z.array(z.string()).optional(),
        errlist: z
          .array(z.object({ code: z.string(), msg: z.string() }).passthrough())
          .optional(),
      })
      .safeParse(data);
    if (!parsed.success) throw new SimplefinError('invalid_data');
    const keys = parsed.data.accounts.map(simplefinAccountKey);
    if (new Set(keys).size !== keys.length)
      throw new SimplefinError('invalid_data');
    return { accounts: parsed.data.accounts };
  }
}

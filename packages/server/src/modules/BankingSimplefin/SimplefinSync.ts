import { createHash, randomUUID } from 'crypto';
import { Knex } from 'knex';
import {
  SimplefinAccount,
  SimplefinClient,
  SimplefinError,
  simplefinAccountKey,
  SIMPLEFIN_MESSAGES,
} from './SimplefinClient';
import { SimplefinCredentials } from './SimplefinCredentials';
import { UncategorizedBankTransactionDto } from '../BankingCategorize/dtos/CreateUncategorizedBankTransaction.dto';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const CONNECTIONS_TABLE = 'simplefin_connections';
const ACCOUNTS_TABLE = 'simplefin_accounts';
interface ConnectionRow {
  id: number;
  encryptedAccessUrl: string | null;
  paused: boolean;
  errorCode: keyof typeof SIMPLEFIN_MESSAGES | null;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  nextSyncAt: Date | null;
  leaseId: string | null;
  leaseUntil: Date | null;
}
interface MappedAccountRow {
  externalKey: string;
  name: string;
  currencyCode: string;
  accountId: number | null;
  available: boolean;
  snapshot: string | null;
  snapshotAt: Date | null;
  snapshotFrom: Date | null;
  importFrom: Date | null;
  lastSyncedAt: Date | null;
}
type ImportTransaction = (
  dto: UncategorizedBankTransactionDto,
  trx: Knex.Transaction,
) => Promise<unknown>;

function initialImportStart(now: Date) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 30),
  );
}

/** The same tenant-bound engine serves HTTP commands and scheduled work. */
export class SimplefinSync {
  constructor(
    private readonly db: Knex,
    private readonly organizationId: string,
    private readonly api: SimplefinClient,
    private readonly credentials: SimplefinCredentials,
    private readonly importTransaction: ImportTransaction,
    private readonly clock = () => new Date(),
    private readonly recognize?: (
      batch: string,
      trx: Knex.Transaction,
    ) => Promise<unknown>,
  ) {}

  async status() {
    const row = await this.db<ConnectionRow>(CONNECTIONS_TABLE)
      .where({ id: 1 })
      .first();
    const accounts = await this.db<MappedAccountRow>(ACCOUNTS_TABLE).select(
      'externalKey',
      'name',
      'currencyCode',
      'accountId',
      'available',
      'lastSyncedAt',
      'importFrom',
    );
    const targets = await this.db('accounts')
      .select(
        'id',
        'name',
        'currencyCode',
        'plaidItemId',
        'simplefinAccountKey',
      )
      .whereIn('accountType', ['bank', 'credit-card'])
      .where({ active: true });
    return {
      configured: this.credentials.configured,
      connected: !!row?.encryptedAccessUrl,
      paused: !!row?.paused,
      syncing: !!row?.leaseUntil && new Date(row.leaseUntil) > this.clock(),
      errorCode: row?.errorCode,
      errorMessage: SIMPLEFIN_MESSAGES[row?.errorCode] || null,
      lastSuccessAt: row?.lastSuccessAt,
      nextSyncAt: row?.nextSyncAt,
      nextAllowedAt: row?.lastAttemptAt
        ? new Date(new Date(row.lastAttemptAt).getTime() + HOUR)
        : null,
      accounts,
      targets: targets.map(
        ({ plaidItemId, simplefinAccountKey, ...target }) => ({
          ...target,
          connected: !!(plaidItemId || simplefinAccountKey),
        }),
      ),
    };
  }

  private assertIdle(row: ConnectionRow, now: Date) {
    if (row.leaseUntil && new Date(row.leaseUntil) > now)
      throw new SimplefinError('busy');
  }

  private async reserve(connecting: boolean, scheduled = false) {
    const now = this.clock();
    return this.db.transaction(async (trx) => {
      const row = await trx<ConnectionRow>(CONNECTIONS_TABLE)
        .where({ id: 1 })
        .forUpdate()
        .first();
      this.assertIdle(row, now);
      if (!connecting) {
        if (!row.encryptedAccessUrl) throw new SimplefinError('not_connected');
        if (row.paused) throw new SimplefinError('paused');
      }
      if (
        row.lastAttemptAt &&
        now.getTime() - new Date(row.lastAttemptAt).getTime() < HOUR
      ) {
        throw new SimplefinError('cooldown');
      }
      if (scheduled && row.nextSyncAt && new Date(row.nextSyncAt) > now)
        return null;
      const leaseId = randomUUID();
      await trx<ConnectionRow>(CONNECTIONS_TABLE)
        .where({ id: 1 })
        .update({
          leaseId,
          leaseUntil: new Date(now.getTime() + 5 * 60 * 1000),
          lastAttemptAt: now,
          nextSyncAt: new Date(now.getTime() + DAY),
        });
      return { ...row, leaseId };
    });
  }

  private async fail(leaseId: string, error: unknown): Promise<never> {
    const safe =
      error instanceof SimplefinError
        ? error
        : new SimplefinError('sync_failed');
    await this.db<ConnectionRow>(CONNECTIONS_TABLE)
      .where({ id: 1, leaseId })
      .update({ errorCode: safe.code, leaseId: null, leaseUntil: null });
    throw safe;
  }

  async connect(token: string) {
    if (!this.credentials.configured)
      throw new SimplefinError('not_configured');
    this.api.validateToken(token);
    const lease = await this.reserve(true);
    try {
      const access = await this.api.claim(token);
      // Save immediately: claiming is one-time, while fetching may fail transiently.
      const changed = await this.db<ConnectionRow>(CONNECTIONS_TABLE)
        .where({ id: 1, leaseId: lease.leaseId })
        .update({
          encryptedAccessUrl: this.credentials.encrypt(
            access,
            this.organizationId,
          ),
          paused: false,
          errorCode: null,
        });
      if (!changed) throw new SimplefinError('not_connected');
      const now = this.clock();
      const data = await this.api.accounts(
        access,
        initialImportStart(now),
        now,
      );
      // Reconnection updates the account selection. Import remains an explicit sync.
      await this.db.transaction(async (trx) => {
        const row = await trx<ConnectionRow>(CONNECTIONS_TABLE)
          .where({ id: 1 })
          .forUpdate()
          .first();
        if (row.leaseId !== lease.leaseId || !row.encryptedAccessUrl)
          throw new SimplefinError('not_connected');
        await this.discover(trx, data.accounts, initialImportStart(now), now);
        await trx<ConnectionRow>(CONNECTIONS_TABLE)
          .where({ id: 1 })
          .update({ leaseId: null, leaseUntil: null, errorCode: null });
      });
      return this.status();
    } catch (error) {
      return this.fail(lease.leaseId, error);
    }
  }

  private async discover(
    trx: Knex.Transaction,
    accounts: SimplefinAccount[],
    from: Date,
    now: Date,
  ) {
    await trx<MappedAccountRow>(ACCOUNTS_TABLE).update({
      available: false,
      snapshot: null,
      snapshotAt: null,
    });
    for (const account of accounts) {
      const externalKey = simplefinAccountKey(account);
      const values = {
        name: account.name,
        currencyCode: account.currency,
        available: true,
        snapshot: JSON.stringify(account),
        snapshotAt: now,
        snapshotFrom: from,
      };
      const existing = await trx<MappedAccountRow>(ACCOUNTS_TABLE)
        .where({ externalKey })
        .first();
      if (existing)
        await trx<MappedAccountRow>(ACCOUNTS_TABLE)
          .where({ externalKey })
          .update(values);
      else
        await trx<MappedAccountRow>(ACCOUNTS_TABLE).insert({
          externalKey,
          ...values,
        });
    }
  }

  async mapAccount(
    externalKey: string,
    accountId: number,
    importFrom?: string,
  ) {
    const now = this.clock();
    const start = importFrom ? new Date(importFrom) : initialImportStart(now);
    if (
      !Number.isFinite(start.getTime()) ||
      start > now ||
      start < initialImportStart(now)
    ) {
      throw new SimplefinError('mapping');
    }
    return this.db.transaction(async (trx) => {
      const connection = await trx<ConnectionRow>(CONNECTIONS_TABLE)
        .where({ id: 1 })
        .forUpdate()
        .first();
      this.assertIdle(connection, now);
      if (!connection.encryptedAccessUrl)
        throw new SimplefinError('not_connected');
      if (connection.paused) throw new SimplefinError('paused');
      const source = await trx<MappedAccountRow>(ACCOUNTS_TABLE)
        .where({ externalKey, available: true })
        .first();
      const target = await trx('accounts')
        .where({ id: accountId })
        .forUpdate()
        .first();
      if (
        !source ||
        !target ||
        !target.active ||
        !['bank', 'credit-card'].includes(target.accountType) ||
        target.currencyCode !== source.currencyCode ||
        target.plaidItemId ||
        target.simplefinAccountKey
      ) {
        throw new SimplefinError('mapping');
      }
      if (source.accountId) throw new SimplefinError('already_mapped');
      await trx<MappedAccountRow>(ACCOUNTS_TABLE)
        .where({ externalKey })
        .update({ accountId, importFrom: start, lastSyncedAt: null });
      await trx('accounts').where({ id: accountId }).update({
        simplefinAccountKey: externalKey,
        simplefinPaused: false,
        isFeedsActive: true,
        isSyncingOwner: true,
      });
      const batch = randomUUID();
      let imported = 0;
      // Reuse the discovery response for the first import, without another API call.
      const usableSnapshot = !!(
        source.snapshot &&
        source.snapshotFrom &&
        new Date(source.snapshotFrom) <= start &&
        now.getTime() - new Date(source.snapshotAt).getTime() < DAY
      );
      if (usableSnapshot) {
        imported = await this.importAccount(
          trx,
          { ...source, accountId, importFrom: start },
          JSON.parse(source.snapshot),
          batch,
          start,
          new Date(source.snapshotAt),
        );
        if (imported && this.recognize) await this.recognize(batch, trx);
        await trx<ConnectionRow>(CONNECTIONS_TABLE)
          .where({ id: 1 })
          .update({ lastSuccessAt: source.snapshotAt });
      }
      return { imported, ...(usableSnapshot ? {} : { scheduled: true }) };
    });
  }

  private async importAccount(
    trx: Knex.Transaction,
    link: MappedAccountRow,
    source: SimplefinAccount,
    batch: string,
    start: Date,
    end: Date,
  ) {
    const target = await trx('accounts')
      .where({ id: link.accountId })
      .forUpdate()
      .first();
    if (
      !target ||
      target.simplefinAccountKey !== link.externalKey ||
      !target.active ||
      target.simplefinPaused
    )
      return 0;
    if (
      target.currencyCode !== source.currency ||
      !['bank', 'credit-card'].includes(target.accountType) ||
      target.plaidItemId
    ) {
      throw new SimplefinError('missing_account');
    }
    let imported = 0;
    for (const transaction of source.transactions) {
      const posted = transaction.posted * 1000;
      if (
        transaction.pending ||
        posted < start.getTime() ||
        posted > end.getTime()
      )
        continue;
      const transactionKey = createHash('sha256')
        .update(transaction.id)
        .digest('hex');
      if (
        await trx('simplefin_imports')
          .where({ externalKey: link.externalKey, transactionKey })
          .first()
      )
        continue;
      await trx('simplefin_imports').insert({
        externalKey: link.externalKey,
        transactionKey,
        accountId: target.id,
        importedAt: this.clock(),
      });
      await this.importTransaction(
        {
          accountId: target.id,
          date: new Date(posted).toISOString().slice(0, 10),
          amount: Number(transaction.amount),
          currencyCode: source.currency,
          description: transaction.description.slice(0, 255),
          pending: false,
          batch,
        },
        trx,
      );
      imported++;
    }
    await trx('accounts')
      .where({ id: target.id })
      .update({ bankBalance: Number(source.balance), lastFeedsUpdatedAt: end });
    await trx<MappedAccountRow>(ACCOUNTS_TABLE)
      .where({ externalKey: link.externalKey })
      .update({ lastSyncedAt: end });
    return imported;
  }

  async sync(scheduled = false) {
    const lease = await this.reserve(false, scheduled);
    if (!lease) return { imported: 0, skipped: true };
    try {
      const now = this.clock();
      const links =
        await this.db<MappedAccountRow>(ACCOUNTS_TABLE).whereNotNull(
          'accountId',
        );
      const from = links.map((link) =>
        link.lastSyncedAt
          ? Math.max(
              new Date(link.importFrom).getTime(),
              new Date(link.lastSyncedAt).getTime() - 5 * DAY,
            )
          : new Date(link.importFrom).getTime(),
      );
      const start = new Date(
        Math.max(
          now.getTime() - 89 * DAY,
          Math.min(initialImportStart(now).getTime(), ...from),
        ),
      );
      const data = await this.api.accounts(
        this.credentials.decrypt(lease.encryptedAccessUrl, this.organizationId),
        start,
        now,
      );
      return await this.db.transaction(async (trx) => {
        const connection = await trx<ConnectionRow>(CONNECTIONS_TABLE)
          .where({ id: 1 })
          .forUpdate()
          .first();
        if (
          connection.leaseId !== lease.leaseId ||
          !connection.encryptedAccessUrl
        )
          throw new SimplefinError('not_connected');
        if (connection.paused) throw new SimplefinError('paused');
        await this.discover(trx, data.accounts, start, now);
        const sources = new Map(
          data.accounts.map((account) => [
            simplefinAccountKey(account),
            account,
          ]),
        );
        const batch = randomUUID();
        let imported = 0;
        for (const link of links) {
          const target = await trx('accounts')
            .where({ id: link.accountId })
            .first();
          if (
            !target?.active ||
            target.simplefinPaused ||
            target.simplefinAccountKey !== link.externalKey
          )
            continue;
          const source = sources.get(link.externalKey);
          if (!source) throw new SimplefinError('missing_account');
          const accountStart = new Date(
            Math.max(
              start.getTime(),
              new Date(link.importFrom).getTime(),
              link.lastSyncedAt
                ? new Date(link.lastSyncedAt).getTime() - 5 * DAY
                : 0,
            ),
          );
          imported += await this.importAccount(
            trx,
            link,
            source,
            batch,
            accountStart,
            now,
          );
        }
        if (imported && this.recognize) await this.recognize(batch, trx);
        await trx<ConnectionRow>(CONNECTIONS_TABLE).where({ id: 1 }).update({
          lastSuccessAt: now,
          errorCode: null,
          leaseId: null,
          leaseUntil: null,
        });
        return { imported };
      });
    } catch (error) {
      return this.fail(lease.leaseId, error);
    }
  }

  async pause(paused: boolean) {
    await this.db.transaction(async (trx) => {
      const row = await trx<ConnectionRow>(CONNECTIONS_TABLE)
        .where({ id: 1 })
        .forUpdate()
        .first();
      if (!row.encryptedAccessUrl) throw new SimplefinError('not_connected');
      await trx<ConnectionRow>(CONNECTIONS_TABLE)
        .where({ id: 1 })
        .update({ paused });
      await trx('accounts')
        .whereNotNull('simplefinAccountKey')
        .update({ simplefinPaused: paused });
    });
    return { paused };
  }

  async disconnect() {
    await this.db.transaction(async (trx) => {
      await trx<ConnectionRow>(CONNECTIONS_TABLE)
        .where({ id: 1 })
        .forUpdate()
        .first();
      await trx<ConnectionRow>(CONNECTIONS_TABLE).where({ id: 1 }).update({
        encryptedAccessUrl: null,
        paused: false,
        errorCode: null,
        leaseId: null,
        leaseUntil: null,
        nextSyncAt: null,
      });
      await trx('accounts').whereNotNull('simplefinAccountKey').update({
        simplefinAccountKey: null,
        simplefinPaused: false,
        isFeedsActive: false,
        isSyncingOwner: false,
      });
      await trx<MappedAccountRow>(ACCOUNTS_TABLE).update({
        accountId: null,
        snapshot: null,
        snapshotAt: null,
        available: false,
      });
    });
    return { disconnected: true };
  }

  async accountAction(
    accountId: number,
    action: 'pause' | 'resume' | 'disconnect' | 'refresh',
  ) {
    const account = await this.db('accounts').where({ id: accountId }).first();
    if (!account?.simplefinAccountKey) return false;
    if (action === 'refresh') {
      await this.sync();
      return true;
    }
    await this.db.transaction(async (trx) => {
      const connection = await trx<ConnectionRow>(CONNECTIONS_TABLE)
        .where({ id: 1 })
        .forUpdate()
        .first();
      if (action === 'resume' && connection.paused)
        throw new SimplefinError('paused');
      if (action === 'disconnect') {
        await trx<MappedAccountRow>(ACCOUNTS_TABLE)
          .where({ accountId })
          .update({ accountId: null });
        await trx('accounts').where({ id: accountId }).update({
          simplefinAccountKey: null,
          simplefinPaused: false,
          isFeedsActive: false,
          isSyncingOwner: false,
        });
      } else {
        await trx('accounts')
          .where({ id: accountId })
          .update({ simplefinPaused: action === 'pause' });
      }
    });
    return true;
  }
}

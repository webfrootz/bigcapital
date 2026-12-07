import knex, { Knex } from 'knex';
import { knexSnakeCaseMappers } from 'objection';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SimplefinSync } from './SimplefinSync';
import { SimplefinClient, simplefinAccountKey } from './SimplefinClient';
import { SimplefinCredentials } from './SimplefinCredentials';
import { CreateUncategorizedTransactionService } from '../BankingCategorize/commands/CreateUncategorizedTransaction.service';
import { UncategorizedBankTransaction } from '../BankingTransactions/models/UncategorizedBankTransaction';
import { UnitOfWork } from '../Tenancy/TenancyDB/UnitOfWork.service';
import { Account } from '../Accounts/models/Account.model';
import { DecrementUncategorizedTransactionOnCategorizeSubscriber } from '../BankingTransactions/subscribers/DecrementUncategorizedTransactionOnCategorize';
import { events } from '@/common/events/events';

const migration = require('../../database/tenant/migrations/20260902000000_add_simplefin_bank_feeds');
const inboxMigration = require('../../database/tenant/migrations/20240228183404_create_uncateogrized_cashflow_transactions_table');
const account = {
  id: 'checking',
  conn_id: 'my-bank',
  name: 'Checking',
  currency: 'USD',
  balance: '900.00',
  'balance-date': 1788350400,
  transactions: [
    {
      id: 't1',
      posted: 1788264000,
      amount: '-25.15',
      description: 'Groceries',
    },
  ],
};

// Deliberately opt-in: this suite creates and drops only its dedicated test schema.
const describeDb =
  process.env.SIMPLEFIN_TEST_DB === '1' ? describe : describe.skip;
describeDb(
  'SimpleFIN imports with MariaDB and the shared transaction creator',
  () => {
    let db: Knex;
    let sync: SimplefinSync;
    let now: Date;
    let response: any;
    beforeAll(async () => {
      db = knex({
        client: 'mysql2',
        connection: {
          host: '127.0.0.1',
          port: 23307,
          user: 'root',
          password: 'simplefin-test-only',
          database: 'simplefin_test',
        },
        ...knexSnakeCaseMappers({ upperCase: true }),
        pool: { min: 0, max: 5 },
      });
      await db.schema.createTable('accounts', (t) => {
        t.increments('id');
        t.string('name');
        t.string('account_type');
        t.string('currency_code');
        t.boolean('active').defaultTo(true);
        t.string('plaid_item_id').nullable();
        t.boolean('is_feeds_active').defaultTo(false);
        t.boolean('is_syncing_owner').defaultTo(false);
        t.integer('uncategorized_transactions').defaultTo(0);
        t.decimal('bank_balance', 15, 5);
        t.datetime('last_feeds_updated_at');
        t.timestamps();
      });
      await inboxMigration.up(db);
      await db.schema.table('uncategorized_cashflow_transactions', (t) => {
        t.boolean('pending').defaultTo(false);
        t.string('batch');
        t.datetime('excluded_at');
      });
      await migration.up(db);
    });
    beforeEach(async () => {
      await db('simplefin_imports').del();
      await db('uncategorized_cashflow_transactions').del();
      await db('simplefin_accounts').del();
      await db('accounts').del();
      await db('simplefin_connections').del();
      await db('simplefin_connections').insert({ id: 1 });
      await db('accounts').insert({
        id: 1,
        name: 'Checking',
        accountType: 'bank',
        currencyCode: 'USD',
      });
      now = new Date('2026-09-02T12:00:00Z');
      response = { accounts: [account], errors: [] };
      const api = new SimplefinClient(async (config) => {
        if (config.method === 'POST')
          return { data: 'https://user:secret@bridge.simplefin.org/simplefin' };
        const start = Number(
          new URL(config.url).searchParams.get('start-date'),
        );
        return {
          data: {
            ...response,
            accounts: response.accounts.map((account) => ({
              ...account,
              transactions: account.transactions.filter(
                (transaction) => transaction.posted >= start,
              ),
            })),
          },
        };
      });
      const emitter = new EventEmitter2();
      const counter =
        new DecrementUncategorizedTransactionOnCategorizeSubscriber(
          () => Account.bindKnex(db) as typeof Account,
        );
      emitter.on(events.cashflow.onTransactionUncategorizedCreated, (event) =>
        counter.incrementUncategoirzedTransactionsOnCreated(event),
      );
      const creator = new CreateUncategorizedTransactionService(
        new UnitOfWork(() => db),
        emitter,
        () =>
          UncategorizedBankTransaction.bindKnex(
            db,
          ) as typeof UncategorizedBankTransaction,
      );
      sync = new SimplefinSync(
        db,
        'tenant-one',
        api,
        new SimplefinCredentials(Buffer.alloc(32, 7).toString('base64')),
        (dto, trx) => creator.create(dto, trx),
        () => now,
      );
      await sync.connect(
        Buffer.from(
          'https://bridge.simplefin.org/simplefin/claim/test',
        ).toString('base64'),
      );
      expect(await sync.mapAccount(simplefinAccountKey(account), 1)).toEqual({
        imported: 1,
      });
    });
    afterAll(async () => {
      if (!db) return;
      await migration.down(db);
      await db.schema.dropTable('uncategorized_cashflow_transactions');
      await db.schema.dropTable('accounts');
      await db.destroy();
    });

    it('imports a posted withdrawal once across overlapping daily syncs', async () => {
      now = new Date('2026-09-02T14:00:00Z');
      expect(await sync.sync()).toMatchObject({ imported: 0 });
      now = new Date('2026-09-03T14:00:00Z');
      expect(await sync.sync()).toMatchObject({ imported: 0 });
      const rows = await db('uncategorized_cashflow_transactions');
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].amount)).toBe(-25.15);
      expect((await db('accounts').first()).uncategorizedTransactions).toBe(1);
    });

    it('keeps categorized and excluded transactions unchanged when the bank changes them', async () => {
      await db('uncategorized_cashflow_transactions').update({
        categorizeRefId: 42,
        categorizeRefType: 'Expense',
        excludedAt: now,
        description: 'My memo',
      });
      response.accounts = [
        {
          ...account,
          transactions: [
            {
              ...account.transactions[0],
              amount: '-99.00',
              description: 'New description',
            },
          ],
        },
      ];
      now = new Date('2026-09-03T14:00:00Z');
      await sync.sync();
      const row = await db('uncategorized_cashflow_transactions').first();
      expect(row).toMatchObject({
        categorizeRefId: 42,
        description: 'My memo',
      });
      expect(Number(row.amount)).toBe(-25.15);
    });

    it('retains deduplication after deletion and reconnection', async () => {
      await db('uncategorized_cashflow_transactions').del();
      await sync.disconnect();
      now = new Date('2026-09-03T14:00:00Z');
      await sync.connect(
        Buffer.from(
          'https://bridge.simplefin.org/simplefin/claim/new',
        ).toString('base64'),
      );
      expect(await sync.mapAccount(simplefinAccountKey(account), 1)).toEqual({
        imported: 0,
      });
      expect(await db('uncategorized_cashflow_transactions')).toHaveLength(0);
      expect(JSON.stringify(await sync.status())).not.toContain('secret');
    });

    it('imports deposits with the original sign and excludes pending transactions', async () => {
      response.accounts = [
        {
          ...account,
          transactions: [
            {
              id: 'deposit',
              posted: 1788350400,
              amount: '120.55',
              description: 'Deposit',
            },
            {
              id: 'pending',
              posted: 1788350400,
              amount: '-10.00',
              description: 'Pending',
              pending: true,
            },
          ],
        },
      ];
      now = new Date('2026-09-03T14:00:00Z');
      expect(await sync.sync()).toMatchObject({ imported: 1 });
      expect(
        (await db('uncategorized_cashflow_transactions')).map((row) =>
          Number(row.amount),
        ),
      ).toEqual([-25.15, 120.55]);
    });

    it('keeps the import cursor when HTTP 200 contains an institution error', async () => {
      const before = await db('simplefin_accounts').first();
      response.errlist = [{ code: 'con.auth', msg: 'secret provider error' }];
      now = new Date('2026-09-03T14:00:00Z');
      await expect(sync.sync()).rejects.toMatchObject({ code: 'incomplete' });
      expect((await db('simplefin_accounts').first()).lastSyncedAt).toEqual(
        before.lastSyncedAt,
      );
      expect((await sync.status()).errorCode).toBe('incomplete');
      expect(JSON.stringify(await sync.status())).not.toContain('secret');
    });

    it('allows only one concurrent sync and throttles subsequent manual requests', async () => {
      now = new Date('2026-09-03T14:00:00Z');
      const results = await Promise.allSettled([sync.sync(), sync.sync()]);
      expect(
        results.filter((result) => result.status === 'fulfilled'),
      ).toHaveLength(1);
      await expect(sync.sync()).rejects.toMatchObject({ code: 'cooldown' });
      expect(await db('uncategorized_cashflow_transactions')).toHaveLength(1);
    });

    it('pauses imports and removes saved credentials on disconnect without deleting history', async () => {
      await sync.pause(true);
      now = new Date('2026-09-03T14:00:00Z');
      await expect(sync.sync()).rejects.toMatchObject({ code: 'paused' });
      await sync.disconnect();
      expect(await sync.status()).toMatchObject({
        connected: false,
        paused: false,
      });
      expect(
        (await db('simplefin_connections').first()).encryptedAccessUrl,
      ).toBeNull();
      expect(await db('uncategorized_cashflow_transactions')).toHaveLength(1);
    });

    it('rejects account IDs that are absent from this organization', async () => {
      await sync.accountAction(1, 'disconnect');
      await expect(
        sync.mapAccount(simplefinAccountKey(account), 999),
      ).rejects.toMatchObject({ code: 'mapping' });
      expect((await db('simplefin_accounts').first()).accountId).toBeNull();
    });

    it('rejects wrong currencies and accounts already connected to Plaid', async () => {
      await sync.accountAction(1, 'disconnect');
      await db('accounts').where({ id: 1 }).update({ currencyCode: 'EUR' });
      await expect(
        sync.mapAccount(simplefinAccountKey(account), 1),
      ).rejects.toMatchObject({ code: 'mapping' });
      await db('accounts')
        .where({ id: 1 })
        .update({ currencyCode: 'USD', plaidItemId: 'plaid-test' });
      await expect(
        sync.mapAccount(simplefinAccountKey(account), 1),
      ).rejects.toMatchObject({ code: 'mapping' });
    });

    it('keeps transactions with the same ID in different bank connections distinct', async () => {
      const second = {
        ...account,
        conn_id: 'second-bank',
        name: 'Second checking',
      };
      await db('accounts').insert({
        id: 2,
        name: 'Second checking',
        accountType: 'bank',
        currencyCode: 'USD',
      });
      response.accounts = [account, second];
      now = new Date('2026-09-03T14:00:00Z');
      await sync.sync();
      expect(await sync.mapAccount(simplefinAccountKey(second), 2)).toEqual({
        imported: 1,
      });
      expect(
        (await db('uncategorized_cashflow_transactions')).map(
          (row) => row.accountId,
        ),
      ).toEqual([1, 2]);
    });

    it('rolls back an entire failed batch and imports it once on retry', async () => {
      response.accounts = [
        {
          ...account,
          transactions: [
            {
              id: 'new-one',
              posted: 1788350400,
              amount: '-3.50',
              description: 'First new',
            },
            {
              id: 'new-two',
              posted: 1788350400,
              amount: '-4.50',
              description: 'Reject for test',
            },
          ],
        },
      ];
      await db.raw(
        "CREATE TRIGGER reject_test_transaction BEFORE INSERT ON UNCATEGORIZED_CASHFLOW_TRANSACTIONS FOR EACH ROW BEGIN IF NEW.DESCRIPTION = 'Reject for test' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Test rejection'; END IF; END",
      );
      now = new Date('2026-09-03T14:00:00Z');
      try {
        await expect(sync.sync()).rejects.toMatchObject({
          code: 'sync_failed',
        });
        expect(await db('simplefin_imports')).toHaveLength(1);
        expect(await db('uncategorized_cashflow_transactions')).toHaveLength(1);
        expect((await db('accounts').first()).uncategorizedTransactions).toBe(
          1,
        );
      } finally {
        await db.raw('DROP TRIGGER reject_test_transaction');
      }
      now = new Date('2026-09-04T14:00:00Z');
      expect(await sync.sync()).toMatchObject({ imported: 2 });
      expect((await db('accounts').first()).uncategorizedTransactions).toBe(3);
    });

    it('preserves five decimal places and large amounts without database rounding', async () => {
      response.accounts = [
        {
          ...account,
          transactions: [
            {
              id: 'precise',
              posted: 1788350400,
              amount: '1234567.12345',
              description: 'Precise',
            },
          ],
        },
      ];
      now = new Date('2026-09-03T14:00:00Z');
      await sync.sync();
      expect(
        Number(
          (
            await db('uncategorized_cashflow_transactions')
              .where({ description: 'Precise' })
              .first()
          ).amount,
        ),
      ).toBe(1234567.12345);
    });
    it('includes the morning of the first date selected during an afternoon connection', async () => {
      await sync.disconnect();
      now = new Date('2026-09-03T14:00:00Z');
      response.accounts = [
        {
          ...account,
          transactions: [
            {
              id: 'first-morning',
              posted: new Date('2026-08-04T01:00:00Z').getTime() / 1000,
              amount: '-15.00',
              description: 'First morning',
            },
          ],
        },
      ];
      await sync.connect(
        Buffer.from(
          'https://bridge.simplefin.org/simplefin/claim/new',
        ).toString('base64'),
      );
      expect(
        await sync.mapAccount(simplefinAccountKey(account), 1, '2026-08-04'),
      ).toEqual({ imported: 1 });
      expect(
        await db('uncategorized_cashflow_transactions').where({
          description: 'First morning',
        }),
      ).toHaveLength(1);
    });
  },
);

exports.up = async function (knex) {
  // Match the account balance precision; the old inbox DECIMAL(8,2) rounds feeds.
  await knex.schema.table('uncategorized_cashflow_transactions', (table) => {
    table.decimal('amount', 15, 5).alter();
  });
  await knex.schema.createTable('simplefin_connections', (table) => {
    // A Bridge access URL contains all selected institutions for one organization.
    table.integer('id').primary();
    table.text('encrypted_access_url').nullable();
    table.boolean('paused').notNullable().defaultTo(false);
    table.string('error_code', 40).nullable();
    table.datetime('last_attempt_at').nullable();
    table.datetime('last_success_at').nullable();
    table.datetime('next_sync_at').nullable();
    table.string('lease_id', 36).nullable();
    table.datetime('lease_until').nullable();
  });
  await knex('simplefin_connections').insert({ id: 1 });
  await knex.schema.createTable('simplefin_accounts', (table) => {
    table.string('external_key', 64).primary();
    table.string('name').notNullable();
    table.string('currency_code', 3).notNullable();
    table
      .integer('account_id')
      .unsigned()
      .nullable()
      .unique()
      .references('id')
      .inTable('accounts')
      .onDelete('SET NULL');
    table.boolean('available').notNullable().defaultTo(true);
    table.specificType('snapshot', 'longtext').nullable();
    table.datetime('snapshot_at').nullable();
    table.datetime('snapshot_from').nullable();
    table.datetime('import_from').nullable();
    table.datetime('last_synced_at').nullable();
  });
  await knex.schema.createTable('simplefin_imports', (table) => {
    // Kept independently of the inbox row, even if an imported row is deleted.
    table.string('external_key', 64).notNullable();
    table.string('transaction_key', 64).notNullable();
    table.integer('account_id').unsigned().notNullable();
    table.datetime('imported_at').notNullable();
    table.primary(['external_key', 'transaction_key']);
  });
  await knex.schema.table('accounts', (table) => {
    table.string('simplefin_account_key', 64).nullable().unique();
    table.boolean('simplefin_paused').notNullable().defaultTo(false);
  });
};

exports.down = async function (knex) {
  // Keep the wider amount precision on rollback so existing imports are not rounded.
  await knex.schema.table('accounts', (table) => {
    table.dropColumn('simplefin_account_key');
    table.dropColumn('simplefin_paused');
  });
  await knex.schema.dropTable('simplefin_imports');
  await knex.schema.dropTable('simplefin_accounts');
  await knex.schema.dropTable('simplefin_connections');
};

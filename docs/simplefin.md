# Native SimpleFIN bank feeds

Adds SimpleFIN Bridge alongside Plaid in the Banking provider picker. One Bridge
access URL per organization can include multiple institutions and accounts.
Users claim a setup token, map accounts of matching currencies, and import posted
transactions into Bigcapital's existing uncategorized inbox. Existing rules,
matching, categorization, and reconciliation continue to apply.

Initial import covers 30 days. Daily and manual sync use a five-day overlap with
persistent provider/account/transaction identifiers. Pending transactions are
excluded. Posted imports are immutable on subsequent syncs, including categorized,
matched, excluded, and deleted imports. Switching a bank from Plaid needs a chosen
cutover date to avoid duplicates across providers (their identifiers differ).

Connection controls include manual sync, daily sync, pause/resume, disconnect,
last successful sync and actionable errors. Disconnect deletes the saved secret
and retains accounting history. Revoke the app in SimpleFIN Bridge to revoke its
remote access. New accounts must be explicitly mapped before importing.

Credentials use AES-256-GCM with organization-specific authenticated context.
Set SIMPLEFIN_ENCRYPTION_KEY to a persistent, random 32-byte base64 value; back it
up separately from the database. Requests are restricted to HTTPS on
bridge.simplefin.org and beta-bridge.simplefin.org with no redirects. Credentials,
setup tokens and raw provider errors must never appear in logs or API responses.

Syncs are serialized per organization using database leases and transaction locks.
Manual requests have a one-hour cooldown. Scheduled retries run daily. HTTP and
account-set errors leave import cursors unchanged; incomplete data never implies
deletion. Only active organizations are scheduled, each in its own tenancy context.

Validation seams: HTTP protocol and credential handling; real-database importing,
retry/concurrency behavior and account mapping; authenticated API tenant isolation;
rendered Banking connection and management flows. Baseline: v0.25.36.

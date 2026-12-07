import React, { useState } from 'react';
import {
  Button,
  Callout,
  Classes,
  Dialog,
  FormGroup,
  HTMLSelect,
  InputGroup,
  Spinner,
  Tag,
} from '@blueprintjs/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthApiRequest } from '@/hooks/useRequest';
import { useOpenPlaidConnect } from '@/hooks/utils/useOpenPlaidConnect';
import { useFeatureCan } from '@/hooks/state/feature';
import { Features } from '@/constants';
import { cashflowAccountsKeys } from '@/hooks/query/cashflow-accounts/query-keys';
import { accountsKeys } from '@/hooks/query/accounts/query-keys';
import { useAuthOrganizationId, useAuthToken } from '@/hooks/state';
import { transfromToSnakeCase } from '@/utils';
import './BankConnectionsDialog.scss';

type SourceAccount = {
  external_key: string;
  name: string;
  currency_code: string;
  account_id?: number;
  available: boolean;
  last_synced_at?: string;
};
type TargetAccount = {
  id: number;
  name: string;
  currency_code: string;
  connected: boolean;
};
type Status = {
  configured: boolean;
  connected: boolean;
  paused: boolean;
  syncing: boolean;
  error_message?: string;
  error_code?: string;
  last_success_at?: string;
  next_sync_at?: string;
  next_allowed_at?: string;
  accounts: SourceAccount[];
  targets: TargetAccount[];
};
const queryKey = ['simplefin'];
const dateTime = (value?: string) =>
  value ? new Date(value).toLocaleString() : 'Not yet';

export function BankConnectionsDialog({ onClose }: { onClose: () => void }) {
  const api = useAuthApiRequest();
  const tokenForApi = useAuthToken();
  const organizationId = useAuthOrganizationId();
  const requestConfig = {
    headers: {
      Authorization: `Bearer ${tokenForApi}`,
      'organization-id': organizationId,
    },
  };
  const { featureCan } = useFeatureCan();
  const cache = useQueryClient();
  const { openPlaidAsync, isPlaidLoading } = useOpenPlaidConnect();
  const [provider, setProvider] = useState<'choose' | 'simplefin'>('choose');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [reconnect, setReconnect] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const status = useQuery<Status>({
    queryKey: [...queryKey, organizationId],
    queryFn: async () =>
      transfromToSnakeCase((await api.get('banking/simplefin', requestConfig)).data) as Status,
    enabled: provider === 'simplefin' && !!tokenForApi && !!organizationId,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const data = status.data;
  const coolingDown =
    !!data?.next_allowed_at &&
    new Date(data.next_allowed_at).getTime() > Date.now();

  async function command(path: string, body?: unknown, success?: string) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result =
        path === 'disconnect'
          ? await api.delete('banking/simplefin', requestConfig)
          : await api.post(`banking/simplefin/${path}`, body, requestConfig);
      setToken('');
      setReconnect(false);
      setConfirmDisconnect(false);
      setMessage(
        success ||
          (result.data.scheduled
            ? 'Account mapped. Its first import will run at the next sync.'
            : `${result.data.imported ?? 0} new transactions imported.`),
      );
      await Promise.all([
        cache.invalidateQueries({ queryKey }),
        cache.invalidateQueries({ queryKey: cashflowAccountsKeys.all() }),
        cache.invalidateQueries({ queryKey: accountsKeys.all() }),
      ]);
      return true;
    } catch (failure: any) {
      setError(
        failure?.response?.data?.message ||
          'The request could not finish. Please try again.',
      );
      await status.refetch();
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      isOpen
      title="Bank connections"
      onClose={busy ? undefined : onClose}
      canOutsideClickClose={!busy}
      canEscapeKeyClose={!busy}
      className="bank-connections-dialog"
    >
      <div className={Classes.DIALOG_BODY}>
        {provider === 'choose' ? (
          <>
            <p>
              Choose how to bring bank and credit card transactions into
              Bigcapital.
            </p>
            <div className="bank-provider-options">
              <button
                type="button"
                className="bank-provider-option"
                onClick={() => setProvider('simplefin')}
              >
                <strong>SimpleFIN</strong>
                <span>
                  Connect or manage SimpleFIN Bridge. Import posted transactions
                  automatically each day.
                </span>
              </button>
              <button
                type="button"
                className="bank-provider-option"
                disabled={isPlaidLoading || !featureCan(Features.BankSyncing)}
                onClick={() => {
                  openPlaidAsync();
                  onClose();
                }}
              >
                <strong>Plaid</strong>
                <span>
                  {featureCan(Features.BankSyncing)
                    ? 'Link a bank or credit card using Plaid.'
                    : 'Plaid is not enabled on this server.'}
                </span>
              </button>
            </div>
          </>
        ) : (
          <>
            <Button
              minimal
              icon="chevron-left"
              onClick={() => setProvider('choose')}
              disabled={busy}
            >
              All providers
            </Button>
            <div className="simplefin-heading">
              <h3>SimpleFIN</h3>
              {data?.connected && (
                <Tag intent={data.paused ? 'warning' : 'success'}>
                  {data.paused ? 'Paused' : 'Connected'}
                </Tag>
              )}
            </div>
            {status.isLoading && <Spinner size={24} />}
            {status.isError && (
              <Callout intent="danger">
                Could not load SimpleFIN settings.{' '}
                <Button minimal onClick={() => status.refetch()}>
                  Retry
                </Button>
              </Callout>
            )}
            {error && (
              <Callout intent="danger" aria-live="assertive">
                {error}
              </Callout>
            )}
            {message && (
              <Callout intent="success" aria-live="polite">
                {message}
              </Callout>
            )}
            {data && !data.configured && (
              <Callout intent="warning">
                Your server needs SimpleFIN encryption configured before you can
                connect.
              </Callout>
            )}
            {data?.error_message && !error && (
              <Callout intent="warning">{data.error_message}</Callout>
            )}
            {data && (!data.connected || reconnect) && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void command(
                    'connect',
                    { token: token.trim() },
                    'SimpleFIN connected. Choose the accounts to import.',
                  );
                }}
              >
                <p>
                  <a
                    href="https://bridge.simplefin.org/simplefin/create"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Create a setup token in SimpleFIN Bridge
                  </a>
                  , then paste it below.
                </p>
                <FormGroup
                  label="Setup token"
                  labelFor="simplefin-token"
                  helperText="The token is used once. Your bank login stays with SimpleFIN Bridge."
                >
                  <InputGroup
                    id="simplefin-token"
                    type="password"
                    autoComplete="off"
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    disabled={busy}
                    placeholder="Paste your setup token"
                  />
                </FormGroup>
                <Button
                  intent="primary"
                  type="submit"
                  loading={busy}
                  disabled={!data.configured || !token.trim() || coolingDown}
                >
                  Connect SimpleFIN
                </Button>
                {coolingDown && (
                  <p className="simplefin-caption">
                    Next connection attempt: {dateTime(data.next_allowed_at)}
                  </p>
                )}
              </form>
            )}
            {data?.connected && (
              <>
                <div className="simplefin-status">
                  <div>
                    <span>Last successful import</span>
                    <strong>{dateTime(data.last_success_at)}</strong>
                  </div>
                  <div>
                    <span>Next automatic sync</span>
                    <strong>
                      {data.paused ? 'Paused' : dateTime(data.next_sync_at)}
                    </strong>
                  </div>
                </div>
                <div className="simplefin-actions">
                  <Button
                    intent="primary"
                    icon="refresh"
                    disabled={
                      busy || data.paused || coolingDown || data.syncing
                    }
                    onClick={() => command('sync')}
                  >
                    Sync now
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() =>
                      command(
                        data.paused ? 'resume' : 'pause',
                        undefined,
                        data.paused
                          ? 'Daily syncing resumed.'
                          : 'Daily syncing paused.',
                      )
                    }
                  >
                    {data.paused ? 'Resume' : 'Pause'}
                  </Button>
                  <Button
                    minimal
                    disabled={busy}
                    onClick={() => setReconnect(!reconnect)}
                  >
                    Replace token
                  </Button>
                  <Button
                    minimal
                    intent="danger"
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(true)}
                  >
                    Disconnect
                  </Button>
                </div>
                {coolingDown && (
                  <p className="simplefin-caption">
                    Manual refresh available {dateTime(data.next_allowed_at)}.
                    SimpleFIN allows one refresh per hour here.
                  </p>
                )}
                {confirmDisconnect && (
                  <Callout intent="warning" title="Disconnect SimpleFIN?">
                    <p>
                      This stops imports and removes the saved connection
                      credential. Imported transactions remain. You can also
                      revoke access in SimpleFIN Bridge.
                    </p>
                    <Button
                      intent="danger"
                      disabled={busy}
                      onClick={() =>
                        command(
                          'disconnect',
                          undefined,
                          'SimpleFIN disconnected. Your imported transactions were kept.',
                        )
                      }
                    >
                      Disconnect SimpleFIN
                    </Button>{' '}
                    <Button
                      disabled={busy}
                      onClick={() => setConfirmDisconnect(false)}
                    >
                      Cancel
                    </Button>
                  </Callout>
                )}
                <h4>Accounts to import</h4>
                <p className="simplefin-caption">
                  Map each SimpleFIN account to an existing Bigcapital bank or
                  credit card account in the same currency. Create an account
                  from Banking if you need one.
                </p>
                {!data.accounts.length && (
                  <Callout>
                    No accounts were returned. Check the account selection in
                    SimpleFIN Bridge and sync again.
                  </Callout>
                )}
                {data.accounts.map((account) => (
                  <SimplefinAccountMapping
                    key={account.external_key}
                    account={account}
                    targets={data.targets}
                    disabled={busy || data.paused || data.syncing}
                    onMap={(accountId, importFrom) =>
                      command('map', {
                        external_key: account.external_key,
                        account_id: accountId,
                        import_from: importFrom,
                      })
                    }
                  />
                ))}
                <p className="simplefin-caption">
                  Imports include posted transactions. You review and categorize
                  them in Banking as usual. When switching from Plaid or CSV
                  imports, start after the last date already imported.
                </p>
              </>
            )}
          </>
        )}
      </div>
      <div className={Classes.DIALOG_FOOTER}>
        <div className={Classes.DIALOG_FOOTER_ACTIONS}>
          <Button onClick={onClose} disabled={busy}>
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function SimplefinAccountMapping({
  account,
  targets,
  disabled,
  onMap,
}: {
  account: SourceAccount;
  targets: TargetAccount[];
  disabled: boolean;
  onMap: (accountId: number, importFrom: string) => Promise<boolean>;
}) {
  const [accountId, setAccountId] = useState('');
  const [start, setStart] = useState(
    new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10),
  );
  const target = targets.find((item) => item.id === account.account_id);
  const choices = targets.filter(
    (item) => !item.connected && item.currency_code === account.currency_code,
  );
  return (
    <section className="simplefin-account" aria-label={account.name}>
      <div className="simplefin-account-title">
        <strong>{account.name}</strong>
        <span>{account.currency_code}</span>
      </div>
      {account.account_id ? (
        <p>
          Mapped to{' '}
          <strong>{target?.name || `account ${account.account_id}`}</strong>
          {!account.available && ' · Missing in SimpleFIN'}
        </p>
      ) : !account.available ? (
        <p>Unavailable in SimpleFIN Bridge.</p>
      ) : (
        <>
          <FormGroup
            label="Bigcapital account"
            labelFor={`mapping-${account.external_key}`}
          >
            <HTMLSelect
              id={`mapping-${account.external_key}`}
              fill
              value={accountId}
              disabled={disabled}
              onChange={(event) => setAccountId(event.target.value)}
            >
              <option value="">Select an account</option>
              {choices.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </HTMLSelect>
          </FormGroup>
          <div className="simplefin-import-start">
            <FormGroup
              label="Import from"
              labelFor={`start-${account.external_key}`}
            >
              <InputGroup
                id={`start-${account.external_key}`}
                type="date"
                value={start}
                disabled={disabled}
                min={new Date(Date.now() - 30 * 86400000)
                  .toISOString()
                  .slice(0, 10)}
                max={new Date().toISOString().slice(0, 10)}
                onChange={(event) => setStart(event.target.value)}
              />
            </FormGroup>
            <Button
              intent="primary"
              disabled={disabled || !accountId || !start}
              onClick={() => onMap(Number(accountId), start)}
            >
              Map and import
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

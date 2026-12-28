import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Cloud, Link2, RefreshCw, Unlink } from 'lucide-react';
import { Badge, Button, ConfirmDialog, uiIconProps } from '@webbios/ui';
import { webbios } from '../../api';
import { useAuth } from '../../App';
import {
  SettingsErrorState,
  SettingsHeader,
  SettingsLoadingState,
  SettingsRow,
} from './SettingsRow';

const CF_OAUTH_TX_STORAGE_KEY = 'wb_cf_oauth_tx';

interface CloudflareConnectionInfo {
  status: string;
  oauthClientConfigured: boolean;
  accountName: string | null;
  accountId?: string | null;
  lastVerifiedAt: string | null;
}

export function CloudflareSection({ highlightedRow }: { highlightedRow?: string | null }) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const { user, permissions } = useAuth();

  const canEdit =
    user?.role === 'owner' ||
    permissions.includes('*') ||
    permissions.includes('settings:edit');

  const [conn, setConn] = useState<CloudflareConnectionInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'danger' | 'neutral'; text: string } | null>(() => {
    const st = location.state as { cfNotice?: { tone: 'ok' | 'danger' | 'neutral'; text: string } } | null;
    return st?.cfNotice ?? null;
  });
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const loadConnection = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = (await webbios.client.get('/cloudflare/connection')) as {
        success?: boolean;
        data?: CloudflareConnectionInfo;
        error?: string;
      };
      if (res?.success && res.data) {
        setConn(res.data);
      } else {
        setError(res?.error || t('cloudflareSection.loadFailed', 'Could not load Cloudflare connection status.'));
      }
    } catch (err: any) {
      setError(err?.message || t('cloudflareSection.loadFailed', 'Could not load Cloudflare connection status.'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadConnection();
  }, [loadConnection]);

  // Clear one-time navigation state notice on mount so reload doesn't replay it
  useEffect(() => {
    const st = location.state as { cfNotice?: unknown; backgroundLocation?: unknown } | null;
    if (st?.cfNotice) {
      navigate(location.pathname, {
        replace: true,
        state: st.backgroundLocation ? { backgroundLocation: st.backgroundLocation } : undefined,
      });
    }
  }, [location.pathname, location.state, navigate]);

  const handleConnect = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = (await webbios.client.post('/cloudflare/oauth/start', {})) as {
        success?: boolean;
        data?: { authorizeUrl?: string; state?: string; csrfNonce?: string };
        error?: string;
      };
      if (res?.success && res.data?.authorizeUrl && res.data?.state && res.data?.csrfNonce) {
        try {
          sessionStorage.setItem(
            CF_OAUTH_TX_STORAGE_KEY,
            JSON.stringify({ state: res.data.state, csrfNonce: res.data.csrfNonce })
          );
        } catch {
          // fail closed on callback
        }
        window.location.assign(res.data.authorizeUrl);
        return;
      }
      setNotice({
        tone: 'danger',
        text: res?.error || t('cloudflareSection.notConfigured', 'Cloudflare OAuth is not configured on this instance.'),
      });
    } catch (err: any) {
      setNotice({
        tone: 'danger',
        text: err?.message || t('cloudflareSection.startFailed', 'Could not start Cloudflare connection.'),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setConfirmDisconnect(false);
    setBusy(true);
    setNotice(null);
    try {
      const res = (await webbios.client.post('/cloudflare/oauth/disconnect', {})) as {
        success?: boolean;
        error?: string;
      };
      if (res?.success) {
        setNotice({
          tone: 'ok',
          text: t('cloudflareSection.disconnectedNotice', 'Cloudflare connection removed.'),
        });
      } else {
        setNotice({
          tone: 'danger',
          text: res?.error || t('cloudflareSection.disconnectFailed', 'Could not disconnect Cloudflare account.'),
        });
      }
      await loadConnection();
    } catch (err: any) {
      setNotice({
        tone: 'danger',
        text: err?.message || t('cloudflareSection.disconnectFailed', 'Could not disconnect Cloudflare account.'),
      });
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <SettingsLoadingState />;
  if (error) return <SettingsErrorState message={error} onRetry={loadConnection} />;

  const isConnected = conn?.status === 'connected' || conn?.status === 'active';
  const accountLabel =
    conn?.accountName ||
    conn?.accountId ||
    t('cloudflareSection.noAccount', 'No account connected');

  return (
    <div data-testid="settings-cloudflare-section">
      <SettingsHeader
        title={t('cloudflareSection.title', 'Cloudflare connection')}
        description={t(
          'cloudflareSection.description',
          'Manage the Cloudflare account linked to this WebbiOS instance for updates and deployments.'
        )}
      />

      {notice && (
        <div
          role={notice.tone === 'danger' ? 'alert' : 'status'}
          className={`mb-3 rounded-[10px] border px-3.5 py-2.5 text-[13.5px] ${
            notice.tone === 'ok'
              ? 'bg-[var(--ws-ok-bg)] border-[var(--ws-ok-border)] text-[var(--ws-ok)]'
              : notice.tone === 'danger'
                ? 'bg-[var(--ws-danger-bg)] border-[var(--ws-danger-border)] text-[var(--ws-danger)]'
                : 'bg-[var(--ws-fill)] border-[var(--ws-line)] text-[var(--ws-ink)]'
          }`}
        >
          {notice.text}
        </div>
      )}

      <SettingsRow
        rowId="cloudflareStatus"
        highlighted={highlightedRow === 'cloudflareStatus'}
        title={t('cloudflareSection.statusTitle', 'Connection status')}
        description={
          conn?.lastVerifiedAt
            ? t('cloudflareSection.lastVerified', {
                time: new Date(conn.lastVerifiedAt).toLocaleString(),
                defaultValue: `Last verified: ${new Date(conn.lastVerifiedAt).toLocaleString()}`,
              })
            : t('cloudflareSection.statusHint', 'Connect your Cloudflare account to authorize system updates.')
        }
        control={
          <Badge variant={isConnected ? 'success' : 'default'}>
            <Cloud className="mr-1.5 inline" {...uiIconProps('small')} />
            {isConnected
              ? t('cloudflareSection.connected', 'Connected')
              : t('cloudflareSection.notConnected', 'Not connected')}
          </Badge>
        }
      />

      <SettingsRow
        rowId="cloudflareAccount"
        highlighted={highlightedRow === 'cloudflareAccount'}
        title={t('cloudflareSection.accountTitle', 'Connected account')}
        description={t('cloudflareSection.accountHint', 'Cloudflare account bound to this instance.')}
        control={
          <span className="text-[14px] text-[var(--ws-ink)] truncate max-w-[260px]" data-testid="cloudflare-account-name">
            {accountLabel}
          </span>
        }
      />

      {canEdit && (
        <SettingsRow
          rowId="cloudflareActions"
          highlighted={highlightedRow === 'cloudflareActions'}
          title={t('cloudflareSection.actionsTitle', 'Authorization')}
          description={t(
            'cloudflareSection.actionsHint',
            'Reconnect to refresh permissions, or disconnect to revoke access.'
          )}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="primary"
                onClick={handleConnect}
                disabled={busy || conn?.oauthClientConfigured === false}
                data-testid="cloudflare-reconnect-btn"
              >
                {isConnected ? <RefreshCw {...uiIconProps('small')} /> : <Link2 {...uiIconProps('small')} />}
                <span>
                  {isConnected
                    ? t('cloudflareSection.reconnect', 'Reconnect')
                    : t('cloudflareSection.connect', 'Connect')}
                </span>
              </Button>
              {isConnected && (
                <Button
                  variant="secondary"
                  onClick={() => setConfirmDisconnect(true)}
                  disabled={busy}
                  data-testid="cloudflare-disconnect-btn"
                >
                  <Unlink {...uiIconProps('small')} />
                  <span>{t('cloudflareSection.disconnect', 'Disconnect')}</span>
                </Button>
              )}
            </div>
          }
        />
      )}

      <ConfirmDialog
        isOpen={confirmDisconnect}
        onClose={() => setConfirmDisconnect(false)}
        onConfirm={handleDisconnect}
        title={t('cloudflareSection.disconnectConfirmTitle', 'Disconnect Cloudflare?')}
        description={t(
          'cloudflareSection.disconnectConfirmDesc',
          'System updates and app installations will pause until you connect Cloudflare again.'
        )}
        confirmText={t('cloudflareSection.disconnect', 'Disconnect')}
        cancelText={t('common.cancel', 'Cancel')}
        variant="danger"
      />
    </div>
  );
}

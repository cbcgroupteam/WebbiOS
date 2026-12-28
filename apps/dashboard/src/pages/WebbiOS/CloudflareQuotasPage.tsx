import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { webbios } from '../../api';

const CF_OAUTH_TX_STORAGE_KEY = 'wb_cf_oauth_tx';

/**
 * Preserves `/webbios/cloudflare-quotas` as the registered Cloudflare OAuth callback URL.
 * Exchanges `?code=...&state=...` (or records cancel/error), scrubs query parameters,
 * and forwards directly into Settings -> Cloudflare connection (`/settings/cloudflare`).
 */
export function CloudflareQuotasPage() {
  const navigate = useNavigate();
  const { t } = useTranslation();

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(window.location.search);
    const oauthCode = (params.get('code') || '').trim();
    const oauthState = (params.get('state') || '').trim();
    const oauthError = (params.get('error') || '').trim();

    const finish = (cfNotice?: { tone: 'ok' | 'danger' | 'neutral'; text: string }) => {
      if (!active) return;
      navigate('/settings/cloudflare', {
        replace: true,
        state: cfNotice ? { cfNotice } : undefined,
      });
    };

    if (oauthCode && oauthState) {
      window.history.replaceState(null, '', window.location.pathname);
      let storedCsrfNonce = '';
      try {
        const rawTx = sessionStorage.getItem(CF_OAUTH_TX_STORAGE_KEY);
        sessionStorage.removeItem(CF_OAUTH_TX_STORAGE_KEY);
        if (rawTx) {
          const parsedTx = JSON.parse(rawTx) as { state?: string; csrfNonce?: string };
          if (parsedTx?.state === oauthState && typeof parsedTx?.csrfNonce === 'string') {
            storedCsrfNonce = parsedTx.csrfNonce;
          }
        }
      } catch {
        // fail closed
      }
      if (!storedCsrfNonce) {
        finish({
          tone: 'danger',
          text: t(
            'webbios.cloudflare.callbackFailed',
            'Cloudflare authorization could not be completed. Please start connecting again from this browser tab.'
          ),
        });
        return;
      }
      void webbios.client
        .post('/cloudflare/oauth/callback', { code: oauthCode, state: oauthState, csrfNonce: storedCsrfNonce })
        .then((res: any) => {
          if (res?.success) {
            finish({
              tone: 'ok',
              text: t('cloudflareSection.connectedNotice', 'Cloudflare account connected.'),
            });
          } else {
            finish({
              tone: 'danger',
              text: res?.error || t('webbios.cloudflare.callbackFailed', 'Cloudflare authorization could not be completed.'),
            });
          }
        })
        .catch((err: unknown) => {
          finish({
            tone: 'danger',
            text:
              err instanceof Error
                ? err.message
                : t('webbios.cloudflare.callbackFailed', 'Cloudflare authorization could not be completed.'),
          });
        });
      return () => {
        active = false;
      };
    }

    if (oauthError) {
      window.history.replaceState(null, '', window.location.pathname);
      finish({
        tone: 'neutral',
        text: t('webbios.cloudflare.oauthCancelled', 'Cloudflare authorization was cancelled.'),
      });
      return () => {
        active = false;
      };
    }

    finish();
    return () => {
      active = false;
    };
  }, [navigate, t]);

  return (
    <div className="flex items-center justify-center min-h-[240px] text-[14px] text-[var(--ws-muted)]">
      {t('cloudflareSection.redirecting', 'Completing Cloudflare connection…')}
    </div>
  );
}

import { UI_ICON_STROKE } from '@webbios/ui';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Download, Loader2, Pencil } from 'lucide-react';
import {
  aiWorkspaceService,
  type AiChatImageAttachment,
} from '../../services/aiWorkspaceService';
import { formatUsdAmount } from '../../components/settings/aiSettingsUtils';
import { translateAiError } from '../../utils/aiErrorMessages';

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export interface ChatImageCardProps {
  conversationId: string;
  attachment: AiChatImageAttachment;
  canManageAiSettings?: boolean;
  onEditAndRemake: (prompt: string, aspectRatio: string) => void;
  onGoToAiSettings: () => void;
  onGoToAiUsage: () => void;
}

export function ChatImageCard({
  conversationId,
  attachment,
  canManageAiSettings = false,
  onEditAndRemake,
  onGoToAiSettings,
  onGoToAiUsage,
}: ChatImageCardProps) {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const locale = isVi ? 'vi-VN' : 'en-US';

  const isExpiredInitially =
    attachment.status === 'expired' ||
    attachment.expired === true ||
    (Boolean(attachment.expiresAt) && Date.parse(attachment.expiresAt) <= Date.now());

  const [status, setStatus] = useState<AiChatImageAttachment['status']>(
    isExpiredInitially ? 'expired' : attachment.status
  );
  const [costUsd, setCostUsd] = useState(attachment.estimatedCostUsd);
  const [billingOutcome, setBillingOutcome] = useState<AiChatImageAttachment['billingOutcome']>(
    attachment.billingOutcome
  );
  const [errorCode, setErrorCode] = useState<string | null>(attachment.errorCode);
  const [errorMessage, setErrorMessage] = useState<string | null>(attachment.errorMessage);
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [mimeType, setMimeType] = useState<string>(attachment.mimeType || 'image/png');
  const [loadingImage, setLoadingImage] = useState(false);

  useEffect(() => {
    const expiredNow =
      attachment.status === 'expired' ||
      attachment.expired === true ||
      (Boolean(attachment.expiresAt) && Date.parse(attachment.expiresAt) <= Date.now());
    setStatus(expiredNow ? 'expired' : attachment.status);
    setCostUsd(attachment.estimatedCostUsd);
    setBillingOutcome(attachment.billingOutcome);
    setErrorCode(attachment.errorCode);
    setErrorMessage(attachment.errorMessage);
  }, [
    attachment.jobId,
    attachment.status,
    attachment.expired,
    attachment.expiresAt,
    attachment.estimatedCostUsd,
    attachment.billingOutcome,
    attachment.errorCode,
    attachment.errorMessage,
  ]);

  // Poll job while queued/running
  useEffect(() => {
    if (status !== 'queued' && status !== 'running') return;
    let cancelled = false;
    let attempts = 0;

    const poll = async () => {
      while (!cancelled && attempts < 45) {
        attempts += 1;
        try {
          const job = await aiWorkspaceService.getChatImageJob(conversationId, attachment.jobId);
          if (cancelled) return;
          setStatus(job.status);
          setCostUsd(job.estimatedCostUsd);
          if (job.billingOutcome) setBillingOutcome(job.billingOutcome);
          setErrorCode(job.errorCode);
          setErrorMessage(job.errorMessage);
          if (job.status !== 'queued' && job.status !== 'running') {
            return;
          }
        } catch (err) {
          if (cancelled) return;
          const errStatus = (err as { status?: number })?.status;
          const code = (err as { errorCode?: string })?.errorCode ?? 'PROVIDER_OUTAGE';
          if (errStatus === 404 || code === 'IMAGE_JOB_NOT_FOUND') {
            setStatus('expired');
          } else {
            setStatus('failed');
            setErrorCode(code);
            setErrorMessage(err instanceof Error ? err.message : null);
          }
          return;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
      if (!cancelled) {
        setStatus('failed');
        setErrorCode('TIMEOUT');
        setBillingOutcome('unknown_spent');
      }
    };

    void poll();
    return () => {
      cancelled = true;
    };
  }, [conversationId, attachment.jobId, status]);

  // Load image chunks once completed — strictly using a CSP-safe `data:` URL (never `blob:`)
  useEffect(() => {
    if (status !== 'completed') return;
    let cancelled = false;

    const loadChunks = async () => {
      setLoadingImage(true);
      try {
        const rawChunks: string[] = [];
        let chunkIdx = 0;
        let detectedMime = attachment.mimeType || 'image/png';
        while (!cancelled) {
          const chunk = await aiWorkspaceService.getChatImageChunk(
            conversationId,
            attachment.jobId,
            0,
            chunkIdx
          );
          detectedMime = chunk.mimeType || detectedMime;
          rawChunks.push(chunk.dataB64);
          if (!chunk.hasMoreChunks || chunk.nextChunkIndex === null) break;
          chunkIdx = chunk.nextChunkIndex;
        }
        if (cancelled) return;

        let fullB64: string;
        if (rawChunks.length === 1) {
          fullB64 = rawChunks[0]!;
        } else {
          const parts = rawChunks.map(base64ToUint8Array);
          const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const p of parts) {
            merged.set(p, offset);
            offset += p.byteLength;
          }
          fullB64 = uint8ArrayToBase64(merged);
        }

        const safeMime =
          detectedMime === 'image/jpeg' || detectedMime === 'image/webp' || detectedMime === 'image/png'
            ? detectedMime
            : 'image/png';
        setMimeType(safeMime);
        setDataUrl(`data:${safeMime};base64,${fullB64}`);
      } catch (err) {
        if (!cancelled) {
          const errStatus = (err as { status?: number })?.status;
          const code = (err as { errorCode?: string })?.errorCode ?? 'IMAGE_LOAD_FAILED';
          if (errStatus === 404 || code === 'IMAGE_JOB_NOT_FOUND' || code === 'IMAGE_CHUNK_NOT_FOUND') {
            setStatus('expired');
          } else {
            setErrorCode(code);
            setErrorMessage(err instanceof Error ? err.message : null);
          }
        }
      } finally {
        if (!cancelled) setLoadingImage(false);
      }
    };

    void loadChunks();
    return () => {
      cancelled = true;
    };
  }, [conversationId, attachment.jobId, status, attachment.mimeType]);

  const handleDownload = () => {
    if (!dataUrl) return;
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `webbios-image-${attachment.jobId.slice(-8)}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // A8: Truthful ledger-backed cost label
  const getCostLabel = (): string | null => {
    if (billingOutcome === 'released') return null;
    if (billingOutcome === 'unknown_spent') {
      return t('workspace.chatImage.mayHaveBeenCharged', 'May have been charged');
    }
    if (billingOutcome === 'free' || (status === 'completed' && costUsd <= 0)) {
      return t('workspace.composer.tierFree', 'Free');
    }
    if (billingOutcome === 'settled' || status === 'completed') {
      return costUsd <= 0
        ? t('workspace.composer.tierFree', 'Free')
        : formatUsdAmount(costUsd, locale);
    }
    if (status === 'failed' || status === 'cancelled') {
      return null;
    }
    return null;
  };

  const costLabel = getCostLabel();
  const isExpired = status === 'expired';

  return (
    <div
      data-testid="chat-image-card"
      className="my-2 rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] overflow-hidden max-w-[460px]"
    >
      {status === 'queued' || status === 'running' || loadingImage ? (
        <div className="p-6 flex flex-col items-center justify-center gap-2 text-[13px] text-[var(--ws-muted)]">
          <Loader2 className="w-5 h-5 animate-spin text-[var(--ws-brand)]" />
          <span>{t('workspace.chatImage.creating', 'Creating image…')}</span>
        </div>
      ) : isExpired ? (
        <div className="p-4 text-[13px] text-[var(--ws-muted)]" data-testid="chat-image-expired">
          {t(
            'workspace.chatImage.expiredNotice',
            'This picture has expired after 30 days and is no longer stored.'
          )}
        </div>
      ) : status === 'failed' || status === 'cancelled' ? (
        <div className="p-4 space-y-2 text-[13px] text-red-700 dark:text-red-300">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" strokeWidth={UI_ICON_STROKE} />
            <span>{translateAiError(t, errorCode, errorMessage ?? undefined)}</span>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[12.5px]">
            {(errorCode === 'WRONG_KEY' || errorCode === 'NO_CREDIT' || errorCode === 'NO_PERMISSION') &&
              canManageAiSettings && (
                <button type="button" onClick={onGoToAiSettings} className="underline font-medium">
                  {t('workspace.chat.goToAiSettings', 'Open Settings > AI')}
                </button>
              )}
            {(errorCode === 'SPEND_LIMIT_EXCEEDED' || errorCode === 'FREE_QUOTA_EXHAUSTED') && (
              <button type="button" onClick={onGoToAiUsage} className="underline font-medium">
                {t('workspace.usage.viewUsage', 'View usage')}
              </button>
            )}
          </div>
        </div>
      ) : dataUrl ? (
        <div className="bg-[var(--ws-bg)] flex items-center justify-center">
          <img
            src={dataUrl}
            alt={attachment.prompt.slice(0, 120)}
            className="w-full h-auto max-h-[420px] object-contain block"
          />
        </div>
      ) : (
        <div className="p-4 text-[12.5px] text-[var(--ws-muted)]">
          {t('workspace.chatImage.expiredOrUnavailable', 'Image is no longer available.')}
        </div>
      )}

      <div className="px-3.5 py-2.5 border-t border-[var(--ws-line)] space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--ws-muted)]">
          <span data-testid="chat-image-cost-meta">
            {attachment.aspectRatio}
            {costLabel ? ` · ${costLabel}` : ''}
          </span>
          <span>
            {isExpired
              ? t('workspace.chatImage.expiredShort', 'Expired')
              : t('workspace.chatImage.kept30Days', 'Kept for 30 days')}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {dataUrl && !isExpired && (
            <button
              type="button"
              onClick={handleDownload}
              data-testid="chat-image-download-btn"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[8px] border border-[var(--ws-line)] text-[12.5px] font-medium text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
            >
              <Download className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
              <span>{t('workspace.chatImage.download', 'Download')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => onEditAndRemake(attachment.prompt, attachment.aspectRatio)}
            data-testid="chat-image-remake-btn"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[8px] border border-[var(--ws-line)] text-[12.5px] font-medium text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
          >
            <Pencil className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
            <span>{t('workspace.chatImage.editAndRemake', 'Edit and make again')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

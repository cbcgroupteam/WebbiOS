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

  const [status, setStatus] = useState(attachment.status);
  const [costUsd, setCostUsd] = useState(attachment.estimatedCostUsd);
  const [errorCode, setErrorCode] = useState<string | null>(attachment.errorCode);
  const [errorMessage, setErrorMessage] = useState<string | null>(attachment.errorMessage);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [mimeType, setMimeType] = useState<string>(attachment.mimeType || 'image/png');
  const [loadingImage, setLoadingImage] = useState(false);

  useEffect(() => {
    setStatus(attachment.status);
    setCostUsd(attachment.estimatedCostUsd);
    setErrorCode(attachment.errorCode);
    setErrorMessage(attachment.errorMessage);
  }, [attachment.jobId, attachment.status, attachment.estimatedCostUsd, attachment.errorCode, attachment.errorMessage]);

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
          setErrorCode(job.errorCode);
          setErrorMessage(job.errorMessage);
          if (job.status !== 'queued' && job.status !== 'running') {
            return;
          }
        } catch (err) {
          if (cancelled) return;
          setStatus('failed');
          setErrorCode((err as { errorCode?: string })?.errorCode ?? 'PROVIDER_OUTAGE');
          setErrorMessage(err instanceof Error ? err.message : null);
          return;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
      if (!cancelled) {
        setStatus('failed');
        setErrorCode('TIMEOUT');
      }
    };

    void poll();
    return () => {
      cancelled = true;
    };
  }, [conversationId, attachment.jobId, status]);

  // Load image chunks once completed
  useEffect(() => {
    if (status !== 'completed') return;
    let cancelled = false;
    let objectUrl: string | null = null;

    const loadChunks = async () => {
      setLoadingImage(true);
      try {
        const parts: Uint8Array[] = [];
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
          parts.push(base64ToUint8Array(chunk.dataB64));
          if (!chunk.hasMoreChunks || chunk.nextChunkIndex === null) break;
          chunkIdx = chunk.nextChunkIndex;
        }
        if (cancelled) return;
        const blob = new Blob(parts as BlobPart[], { type: detectedMime });
        objectUrl = URL.createObjectURL(blob);
        setMimeType(detectedMime);
        setBlobUrl(objectUrl);
      } catch (err) {
        if (!cancelled) {
          setErrorCode((err as { errorCode?: string })?.errorCode ?? 'IMAGE_LOAD_FAILED');
          setErrorMessage(err instanceof Error ? err.message : null);
        }
      } finally {
        if (!cancelled) setLoadingImage(false);
      }
    };

    void loadChunks();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [conversationId, attachment.jobId, status, attachment.mimeType]);

  const handleDownload = () => {
    if (!blobUrl) return;
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `webbios-image-${attachment.jobId.slice(-8)}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const costLabel =
    costUsd <= 0
      ? t('workspace.composer.tierFree', 'Free')
      : formatUsdAmount(costUsd, locale);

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
      ) : status === 'failed' || status === 'cancelled' ? (
        <div className="p-4 space-y-2 text-[13px] text-red-700 dark:text-red-300">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" strokeWidth={UI_ICON_STROKE} />
            <span>{translateAiError(t, errorCode, errorMessage ?? undefined)}</span>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[12.5px]">
            <button
              type="button"
              onClick={() => onEditAndRemake(attachment.prompt, attachment.aspectRatio)}
              className="inline-flex items-center gap-1 underline font-medium text-[var(--ws-ink)]"
            >
              <Pencil className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
              <span>{t('workspace.chatImage.editAndRemake', 'Edit and make again')}</span>
            </button>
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
      ) : blobUrl ? (
        <div className="bg-[var(--ws-bg)] flex items-center justify-center">
          <img
            src={blobUrl}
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
          <span>
            {attachment.aspectRatio} · {costLabel}
          </span>
          <span>
            {t('workspace.chatImage.kept30Days', 'Kept for 30 days')}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {blobUrl && (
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

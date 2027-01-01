import { useEffect, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { Button, Input, Modal, Select, UI_ICON_STROKE } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import { aiWorkspaceService } from '../../services/aiWorkspaceService';
import { translateAiError } from '../../utils/aiErrorMessages';
import { extractAiErrorCode, formatUsdAmount, pollAsyncJobUntilDone } from './aiSettingsUtils';

interface TryImageDialogProps {
  isOpen: boolean;
  onClose: () => void;
  supportedAspectRatios: string[];
  activeImageModelLabel: string;
  isVi: boolean;
}

export function TryImageDialog({
  isOpen,
  onClose,
  supportedAspectRatios,
  activeImageModelLabel,
  isVi,
}: TryImageDialogProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language || 'vi';
  const ratios = supportedAspectRatios.length > 0 ? supportedAspectRatios : ['1:1'];

  const [prompt, setPrompt] = useState('');
  const [aspectRatio, setAspectRatio] = useState(ratios[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ dataUrl: string; costUsd: number } | null>(null);

  useEffect(() => {
    if (isOpen) {
      setError(null);
      setResult(null);
      setAspectRatio((prev) => (ratios.includes(prev) ? prev : ratios[0]));
    }
  }, [isOpen, ratios.join(',')]);

  const handleGenerate = async () => {
    const clean = prompt.trim();
    if (!clean || busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const started = await aiWorkspaceService.startImageTrial({
        prompt: clean,
        aspectRatio,
        purpose: 'general_image',
      });
      const done = await pollAsyncJobUntilDone(() => aiWorkspaceService.getImageTrial(started.jobId));
      if (done.status !== 'completed') {
        setError(translateAiError(t, done.errorCode, done.errorMessage ?? undefined));
        return;
      }
      const dataUrl = await aiWorkspaceService.fetchTrialImageDataUrl(done.jobId, 0);
      setResult({ dataUrl, costUsd: done.estimatedCostUsd ?? 0 });
    } catch (err) {
      setError(translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isVi ? 'Thử tạo ảnh' : 'Try image generation'}
      description={activeImageModelLabel}
      maxWidth="md"
    >
      <div className="space-y-3">
        <div className="space-y-1">
          <label className="block text-[13px] font-medium text-[var(--ws-ink)]">
            {isVi ? 'Mô tả ảnh' : 'Image description'}
          </label>
          <Input
            type="text"
            value={prompt}
            disabled={busy}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={isVi ? 'Ví dụ: cốc cà phê sữa đá trên bàn gỗ' : 'e.g. iced coffee on a wooden table'}
          />
        </div>

        <div className="flex items-end gap-2">
          <div className="w-[140px]">
            <label className="block text-[13px] font-medium text-[var(--ws-ink)] mb-1">
              {isVi ? 'Khung hình' : 'Frame'}
            </label>
            <Select
              value={aspectRatio}
              disabled={busy}
              onChange={(e) => setAspectRatio(e.target.value)}
              options={ratios.map((r) => ({ value: r, label: r }))}
            />
          </div>
          <Button variant="primary" disabled={busy || !prompt.trim()} onClick={handleGenerate}>
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />}
            <span>{isVi ? 'Tạo ảnh thử' : 'Generate test image'}</span>
          </Button>
        </div>

        {error && (
          <div className="rounded-[10px] bg-[var(--ws-danger-bg)] px-3 py-2 text-[13px] text-[var(--ws-danger)]" role="alert">
            {error}
          </div>
        )}

        {result && (
          <div className="space-y-2 pt-1">
            <img
              src={result.dataUrl}
              alt={prompt}
              className="w-full max-h-[320px] object-contain rounded-[10px] border border-[var(--ws-line-soft)] bg-[var(--ws-fill)]"
            />
            <div className="flex items-center justify-between gap-2 text-[13px] text-[var(--ws-muted)]">
              <span>
                {isVi ? 'Chi phí ước tính: ' : 'Estimated cost: '}
                <strong className="text-[var(--ws-ink)]">{formatUsdAmount(result.costUsd, locale)}</strong>
              </span>
              <a
                href={result.dataUrl}
                download="ai-test-image.png"
                className="inline-flex items-center gap-1.5 text-[var(--ws-brand)] hover:underline"
              >
                <Download className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                <span>{isVi ? 'Tải xuống' : 'Download'}</span>
              </a>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

import { useEffect, useState } from 'react';
import { Button, Checkbox, Input, Modal } from '@webbios/ui';
import { aiWorkspaceService, type AiSpendLimitView } from '../../services/aiWorkspaceService';

interface SpendLimitDialogProps {
  isOpen: boolean;
  onClose: () => void;
  currentLimit?: AiSpendLimitView;
  onSaved: () => Promise<void> | void;
  isVi: boolean;
}

export function SpendLimitDialog({
  isOpen,
  onClose,
  currentLimit,
  onSaved,
  isVi,
}: SpendLimitDialogProps) {
  const [daily, setDaily] = useState('');
  const [monthly, setMonthly] = useState('');
  const [noLimit, setNoLimit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setDaily(currentLimit?.dailyLimitUsd !== null && currentLimit?.dailyLimitUsd !== undefined ? String(currentLimit.dailyLimitUsd) : '');
      setMonthly(currentLimit?.monthlyLimitUsd !== null && currentLimit?.monthlyLimitUsd !== undefined ? String(currentLimit.monthlyLimitUsd) : '');
      // 4.6: "Không giới hạn" is NEVER preselected
      setNoLimit(false);
      setError(null);
    }
  }, [isOpen, currentLimit]);

  const handleSave = async () => {
    setError(null);
    let dailyVal: number | null = null;
    let monthlyVal: number | null = null;

    if (!noLimit) {
      const hasDaily = daily.trim().length > 0;
      const hasMonthly = monthly.trim().length > 0;
      if (!hasDaily && !hasMonthly) {
        setError(
          isVi
            ? 'Nhập ít nhất một hạn mức hoặc đánh dấu Không giới hạn.'
            : 'Enter at least one limit or check No limit.'
        );
        return;
      }
      if (hasDaily) {
        const n = Number(daily.replace(',', '.'));
        if (!Number.isFinite(n) || n < 0 || n > 100_000) {
          setError(isVi ? 'Hạn mức mỗi ngày không hợp lệ.' : 'Invalid daily limit.');
          return;
        }
        dailyVal = n;
      }
      if (hasMonthly) {
        const n = Number(monthly.replace(',', '.'));
        if (!Number.isFinite(n) || n < 0 || n > 100_000) {
          setError(isVi ? 'Hạn mức mỗi tháng không hợp lệ.' : 'Invalid monthly limit.');
          return;
        }
        monthlyVal = n;
      }
    }

    setSaving(true);
    try {
      await aiWorkspaceService.updateLimit({
        scopeType: 'instance',
        scopeId: '*',
        dailyLimitUsd: dailyVal,
        monthlyLimitUsd: monthlyVal,
      });
      await onSaved();
      onClose();
    } catch {
      setError(isVi ? 'Không thể lưu hạn mức. Thử lại.' : 'Could not save limit. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isVi ? 'Hạn mức chi tiêu' : 'Spending limit'}
      maxWidth="sm"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="secondary" disabled={saving} onClick={onClose}>
            {isVi ? 'Hủy' : 'Cancel'}
          </Button>
          <Button variant="primary" disabled={saving} onClick={handleSave}>
            {saving ? (isVi ? 'Đang lưu…' : 'Saving…') : isVi ? 'Lưu' : 'Save'}
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="block text-[13px] text-[var(--ws-ink)]">
              {isVi ? 'Mỗi ngày (USD)' : 'Daily (USD)'}
            </label>
            <Input
              type="text"
              inputMode="decimal"
              value={daily}
              disabled={saving || noLimit}
              onChange={(e) => setDaily(e.target.value)}
              placeholder="2"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[13px] text-[var(--ws-ink)]">
              {isVi ? 'Mỗi tháng (USD)' : 'Monthly (USD)'}
            </label>
            <Input
              type="text"
              inputMode="decimal"
              value={monthly}
              disabled={saving || noLimit}
              onChange={(e) => setMonthly(e.target.value)}
              placeholder="10"
            />
          </div>
        </div>

        <label className="flex items-center gap-2 text-[13.5px] text-[var(--ws-ink)] cursor-pointer">
          <Checkbox checked={noLimit} disabled={saving} onChange={(e) => setNoLimit(e.target.checked)} />
          <span>{isVi ? 'Không giới hạn' : 'No limit'}</span>
        </label>

        <p className="text-[12.5px] text-[var(--ws-muted)]">
          {isVi
            ? 'Chạm hạn mức thì AI trả phí dừng lại.'
            : 'When the limit is reached, paid AI stops.'}
        </p>

        {error && (
          <p className="text-[12.5px] text-[var(--ws-danger)]" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

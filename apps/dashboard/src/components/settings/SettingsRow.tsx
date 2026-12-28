import type { ReactNode } from 'react';
import { AlertTriangle, Inbox, Lock, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, UI_ICON_STROKE } from '@webbios/ui';

export function SettingsHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3 flex-wrap mb-2">
      <div className="min-w-0 flex-1">
        <h2 className="text-[16px] font-semibold tracking-normal text-[var(--ws-ink)]">{title}</h2>
        {description && (
          <p className="text-[14px] text-[var(--ws-muted)] mt-0.5">{description}</p>
        )}
      </div>
      {action && <div className="flex-none">{action}</div>}
    </div>
  );
}

export function SettingsRow({
  title,
  description,
  control,
  wide = false,
  highlighted = false,
  rowId,
}: {
  title: string;
  description?: string;
  control: ReactNode;
  wide?: boolean;
  highlighted?: boolean;
  rowId?: string;
}) {
  return (
    <div
      id={rowId}
      className={`flex items-center justify-between gap-x-7 gap-y-2 min-h-[53px] py-[11px] border-b border-[var(--ws-line-soft)] last:border-b-0 ${
        wide ? 'max-[760px]:flex-col max-[760px]:items-stretch' : ''
      } ${highlighted ? 'bg-[var(--ws-tint)] shadow-[0_0_0_8px_var(--ws-tint)] rounded-[4px]' : ''}`}
    >
      <div className="min-w-0 flex-1">
        <h3 className="text-[14px] font-normal text-[var(--ws-ink)]">{title}</h3>
        {description && (
          <p className="text-[13px] text-[var(--ws-muted)] mt-0.5 max-w-[58ch] leading-snug">{description}</p>
        )}
      </div>
      <div
        className={`flex-none flex items-center justify-end gap-2 ${
          wide ? 'w-[240px] max-[760px]:w-full max-[760px]:justify-start' : 'max-w-[60%]'
        }`}
      >
        {control}
      </div>
    </div>
  );
}

export function SettingsUnsavedBar({
  dirty,
  saving,
  onDiscard,
  onSave,
}: {
  dirty: boolean;
  saving: boolean;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  if (!dirty) return null;
  return (
    <div className="sticky -bottom-9 mt-[18px] -mx-6 max-[760px]:-mx-4 px-6 max-[760px]:px-4 py-[10px] bg-[var(--ws-bg)] border-t border-[var(--ws-line)] flex items-center gap-2 z-10">
      <span className="flex-1 text-[14px] text-[var(--ws-muted)]">
        {t('settingsModal.unsavedChanges', 'You have unsaved changes')}
      </span>
      <Button variant="secondary" onClick={onDiscard} disabled={saving}>
        {t('settingsModal.discard', 'Discard')}
      </Button>
      <Button variant="primary" onClick={onSave} disabled={saving}>
        {saving ? t('common.saving', 'Saving…') : t('common.save', 'Save')}
      </Button>
    </div>
  );
}

export function SettingsLoadingState() {
  return (
    <div className="space-y-4 py-2" aria-busy="true">
      <div className="h-4 w-40 rounded-[6px] bg-[var(--ws-fill)] animate-pulse" />
      <div className="h-3 w-72 rounded-[6px] bg-[var(--ws-fill)] animate-pulse" />
      <div className="pt-3 space-y-3">
        {[1, 2, 3].map((i) => (
          <div key={i} className="flex items-center justify-between gap-6 py-3 border-b border-[var(--ws-line-soft)]">
            <div className="space-y-2 flex-1">
              <div className="h-3.5 w-36 rounded-[6px] bg-[var(--ws-fill)] animate-pulse" />
              <div className="h-3 w-56 rounded-[6px] bg-[var(--ws-fill)] animate-pulse" />
            </div>
            <div className="h-8 w-40 rounded-[8px] bg-[var(--ws-fill)] animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function SettingsErrorState({
  title,
  message,
  onRetry,
}: {
  title?: string;
  message: string;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="rounded-[12px] bg-[var(--ws-danger-bg)] p-4 my-2 space-y-2" role="alert">
      <div className="flex items-center gap-2 text-[var(--ws-danger)] font-medium text-[14px]">
        <AlertTriangle className="w-[18px] h-[18px] flex-none" strokeWidth={UI_ICON_STROKE} />
        <span>{title || t('settingsModal.states.errorTitle', 'Could not load settings')}</span>
      </div>
      <p className="text-[13.5px] text-[var(--ws-ink)]">{message}</p>
      {onRetry && (
        <div className="pt-1">
          <Button variant="secondary" onClick={onRetry}>
            <RefreshCw className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
            <span>{t('common.retry', 'Retry')}</span>
          </Button>
        </div>
      )}
    </div>
  );
}

export function SettingsNoPermissionState({
  title,
  message,
}: {
  title?: string;
  message?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="text-center py-12 px-4 text-[var(--ws-muted)]">
      <Lock className="w-[26px] h-[26px] mx-auto mb-2" strokeWidth={UI_ICON_STROKE} />
      <h3 className="text-[15px] font-medium text-[var(--ws-ink)] mb-1">
        {title || t('settingsModal.states.noPermissionTitle', 'No permission')}
      </h3>
      <p className="text-[14px] max-w-[44ch] mx-auto">
        {message ||
          t(
            'settingsModal.states.noPermissionDesc',
            'You do not have permission to view or change this section.'
          )}
      </p>
    </div>
  );
}

export function SettingsEmptyState({
  title,
  message,
  action,
}: {
  title: string;
  message: string;
  action?: ReactNode;
}) {
  return (
    <div className="text-center py-12 px-4 text-[var(--ws-muted)]">
      <Inbox className="w-[26px] h-[26px] mx-auto mb-2" strokeWidth={UI_ICON_STROKE} />
      <h3 className="text-[15px] font-medium text-[var(--ws-ink)] mb-1">{title}</h3>
      <p className="text-[14px] max-w-[46ch] mx-auto">{message}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

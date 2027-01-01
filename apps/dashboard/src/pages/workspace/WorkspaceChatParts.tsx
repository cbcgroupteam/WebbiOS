import { UI_ICON_STROKE } from '@webbios/ui';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import { aiWorkspaceService } from '../../services/aiWorkspaceService';
import { aiErrorNeedsSettingsLink, translateAiError } from '../../utils/aiErrorMessages';
import { matchesChatImageIntent } from './chatImageIntent';

export interface WorkspaceAvailabilityNoticeProps {
  onNavigateAppStore: () => void;
  className?: string;
}

export function WorkspaceAvailabilityNotice({
  onNavigateAppStore,
  className,
}: WorkspaceAvailabilityNoticeProps) {
  const { t } = useTranslation();
  const { availability, availabilityError, refreshWorkspace } = useWorkspace();

  if (
    availability === 'loading' ||
    availability === 'ready' ||
    availability === 'ready_unverified_live'
  ) {
    return null;
  }

  const noticeMap: Record<string, { title: string; body: string; showAppStore?: boolean }> = {
    not_installed: {
      title: t('workspace.states.notInstalledTitle', 'AI Services is not installed'),
      body: t(
        'workspace.states.notInstalledBody',
        'Install the independent AI Services app from App Store to enable conversational AI. All system administration and Business Apps remain fully available.'
      ),
      showAppStore: true,
    },
    disabled_or_unavailable: {
      title: t('workspace.states.disabledTitle', 'AI Services is disabled or unavailable'),
      body:
        availabilityError ||
        t(
          'workspace.states.disabledBody',
          'Enable AI Services in App Store to resume conversations. Direct operations remain unaffected.'
        ),
      showAppStore: true,
    },
    owner_only_denied: {
      title: t('workspace.states.ownerOnlyTitle', 'Owner-only Chitchat Pilot'),
      body: t(
        'workspace.states.ownerOnlyBody',
        'Conversational AI is currently restricted to instance Owners during this pilot. You can continue using all authorized Business Apps and administration screens.'
      ),
    },
    binding_unavailable: {
      title: t('workspace.states.bindingMissingTitle', 'Native Cloudflare Workers AI binding unavailable'),
      body: t(
        'workspace.states.bindingMissingBody',
        'AI Services is installed, but its native AI binding (env.AI) is not provisioned. Verify deployment or update AI Services via App Manager.'
      ),
    },
    provider_outage: {
      title: t('workspace.states.outageTitle', 'AI Services temporarily unreachable'),
      body:
        availabilityError ||
        t('workspace.states.outageBody', 'Unable to reach AI Services. Direct operations remain unaffected.'),
    },
  };

  const info = noticeMap[availability];
  if (!info) return null;

  return (
    <div className={className ?? 'w-full px-4 sm:px-6 pt-4'}>
      <div
        role="status"
        className="w-full max-w-[760px] mx-auto rounded-[12px] border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/30 p-3.5 text-sm text-amber-900 dark:text-amber-200 flex items-start justify-between gap-3"
      >
        <div className="flex items-start gap-2.5">
          <AlertTriangle
            className="w-4 h-4 mt-0.5 flex-none text-amber-600 dark:text-amber-400"
            strokeWidth={UI_ICON_STROKE}
          />
          <div>
            <div className="font-medium">{info.title}</div>
            <p className="text-xs opacity-90 mt-0.5">{info.body}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-none">
          {info.showAppStore && (
            <button
              type="button"
              onClick={onNavigateAppStore}
              className="px-2.5 py-1 rounded-[8px] bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium whitespace-nowrap"
            >
              {t('workspace.states.openAppStore', 'Open App Store')}
            </button>
          )}
          <button
            type="button"
            onClick={() => void refreshWorkspace()}
            className="p-1.5 rounded-[8px] hover:bg-amber-200/50 dark:hover:bg-amber-900/50"
            title={t('workspace.refresh', 'Refresh')}
            aria-label={t('workspace.refresh', 'Refresh')}
          >
            <RefreshCw className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
          </button>
        </div>
      </div>
    </div>
  );
}

export interface WorkspaceStreamErrorBannerProps {
  onGoToAiSettings: () => void;
  onGoToAiUsage: () => void;
  className?: string;
}

export function WorkspaceStreamErrorBanner({
  onGoToAiSettings,
  onGoToAiUsage,
  className,
}: WorkspaceStreamErrorBannerProps) {
  const { t } = useTranslation();
  const { lastStreamError } = useWorkspace();

  if (!lastStreamError) return null;

  return (
    <div
      role="alert"
      className={
        className ??
        'w-full max-w-[760px] mx-auto mb-2.5 rounded-[12px] border border-red-300/70 dark:border-red-800/70 bg-red-50/80 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-3'
      }
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className="w-4 h-4 flex-none" strokeWidth={UI_ICON_STROKE} />
        <span>{translateAiError(t, lastStreamError.code, lastStreamError.message)}</span>
      </div>
      <div className="flex items-center gap-3 flex-none">
        {aiErrorNeedsSettingsLink(lastStreamError.code) && (
          <button
            type="button"
            onClick={onGoToAiSettings}
            className="underline whitespace-nowrap font-medium"
          >
            {t('workspace.chat.goToAiSettings', 'Open Settings > AI')}
          </button>
        )}
        {(lastStreamError.code === 'FREE_QUOTA_EXHAUSTED' ||
          lastStreamError.code === 'BUDGET_EXCEEDED') && (
          <button
            type="button"
            onClick={onGoToAiUsage}
            className="underline whitespace-nowrap font-medium"
          >
            {t('workspace.usage.viewUsage', 'View usage')}
          </button>
        )}
      </div>
    </div>
  );
}

export function WorkspacePreviewNoticeDialog({
  title,
  onClose,
}: {
  title: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  if (!title) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-[440px] rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 shadow-xl space-y-3"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="font-medium text-[var(--ws-ink)]">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-[8px] hover:bg-[var(--ws-hover)] text-[var(--ws-muted)]"
            aria-label={t('common.close', 'Close')}
          >
            <X className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />
          </button>
        </div>
        <p className="text-[13.5px] text-[var(--ws-muted)] leading-relaxed">
          {t(
            'workspace.composer.previewDialogBody',
            'This source option is a UI preview and is not enabled yet in the Owner text-chat pilot. No files are uploaded and no external connections are made.'
          )}
        </p>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-[9px] bg-[var(--ws-hover)] text-[13.5px] font-medium text-[var(--ws-ink)]"
          >
            {t('common.close', 'Close')}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Shared chat composer bindings used by both `WorkspacePage` and `TimelinePage` so that
 * sending, streaming, stopping, model selection, availability, and error handling share
 * a single implementation.
 */
export interface ChatImageDialogRequest {
  requestText: string;
  initialPrompt?: string;
  initialAspectRatio?: string;
}

export function useWorkspaceChatComposer(options: {
  onAddAiModel: (focus: 'models' | 'providers') => void;
  onBeforeSend?: () => void;
}) {
  const ws = useWorkspace();
  const [previewModal, setPreviewModal] = useState<string | null>(null);
  const [imageDialogRequest, setImageDialogRequest] = useState<ChatImageDialogRequest | null>(null);

  const isChatDisabled =
    ws.availability !== 'ready' && ws.availability !== 'ready_unverified_live';

  const activeModelUnavailable =
    ws.activeConversation?.effective_model_status === 'requires_paid_plan' ||
    ws.activeConversation?.effective_model_status === 'unavailable';

  const ensureConversationId = async (titleHint?: string): Promise<string | null> => {
    if (ws.activeConversation?.id) return ws.activeConversation.id;
    try {
      const cleanTitle = (titleHint || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      const created = await aiWorkspaceService.createConversation({
        title: cleanTitle || undefined,
        modelId: ws.selectedModel,
        modelSelectionMode: ws.isFollowingSettings ? 'follow_settings' : 'fixed',
      });
      await ws.refreshWorkspace();
      await ws.selectConversation(created.id);
      return created.id;
    } catch {
      return null;
    }
  };

  const openCreateImageDialog = (req?: Partial<ChatImageDialogRequest>) => {
    setImageDialogRequest({
      requestText: req?.requestText ?? ws.draft.trim(),
      initialPrompt: req?.initialPrompt,
      initialAspectRatio: req?.initialAspectRatio,
    });
  };

  const composerProps = {
    draft: ws.draft,
    onDraftChange: ws.setDraft,
    models: ws.models,
    selectedModel: ws.selectedModel,
    settingsDefaultChatModel: ws.settingsDefaultChatModel,
    isFollowingSettings: ws.isFollowingSettings,
    activeModelUnavailable,
    canManageAiSettings: ws.settings !== null,
    onSelectModel: ws.setSelectedModel,
    onFollowSettings: ws.resetModelToSettings,
    onAddAiModel: () => options.onAddAiModel(ws.hasExternalProvider ? 'models' : 'providers'),
    isGenerating: ws.isGenerating,
    disabled: isChatDisabled,
    onCreateImage: () => openCreateImageDialog({ requestText: ws.draft.trim() }),
    onSend: () => {
      const text = ws.draft.trim();
      if (text && matchesChatImageIntent(text)) {
        openCreateImageDialog({ requestText: text });
        return;
      }
      options.onBeforeSend?.();
      void ws.sendMessage();
    },
    onStop: ws.stopGeneration,
    onPreviewNotice: (title: string) => setPreviewModal(title),
  };

  return {
    ...ws,
    isChatDisabled,
    activeModelUnavailable,
    previewModal,
    setPreviewModal,
    imageDialogRequest,
    setImageDialogRequest,
    openCreateImageDialog,
    ensureConversationId,
    composerProps,
  };
}

export type WorkspaceChatComposerHeaderSlot = ReactNode;

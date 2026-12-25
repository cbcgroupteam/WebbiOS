import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Pencil,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import { PublicSettingsContext } from '../../App';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import { SafeMarkdown } from './SafeMarkdown';
import { WorkspaceComposer } from './WorkspaceComposer';
import { AiSettingsPanel } from './AiSettingsPanel';

export function WorkspacePage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { conversationId: routeConversationId } = useParams<{ conversationId?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const publicSettings = useContext(PublicSettingsContext);
  const {
    availability,
    availabilityError,
    models,
    selectedModel,
    setSelectedModel,
    activeConversation,
    messages,
    draft,
    setDraft,
    isGenerating,
    lastStreamError,
    sendMessage,
    stopGeneration,
    regenerateResponse,
    refreshWorkspace,
    selectConversation,
  } = useWorkspace();

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [previewModal, setPreviewModal] = useState<string | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState<string>('');
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const lastRequestedRouteConvRef = useRef<string | null>(null);
  const prevActiveConvIdRef = useRef<string | null>(activeConversation?.id ?? null);

  const panel = searchParams.get('panel');
  const previewSection = searchParams.get('preview');
  const siteLogo = (publicSettings?.['site.logo'] as string | undefined) || '/favicon.svg';

  // Restore conversation from URL `/c/:conversationId` on reload or direct navigation
  useEffect(() => {
    if (!routeConversationId) {
      lastRequestedRouteConvRef.current = null;
      return;
    }
    if (availability !== 'ready' && availability !== 'ready_unverified_live') return;
    if (activeConversation?.id === routeConversationId) {
      lastRequestedRouteConvRef.current = routeConversationId;
      return;
    }
    if (lastRequestedRouteConvRef.current === routeConversationId) return;
    lastRequestedRouteConvRef.current = routeConversationId;
    void selectConversation(routeConversationId);
  }, [availability, routeConversationId, activeConversation?.id, selectConversation]);

  // Keep browser URL synced with active conversation (`/c/:id` when active, `/` when cleared)
  useEffect(() => {
    const activeId = activeConversation?.id ?? null;
    const prevId = prevActiveConvIdRef.current;
    prevActiveConvIdRef.current = activeId;
    if (panel === 'settings' || panel === 'usage') return;
    if (activeId && activeId !== routeConversationId && activeId !== prevId) {
      navigate(`/c/${encodeURIComponent(activeId)}`, { replace: true });
    } else if (!activeId && prevId && routeConversationId) {
      navigate('/', { replace: true });
    }
  }, [activeConversation?.id, routeConversationId, panel, navigate]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isGenerating]);

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = editingText.trim();
    if (!cleaned) return;
    setEditingMsgId(null);
    setEditingText('');
    await sendMessage(cleaned);
  };

  // AI Settings or AI Usage panel view
  if (panel === 'settings' || panel === 'usage') {
    return (
      <div className="flex-1 flex flex-col w-full py-2">
        <div className="w-full max-w-[740px] mx-auto mb-4">
          <button
            type="button"
            onClick={() => setSearchParams({})}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm text-[var(--ws-muted)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>{t('workspace.backToChat', 'Back to Workspace')}</span>
          </button>
        </div>
        <AiSettingsPanel mode={panel} />
      </div>
    );
  }

  // Clearly identified Preview view for future Workspace navigation items
  if (previewSection) {
    const previewTitles: Record<string, string> = {
      workspaces: t('workspace.nav.workspaces', 'Workspaces'),
      'saved-views': t('workspace.nav.savedViews', 'Saved Views'),
      tasks: t('workspace.nav.tasks', 'Tasks'),
      approvals: t('workspace.nav.approvals', 'Approvals'),
    };
    const title = previewTitles[previewSection] ?? previewSection;
    return (
      <div className="w-full max-w-[740px] mx-auto py-6 space-y-4">
        <div className="text-xs uppercase tracking-wider text-[var(--ws-muted)]">
          {t('workspace.preview.badge', 'Preview · Not Yet Enabled')}
        </div>
        <h1 className="text-2xl font-semibold text-[var(--ws-ink)]">{title}</h1>
        <div className="rounded-xl border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-3 shadow-[0_3px_10px_rgba(23,35,52,0.03)]">
          <p className="text-sm text-[var(--ws-muted)] leading-relaxed">
            {t(
              'workspace.preview.description',
              'This capability is part of the approved Unified AI Workspace roadmap and is not yet enabled in the initial Owner Chitchat Pilot. No records are fabricated or modified here.'
            )}
          </p>
          <button
            type="button"
            onClick={() => setSearchParams({})}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[var(--ws-hover)] hover:opacity-90 text-sm font-medium text-[var(--ws-ink)]"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>{t('workspace.backToChat', 'Back to Workspace')}</span>
          </button>
        </div>
      </div>
    );
  }

  const isChatDisabled = availability !== 'ready' && availability !== 'ready_unverified_live';

  const renderAvailabilityNotice = () => {
    if (availability === 'loading' || availability === 'ready' || availability === 'ready_unverified_live') {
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
      <div
        role="status"
        className="w-full max-w-[740px] mx-auto mb-4 rounded-xl border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/30 p-3.5 text-sm text-amber-900 dark:text-amber-200 flex items-start justify-between gap-3"
      >
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-none text-amber-600 dark:text-amber-400" />
          <div>
            <div className="font-medium">{info.title}</div>
            <p className="text-xs opacity-90 mt-0.5">{info.body}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-none">
          {info.showAppStore && (
            <Link
              to="/apps/store"
              className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium whitespace-nowrap"
            >
              {t('workspace.states.openAppStore', 'Open App Store')}
            </Link>
          )}
          <button
            type="button"
            onClick={() => void refreshWorkspace()}
            className="p-1.5 rounded-lg hover:bg-amber-200/50 dark:hover:bg-amber-900/50"
            title={t('workspace.refresh', 'Refresh')}
            aria-label={t('workspace.refresh', 'Refresh')}
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  };

  const hasThread = Boolean(activeConversation) || messages.length > 0;

  return (
    <div className="flex-1 flex flex-col min-h-0 w-full">
      {renderAvailabilityNotice()}

      {/* Active Conversation Thread */}
      {hasThread && (
        <section
          id="thread"
          aria-label={t('workspace.chat.threadLabel', 'Conversation')}
          className="w-full max-w-[740px] mx-auto flex-1 overflow-y-auto space-y-5 pb-4"
        >
          {messages.map((msg, idx) => {
            const isUser = msg.role === 'user';
            const prevUserMsg = !isUser
              ? [...messages.slice(0, idx)].reverse().find((m) => m.role === 'user')
              : null;

            if (isUser) {
              return (
                <div key={msg.id} className="flex flex-col items-end gap-1 group">
                  {editingMsgId === msg.id ? (
                    <form onSubmit={handleEditSubmit} className="w-full max-w-[85%] space-y-2">
                      <textarea
                        value={editingText}
                        onChange={(e) => setEditingText(e.target.value)}
                        rows={3}
                        className="w-full rounded-xl border border-[var(--ws-brand)] bg-[var(--ws-surface)] p-3 text-[15px] text-[var(--ws-ink)] outline-none"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingMsgId(null)}
                          className="px-3 py-1 rounded-lg text-xs text-[var(--ws-muted)] hover:bg-[var(--ws-hover)]"
                        >
                          {t('common.cancel', 'Cancel')}
                        </button>
                        <button
                          type="submit"
                          className="px-3 py-1 rounded-lg text-xs bg-[#126cc4] text-white hover:bg-[#0f5ca8]"
                        >
                          {t('workspace.chat.resubmit', 'Resubmit')}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="bg-[var(--ws-hover)] text-[var(--ws-ink)] px-4 py-3 rounded-[14px] max-w-[85%] whitespace-pre-wrap break-words text-[15px]">
                        {msg.content}
                      </div>
                      {!isGenerating && (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingMsgId(msg.id);
                            setEditingText(msg.content);
                          }}
                          className="opacity-0 group-hover:opacity-100 focus:opacity-100 inline-flex items-center gap-1 text-xs text-[var(--ws-muted)] hover:text-[var(--ws-ink)] px-2 py-0.5 rounded transition-opacity"
                        >
                          <Pencil className="w-3 h-3" />
                          <span>{t('workspace.chat.editResubmit', 'Edit & resubmit')}</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              );
            }

            return (
              <div key={msg.id} className="space-y-2">
                <div className="text-[var(--ws-ink)]">
                  {msg.content ? (
                    <SafeMarkdown content={msg.content} />
                  ) : msg.status === 'streaming' ? (
                    <div className="inline-flex items-center gap-2 text-sm text-[var(--ws-muted)]">
                      <Sparkles className="w-4 h-4 animate-pulse text-[var(--ws-brand)]" />
                      <span>{t('workspace.chat.generating', 'Generating response…')}</span>
                    </div>
                  ) : null}
                </div>

                {/* Truthful interrupted / failed badge — never hides incomplete state */}
                {(msg.status === 'interrupted' || msg.status === 'failed') && (
                  <div className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span>
                      {msg.status === 'interrupted'
                        ? t('workspace.chat.interruptedBadge', 'Response interrupted — partial output preserved')
                        : t('workspace.chat.failedBadge', 'Generation failed')}
                      {msg.error_code ? ` (${msg.error_code})` : ''}
                    </span>
                  </div>
                )}

                {/* Assistant message toolbar: Copy, Regenerate, Truthful usage metadata */}
                {msg.status !== 'streaming' && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ws-muted)]">
                    {msg.content && (
                      <button
                        type="button"
                        onClick={() => void handleCopy(msg.id, msg.content)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md hover:bg-[var(--ws-hover)] text-[var(--ws-muted)] hover:text-[var(--ws-ink)]"
                      >
                        {copiedId === msg.id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{copiedId === msg.id ? t('workspace.chat.copied', 'Copied') : t('workspace.chat.copy', 'Copy')}</span>
                      </button>
                    )}

                    {prevUserMsg && !isGenerating && (
                      <button
                        type="button"
                        onClick={() => void regenerateResponse(prevUserMsg.id)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md hover:bg-[var(--ws-hover)] text-[var(--ws-muted)] hover:text-[var(--ws-ink)]"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{t('workspace.chat.regenerate', 'Regenerate')}</span>
                      </button>
                    )}

                    {(msg.input_tokens > 0 || msg.output_tokens > 0 || msg.neurons_est > 0) && (
                      <span className="ml-auto text-[11px] text-[var(--ws-muted)]">
                        {msg.input_tokens + msg.output_tokens} tok · ~{msg.neurons_est} Neurons ({msg.usage_source})
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          <div ref={threadEndRef} />
        </section>
      )}

      {/* Stream / Quota / Budget Error Banner */}
      {lastStreamError && (
        <div
          role="alert"
          className="w-full max-w-[740px] mx-auto mb-3 rounded-xl border border-red-300/70 dark:border-red-800/70 bg-red-50/80 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 flex-none" />
            <span>
              <strong>{lastStreamError.code}:</strong> {lastStreamError.message}
            </span>
          </div>
          {lastStreamError.code === 'FREE_QUOTA_EXHAUSTED' || lastStreamError.code === 'BUDGET_EXCEEDED' ? (
            <button
              type="button"
              onClick={() => setSearchParams({ panel: 'usage' })}
              className="underline whitespace-nowrap font-medium"
            >
              {t('workspace.usage.viewUsage', 'View usage')}
            </button>
          ) : null}
        </div>
      )}

      {/* Workspace Home Intro (centered when no active thread) + Anchored Composer */}
      <section
        id="home"
        className={`w-full max-w-[740px] mx-auto ${
          hasThread ? 'pt-2 pb-1' : 'my-auto py-[30px] pb-[8vh] text-center'
        }`}
      >
        {!hasThread && (
          <div className="intro mb-6 flex flex-col items-center">
            <img src={siteLogo} alt="WebbiOS" className="w-[54px] h-[54px] object-contain" />
            <h1 className="text-[clamp(24px,3vw,34px)] tracking-[-0.8px] font-semibold text-[var(--ws-ink)] mt-3">
              {t('workspace.home.greeting', 'How can I help today?')}
            </h1>
          </div>
        )}

        <WorkspaceComposer
          draft={draft}
          onDraftChange={setDraft}
          models={models}
          selectedModel={selectedModel}
          onSelectModel={setSelectedModel}
          isGenerating={isGenerating}
          disabled={isChatDisabled}
          onSend={() => void sendMessage()}
          onStop={stopGeneration}
          onPreviewNotice={(title) => setPreviewModal(title)}
        />

        {!hasThread && (
          <p className="mt-3 text-[12px] text-[var(--ws-muted)]">
            {availability === 'ready' || availability === 'ready_unverified_live'
              ? t(
                  'workspace.home.footerReady',
                  'Cloudflare Workers AI · Owner-only Chitchat Pilot · Local usage estimates only'
                )
              : t(
                  'workspace.home.footerUnavailable',
                  'Direct administration and Business Apps remain available without AI Services.'
                )}
          </p>
        )}
      </section>

      {/* Preview Attachment Notice Modal */}
      {previewModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/35 flex items-center justify-center p-4"
          onClick={() => setPreviewModal(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={previewModal}
            className="w-full max-w-[440px] rounded-xl border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 shadow-xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-[var(--ws-ink)]">{previewModal}</h3>
              <button
                type="button"
                onClick={() => setPreviewModal(null)}
                className="p-1 rounded-lg hover:bg-[var(--ws-hover)] text-[var(--ws-muted)]"
                aria-label={t('common.close', 'Close')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-sm text-[var(--ws-muted)]">
              {t(
                'workspace.composer.previewDialogBody',
                'This source option is a UI preview and is not enabled yet in the Owner text-chat pilot. No files are uploaded and no external connections are made.'
              )}
            </p>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setPreviewModal(null)}
                className="px-3.5 py-1.5 rounded-lg bg-[var(--ws-hover)] text-sm font-medium text-[var(--ws-ink)]"
              >
                {t('common.close', 'Close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default WorkspacePage;

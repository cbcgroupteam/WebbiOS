import { UI_ICON_STROKE } from '@webbios/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams, Navigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  FileText,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import { webbios } from '../../api';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import { SafeMarkdown } from './SafeMarkdown';
import { WorkspaceComposer } from './WorkspaceComposer';
import { WorkspaceAppPane, type WorkspaceAppHandoffSession } from './WorkspaceAppPane';
import { WorkspaceAppBox, type WorkspaceAppBoxMenuItem } from './WorkspaceAppBox';
import { extractAnswerBoxTitle, formatSourceLinkSentTime } from './workspace-app-box-helpers';
import { extractSelectedMarkdownFromContainer, type MarkdownSelectionResult } from './markdownSelection';
import { MFE_TEXT_HANDOFF_MAX_CHARS } from '../../utils/mfe-host-bridge';
import { aiErrorNeedsSettingsLink, translateAiError } from '../../utils/aiErrorMessages';

export function WorkspacePage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { conversationId: routeConversationId } = useParams<{ conversationId?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    capabilities,
    availability,
    availabilityError,
    models,
    selectedModel,
    settingsDefaultChatModel,
    isFollowingSettings,
    hasExternalProvider,
    settings,
    setSelectedModel,
    resetModelToSettings,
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
    registerNavigationGuard,
  } = useWorkspace();

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [previewModal, setPreviewModal] = useState<string | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState<string>('');
  const [handoffSession, setHandoffSession] = useState<WorkspaceAppHandoffSession | null>(null);
  const [paneDirty, setPaneDirty] = useState(false);
  const [openChooserMsgId, setOpenChooserMsgId] = useState<string | null>(null);
  const [openCardMenuMsgId, setOpenCardMenuMsgId] = useState<string | null>(null);
  const cardMenuTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const cardMenuPanelRef = useRef<HTMLDivElement | null>(null);
  interface LinkedContentItem {
    readonly appSlug: string;
    readonly appName: string;
    readonly entryRoute: string;
    readonly openSubPathTemplate: string;
    readonly itemId: string;
    readonly messageId: string;
    readonly title: string;
    readonly status: string;
    readonly createdAt: string;
  }
  const [linksByMessage, setLinksByMessage] = useState<Record<string, LinkedContentItem[]>>({});
  const [linksLoadedConvId, setLinksLoadedConvId] = useState<string | null>(null);
  const sourceLinksReqSeqRef = useRef(0);
  const formatLinkedItemStatus = (rawStatus: string): string => {
    const key = rawStatus.trim().toLowerCase();
    if (key === 'draft') return t('workspace.handoff.statusDraft', 'Draft');
    if (key === 'in_review') return t('workspace.handoff.statusInReview', 'In review');
    if (key === 'published') return t('workspace.handoff.statusPublished', 'Published');
    if (key === 'published_with_changes' || key === 'unpublished_changes') {
      return t('workspace.handoff.statusPublishedWithChanges', 'Unpublished changes');
    }
    if (key === 'unpublished' || key === 'withdrawn') {
      return t('workspace.handoff.statusUnpublished', 'Withdrawn');
    }
    return '';
  };
  const sourceLinksApps = (capabilities?.apps ?? []).filter(
    (
      a
    ): a is typeof a & {
      entryRoute: string;
      sourceLinks: NonNullable<typeof a.sourceLinks>;
    } => Boolean(a.entryRoute && a.sourceLinks?.enabled === true)
  );

  const isSourceLinksLoading = Boolean(
    activeConversation?.id &&
      sourceLinksApps.length > 0 &&
      linksLoadedConvId !== activeConversation.id
  );

  const refreshSourceLinks = useCallback(async (opts?: { silent?: boolean }) => {
    const convId = activeConversation?.id;
    const seq = ++sourceLinksReqSeqRef.current;
    if (!convId || sourceLinksApps.length === 0) {
      setLinksByMessage({});
      setLinksLoadedConvId(convId ?? null);
      return;
    }
    if (!opts?.silent) {
      setLinksLoadedConvId((prev) => (prev === convId ? prev : null));
    }
    const grouped: Record<string, LinkedContentItem[]> = {};
    await Promise.all(
      sourceLinksApps.map(async (app) => {
        try {
          const qs = `?conversationId=${encodeURIComponent(convId)}&limit=100`;
          const resp = (await webbios.client.requestAppGateway(
            app.slug,
            `${app.sourceLinks.listRoute}${qs}`,
            { method: 'GET' }
          )) as { data?: unknown; items?: unknown } | null;
          const rawList = Array.isArray(resp?.data)
            ? resp.data
            : Array.isArray((resp?.data as { items?: unknown } | undefined)?.items)
              ? (resp!.data as { items: unknown[] }).items
              : Array.isArray(resp?.items)
                ? resp.items
                : [];
          for (const raw of rawList) {
            if (!raw || typeof raw !== 'object') continue;
            const rec = raw as Record<string, unknown>;
            const msgId = typeof rec.messageId === 'string' ? rec.messageId : typeof rec.message_id === 'string' ? rec.message_id : '';
            const itemId = typeof rec.articleId === 'string' ? rec.articleId : typeof rec.itemId === 'string' ? rec.itemId : typeof rec.entry_id === 'string' ? rec.entry_id : '';
            if (!msgId || !itemId) continue;
            const item: LinkedContentItem = {
              appSlug: app.slug,
              appName: app.name,
              entryRoute: app.entryRoute,
              openSubPathTemplate: app.sourceLinks.openSubPathTemplate,
              itemId,
              messageId: msgId,
              title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : itemId,
              status: typeof rec.status === 'string' ? rec.status : typeof rec.editorial_status === 'string' ? rec.editorial_status : 'draft',
              createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : typeof rec.created_at === 'string' ? rec.created_at : '',
            };
            if (!grouped[msgId]) grouped[msgId] = [];
            grouped[msgId]!.push(item);
          }
        } catch {
          // W1 / B4: If App is off, removed, or fails, chat continues normally without error
        }
      })
    );
    if (sourceLinksReqSeqRef.current !== seq) return;
    for (const key of Object.keys(grouped)) {
      grouped[key]!.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    }
    setLinksByMessage(grouped);
    setLinksLoadedConvId(convId);
  }, [activeConversation?.id, capabilities?.apps]);

  useEffect(() => {
    void refreshSourceLinks();
  }, [refreshSourceLinks]);

  // W1: Close overflow "..." menu on outside click or Escape, returning focus to trigger
  useEffect(() => {
    if (!openCardMenuMsgId) return;
    const msgId = openCardMenuMsgId;
    const panel = cardMenuPanelRef.current;
    if (panel) {
      const firstItem = panel.querySelector<HTMLElement>('[role="menuitem"]');
      firstItem?.focus();
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenCardMenuMsgId(null);
        cardMenuTriggerRefs.current.get(msgId)?.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        const items = Array.from(
          cardMenuPanelRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
        );
        if (items.length === 0) return;
        e.preventDefault();
        const curIdx = items.indexOf(document.activeElement as HTMLElement);
        let nextIdx = 0;
        if (e.key === 'ArrowDown') nextIdx = curIdx >= 0 ? (curIdx + 1) % items.length : 0;
        else if (e.key === 'ArrowUp') nextIdx = curIdx > 0 ? curIdx - 1 : items.length - 1;
        else if (e.key === 'End') nextIdx = items.length - 1;
        items[nextIdx]?.focus();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        cardMenuPanelRef.current?.contains(target) ||
        cardMenuTriggerRefs.current.get(msgId)?.contains(target)
      ) {
        return;
      }
      setOpenCardMenuMsgId(null);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [openCardMenuMsgId]);
  const [pendingGuardAction, setPendingGuardAction] = useState<{
    testId?: string;
    title: string;
    body: string;
    confirmLabel: string;
    onConfirm: () => void;
    onCancel?: () => void;
  } | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const msgContentRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const pendingSelectionRef = useRef<{ msgId: string; result: MarkdownSelectionResult } | null>(null);
  const lastRequestedRouteConvRef = useRef<string | null>(null);
  const prevActiveConvIdRef = useRef<string | null>(activeConversation?.id ?? null);
  const paneDirtyRef = useRef(false);
  const handoffSessionRef = useRef<WorkspaceAppHandoffSession | null>(null);
  const dirtyHistorySentinelRef = useRef(false);
  const lastMouseDownWasTriggerRef = useRef(false);

  paneDirtyRef.current = paneDirty;
  handoffSessionRef.current = handoffSession;

  const eligibleHandoffApps = (capabilities?.apps ?? []).filter(
    (app): app is typeof app & { entryRoute: string; textHandoff: NonNullable<typeof app.textHandoff> } =>
      Boolean(app.textHandoff?.enabled && app.entryRoute)
  );

  const panel = searchParams.get('panel');
  const previewSection = searchParams.get('preview');

  const clearDirtySentinelIfPresent = useCallback((popUnusedSentinel = false) => {
    if (!dirtyHistorySentinelRef.current) return;
    dirtyHistorySentinelRef.current = false;
    try {
      if (window.history.state && (window.history.state as Record<string, unknown>).__wbDirtyGuard === true) {
        if (popUnusedSentinel) {
          window.history.back();
        } else {
          window.history.replaceState(
            { ...(window.history.state as Record<string, unknown>), __wbDirtyGuard: false },
            '',
            window.location.href
          );
        }
      }
    } catch {
      // ignore history errors
    }
  }, []);

  const guardUnsavedPane = useCallback(
    (body: string, onConfirm: () => void, options?: { keepPaneOnConfirm?: boolean; onCancel?: () => void }) => {
      if (!paneDirtyRef.current || !handoffSessionRef.current) {
        onConfirm();
        return;
      }
      setPendingGuardAction({
        testId: 'workspace-unsaved-dialog',
        title: t('workspace.handoff.unsavedTitle', 'Unsaved edits in application pane'),
        body,
        confirmLabel: t('workspace.handoff.discardAndContinue', 'Discard & Continue'),
        onCancel: options?.onCancel,
        onConfirm: () => {
          setPendingGuardAction(null);
          paneDirtyRef.current = false;
          setPaneDirty(false);
          clearDirtySentinelIfPresent();
          if (!options?.keepPaneOnConfirm) {
            handoffSessionRef.current = null;
            setHandoffSession(null);
          }
          onConfirm();
        },
      });
    },
    [t, clearDirtySentinelIfPresent]
  );

  // Register global Dashboard navigation guard (sidebar links, New Chat, conversation switches, panels, preview views)
  useEffect(() => {
    registerNavigationGuard((reason, proceed) => {
      if (!paneDirtyRef.current || !handoffSessionRef.current) {
        return false;
      }
      guardUnsavedPane(reason, proceed);
      return true;
    });
    return () => {
      registerNavigationGuard(null);
    };
  }, [registerNavigationGuard, guardUnsavedPane]);

  // Browser reload/close warning (`beforeunload`) + Browser Back sentinel (`popstate`) while pane has unsaved edits
  useEffect(() => {
    if (!paneDirty || !handoffSession) {
      clearDirtySentinelIfPresent(true);
      return;
    }

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    if (!dirtyHistorySentinelRef.current) {
      try {
        window.history.pushState(
          { ...(window.history.state && typeof window.history.state === 'object' ? window.history.state : {}), __wbDirtyGuard: true },
          '',
          window.location.href
        );
        dirtyHistorySentinelRef.current = true;
      } catch {
        // ignore history push errors
      }
    }

    const onPopState = () => {
      if (!paneDirtyRef.current || !handoffSessionRef.current) return;
      dirtyHistorySentinelRef.current = false;
      guardUnsavedPane(
        t(
          'workspace.handoff.unsavedNavigate',
          'You have unsaved edits in the open application pane. Leaving this page will discard them.'
        ),
        () => {
          window.history.back();
        },
        {
          onCancel: () => {
            try {
              window.history.pushState(
                { ...(window.history.state && typeof window.history.state === 'object' ? window.history.state : {}), __wbDirtyGuard: true },
                '',
                window.location.href
              );
              dirtyHistorySentinelRef.current = true;
            } catch {
              // ignore
            }
          },
        }
      );
    };

    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('popstate', onPopState);
    };
  }, [paneDirty, handoffSession, guardUnsavedPane, clearDirtySentinelIfPresent, t]);

  // Track active Markdown selection inside assistant messages; always clear when selection collapses
  // unless we are mid-click on a handoff trigger button (between mousedown and click).
  useEffect(() => {
    const isHandoffTrigger = (el: Element | null): boolean =>
      Boolean(el && el.closest('[data-wb-handoff-trigger="1"]'));

    const onSelectionChange = () => {
      try {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          if (!lastMouseDownWasTriggerRef.current) {
            pendingSelectionRef.current = null;
          }
          return;
        }
        const range = sel.getRangeAt(0);
        for (const [msgId, container] of msgContentRefs.current.entries()) {
          if (container.contains(range.commonAncestorContainer)) {
            const res = extractSelectedMarkdownFromContainer(container, sel);
            pendingSelectionRef.current = res.kind !== 'none' ? { msgId, result: res } : null;
            return;
          }
        }
        pendingSelectionRef.current = null;
      } catch {
        pendingSelectionRef.current = null;
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (isHandoffTrigger(target)) {
        lastMouseDownWasTriggerRef.current = true;
      } else {
        lastMouseDownWasTriggerRef.current = false;
        pendingSelectionRef.current = null;
      }
    };

    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, []);

  // Sync URL `/c/:id` -> active conversation
  useEffect(() => {
    if (!routeConversationId) {
      lastRequestedRouteConvRef.current = null;
      return;
    }
    if (isGenerating) return;
    if (availability !== 'ready' && availability !== 'ready_unverified_live') return;
    if (activeConversation?.id === routeConversationId) {
      lastRequestedRouteConvRef.current = routeConversationId;
      return;
    }
    if (lastRequestedRouteConvRef.current === routeConversationId) return;
    lastRequestedRouteConvRef.current = routeConversationId;
    void selectConversation(routeConversationId);
  }, [availability, routeConversationId, activeConversation?.id, isGenerating, selectConversation]);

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

  const captureSelectionForMessage = (msgId: string, preserveOnCollapsed = false) => {
    try {
      const sel = window.getSelection();
      const container = msgContentRefs.current.get(msgId);
      if (container && sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const res = extractSelectedMarkdownFromContainer(container, sel);
        pendingSelectionRef.current = res.kind !== 'none' ? { msgId, result: res } : null;
        return;
      }
    } catch {
      // ignore selection error
    }
    if (!preserveOnCollapsed || pendingSelectionRef.current?.msgId !== msgId) {
      pendingSelectionRef.current = null;
    }
  };

  const launchHandoffWithLengthCheck = (
    rawText: string,
    app: (typeof eligibleHandoffApps)[number],
    origin?: { readonly conversationId: string; readonly messageId: string }
  ) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const effectiveLimit = Math.min(app.textHandoff.maxChars, MFE_TEXT_HANDOFF_MAX_CHARS);

    const openWithText = (finalText: string) => {
      guardUnsavedPane(
        t(
          'workspace.handoff.unsavedReplace',
          'You have unsaved edits in the open application pane. Sending another reply will replace them.'
        ),
        () => {
          paneDirtyRef.current = false;
          setPaneDirty(false);
          setHandoffSession({
            sessionId: `${app.slug}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            slug: app.slug,
            appName: app.name,
            entryRoute: app.entryRoute,
            subPath: app.textHandoff.subPath,
            text: finalText,
            maxChars: effectiveLimit,
            ...(origin ? { origin } : {}),
          });
        },
        { keepPaneOnConfirm: true }
      );
    };

    if (trimmed.length > effectiveLimit) {
      setPendingGuardAction({
        testId: 'workspace-length-warning-dialog',
        title: t('workspace.handoff.lengthExceededTitle', 'Text exceeds application limit'),
        body: t('workspace.handoff.lengthExceededBody', {
          actual: trimmed.length,
          limit: effectiveLimit,
          appName: app.name,
          defaultValue: `This text is ${trimmed.length} characters, which exceeds ${app.name}'s limit of ${effectiveLimit} characters. It will not be trimmed without your confirmation.`,
        }),
        confirmLabel: t('workspace.handoff.sendTrimmed', {
          limit: effectiveLimit,
          defaultValue: `Send first ${effectiveLimit} characters`,
        }),
        onConfirm: () => {
          setPendingGuardAction(null);
          openWithText(trimmed.slice(0, effectiveLimit));
        },
      });
      return;
    }

    openWithText(trimmed);
  };

  const handleSendToApp = (
    msgId: string,
    fullContent: string,
    app: (typeof eligibleHandoffApps)[number]
  ) => {
    captureSelectionForMessage(msgId, true);
    lastMouseDownWasTriggerRef.current = false;
    const captured =
      pendingSelectionRef.current && pendingSelectionRef.current.msgId === msgId
        ? pendingSelectionRef.current.result
        : null;
    pendingSelectionRef.current = null;
    setOpenChooserMsgId(null);

    const handoffOrigin = activeConversation?.id
      ? { conversationId: activeConversation.id, messageId: msgId }
      : undefined;

    if (captured && captured.kind === 'unreliable') {
      setPendingGuardAction({
        testId: 'workspace-selection-fallback-dialog',
        title: t('workspace.handoff.selectionUnreliableTitle', 'Selection formatting could not be preserved'),
        body: t(
          'workspace.handoff.selectionUnreliableBody',
          'The selected range cuts across a complex block and cannot be mapped reliably to Markdown. Would you like to send the entire reply instead?'
        ),
        confirmLabel: t('workspace.handoff.sendWholeReply', 'Send entire reply'),
        onConfirm: () => {
          setPendingGuardAction(null);
          launchHandoffWithLengthCheck(fullContent, app, handoffOrigin);
        },
      });
      return;
    }

    const textToSend = captured && captured.kind === 'markdown' ? captured.markdown : fullContent;
    launchHandoffWithLengthCheck(textToSend, app, handoffOrigin);
  };

  const handleOpenLinkedItem = (item: {
    readonly appSlug: string;
    readonly appName: string;
    readonly entryRoute: string;
    readonly openSubPathTemplate: string;
    readonly itemId: string;
  }) => {
    const subPath = item.openSubPathTemplate.replace(':id', encodeURIComponent(item.itemId));
    guardUnsavedPane(
      t(
        'workspace.handoff.unsavedReplace',
        'You have unsaved edits in the open application pane. Opening another item will replace them.'
      ),
      () => {
        paneDirtyRef.current = false;
        setPaneDirty(false);
        setHandoffSession({
          sessionId: `${item.appSlug}_open_${item.itemId}_${Date.now()}`,
          slug: item.appSlug,
          appName: item.appName,
          entryRoute: item.entryRoute,
          subPath,
          text: '',
          maxChars: MFE_TEXT_HANDOFF_MAX_CHARS,
        });
      },
      { keepPaneOnConfirm: true }
    );
  };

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

  // Redirect legacy AI settings/usage panels & removed preview pages to their new addresses
  if (panel === 'settings') {
    return <Navigate to="/settings/ai" replace />;
  }
  if (panel === 'usage') {
    return <Navigate to="/settings/ai-usage" replace />;
  }
  if (previewSection) {
    return <Navigate to="/" replace />;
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
      <div className="w-full px-4 sm:px-6 pt-4">
        <div
          role="status"
          className="w-full max-w-[760px] mx-auto rounded-[12px] border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/30 p-3.5 text-sm text-amber-900 dark:text-amber-200 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-none text-amber-600 dark:text-amber-400" strokeWidth={UI_ICON_STROKE} />
            <div>
              <div className="font-medium">{info.title}</div>
              <p className="text-xs opacity-90 mt-0.5">{info.body}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-none">
            {info.showAppStore && (
              <button
                type="button"
                onClick={() =>
                  guardUnsavedPane(
                    t(
                      'workspace.handoff.unsavedNavigate',
                      'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                    ),
                    () => navigate('/apps/store')
                  )
                }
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
  };

  const hasThread = Boolean(activeConversation) || messages.length > 0;

  return (
    /* Horizontal flex container: primary chat column + future right-side component pane */
    <div className="flex-1 flex min-h-0 w-full bg-[var(--ws-bg)]">
      {/* Primary Chat Pane (owns its own edge-flush vertical scrollbar) */}
      <div className="flex-1 min-w-0 flex flex-col min-h-0 relative">
        {renderAvailabilityNotice()}

        {hasThread ? (
          <>
            {/* Scrollbar sits flush at the right edge of the chat pane (outside the 760px content column) */}
            <section
              id="thread"
              aria-label={t('workspace.chat.threadLabel', 'Conversation')}
              className="flex-1 min-h-0 overflow-y-auto w-full px-4 sm:px-6 pt-6 pb-4"
            >
              <div className="w-full max-w-[760px] mx-auto space-y-6">
                {messages.map((msg, idx) => {
                  const isUser = msg.role === 'user';
                  const prevUserMsg = !isUser
                    ? [...messages.slice(0, idx)].reverse().find((m) => m.role === 'user')
                    : null;

                  if (isUser) {
                    return (
                      <div key={msg.id} className="flex flex-col items-end gap-1 group">
                        {editingMsgId === msg.id ? (
                          <form onSubmit={handleEditSubmit} className="w-full max-w-[82%] space-y-2">
                            <textarea
                              value={editingText}
                              onChange={(e) => setEditingText(e.target.value)}
                              rows={3}
                              className="w-full rounded-[14px] border border-[var(--ws-brand)] bg-[var(--ws-surface)] p-3 text-[15px] text-[var(--ws-ink)] outline-none"
                            />
                            <div className="flex justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => setEditingMsgId(null)}
                                className="px-3 py-1 rounded-[8px] text-xs text-[var(--ws-muted)] hover:bg-[var(--ws-hover)]"
                              >
                                {t('common.cancel', 'Cancel')}
                              </button>
                              <button
                                type="submit"
                                className="px-3 py-1 rounded-[8px] text-xs bg-[#126cc4] text-white hover:bg-[#0f5ca8]"
                              >
                                {t('workspace.chat.resubmit', 'Resubmit')}
                              </button>
                            </div>
                          </form>
                        ) : (
                          <>
                            <div className="bg-[var(--ws-bubble)] text-[var(--ws-ink)] px-4 py-2.5 rounded-[20px] max-w-[82%] whitespace-pre-wrap break-words text-[15px] leading-[1.55]">
                              {msg.content}
                            </div>
                            {!isGenerating && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingMsgId(msg.id);
                                  setEditingText(msg.content);
                                }}
                                className="opacity-0 group-hover:opacity-100 focus:opacity-100 inline-flex items-center gap-1 text-xs text-[var(--ws-muted)] hover:text-[var(--ws-ink)] px-2 py-0.5 rounded-[7px] transition-opacity"
                              >
                                <Pencil className="w-3 h-3" strokeWidth={UI_ICON_STROKE} />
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
                      <div
                        ref={(el) => {
                          if (el) msgContentRefs.current.set(msg.id, el);
                          else msgContentRefs.current.delete(msg.id);
                        }}
                        className="text-[var(--ws-ink)]"
                      >
                        {msg.content ? (
                          <SafeMarkdown content={msg.content} />
                        ) : msg.status === 'streaming' ? (
                          <div className="inline-flex items-center gap-2 text-sm text-[var(--ws-muted)]">
                            <Sparkles className="w-4 h-4 animate-pulse text-[var(--ws-brand)]" strokeWidth={UI_ICON_STROKE} />
                            <span>{t('workspace.chat.generating', 'Generating response…')}</span>
                          </div>
                        ) : null}
                      </div>

                      {/* Truthful interrupted / failed badge — never hides incomplete state */}
                      {(msg.status === 'interrupted' || msg.status === 'failed') && (
                        <div className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-[9px] bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                          <AlertTriangle className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                          <span>
                            {msg.error_code
                              ? translateAiError(t, msg.error_code)
                              : msg.status === 'interrupted'
                                ? t('workspace.chat.interruptedBadge', 'Response interrupted — partial output preserved')
                                : t('workspace.chat.failedBadge', 'Generation failed')}
                          </span>
                        </div>
                      )}

                      {/* W1: Generic WorkspaceAppBox directly under answer text, ABOVE Copy & Regenerate */}
                      {msg.status === 'completed' && msg.content.trim().length > 0 && (() => {
                        const msgLinks = linksByMessage[msg.id] ?? [];
                        const answerTitle = extractAnswerBoxTitle(msg.content);
                        const isOpenUnsavedInPane = Boolean(
                          handoffSession &&
                            handoffSession.origin?.messageId === msg.id &&
                            msgLinks.length === 0
                        );

                        // Rule 9 (W1-2): While source-links list is loading, reserve box space ONLY for answers
                        // that meet the title and 500-character rule (no layout shift on short answers).
                        if (isSourceLinksLoading && answerTitle !== null) {
                          return (
                            <WorkspaceAppBox
                              icon={<FileText className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />}
                              title=""
                              statusLine=""
                              loading={true}
                            />
                          );
                        }

                        // State 4: At least one saved article (always shows the box)
                        if (msgLinks.length > 0) {
                          const latest = msgLinks[0]!;
                          const others = msgLinks.slice(1);
                          const matchingHandoffApp = eligibleHandoffApps.find((a) => a.slug === latest.appSlug);
                          const otherHandoffApps = eligibleHandoffApps.filter((a) => a.slug !== latest.appSlug);
                          const localizedStatus = formatLinkedItemStatus(latest.status);
                          const sentTime = formatSourceLinkSentTime(latest.createdAt, i18n.language || 'en');
                          const statusParts = [
                            latest.appName,
                            localizedStatus,
                            sentTime ? t('workspace.handoff.sentAt', { time: sentTime, defaultValue: `Sent at ${sentTime}` }) : '',
                          ].filter(Boolean);

                          const menuItems: WorkspaceAppBoxMenuItem[] = [];
                          if (matchingHandoffApp) {
                            menuItems.push({
                              id: 'create-new',
                              label: t('workspace.handoff.createNewFromAnswer', 'Create a new article from this answer'),
                              testId: 'btn-create-new-from-answer',
                              handoffTrigger: true,
                              onSelect: () => handleSendToApp(msg.id, msg.content, matchingHandoffApp),
                            });
                          }
                          others.forEach((o, idx) => {
                            menuItems.push({
                              id: `open-${o.itemId}`,
                              label: o.title,
                              meta: formatLinkedItemStatus(o.status) || undefined,
                              testId: `btn-open-linked-article-${o.itemId}`,
                              separatorBefore: idx === 0 && menuItems.length > 0,
                              onSelect: () => handleOpenLinkedItem(o),
                            });
                          });
                          otherHandoffApps.forEach((app, idx) => {
                            menuItems.push({
                              id: `send-other-${app.slug}`,
                              label: t('workspace.handoff.sendToApp', {
                                appName: app.name,
                                defaultValue: `Send to ${app.name}`,
                              }),
                              testId: `menu-send-to-app-${app.slug}`,
                              separatorBefore: idx === 0 && menuItems.length > 0,
                              handoffTrigger: true,
                              onSelect: () => handleSendToApp(msg.id, msg.content, app),
                            });
                          });

                          return (
                            <WorkspaceAppBox
                              testId="workspace-linked-article-card"
                              icon={<FileText className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />}
                              title={latest.title}
                              statusLine={statusParts.join(' · ')}
                              moreActionsLabel={t('workspace.handoff.moreActions', 'More actions')}
                              onMenuTriggerMouseDown={() => captureSelectionForMessage(msg.id, false)}
                              onMenuTriggerFocus={() => captureSelectionForMessage(msg.id, true)}
                              mainAction={{
                                label: t('workspace.handoff.viewArticle', 'View article'),
                                variant: 'light',
                                icon: <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />,
                                testId: 'btn-view-linked-article',
                                onClick: () => handleOpenLinkedItem(latest),
                              }}
                              menuItems={menuItems}
                            />
                          );
                        }

                        // State 3: Answer is currently open unsaved in the pane (no main button)
                        if (isOpenUnsavedInPane && handoffSession) {
                          return (
                            <WorkspaceAppBox
                              testId="workspace-app-box-editing"
                              icon={<FileText className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />}
                              title={answerTitle || t('workspace.handoff.articleKind', 'Article')}
                              statusLine={`${handoffSession.appName} · ${t('workspace.handoff.editingNotSaved', 'Editing, not saved')}`}
                              mainAction={null}
                            />
                          );
                        }

                        // State 2: Not saved yet — show box ONLY when answer has a qualifying title and >= 500 chars
                        if (answerTitle !== null && eligibleHandoffApps.length > 0) {
                          if (eligibleHandoffApps.length === 1) {
                            const app = eligibleHandoffApps[0]!;
                            return (
                              <WorkspaceAppBox
                                testId="workspace-app-box-send"
                                icon={<FileText className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />}
                                title={answerTitle}
                                statusLine={t('workspace.handoff.articleKind', 'Article')}
                                mainAction={{
                                  label: t('workspace.handoff.sendToApp', {
                                    appName: app.name,
                                    defaultValue: `Send to ${app.name}`,
                                  }),
                                  variant: 'primary',
                                  icon: <FileText className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />,
                                  testId: `btn-send-to-app-${app.slug}`,
                                  handoffTrigger: true,
                                  onMouseDown: () => captureSelectionForMessage(msg.id, false),
                                  onFocus: () => captureSelectionForMessage(msg.id, true),
                                  onBlur: () => {
                                    pendingSelectionRef.current = null;
                                  },
                                  onClick: () => handleSendToApp(msg.id, msg.content, app),
                                }}
                              />
                            );
                          }
                          return (
                            <WorkspaceAppBox
                              testId="workspace-app-box-send"
                              icon={<FileText className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />}
                              title={answerTitle}
                              statusLine={t('workspace.handoff.articleKind', 'Article')}
                              mainAction={{
                                label: t('workspace.handoff.sendToAppChooser', 'Send to App'),
                                variant: 'primary',
                                icon: <FileText className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />,
                                trailingIcon: <ChevronDown className="w-3 h-3" strokeWidth={UI_ICON_STROKE} />,
                                testId: 'btn-send-to-app-chooser',
                                handoffTrigger: true,
                                onMouseDown: () => captureSelectionForMessage(msg.id),
                                onFocus: () => captureSelectionForMessage(msg.id),
                                onClick: () => setOpenChooserMsgId((cur) => (cur === msg.id ? null : msg.id)),
                                dropdownOpen: openChooserMsgId === msg.id,
                                dropdownItems: eligibleHandoffApps.map((app) => ({
                                  id: app.slug,
                                  label: t('workspace.handoff.sendToApp', {
                                    appName: app.name,
                                    defaultValue: `Send to ${app.name}`,
                                  }),
                                  testId: `menu-send-to-app-${app.slug}`,
                                  handoffTrigger: true,
                                  onSelect: () => handleSendToApp(msg.id, msg.content, app),
                                })),
                              }}
                            />
                          );
                        }

                        return null;
                      })()}

                      {/* Assistant message toolbar: Copy, Regenerate, overflow "..." (only for short/titleless answers without a box), Usage */}
                      {msg.status !== 'streaming' && (
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--ws-muted)]">

                          {msg.content && (
                            <button
                              type="button"
                              onClick={() => void handleCopy(msg.id, msg.content)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] hover:bg-[var(--ws-hover)] text-[var(--ws-icon)] hover:text-[var(--ws-ink)] transition-colors"
                            >
                              {copiedId === msg.id ? (
                                <Check className="w-3.5 h-3.5 text-emerald-500" strokeWidth={UI_ICON_STROKE} />
                              ) : (
                                <Copy className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                              )}
                              <span>
                                {copiedId === msg.id
                                  ? t('workspace.chat.copied', 'Copied')
                                  : t('workspace.chat.copy', 'Copy')}
                              </span>
                            </button>
                          )}

                          {prevUserMsg && !isGenerating && (
                            <button
                              type="button"
                              onClick={() => void regenerateResponse(prevUserMsg.id)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] hover:bg-[var(--ws-hover)] text-[var(--ws-icon)] hover:text-[var(--ws-ink)] transition-colors"
                            >
                              <RotateCcw className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                              <span>{t('workspace.chat.regenerate', 'Regenerate')}</span>
                            </button>
                          )}

                          {/* W1.6: For completed answers WITHOUT a box (short or no title), "..." after Regenerate holds Send to App */}
                          {msg.status === 'completed' &&
                            msg.content.trim().length > 0 &&
                            !isSourceLinksLoading &&
                            eligibleHandoffApps.length > 0 &&
                            (linksByMessage[msg.id]?.length ?? 0) === 0 &&
                            handoffSession?.origin?.messageId !== msg.id &&
                            extractAnswerBoxTitle(msg.content) === null && (
                              <div className="relative inline-flex">
                                <button
                                  ref={(node) => {
                                    if (node) cardMenuTriggerRefs.current.set(msg.id, node);
                                    else cardMenuTriggerRefs.current.delete(msg.id);
                                  }}
                                  type="button"
                                  data-wb-handoff-trigger="1"
                                  data-testid="btn-toolbar-more-handoff"
                                  aria-haspopup="menu"
                                  aria-expanded={openCardMenuMsgId === msg.id}
                                  aria-label={t('workspace.handoff.moreActions', 'More actions')}
                                  onMouseDown={() => captureSelectionForMessage(msg.id, false)}
                                  onFocus={() => captureSelectionForMessage(msg.id, true)}
                                  onClick={() => setOpenCardMenuMsgId((cur) => (cur === msg.id ? null : msg.id))}
                                  className="inline-flex items-center justify-center px-1.5 py-1 rounded-[8px] hover:bg-[var(--ws-hover)] text-[var(--ws-icon)] hover:text-[var(--ws-ink)] transition-colors"
                                >
                                  <MoreHorizontal className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                                </button>
                                {openCardMenuMsgId === msg.id && (
                                  <div
                                    ref={cardMenuPanelRef}
                                    role="menu"
                                    data-testid="toolbar-more-handoff-menu"
                                    className="absolute left-0 bottom-[calc(100%+4px)] z-30 min-w-[200px] rounded-lg border border-[var(--ws-edge)] bg-[var(--ws-surface)] shadow-lg py-1"
                                  >
                                    {eligibleHandoffApps.map((app) => (
                                      <button
                                        key={app.slug}
                                        type="button"
                                        role="menuitem"
                                        data-wb-handoff-trigger="1"
                                        data-testid={`menu-send-to-app-${app.slug}`}
                                        onClick={() => {
                                          setOpenCardMenuMsgId(null);
                                          handleSendToApp(msg.id, msg.content, app);
                                        }}
                                        className="w-full text-left px-3 py-1.5 text-xs text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] focus:bg-[var(--ws-hover)] focus:outline-none"
                                      >
                                        {t('workspace.handoff.sendToApp', {
                                          appName: app.name,
                                          defaultValue: `Send to ${app.name}`,
                                        })}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                          {(msg.input_tokens > 0 ||
                            msg.output_tokens > 0 ||
                            msg.neurons_est > 0 ||
                            (msg.estimated_cost_usd_micros ?? 0) > 0) && (() => {
                            const isPaidReply =
                              (msg.estimated_cost_usd_micros ?? 0) > 0 ||
                              (Boolean(msg.provider_id) && msg.provider_id !== 'cloudflare-workers-ai');
                            const costUsd = (msg.estimated_cost_usd_micros ?? 0) / 1_000_000;
                            const formattedUsd =
                              costUsd === 0
                                ? '$0.00'
                                : costUsd < 0.0001
                                  ? '<$0.0001'
                                  : costUsd < 0.01
                                    ? `$${costUsd.toFixed(4)}`
                                    : `$${costUsd.toFixed(2)}`;
                            return (
                              <span className="relative group/usage ml-auto inline-flex items-center">
                                <span
                                  tabIndex={0}
                                  className="text-[11px] text-[var(--ws-muted)]/85 hover:text-[var(--ws-ink)] cursor-help transition-colors"
                                >
                                  {msg.input_tokens + msg.output_tokens}{' '}
                                  {t('workspace.chat.tokenUnit', 'tokens')} ·{' '}
                                  {isPaidReply ? `~${formattedUsd}` : `~${msg.neurons_est} Neurons`}
                                </span>
                                <span
                                  role="tooltip"
                                  className="pointer-events-none opacity-0 group-hover/usage:opacity-100 group-focus-within/usage:opacity-100 transition-opacity absolute bottom-[calc(100%+6px)] right-0 z-30 w-[260px] px-3 py-2 rounded-[10px] bg-[#1f2328] dark:bg-[#111111] text-white text-[11.5px] leading-[1.45] font-normal shadow-lg text-left"
                                >
                                  {isPaidReply
                                    ? t(
                                        'workspace.chat.costTooltip',
                                        "Tokens measure processed input and output text. Cost is an estimate based on your saved model prices; your provider's bill is what counts."
                                      )
                                    : t(
                                        'workspace.chat.usageTooltip',
                                        'Tokens measure processed input and output text. Neurons are Cloudflare Workers AI daily free-tier usage units (local estimate).'
                                      )}
                                </span>
                              </span>
                            );
                          })()}
                        </div>
                      )}

                      {/* W1.2: Separate article card under the answer removed (replaced by toolbar View article + "...") */}
                    </div>
                  );
                })}
                <div ref={threadEndRef} />
              </div>
            </section>

            {/* Bottom-anchored Composer Dock */}
            <div className="flex-none w-full px-4 sm:px-6 pt-2 pb-4 bg-[var(--ws-bg)]">
              {lastStreamError && (
                <div
                  role="alert"
                  className="w-full max-w-[760px] mx-auto mb-2.5 rounded-[12px] border border-red-300/70 dark:border-red-800/70 bg-red-50/80 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 flex-none" strokeWidth={UI_ICON_STROKE} />
                    <span>{translateAiError(t, lastStreamError.code, lastStreamError.message)}</span>
                  </div>
                  <div className="flex items-center gap-3 flex-none">
                    {aiErrorNeedsSettingsLink(lastStreamError.code) && (
                      <button
                        type="button"
                        onClick={() =>
                          guardUnsavedPane(
                            t(
                              'workspace.handoff.unsavedNavigate',
                              'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                            ),
                            () => navigate('/settings/ai')
                          )
                        }
                        className="underline whitespace-nowrap font-medium"
                      >
                        {t('workspace.chat.goToAiSettings', 'Open Settings > AI')}
                      </button>
                    )}
                    {(lastStreamError.code === 'FREE_QUOTA_EXHAUSTED' ||
                      lastStreamError.code === 'BUDGET_EXCEEDED') && (
                      <button
                        type="button"
                        onClick={() =>
                          guardUnsavedPane(
                            t(
                              'workspace.handoff.unsavedNavigate',
                              'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                            ),
                            () => setSearchParams({ panel: 'usage' })
                          )
                        }
                        className="underline whitespace-nowrap font-medium"
                      >
                        {t('workspace.usage.viewUsage', 'View usage')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              <WorkspaceComposer
                draft={draft}
                onDraftChange={setDraft}
                models={models}
                selectedModel={selectedModel}
                settingsDefaultChatModel={settingsDefaultChatModel}
                isFollowingSettings={isFollowingSettings}
                activeModelUnavailable={
                  activeConversation?.effective_model_status === 'requires_paid_plan' ||
                  activeConversation?.effective_model_status === 'unavailable'
                }
                canManageAiSettings={settings !== null}
                onSelectModel={setSelectedModel}
                onFollowSettings={resetModelToSettings}
                onAddAiModel={() =>
                  guardUnsavedPane(
                    t(
                      'workspace.handoff.unsavedNavigate',
                      'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                    ),
                    () => navigate(`/settings/ai?focus=${hasExternalProvider ? 'models' : 'providers'}`)
                  )
                }
                isGenerating={isGenerating}
                disabled={isChatDisabled}
                onSend={() => void sendMessage()}
                onStop={stopGeneration}
                onPreviewNotice={(title) => setPreviewModal(title)}
              />
            </div>
          </>
        ) : (
          /* Centered AI Home (No WebbiOS logo, refined softer greeting, compact pill composer) */
          <div className="flex-1 min-h-0 overflow-y-auto w-full flex flex-col px-4 sm:px-6">
            <section
              id="home"
              className="w-full max-w-[760px] mx-auto my-auto py-8 pb-[10vh] text-center"
            >
              <h1 className="text-[clamp(22px,2.4vw,28px)] font-normal tracking-[-0.02em] text-[var(--ws-ink)]/85 mb-6">
                {t('workspace.home.greeting', 'How can I help today?')}
              </h1>

              {lastStreamError && (
                <div
                  role="alert"
                  className="w-full max-w-[760px] mx-auto mb-3 text-left rounded-[12px] border border-red-300/70 dark:border-red-800/70 bg-red-50/80 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 flex-none" strokeWidth={UI_ICON_STROKE} />
                    <span>{translateAiError(t, lastStreamError.code, lastStreamError.message)}</span>
                  </div>
                  <div className="flex items-center gap-3 flex-none">
                    {aiErrorNeedsSettingsLink(lastStreamError.code) && (
                      <button
                        type="button"
                        onClick={() =>
                          guardUnsavedPane(
                            t(
                              'workspace.handoff.unsavedNavigate',
                              'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                            ),
                            () => navigate('/settings/ai')
                          )
                        }
                        className="underline whitespace-nowrap font-medium"
                      >
                        {t('workspace.chat.goToAiSettings', 'Open Settings > AI')}
                      </button>
                    )}
                    {(lastStreamError.code === 'FREE_QUOTA_EXHAUSTED' ||
                      lastStreamError.code === 'BUDGET_EXCEEDED') && (
                      <button
                        type="button"
                        onClick={() =>
                          guardUnsavedPane(
                            t(
                              'workspace.handoff.unsavedNavigate',
                              'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                            ),
                            () => setSearchParams({ panel: 'usage' })
                          )
                        }
                        className="underline whitespace-nowrap font-medium"
                      >
                        {t('workspace.usage.viewUsage', 'View usage')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              <WorkspaceComposer
                draft={draft}
                onDraftChange={setDraft}
                models={models}
                selectedModel={selectedModel}
                settingsDefaultChatModel={settingsDefaultChatModel}
                isFollowingSettings={isFollowingSettings}
                activeModelUnavailable={
                  activeConversation?.effective_model_status === 'requires_paid_plan' ||
                  activeConversation?.effective_model_status === 'unavailable'
                }
                canManageAiSettings={settings !== null}
                onSelectModel={setSelectedModel}
                onFollowSettings={resetModelToSettings}
                onAddAiModel={() =>
                  guardUnsavedPane(
                    t(
                      'workspace.handoff.unsavedNavigate',
                      'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                    ),
                    () => navigate(`/settings/ai?focus=${hasExternalProvider ? 'models' : 'providers'}`)
                  )
                }
                isGenerating={isGenerating}
                disabled={isChatDisabled}
                onSend={() => void sendMessage()}
                onStop={stopGeneration}
                onPreviewNotice={(title) => setPreviewModal(title)}
              />

              <p className="mt-3.5 text-[11.5px] text-[var(--ws-muted)]/85">
                {(() => {
                  if (availability !== 'ready' && availability !== 'ready_unverified_live') {
                    return t(
                      'workspace.home.footerUnavailable',
                      'Direct administration and Business Apps remain available without AI Services.'
                    );
                  }
                  const activeItem = models.find((m) => m.id === selectedModel);
                  const providerLabel =
                    activeItem?.providerType === 'google-gemini' || selectedModel.startsWith('gemini-')
                      ? 'Google Gemini'
                      : activeItem?.providerType === 'anthropic' || selectedModel.startsWith('claude-')
                        ? 'Anthropic Claude'
                        : 'Cloudflare Workers AI';
                  return t('workspace.home.footerByProvider', '{{provider}} · Local usage estimates only', {
                    provider: providerLabel,
                  });
                })()}
              </p>
            </section>
          </div>
        )}
      </div>

      {/* Right-side (or full-screen on narrow viewports) verified App Pane */}
      {handoffSession && (
        <WorkspaceAppPane
          session={handoffSession}
          onUnsavedChangesChange={setPaneDirty}
          onContentSaved={() => void refreshSourceLinks({ silent: true })}
          onRequestClose={() =>
            guardUnsavedPane(
              t(
                'workspace.handoff.unsavedClose',
                'You have unsaved edits in the open application pane. Closing it will discard them.'
              ),
              () => {
                setHandoffSession(null);
                void refreshSourceLinks({ silent: true });
              }
            )
          }
          onRequestOpenFullPage={(entryRoute) =>
            guardUnsavedPane(
              t(
                'workspace.handoff.unsavedOpenFullPage',
                'You have unsaved edits in the open application pane. Opening the full page will discard them.'
              ),
              () => {
                setHandoffSession(null);
                navigate(entryRoute);
              }
            )
          }
          onRequestAppNavigate={(safePath) =>
            guardUnsavedPane(
              t(
                'workspace.handoff.unsavedNavigate',
                'You have unsaved edits in the open application pane. Leaving this page will discard them.'
              ),
              () => {
                setHandoffSession(null);
                navigate(safePath);
              }
            )
          }
        />
      )}

      {/* Unsaved Edits / Selection Fallback / Length Warning Confirmation Modal */}
      {pendingGuardAction && (
        <div
          className="fixed inset-0 z-[120] bg-black/40 flex items-center justify-center p-4"
          onClick={() => {
            const cancelCb = pendingGuardAction.onCancel;
            setPendingGuardAction(null);
            cancelCb?.();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={pendingGuardAction.title}
            data-testid={pendingGuardAction.testId || 'workspace-unsaved-dialog'}
            className="w-full max-w-[440px] rounded-xl border border-cf-border dark:border-slate-700 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 p-5 shadow-xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="font-semibold text-sm">{pendingGuardAction.title}</h3>
            <p className="text-xs text-cf-gray-text dark:text-slate-300 leading-relaxed">
              {pendingGuardAction.body}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                data-testid="workspace-unsaved-cancel"
                onClick={() => {
                  const cancelCb = pendingGuardAction.onCancel;
                  setPendingGuardAction(null);
                  cancelCb?.();
                }}
                className="px-3 py-1.5 rounded-md border border-cf-border bg-white text-cf-text hover:bg-cf-hover dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 text-xs font-medium"
              >
                {t('common.cancel', 'Cancel')}
              </button>
              <button
                type="button"
                data-testid="workspace-unsaved-confirm"
                onClick={pendingGuardAction.onConfirm}
                className="px-3 py-1.5 rounded-md bg-red-600 text-white hover:bg-red-700 text-xs font-medium"
              >
                {pendingGuardAction.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Preview Attachment Notice Modal */}
      {previewModal && (
        <div
          className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4"
          onClick={() => setPreviewModal(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={previewModal}
            className="w-full max-w-[440px] rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 shadow-xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-medium text-[var(--ws-ink)]">{previewModal}</h3>
              <button
                type="button"
                onClick={() => setPreviewModal(null)}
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
                onClick={() => setPreviewModal(null)}
                className="px-3.5 py-1.5 rounded-[9px] bg-[var(--ws-hover)] text-[13.5px] font-medium text-[var(--ws-ink)]"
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

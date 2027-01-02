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
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { webbios } from '../../api';
import { SafeMarkdown } from './SafeMarkdown';
import { WorkspaceComposer } from './WorkspaceComposer';
import { ChatImageCard, type ChatImageCoverStatus } from './ChatImageCard';
import {
  launchTurnOnImageStorageFlow,
  runUndoCoverFlow,
  runUseAsCoverFlow,
  type CoverUndoPayload,
  type ImageReceiverTarget,
} from '../../utils/r2-storage-action';
import { ChatImageDialog } from './ChatImageDialog';
import {
  useWorkspaceChatComposer,
  WorkspaceAvailabilityNotice,
  WorkspacePreviewNoticeDialog,
  WorkspaceStreamErrorBanner,
} from './WorkspaceChatParts';
import { WorkspaceAppPane, type WorkspaceAppHandoffSession } from './WorkspaceAppPane';
import { WorkspaceAppBox, type WorkspaceAppBoxMenuItem } from './WorkspaceAppBox';
import { extractAnswerBoxTitle, formatSourceLinkSentTime } from './workspace-app-box-helpers';
import { extractSelectedMarkdownFromContainer, type MarkdownSelectionResult } from './markdownSelection';
import { MFE_TEXT_HANDOFF_MAX_CHARS } from '../../utils/mfe-host-bridge';
import { translateAiError } from '../../utils/aiErrorMessages';

export function WorkspacePage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { conversationId: routeConversationId } = useParams<{ conversationId?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    capabilities,
    availability,
    models,
    selectedModel,
    activeConversation,
    messages,
    isGenerating,
    sendMessage,
    regenerateResponse,
    selectConversation,
    registerNavigationGuard,
    previewModal,
    setPreviewModal,
    imageDialogRequest,
    setImageDialogRequest,
    openCreateImageDialog,
    ensureConversationId,
    setDraft,
    settings,
    composerProps,
  } = useWorkspaceChatComposer({
    onAddAiModel: (focus) =>
      guardUnsavedPane(
        t(
          'workspace.handoff.unsavedNavigate',
          'You have unsaved edits in the open application pane. Leaving this page will discard them.'
        ),
        () => navigate(`/settings/ai?focus=${focus}`)
      ),
  });

  const [copiedId, setCopiedId] = useState<string | null>(null);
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

  // Issue #81 Part D (Part 1.2, L4, L5, L8, L10e, L10f): Generic imageReceiver cover wiring (zero hardcoded App names)
  const isViLocale = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const [coverStatusByKey, setCoverStatusByKey] = useState<Record<string, ChatImageCoverStatus>>({});
  const [coverUndoByKey, setCoverUndoByKey] = useState<Record<string, CoverUndoPayload>>({});
  const coverIdemKeyByKeyRef = useRef<Record<string, string>>({});
  const [pendingCoverChoice, setPendingCoverChoice] = useState<{
    key: string;
    dataUrl: string;
    alt: string;
    idempotencySeed: string;
  } | null>(null);

  const linkedImageTargets: ImageReceiverTarget[] = (() => {
    const receiversBySlug = new Map(
      (capabilities?.apps ?? [])
        .filter((a) => Boolean(a.entryRoute && a.imageReceiver?.enabled))
        .map((a) => [a.slug, a] as const)
    );
    const seen = new Set<string>();
    const targets: ImageReceiverTarget[] = [];
    for (const items of Object.values(linksByMessage)) {
      for (const item of items) {
        const app = receiversBySlug.get(item.appSlug);
        if (!app || !app.imageReceiver || !app.entryRoute) continue;
        const dedupKey = `${item.appSlug}:${item.itemId}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        targets.push({
          appSlug: app.slug,
          entryRoute: app.entryRoute,
          routeTemplate: app.imageReceiver.routeTemplate,
          publishRouteTemplate: app.imageReceiver.publishRouteTemplate ?? null,
          itemId: item.itemId,
          itemTitle: item.title,
          openSubPathTemplate: item.openSubPathTemplate,
        });
      }
    }
    return targets;
  })();

  const defaultCoverLabel = (() => {
    const firstApp = (capabilities?.apps ?? []).find((a) => Boolean(a.imageReceiver?.enabled));
    if (!firstApp?.imageReceiver?.label) return isViLocale ? 'Dùng làm ảnh đại diện' : 'Use as cover';
    return isViLocale ? firstApp.imageReceiver.label.vi : firstApp.imageReceiver.label.en;
  })();

  const executeCoverAttach = useCallback(
    async (
      key: string,
      dataUrl: string,
      alt: string,
      idempotencySeed: string,
      target: ImageReceiverTarget
    ) => {
      // L4(b): Reuse one stable Idempotency-Key across retries of the same press; mint a fresh key after success or Undo!
      const idemSlot = `${key}:${target.itemId}`;
      let idemKey = coverIdemKeyByKeyRef.current[idemSlot];
      if (!idemKey) {
        const rand = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID().slice(0, 8) : String(Date.now());
        idemKey = `cov_${idempotencySeed.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 36)}_${target.itemId.slice(0, 24)}_${rand}`;
        coverIdemKeyByKeyRef.current[idemSlot] = idemKey;
      }
      setCoverStatusByKey((prev) => ({ ...prev, [key]: { phase: 'saving' } }));
      try {
        const res = await runUseAsCoverFlow({
          dataUrl,
          alt,
          idempotencyKey: idemKey,
          target,
          isVi: isViLocale,
          onPhase: (phase) => setCoverStatusByKey((prev) => ({ ...prev, [key]: { phase } })),
        });
        if (res.ok) {
          // Clear stable key after success so any future press gets a brand-new key
          delete coverIdemKeyByKeyRef.current[idemSlot];
          setCoverUndoByKey((prev) => ({ ...prev, [key]: res.undo }));
          setCoverStatusByKey((prev) => ({
            ...prev,
            [key]: {
              phase: res.published ? 'done_published' : 'done_draft',
              itemUrl: res.itemUrl,
              canUndo: true,
            },
          }));
        } else if (res.storageNeeded) {
          setCoverStatusByKey((prev) => ({
            ...prev,
            [key]: {
              phase: 'storage_needed',
              message: res.message,
              canManageStorage: settings !== null,
            },
          }));
        } else {
          setCoverStatusByKey((prev) => ({
            ...prev,
            [key]: {
              phase: 'error',
              message: res.message,
            },
          }));
        }
      } catch {
        setCoverStatusByKey((prev) => ({
          ...prev,
          [key]: {
            phase: 'error',
            message: isViLocale
              ? 'Mất kết nối trong lúc gắn ảnh đại diện. Vui lòng thử lại.'
              : 'Connection dropped while setting the cover image. Please try again.',
          },
        }));
      }
    },
    [isViLocale, settings]
  );

  const handleRequestUseAsCover = useCallback(
    (key: string, dataUrl: string, alt: string, idempotencySeed: string) => {
      if (linkedImageTargets.length === 0) return;
      if (linkedImageTargets.length === 1) {
        void executeCoverAttach(key, dataUrl, alt, idempotencySeed, linkedImageTargets[0]!);
      } else {
        setPendingCoverChoice({ key, dataUrl, alt, idempotencySeed });
      }
    },
    [linkedImageTargets, executeCoverAttach]
  );

  const handleUndoCover = useCallback(
    async (key: string) => {
      const undo = coverUndoByKey[key];
      if (!undo) return;
      const res = await runUndoCoverFlow(undo, isViLocale);
      if (res.ok) {
        delete coverIdemKeyByKeyRef.current[`${key}:${undo.itemId}`];
        setCoverUndoByKey((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        // L10(f): Show one-line confirmation that uploaded picture stays in Media and remains public
        setCoverStatusByKey((prev) => ({
          ...prev,
          [key]: {
            phase: 'undone',
            message: res.message,
          },
        }));
      } else {
        // L8: Surface 409 COVER_CHANGED_CONCURRENTLY or network error clearly on screen!
        setCoverStatusByKey((prev) => ({
          ...prev,
          [key]: {
            phase: 'error',
            message: res.message,
          },
        }));
      }
    },
    [coverUndoByKey, isViLocale]
  );

  const handleTurnOnStorageFromChat = useCallback(async () => {
    const res = await launchTurnOnImageStorageFlow(isViLocale);
    if (res.ok && res.action === 'executor_upgrade_required') {
      navigate(res.updatesPath);
    }
  }, [isViLocale, navigate]);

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
    [t, clearDirtySentinelIfPresent, setPendingGuardAction, setPaneDirty, setHandoffSession]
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
      navigate('/workspace', { replace: true });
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

  const hasThread = Boolean(activeConversation) || messages.length > 0;

  return (
    /* Horizontal flex container: primary chat column + future right-side component pane */
    <div className="flex-1 flex min-h-0 w-full bg-[var(--ws-bg)]">
      {/* Primary Chat Pane (owns its own edge-flush vertical scrollbar) */}
      <div className="flex-1 min-w-0 flex flex-col min-h-0 relative">
        <WorkspaceAvailabilityNotice
          onNavigateAppStore={() =>
            guardUnsavedPane(
              t(
                'workspace.handoff.unsavedNavigate',
                'You have unsaved edits in the open application pane. Leaving this page will discard them.'
              ),
              () => navigate('/apps/store')
            )
          }
        />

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
                        {msg.image_attachment && activeConversation?.id ? (
                          <ChatImageCard
                            conversationId={activeConversation.id}
                            attachment={msg.image_attachment}
                            canManageAiSettings={settings !== null}
                            onEditAndRemake={(prompt, aspectRatio) =>
                              openCreateImageDialog({
                                requestText: '',
                                initialPrompt: prompt,
                                initialAspectRatio: aspectRatio,
                              })
                            }
                            onGoToAiSettings={() => navigate('/settings/ai')}
                            onGoToAiUsage={() => navigate('/settings/ai?tab=usage')}
                            hasLinkedImageTarget={linkedImageTargets.length > 0}
                            coverButtonLabel={defaultCoverLabel}
                            coverStatus={coverStatusByKey[`img:${msg.id}`]}
                            onUseAsCover={({ dataUrl, alt, jobId }) =>
                              handleRequestUseAsCover(`img:${msg.id}`, dataUrl, alt, jobId)
                            }
                            onUndoCover={() => void handleUndoCover(`img:${msg.id}`)}
                            onOpenLinkedItem={(url) => navigate(url)}
                            onTurnOnStorage={() => void handleTurnOnStorageFromChat()}
                          />
                        ) : msg.content ? (
                          <SafeMarkdown
                            content={msg.content}
                            isStreaming={msg.status === 'streaming'}
                            hasLinkedImageTarget={linkedImageTargets.length > 0}
                            coverButtonLabel={defaultCoverLabel}
                            getCoverStatus={(svgIdx) => coverStatusByKey[`svg:${msg.id}:${svgIdx}`]}
                            onUseSvgAsCover={({ dataUrl, alt, svgIndex }) =>
                              handleRequestUseAsCover(
                                `svg:${msg.id}:${svgIndex}`,
                                dataUrl,
                                alt,
                                `svg-${msg.id}-${svgIndex}`
                              )
                            }
                            onUndoCover={(svgIdx) => void handleUndoCover(`svg:${msg.id}:${svgIdx}`)}
                            onOpenLinkedItem={(url) => navigate(url)}
                            onTurnOnStorage={() => void handleTurnOnStorageFromChat()}
                          />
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
                      {/* A17: Omit Copy and Regenerate on picture messages (they have Download and Edit & make again on the card) */}
                      {msg.status !== 'streaming' && !msg.image_attachment && (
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
              <WorkspaceStreamErrorBanner
                onGoToAiSettings={() =>
                  guardUnsavedPane(
                    t(
                      'workspace.handoff.unsavedNavigate',
                      'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                    ),
                    () => navigate('/settings/ai')
                  )
                }
                onGoToAiUsage={() =>
                  guardUnsavedPane(
                    t(
                      'workspace.handoff.unsavedNavigate',
                      'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                    ),
                    () => setSearchParams({ panel: 'usage' })
                  )
                }
              />

              <WorkspaceComposer {...composerProps} />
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

              <WorkspaceStreamErrorBanner
                className="w-full max-w-[760px] mx-auto mb-3 text-left rounded-[12px] border border-red-300/70 dark:border-red-800/70 bg-red-50/80 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-3"
                onGoToAiSettings={() =>
                  guardUnsavedPane(
                    t(
                      'workspace.handoff.unsavedNavigate',
                      'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                    ),
                    () => navigate('/settings/ai')
                  )
                }
                onGoToAiUsage={() =>
                  guardUnsavedPane(
                    t(
                      'workspace.handoff.unsavedNavigate',
                      'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                    ),
                    () => setSearchParams({ panel: 'usage' })
                  )
                }
              />

              <WorkspaceComposer {...composerProps} />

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

      {/* Part 1.2: Multi-article cover target picker when >1 linked article exists */}
      {pendingCoverChoice && (
        <div
          role="dialog"
          aria-modal="true"
          data-testid="cover-target-picker-modal"
          className="fixed inset-0 z-[90] flex items-center justify-center bg-black/45 p-4"
          onClick={() => setPendingCoverChoice(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 shadow-xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-[var(--ws-ink)]">
              {isViLocale ? 'Chọn bài viết để gắn ảnh đại diện' : 'Choose an article for this cover'}
            </h3>
            <div className="space-y-2 max-h-64 overflow-y-auto">
              {linkedImageTargets.map((target) => (
                <button
                  key={`${target.appSlug}:${target.itemId}`}
                  type="button"
                  onClick={() => {
                    const choice = pendingCoverChoice;
                    setPendingCoverChoice(null);
                    void executeCoverAttach(
                      choice.key,
                      choice.dataUrl,
                      choice.alt,
                      choice.idempotencySeed,
                      target
                    );
                  }}
                  className="w-full text-left px-3 py-2.5 rounded-xl border border-[var(--ws-line)] hover:bg-[var(--ws-hover)] text-sm text-[var(--ws-ink)] transition-colors"
                >
                  {target.itemTitle}
                </button>
              ))}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setPendingCoverChoice(null)}
                className="px-3 py-1.5 rounded-lg text-sm text-[var(--ws-muted)] hover:text-[var(--ws-ink)]"
              >
                {isViLocale ? 'Hủy' : 'Cancel'}
              </button>
            </div>
          </div>
        </div>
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
      <WorkspacePreviewNoticeDialog
        title={previewModal}
        onClose={() => setPreviewModal(null)}
      />

      {/* Chat Image Creation Dialog */}
      <ChatImageDialog
        open={imageDialogRequest !== null}
        conversationId={activeConversation?.id ?? null}
        initialRequestText={imageDialogRequest?.requestText ?? ''}
        initialPrompt={imageDialogRequest?.initialPrompt}
        initialAspectRatio={imageDialogRequest?.initialAspectRatio}
        selectedTextModel={selectedModel}
        canManageAiSettings={settings !== null}
        onEnsureConversation={ensureConversationId}
        onClose={() => setImageDialogRequest(null)}
        onAnswerInTextOnly={(text) => {
          setDraft('');
          void sendMessage(text);
        }}
        onImageStarted={(convId) => {
          setDraft('');
          void selectConversation(convId);
        }}
        onGoToAiSettings={() => navigate('/settings/ai')}
        onGoToAiUsage={() => navigate('/settings/ai?tab=usage')}
      />
    </div>
  );
}

export default WorkspacePage;

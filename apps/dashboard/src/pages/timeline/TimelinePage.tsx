import { Select, UI_ICON_STROKE, useToast } from '@webbios/ui';
import { ApiHttpError } from '@webbios/sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  CornerDownRight,
  Maximize2,
  MessageCircle,
  RefreshCw,
  ShoppingBag,
  Sparkles,
  UserPlus,
  X,
} from 'lucide-react';
import { useAuth } from '../../App';
import { useTimeline } from '../../contexts/TimelineContext';
import {
  createActionIdempotencyKey,
  findOldestDoneAt,
  mergeRefreshPreservingOlderPages,
  timelineService,
  type AppFeedDescriptor,
  type TimelineFeedItem,
  type TimelineItemActionBinding,
  type TimelinePerson,
} from '../../services/timelineService';
import type {
  WorkspaceActivityFeedAction,
  WorkspaceActivityFeedLocalizedText,
} from '../../services/aiWorkspaceService';
import { SafeMarkdown } from '../workspace/SafeMarkdown';
import { WorkspaceComposer } from '../workspace/WorkspaceComposer';
import { ChatImageCard } from '../workspace/ChatImageCard';
import { ChatImageDialog } from '../workspace/ChatImageDialog';
import {
  useWorkspaceChatComposer,
  WorkspaceAvailabilityNotice,
  WorkspacePreviewNoticeDialog,
  WorkspaceStreamErrorBanner,
} from '../workspace/WorkspaceChatParts';
import { translateAiError } from '../../utils/aiErrorMessages';
import {
  formatDraftSavedTime,
  getGreetingDisplayName,
  getPersonFullName,
  getPersonInitials,
} from '../../utils/personPresentation';

const INITIAL_SECTION_LIMIT = 5;
const INITIAL_LOOKBACK_DAYS = 7;
const MAX_LOOKBACK_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const FOCUS_RELOAD_MIN_MS = 60_000;
const REVERSE_TOAST_DURATION_MS = 10_000;

interface SourceCursorState {
  oldestDoneAt: string | null;
  windowSinceIso: string;
  truncated: boolean;
  reachedMaxLookback: boolean;
}

interface ActionMessageContext {
  item: TimelineFeedItem;
  binding: TimelineItemActionBinding;
}

interface ReverseActionNotice {
  message: string;
  actionLabel: string;
  appSlug: string;
  itemId: string;
  reverseAction: WorkspaceActivityFeedAction;
  expiresAt: number;
}

function getLangKey(lang: string | undefined): 'vi' | 'en' {
  return (lang || '').toLowerCase().startsWith('vi') ? 'vi' : 'en';
}

function pickText(
  val: string | WorkspaceActivityFeedLocalizedText | null | undefined,
  lang: 'vi' | 'en'
): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  return val[lang] || val.en || val.vi || '';
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatStepTimestamp(stepIso: string, lang: 'vi' | 'en'): string {
  const d = new Date(stepIso);
  if (!Number.isFinite(d.getTime())) return '';
  const clock = formatClock(stepIso);
  const todayKey = getLocalDayKey(new Date().toISOString());
  const stepDayKey = getLocalDayKey(stepIso);
  if (stepDayKey === todayKey) return clock;
  const datePart = new Intl.DateTimeFormat(lang === 'vi' ? 'vi-VN' : 'en-US', {
    day: '2-digit',
    month: '2-digit',
  }).format(d);
  return `${datePart} ${clock}`;
}

function getItemTitle(item: TimelineFeedItem, lang: 'vi' | 'en'): string {
  return pickText(item.titleLocalized, lang) || item.title;
}

function getLocalDayKey(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatDayHeading(
  dayKey: string,
  lang: 'vi' | 'en',
  todayLabel: string,
  yesterdayLabel: string
): string {
  const now = new Date();
  const todayKey = getLocalDayKey(now.toISOString());
  if (dayKey === todayKey) return todayLabel;
  const yest = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  if (dayKey === getLocalDayKey(yest.toISOString())) return yesterdayLabel;
  const [y, m, d] = dayKey.split('-').map(Number);
  if (y && m && d) {
    const dt = new Date(y, m - 1, d);
    return new Intl.DateTimeFormat(lang === 'vi' ? 'vi-VN' : 'en-US', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    }).format(dt);
  }
  return dayKey;
}

function getGreetingKey(): string {
  const h = new Date().getHours();
  if (h < 12) return 'timeline.greetingMorning';
  if (h < 18) return 'timeline.greetingAfternoon';
  return 'timeline.greetingEvening';
}

const AVATAR_COLORS = ['#176ac4', '#0f766e', '#a8446b', '#5b6b2f', '#7c3aed', '#b45309'];
function getAvatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

export function TimelinePage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { user, permissions } = useAuth();
  const { showToast } = useToast();
  const lang = getLangKey(i18n.resolvedLanguage || i18n.language);
  const isOwner = user?.role === 'owner';

  const {
    setNeedsYouCount,
    feedApps,
    sidebarFilter,
    setSidebarFilter,
    clearSidebarFilter,
  } = useTimeline();

  const [showInlineChat, setShowInlineChat] = useState(false);
  const inlineChatLogRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const {
    capabilities,
    availability,
    activeConversation,
    messages,
    isGenerating,
    startNewChat,
    selectConversation,
    detachConversationKeepModel,
    refreshWorkspace,
    sendMessage,
    previewModal,
    setPreviewModal,
    imageDialogRequest,
    setImageDialogRequest,
    openCreateImageDialog,
    ensureConversationId,
    composerProps,
  } = useWorkspaceChatComposer({
    onAddAiModel: (focus) => navigate(`/settings/ai?focus=${focus}`),
    // U3 + T6: Always start a brand-new conversation when sending from Timeline with inline chat
    // closed (even if an older conversation finished streaming in the background), while keeping
    // the user's chosen model!
    onBeforeSend: () => {
      if (!showInlineChat) {
        if (activeConversation) {
          detachConversationKeepModel();
        }
        setShowInlineChat(true);
      }
    },
  });

  // U3 + T6: Detach any previously open conversation once when landing on `/` without inline chat open
  const detachedOnMountRef = useRef(false);
  useEffect(() => {
    if (detachedOnMountRef.current) return;
    detachedOnMountRef.current = true;
    if (!showInlineChat && activeConversation && !isGenerating) {
      detachConversationKeepModel();
    }
  }, [activeConversation, detachConversationKeepModel, isGenerating, showInlineChat]);

  // Per-source items, per-source cursors (U1), & loading/error state
  const [sourceItems, setSourceItems] = useState<Record<string, TimelineFeedItem[]>>({});
  const [sourceErrors, setSourceErrors] = useState<Record<string, string>>({});
  const [sourceCursors, setSourceCursors] = useState<Record<string, SourceCursorState>>({});
  const sourceCursorsRef = useRef<Record<string, SourceCursorState>>({});
  const [loadedSources, setLoadedSources] = useState<Record<string, boolean>>({});
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);

  const updateSourceCursor = useCallback((slug: string, next: SourceCursorState) => {
    sourceCursorsRef.current = { ...sourceCursorsRef.current, [slug]: next };
    setSourceCursors((prev) => ({ ...prev, [slug]: next }));
  }, []);

  // Resolved people map (userId -> TimelinePerson)
  const [peopleById, setPeopleById] = useState<Record<string, TimelinePerson>>({});
  const requestedPeopleRef = useRef<Set<string>>(new Set());

  // UI view state (preserved across reloads)
  const [personFilter, setPersonFilter] = useState<'all' | 'me' | 'staff' | 'ai'>('all');
  const [appFilter, setAppFilter] = useState<string>('');
  const [openItemUid, setOpenItemUid] = useState<string | null>(null);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [showAllNeeds, setShowAllNeeds] = useState(false);
  const [showAllInProgress, setShowAllInProgress] = useState(false);

  // `Nhờ sửa` message mode (completely separate from AI chat draft!)
  const [actionMessageCtx, setActionMessageCtx] = useState<ActionMessageContext | null>(null);
  const [actionMessageText, setActionMessageText] = useState('');
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [reverseNotice, setReverseNotice] = useState<ReverseActionNotice | null>(null);

  const lastHiddenAtRef = useRef<number | null>(null);
  const feedAppsBySlug = useMemo(
    () => new Map<string, AppFeedDescriptor>(feedApps.map((a) => [a.slug, a])),
    [feedApps]
  );

  const hasPerm = useCallback(
    (perm: string) => {
      if (isOwner || permissions.includes('*')) return true;
      return permissions.includes(perm);
    },
    [isOwner, permissions]
  );

  const coreLabel = t('timeline.filters.coreSystem', 'System');

  const capabilitiesReady = capabilities !== null;
  const capabilitiesFailed = capabilities === null && availability !== 'loading';

  const fetchCoreSource = useCallback(
    async (opts?: { since?: string; before?: string; append?: boolean }) => {
      const since =
        opts?.since ?? new Date(Date.now() - INITIAL_LOOKBACK_DAYS * DAY_MS).toISOString();
      try {
        const res = await timelineService.fetchCoreTimeline({
          since,
          before: opts?.before,
          limit: 100,
          coreLabel,
        });
        setSourceItems((prev) => {
          const existing = prev.core ?? [];
          if (opts?.append) {
            const seen = new Set(existing.map((i) => i.uid));
            return { ...prev, core: [...existing, ...res.items.filter((i) => !seen.has(i.uid))] };
          }
          return {
            ...prev,
            core: mergeRefreshPreservingOlderPages(existing, res.items, since, res.truncated),
          };
        });
        const prevCursor = sourceCursorsRef.current.core;
        const pageOldestDone = findOldestDoneAt(res.items);
        if (opts?.append) {
          const maxFloorMs = Date.now() - MAX_LOOKBACK_DAYS * DAY_MS;
          const reachedMax = !res.truncated && Date.parse(since) <= maxFloorMs + 60_000;
          updateSourceCursor('core', {
            oldestDoneAt: pageOldestDone ?? prevCursor?.oldestDoneAt ?? null,
            windowSinceIso: since,
            truncated: res.truncated,
            reachedMaxLookback: reachedMax,
          });
        } else if (!prevCursor) {
          updateSourceCursor('core', {
            oldestDoneAt: pageOldestDone,
            windowSinceIso: since,
            truncated: res.truncated,
            reachedMaxLookback: false,
          });
        }
        setSourceErrors((prev) => {
          if (!prev.core) return prev;
          const next = { ...prev };
          delete next.core;
          return next;
        });
      } catch {
        setSourceErrors((prev) => ({ ...prev, core: coreLabel }));
      } finally {
        setLoadedSources((prev) => (prev.core ? prev : { ...prev, core: true }));
      }
    },
    [coreLabel, updateSourceCursor]
  );

  const fetchAppSource = useCallback(
    async (app: AppFeedDescriptor, opts?: { since?: string; before?: string; append?: boolean }) => {
      const since =
        opts?.since ?? new Date(Date.now() - INITIAL_LOOKBACK_DAYS * DAY_MS).toISOString();
      try {
        const res = await timelineService.fetchAppActivityFeed(app, {
          since,
          before: opts?.before,
          limit: 100,
        });
        setSourceItems((prev) => {
          const existing = prev[app.slug] ?? [];
          if (opts?.append) {
            const seen = new Set(existing.map((i) => i.uid));
            return { ...prev, [app.slug]: [...existing, ...res.items.filter((i) => !seen.has(i.uid))] };
          }
          return {
            ...prev,
            [app.slug]: mergeRefreshPreservingOlderPages(existing, res.items, since, res.truncated),
          };
        });
        const prevCursor = sourceCursorsRef.current[app.slug];
        const pageOldestDone = findOldestDoneAt(res.items);
        if (opts?.append) {
          const maxFloorMs = Date.now() - MAX_LOOKBACK_DAYS * DAY_MS;
          const reachedMax = !res.truncated && Date.parse(since) <= maxFloorMs + 60_000;
          updateSourceCursor(app.slug, {
            oldestDoneAt: pageOldestDone ?? prevCursor?.oldestDoneAt ?? null,
            windowSinceIso: since,
            truncated: res.truncated,
            reachedMaxLookback: reachedMax,
          });
        } else if (!prevCursor) {
          updateSourceCursor(app.slug, {
            oldestDoneAt: pageOldestDone,
            windowSinceIso: since,
            truncated: res.truncated,
            reachedMaxLookback: false,
          });
        }
        setSourceErrors((prev) => {
          if (!prev[app.slug]) return prev;
          const next = { ...prev };
          delete next[app.slug];
          return next;
        });
      } catch {
        setSourceErrors((prev) => ({ ...prev, [app.slug]: app.name }));
      } finally {
        setLoadedSources((prev) => (prev[app.slug] ? prev : { ...prev, [app.slug]: true }));
      }
    },
    [updateSourceCursor]
  );

  const reloadAllSources = useCallback(async () => {
    const tasks: Promise<void>[] = [
      fetchCoreSource(),
      ...feedApps.map((app) => fetchAppSource(app)),
    ];
    await Promise.allSettled(tasks);
  }, [feedApps, fetchAppSource, fetchCoreSource]);

  // U2: Always load Core events immediately (even if capabilities fails!)
  useEffect(() => {
    void fetchCoreSource();
  }, [fetchCoreSource]);

  // Load App feeds once capabilities arrive
  useEffect(() => {
    if (!capabilitiesReady || feedApps.length === 0) return;
    void Promise.allSettled(feedApps.map((app) => fetchAppSource(app)));
  }, [capabilitiesReady, feedApps, fetchAppSource]);

  // Reload when window regains focus after > 60s away (no polling timer!)
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        lastHiddenAtRef.current = Date.now();
      } else if (document.visibilityState === 'visible') {
        const hiddenAt = lastHiddenAtRef.current;
        if (hiddenAt && Date.now() - hiddenAt > FOCUS_RELOAD_MIN_MS) {
          void reloadAllSources();
        }
        lastHiddenAtRef.current = null;
      }
    };
    const onBlur = () => {
      if (!lastHiddenAtRef.current) lastHiddenAtRef.current = Date.now();
    };
    const onFocus = () => {
      const hiddenAt = lastHiddenAtRef.current;
      if (hiddenAt && Date.now() - hiddenAt > FOCUS_RELOAD_MIN_MS) {
        void reloadAllSources();
      }
      lastHiddenAtRef.current = null;
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, [reloadAllSources]);

  // Escape closes detail pane or cancels `Nhờ sửa` context
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (openItemUid) {
          setOpenItemUid(null);
        } else if (actionMessageCtx) {
          setActionMessageCtx(null);
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [openItemUid, actionMessageCtx]);

  // Auto-dismiss 10-second reverse action notice
  useEffect(() => {
    if (!reverseNotice) return;
    const remaining = Math.max(0, reverseNotice.expiresAt - Date.now());
    const timer = window.setTimeout(() => setReverseNotice(null), remaining);
    return () => window.clearTimeout(timer);
  }, [reverseNotice]);

  // Auto-scroll inline chat log as tokens stream
  useEffect(() => {
    if (showInlineChat && inlineChatLogRef.current) {
      inlineChatLogRef.current.scrollTop = inlineChatLogRef.current.scrollHeight;
    }
  }, [showInlineChat, messages, isGenerating]);

  // Flatten all items from active sources
  const allItems = useMemo<TimelineFeedItem[]>(() => {
    const activeSlugs = new Set<string>(['core', ...feedApps.map((a) => a.slug)]);
    const list: TimelineFeedItem[] = [];
    for (const [slug, items] of Object.entries(sourceItems)) {
      if (activeSlugs.has(slug)) {
        list.push(...items);
      }
    }
    return list;
  }, [sourceItems, feedApps]);

  // Resolve unknown user IDs via `/v1/admin/timeline/people?ids=...`
  useEffect(() => {
    const missing: string[] = [];
    for (const item of allItems) {
      const ids = [
        item.actorUserId,
        item.onBehalfOfUserId,
        ...item.steps.map((s) => s.actorUserId),
      ];
      for (const id of ids) {
        if (id && id !== user?.id && !peopleById[id] && !requestedPeopleRef.current.has(id)) {
          requestedPeopleRef.current.add(id);
          missing.push(id);
        }
      }
    }
    if (missing.length === 0) return;
    const chunks: string[][] = [];
    for (let i = 0; i < missing.length; i += 50) {
      chunks.push(missing.slice(i, i + 50));
    }
    Promise.all(chunks.map((chunk) => timelineService.fetchPeopleByIds(chunk)))
      .then((results) => {
        const merged: Record<string, TimelinePerson> = {};
        for (const list of results) {
          for (const p of list) {
            merged[p.id] = p;
          }
        }
        if (Object.keys(merged).length > 0) {
          setPeopleById((prev) => ({ ...prev, ...merged }));
        }
      })
      .catch(() => {
        // Non-fatal: UI falls back to "Người dùng khác"
      });
  }, [allItems, peopleById, user?.id]);

  // Partition items into the 3 sections
  const needsYouItems = useMemo(() => {
    return allItems
      .filter((i) => i.state === 'needs_you')
      .sort((a, b) => a.at.localeCompare(b.at)); // oldest first per 6.2
  }, [allItems]);

  const inProgressItems = useMemo(() => {
    return allItems
      .filter((i) => i.state === 'in_progress')
      .sort((a, b) => b.at.localeCompare(a.at));
  }, [allItems]);

  const doneItemsAll = useMemo(() => {
    const rawDone = allItems
      .filter((i) => i.state === 'done')
      .sort((a, b) => b.at.localeCompare(a.at));
    // T3: Deduplicate App `done` items per (sourceSlug, id, localDayKey) keeping the latest event
    const seenPerLocalDay = new Set<string>();
    const deduped: TimelineFeedItem[] = [];
    for (const item of rawDone) {
      if (item.sourceSlug !== 'core') {
        const key = `${item.sourceSlug}:${item.id}:${getLocalDayKey(item.at)}`;
        if (seenPerLocalDay.has(key)) continue;
        seenPerLocalDay.add(key);
      }
      deduped.push(item);
    }
    return deduped;
  }, [allItems]);

  // Sync needsYouCount to left menu badge
  useEffect(() => {
    setNeedsYouCount(needsYouItems.length);
  }, [needsYouItems.length, setNeedsYouCount]);

  // Does any item have aiAssisted=true? (controls whether AI filter pill is shown)
  const hasAiItems = useMemo(() => allItems.some((i) => i.aiAssisted), [allItems]);

  // Apply sidebar filter + done filters
  const matchesFilters = useCallback(
    (item: TimelineFeedItem): boolean => {
      if (sidebarFilter.kind === 'person') {
        if (item.actorUserId !== sidebarFilter.id && item.onBehalfOfUserId !== sidebarFilter.id) {
          return false;
        }
      } else if (sidebarFilter.kind === 'app') {
        if (item.sourceSlug !== sidebarFilter.slug) return false;
      }

      if (appFilter) {
        if (appFilter === 'core') {
          if (item.sourceSlug !== 'core') return false;
        } else if (item.sourceSlug !== appFilter) {
          return false;
        }
      }

      if (personFilter === 'me') {
        if (item.actorUserId !== user?.id) return false;
      } else if (personFilter === 'staff') {
        if (!item.actorUserId || item.actorUserId === user?.id) return false;
      } else if (personFilter === 'ai') {
        if (!item.aiAssisted) return false;
      }
      return true;
    },
    [sidebarFilter, appFilter, personFilter, user?.id]
  );

  const filteredInProgress = useMemo(
    () => inProgressItems.filter(matchesFilters),
    [inProgressItems, matchesFilters]
  );

  const filteredDone = useMemo(
    () => doneItemsAll.filter(matchesFilters),
    [doneItemsAll, matchesFilters]
  );

  const groupedDoneByDay = useMemo(() => {
    const map = new Map<string, TimelineFeedItem[]>();
    for (const item of filteredDone) {
      const dk = getLocalDayKey(item.at);
      if (!map.has(dk)) map.set(dk, []);
      map.get(dk)!.push(item);
    }
    return Array.from(map.entries());
  }, [filteredDone]);

  const openItem = useMemo(
    () => (openItemUid ? allItems.find((i) => i.uid === openItemUid) ?? null : null),
    [allItems, openItemUid]
  );

  const resolveActorName = useCallback(
    (actorUserId: string | null, capitalize = true): string => {
      if (!actorUserId) return '';
      if (actorUserId === user?.id) {
        return capitalize
          ? t('timeline.people.you', 'You')
          : t('timeline.people.youLower', 'you');
      }
      const p = peopleById[actorUserId];
      if (p?.displayName) return p.displayName;
      return t('timeline.people.otherUser', 'Another user');
    },
    [peopleById, t, user?.id]
  );

  const myFullName = useMemo(() => getPersonFullName(user), [user]);

  const myDisplayName = useMemo(
    () => getGreetingDisplayName(user, lang, t('timeline.people.you', 'You')),
    [user, lang, t]
  );

  const resolveActorInitials = useCallback(
    (actorUserId: string | null | undefined, fallbackName: string): string => {
      if (actorUserId && user?.id && actorUserId === user.id) {
        return getPersonInitials(myFullName || myDisplayName || fallbackName);
      }
      if (actorUserId) {
        const person = peopleById[actorUserId];
        if (person?.displayName) return getPersonInitials(person.displayName);
      }
      return getPersonInitials(fallbackName);
    },
    [myFullName, myDisplayName, peopleById, user?.id]
  );

  // Execute an App action (either direct or with message)
  const runFeedAction = async (
      item: TimelineFeedItem,
      binding: TimelineItemActionBinding,
      messageText?: string
    ) => {
      const key = `${item.sourceSlug}:${item.id}:${binding.id}`;
      if (busyActionKey === key) return;
      setBusyActionKey(key);

      const appDesc = feedAppsBySlug.get(item.sourceSlug);
      const idempotencyKey = createActionIdempotencyKey(item.sourceSlug, item.id, binding.id);

      try {
        await timelineService.executeFeedAction({
          appSlug: item.sourceSlug,
          itemId: item.id,
          action: binding.manifestAction,
          body: binding.body,
          message: messageText,
          idempotencyKey,
        });

        // Show confirmation ONLY after App confirms 2xx
        const doneMsg = pickText(binding.manifestAction.done, lang);
        const revId = binding.manifestAction.reverseActionId;
        const reverseDef = revId
          ? appDesc?.activityFeed.actions.find((a) => a.id === revId)
          : undefined;

        if (reverseDef && appDesc) {
          setReverseNotice({
            message: doneMsg,
            actionLabel: pickText(reverseDef.label, lang),
            appSlug: item.sourceSlug,
            itemId: item.id,
            reverseAction: reverseDef,
            expiresAt: Date.now() + REVERSE_TOAST_DURATION_MS,
          });
        } else {
          showToast('success', doneMsg);
        }

        if (openItemUid === item.uid) {
          setOpenItemUid(null);
        }
        if (actionMessageCtx?.item.uid === item.uid) {
          setActionMessageCtx(null);
          setActionMessageText('');
        }

        if (appDesc) {
          await fetchAppSource(appDesc);
        }
      } catch (err) {
        const is409 =
          (err instanceof ApiHttpError && err.status === 409) ||
          (typeof (err as { status?: unknown })?.status === 'number' &&
            (err as { status: number }).status === 409);

        if (is409) {
          showToast(
            'error',
            t(
              'timeline.errors.conflict409',
              'This item was just changed. Review the latest version before approving.'
            )
          );
        } else {
          showToast(
            'error',
            t('timeline.errors.actionFailed', 'Action could not be completed. Please try again.')
          );
        }
        // T8: Always reload that App's feed after EVERY failed action (e.g. lost response after publish)
        if (appDesc) {
          await fetchAppSource(appDesc);
        }
      } finally {
        setBusyActionKey(null);
      }
    };

  const handleReverseNoticeClick = async () => {
    if (!reverseNotice) return;
    const notice = reverseNotice;
    setReverseNotice(null);
    const appDesc = feedAppsBySlug.get(notice.appSlug);
    const idempotencyKey = createActionIdempotencyKey(
      notice.appSlug,
      notice.itemId,
      notice.reverseAction.id
    );
    try {
      await timelineService.executeFeedAction({
        appSlug: notice.appSlug,
        itemId: notice.itemId,
        action: notice.reverseAction,
        body: {},
        idempotencyKey,
      });
      showToast('success', pickText(notice.reverseAction.done, lang));
    } catch {
      showToast(
        'error',
        t('timeline.errors.actionFailed', 'Action could not be completed. Please try again.')
      );
    } finally {
      if (appDesc) {
        await fetchAppSource(appDesc);
      }
    }
  };

  const handleActionClick = (item: TimelineFeedItem, binding: TimelineItemActionBinding) => {
    if (binding.manifestAction.input === 'message') {
      setActionMessageCtx({ item, binding });
      setActionMessageText('');
      if (window.innerWidth <= 860) {
        setOpenItemUid(null);
      }
      window.setTimeout(() => composerInputRef.current?.focus(), 20);
      return;
    }
    void runFeedAction(item, binding);
  };

  const handleOpenInApp = (item: TimelineFeedItem) => {
    if (!item.entryRoute) return;
    const sub = item.openSubPathTemplate
      ? item.openSubPathTemplate.replace(':id', encodeURIComponent(item.id))
      : '';
    navigate(`${item.entryRoute}${sub}`);
  };

  const expectedSourceSlugs = useMemo(
    () => (capabilitiesReady ? ['core', ...feedApps.map((a) => a.slug)] : ['core']),
    [capabilitiesReady, feedApps]
  );
  const capabilitiesSettled = capabilitiesReady || capabilitiesFailed;
  const allSourcesSettled =
    capabilitiesSettled && expectedSourceSlugs.every((slug) => Boolean(loadedSources[slug]));
  const failedSources = Object.entries(sourceErrors);
  const hasAnyError = failedSources.length > 0 || capabilitiesFailed;
  const isFirstLoad = !allSourcesSettled;
  const isEmptyInstance = allSourcesSettled && !hasAnyError && allItems.length === 0;
  const canLoadMoreDays =
    allSourcesSettled &&
    expectedSourceSlugs.some((slug) => !sourceCursors[slug]?.reachedMaxLookback);

  // U1: Per-source cursor pagination up to 90 days.
  // - If a source's last page was truncated, continue from its oldest `done` item (no gap, no duplicate).
  // - Otherwise continue from the start of the period that was just asked for.
  const handleLoadEarlier = async () => {
    if (isLoadingEarlier) return;
    setIsLoadingEarlier(true);
    try {
      const nowMs = Date.now();
      const maxFloorMs = nowMs - MAX_LOOKBACK_DAYS * DAY_MS;
      const tasks: Promise<void>[] = [];

      const computeNextWindow = (slug: string): { since: string; before: string } | null => {
        const cur = sourceCursorsRef.current[slug];
        if (cur?.reachedMaxLookback) return null;
        let nextBeforeMs: number;
        if (cur?.truncated && cur.oldestDoneAt) {
          nextBeforeMs = Date.parse(cur.oldestDoneAt) - 1;
        } else if (cur?.windowSinceIso) {
          nextBeforeMs = Date.parse(cur.windowSinceIso) - 1;
        } else {
          nextBeforeMs = nowMs - INITIAL_LOOKBACK_DAYS * DAY_MS - 1;
        }
        if (!Number.isFinite(nextBeforeMs) || nextBeforeMs <= maxFloorMs) {
          updateSourceCursor(slug, {
            oldestDoneAt: cur?.oldestDoneAt ?? null,
            windowSinceIso: new Date(maxFloorMs).toISOString(),
            truncated: false,
            reachedMaxLookback: true,
          });
          return null;
        }
        const nextSinceMs = Math.max(maxFloorMs, nextBeforeMs - INITIAL_LOOKBACK_DAYS * DAY_MS);
        return {
          since: new Date(nextSinceMs).toISOString(),
          before: new Date(nextBeforeMs).toISOString(),
        };
      };

      const coreWin = computeNextWindow('core');
      if (coreWin) {
        tasks.push(fetchCoreSource({ since: coreWin.since, before: coreWin.before, append: true }));
      }
      for (const app of feedApps) {
        const appWin = computeNextWindow(app.slug);
        if (appWin) {
          tasks.push(fetchAppSource(app, { since: appWin.since, before: appWin.before, append: true }));
        }
      }
      await Promise.allSettled(tasks);
    } finally {
      setIsLoadingEarlier(false);
    }
  };

  const appFilterOptions = useMemo(() => {
    const opts = [
      { value: '', label: t('timeline.filters.allApps', 'All apps') },
      { value: 'core', label: coreLabel },
      ...feedApps.map((a) => ({ value: a.slug, label: a.name })),
    ];
    return opts;
  }, [coreLabel, feedApps, t]);

  const activeFilterHeadingSuffix = useMemo(() => {
    if (sidebarFilter.kind === 'person') {
      return `: ${resolveActorName(sidebarFilter.id)}`;
    }
    if (sidebarFilter.kind === 'app') {
      return `: ${feedAppsBySlug.get(sidebarFilter.slug)?.name || sidebarFilter.slug}`;
    }
    return '';
  }, [feedAppsBySlug, resolveActorName, sidebarFilter]);

  // T2: Never say "nothing waiting" while loading, slow, or when any source failed
  const summaryLine = useMemo(() => {
    if (isFirstLoad) {
      return t('timeline.summaryLoading', 'Loading your timeline…');
    }
    if (hasAnyError) {
      if (needsYouItems.length > 0 || inProgressItems.length > 0) {
        return t('timeline.summaryPartialWithNeeds', {
          need: needsYouItems.length,
          run: inProgressItems.length,
          defaultValue: `${needsYouItems.length} waiting for you, ${inProgressItems.length} in progress. Some sources could not be loaded.`,
        });
      }
      return t('timeline.summaryPartial', 'Some sources could not be loaded.');
    }
    if (isEmptyInstance) {
      return t(
        'timeline.summaryEmpty',
        'Nothing here yet. Pick an action to start, or type what you need.'
      );
    }
    if (needsYouItems.length > 0) {
      return t('timeline.summaryWithNeeds', {
        need: needsYouItems.length,
        run: inProgressItems.length,
        defaultValue: `${needsYouItems.length} waiting for you, ${inProgressItems.length} in progress.`,
      });
    }
    return t('timeline.summaryNoNeeds', {
      run: inProgressItems.length,
      defaultValue: `Nothing waiting for you. ${inProgressItems.length} in progress.`,
    });
  }, [hasAnyError, inProgressItems.length, isEmptyInstance, isFirstLoad, needsYouItems.length, t]);

  const isAiAvailable =
    availability === 'ready' || availability === 'ready_unverified_live' || availability === 'loading';

  const visibleNeeds = showAllNeeds
    ? needsYouItems
    : needsYouItems.slice(0, INITIAL_SECTION_LIMIT);
  const visibleInProgress = showAllInProgress
    ? filteredInProgress
    : filteredInProgress.slice(0, INITIAL_SECTION_LIMIT);

  return (
    <div className="flex-1 flex min-h-0 w-full bg-[var(--ws-bg)] relative overflow-hidden">
      {/* Main scrollable Timeline column */}
      <div
        ref={scrollContainerRef}
        className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden"
      >
        <div className="w-full max-w-[740px] mx-auto px-4 sm:px-7 pt-6 sm:pt-8 pb-36 sm:pb-16">
          {/* 1. Greeting + Summary */}
          <header className="mb-3.5">
            <h1 className="text-[23px] sm:text-[26px] leading-[1.2] font-medium tracking-[-0.02em] text-[var(--ws-ink)]">
              {t(getGreetingKey())}, {myDisplayName}
            </h1>
            <p className="mt-1 text-[15px] text-[var(--ws-muted)]">{summaryLine}</p>
          </header>

          {/* 2. Composer (sticky on desktop, fixed at bottom on mobile) */}
          <div className="sticky top-0 z-10 bg-[var(--ws-bg)] py-2 max-[760px]:fixed max-[760px]:top-auto max-[760px]:left-0 max-[760px]:right-0 max-[760px]:bottom-0 max-[760px]:z-20 max-[760px]:border-t max-[760px]:border-[var(--ws-line)] max-[760px]:px-3 max-[760px]:py-2">
            {actionMessageCtx ? (
              <WorkspaceComposer
                {...composerProps}
                inputRef={composerInputRef}
                draft={actionMessageText}
                onDraftChange={setActionMessageText}
                disabled={busyActionKey !== null}
                isGenerating={false}
                placeholder={t('timeline.actionMessagePlaceholder', 'What would you like changed?')}
                ariaLabel={t('timeline.actionMessagePlaceholder', 'What would you like changed?')}
                submitLabel={t('timeline.sendActionMessage', 'Send message')}
                hideSourcesButton
                hideModelSelector
                headerSlot={
                  <div
                    data-testid="timeline-action-context-bar"
                    className="flex items-center gap-2 rounded-[10px] bg-[var(--ws-tint)] text-[var(--ws-brand)] px-2.5 py-1 text-[13px]"
                  >
                    <CornerDownRight className="w-4 h-4 flex-none" strokeWidth={UI_ICON_STROKE} />
                    <span className="flex-1 truncate font-medium">
                      {t('timeline.actionContextPrefix', {
                        title: actionMessageCtx.item.title,
                        defaultValue: `Regarding: ${actionMessageCtx.item.title}`,
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setActionMessageCtx(null);
                        setActionMessageText('');
                      }}
                      aria-label={t('timeline.cancelActionContext', 'Cancel change request')}
                      className="w-6 h-6 rounded-full flex items-center justify-center hover:bg-[var(--ws-hover)]"
                    >
                      <X className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                    </button>
                  </div>
                }
                onSend={() => {
                  const trimmed = actionMessageText.trim();
                  if (!trimmed) return;
                  void runFeedAction(actionMessageCtx.item, actionMessageCtx.binding, trimmed);
                }}
                onStop={() => undefined}
              />
            ) : !isAiAvailable ? (
              <WorkspaceAvailabilityNotice
                className="w-full"
                onNavigateAppStore={() => navigate('/apps/store')}
              />
            ) : (
              <>
                <WorkspaceStreamErrorBanner
                  onGoToAiSettings={() => navigate('/settings/ai')}
                  onGoToAiUsage={() => navigate('/settings/ai-usage')}
                />
                <WorkspaceComposer
                  {...composerProps}
                  inputRef={composerInputRef}
                  placeholder={t('timeline.composerPlaceholder', 'What would you like to do today?')}
                />
              </>
            )}
          </div>

          {/* Inline AI Chat Answer Panel */}
          {showInlineChat && (messages.length > 0 || isGenerating) && (
            <div
              data-testid="timeline-inline-chat"
              className="mt-2.5 rounded-[16px] border border-[var(--ws-line)] bg-[var(--ws-surface)] overflow-hidden"
            >
              <header className="flex items-center gap-1.5 px-3.5 py-1.5 border-b border-[var(--ws-line)]">
                <span className="flex-1 text-[13px] text-[var(--ws-muted)] font-medium">
                  {t('timeline.inlineChatTitle', 'AI Workspace')}
                </span>
                {activeConversation?.id && (
                  <button
                    type="button"
                    data-testid="timeline-chat-expand"
                    onClick={() => navigate(`/c/${encodeURIComponent(activeConversation.id)}`)}
                    title={t('timeline.expandChat', 'Expand conversation')}
                    aria-label={t('timeline.expandChat', 'Expand conversation')}
                    className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--ws-muted)] hover:bg-[var(--ws-hover)] hover:text-[var(--ws-ink)]"
                  >
                    <Maximize2 className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                  </button>
                )}
                <button
                  type="button"
                  data-testid="timeline-chat-close"
                  onClick={() => {
                    setShowInlineChat(false);
                    if (!isGenerating) startNewChat();
                  }}
                  aria-label={t('timeline.closeChat', 'Close')}
                  className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--ws-muted)] hover:bg-[var(--ws-hover)] hover:text-[var(--ws-ink)]"
                >
                  <X className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />
                </button>
              </header>
              <div
                ref={inlineChatLogRef}
                className="p-3.5 max-h-[330px] overflow-y-auto flex flex-col gap-3"
              >
                {messages.map((msg) =>
                  msg.role === 'user' ? (
                    <div
                      key={msg.id}
                      className="self-end bg-[var(--ws-bubble)] text-[var(--ws-ink)] px-3.5 py-2 rounded-[16px] max-w-[85%] text-[14.5px] whitespace-pre-wrap break-words"
                    >
                      {msg.content}
                    </div>
                  ) : (
                    <div key={msg.id} className="text-[14.5px] text-[var(--ws-ink)] max-w-[64ch]">
                      {msg.image_attachment && activeConversation?.id ? (
                        <ChatImageCard
                          conversationId={activeConversation.id}
                          attachment={msg.image_attachment}
                          canManageAiSettings={composerProps.canManageAiSettings}
                          onEditAndRemake={(prompt, aspectRatio) =>
                            openCreateImageDialog({
                              requestText: '',
                              initialPrompt: prompt,
                              initialAspectRatio: aspectRatio,
                            })
                          }
                          onGoToAiSettings={() => navigate('/settings/ai')}
                          onGoToAiUsage={() => navigate('/settings/ai?tab=usage')}
                        />
                      ) : msg.content ? (
                        <SafeMarkdown content={msg.content} isStreaming={msg.status === 'streaming'} />
                      ) : msg.status === 'streaming' ? (
                        <div className="inline-flex items-center gap-2 text-sm text-[var(--ws-muted)]">
                          <Sparkles className="w-4 h-4 animate-pulse text-[var(--ws-brand)]" strokeWidth={UI_ICON_STROKE} />
                          <span>{t('workspace.chat.generating', 'Generating response…')}</span>
                        </div>
                      ) : null}
                      {(msg.status === 'interrupted' || msg.status === 'failed') && (
                        <div className="mt-1.5 inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-[9px] bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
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
                    </div>
                  )
                )}
              </div>
            </div>
          )}

          {/* Source Error Notices (isolated per source + capabilities failure U2; never blocks other sources) */}
          {(failedSources.length > 0 || capabilitiesFailed) && (
            <div className="mt-4 space-y-2" data-testid="timeline-source-errors">
              {capabilitiesFailed && (
                <div
                  role="status"
                  data-testid="timeline-capabilities-error"
                  className="flex items-center justify-between gap-3 rounded-[12px] border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/70 dark:bg-amber-950/30 px-3.5 py-2 text-[13.5px] text-amber-900 dark:text-amber-200"
                >
                  <span>
                    {t('timeline.errors.capabilitiesFailed', 'Could not load the list of apps.')}
                  </span>
                  <button
                    type="button"
                    onClick={() => void refreshWorkspace()}
                    className="inline-flex items-center gap-1 font-medium underline whitespace-nowrap"
                  >
                    <RefreshCw className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                    <span>{t('timeline.actions.retry', 'Retry')}</span>
                  </button>
                </div>
              )}
              {failedSources.map(([slug, label]) => (
                <div
                  key={slug}
                  role="status"
                  className="flex items-center justify-between gap-3 rounded-[12px] border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/70 dark:bg-amber-950/30 px-3.5 py-2 text-[13.5px] text-amber-900 dark:text-amber-200"
                >
                  <span>
                    {t('timeline.errors.sourceFailed', {
                      source: label,
                      defaultValue: `Could not load items from ${label}.`,
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (slug === 'core') {
                        void fetchCoreSource();
                      } else {
                        const appDesc = feedAppsBySlug.get(slug);
                        if (appDesc) void fetchAppSource(appDesc);
                      }
                    }}
                    className="inline-flex items-center gap-1 font-medium underline whitespace-nowrap"
                  >
                    <RefreshCw className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                    <span>{t('timeline.actions.retry', 'Retry')}</span>
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* First-load Skeleton (ONLY on initial load) */}
          {isFirstLoad && (
            <div className="mt-6 space-y-3" aria-busy="true" data-testid="timeline-skeleton">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-[58px] rounded-[14px] bg-[var(--ws-hover)] animate-pulse"
                />
              ))}
            </div>
          )}

          {/* New Instance Empty State (only when all sources succeeded & 0 items; T12: hide Hỏi AI when AI Services unavailable) */}
          {isEmptyInstance && (
            <section className="mt-6" data-testid="timeline-empty-cards">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {isAiAvailable && (
                <button
                  type="button"
                  onClick={() => composerInputRef.current?.focus()}
                  className="rounded-[16px] border border-[var(--ws-line)] bg-[var(--ws-surface)] hover:bg-[var(--ws-hover)] p-3.5 text-left flex flex-col gap-1 transition-colors"
                >
                  <MessageCircle className="w-5 h-5 text-[var(--ws-brand)] mb-1" strokeWidth={UI_ICON_STROKE} />
                  <span className="font-medium text-[15px] text-[var(--ws-ink)]">
                    {t('timeline.emptyCards.askAiTitle', 'Ask AI')}
                  </span>
                  <span className="text-[13px] text-[var(--ws-muted)]">
                    {t('timeline.emptyCards.askAiDesc', 'Draft content, brainstorm, or get quick answers right here')}
                  </span>
                </button>
                )}

                {hasPerm('apps:view') && (
                  <button
                    type="button"
                    onClick={() => navigate('/apps/store')}
                    className="rounded-[16px] border border-[var(--ws-line)] bg-[var(--ws-surface)] hover:bg-[var(--ws-hover)] p-3.5 text-left flex flex-col gap-1 transition-colors"
                  >
                    <ShoppingBag className="w-5 h-5 text-[var(--ws-brand)] mb-1" strokeWidth={UI_ICON_STROKE} />
                    <span className="font-medium text-[15px] text-[var(--ws-ink)]">
                      {t('timeline.emptyCards.installAppTitle', 'Install an app')}
                    </span>
                    <span className="text-[13px] text-[var(--ws-muted)]">
                      {t('timeline.emptyCards.installAppDesc', 'Add business apps from the App Store')}
                    </span>
                  </button>
                )}

                {hasPerm('users:manage') && (
                  <button
                    type="button"
                    onClick={() => navigate('/users')}
                    className="rounded-[16px] border border-[var(--ws-line)] bg-[var(--ws-surface)] hover:bg-[var(--ws-hover)] p-3.5 text-left flex flex-col gap-1 transition-colors"
                  >
                    <UserPlus className="w-5 h-5 text-[var(--ws-brand)] mb-1" strokeWidth={UI_ICON_STROKE} />
                    <span className="font-medium text-[15px] text-[var(--ws-ink)]">
                      {t('timeline.emptyCards.addStaffTitle', 'Add team members')}
                    </span>
                    <span className="text-[13px] text-[var(--ws-muted)]">
                      {t('timeline.emptyCards.addStaffDesc', "See your team's work together in one place")}
                    </span>
                  </button>
                )}
              </div>
            </section>
          )}

          {/* 3. Cần bạn xử lý (Needs your attention) */}
          {needsYouItems.length > 0 && (
            <section className="mt-6" id="timeline-needs-you" data-testid="timeline-section-needs-you">
              <div className="flex items-center gap-2 mb-2 min-h-[28px]">
                <h2 className="text-[15px] font-semibold text-[var(--ws-ink)]">
                  {t('timeline.sections.needsYou', 'Needs your attention')}
                </h2>
                <span className="px-2 py-0.5 rounded-full text-[12.5px] font-medium bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-300">
                  {needsYouItems.length}
                </span>
              </div>
              <div className="rounded-[16px] border border-[var(--ws-line)] bg-[var(--ws-surface)] overflow-hidden divide-y divide-[var(--ws-line)]">
                {visibleNeeds.map((item) => {
                  const actorName = resolveActorName(item.actorUserId);
                  const verb = pickText(item.verb, lang);
                  const detail = pickText(item.detail, lang);
                  const reason = pickText(item.reason, lang);
                  const isOpen = openItemUid === item.uid;
                  return (
                    <div
                      key={item.uid}
                      data-testid={`timeline-item-${item.id}`}
                      className={`px-3.5 py-3 flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-3 transition-colors ${
                        isOpen ? 'bg-[var(--ws-tint)]' : ''
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() => setOpenItemUid((cur) => (cur === item.uid ? null : item.uid))}
                          className="text-left font-medium text-[15px] leading-[1.35] text-[var(--ws-ink)] hover:underline underline-offset-2 block"
                        >
                          {item.title}
                        </button>
                        <p className="mt-0.5 text-[13px] text-[var(--ws-muted)]">
                          {[actorName ? `${actorName} ${verb}` : verb, detail]
                            .filter(Boolean)
                            .join('. ')}
                        </p>
                        {reason && (
                          <p className="mt-1 text-[13px] text-amber-700 dark:text-amber-400">
                            {reason}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap sm:flex-none">
                        {item.actions.length > 0 ? (
                          item.actions.map((binding, idx) => {
                            const key = `${item.sourceSlug}:${item.id}:${binding.id}`;
                            const isBusy = busyActionKey === key;
                            const isPrimary = idx === 0;
                            return (
                              <button
                                key={binding.id}
                                type="button"
                                disabled={isBusy}
                                data-testid={`timeline-action-${binding.id}-${item.id}`}
                                onClick={() => handleActionClick(item, binding)}
                                className={`min-h-[28px] max-[760px]:min-h-[36px] px-3 py-1 rounded-[8px] text-[13.5px] font-medium whitespace-nowrap transition-colors disabled:opacity-50 ${
                                  isPrimary
                                    ? 'bg-[var(--ws-brand)] text-[var(--ws-on-primary)] hover:brightness-95'
                                    : 'border border-[var(--ws-edge)] bg-[var(--ws-surface)] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]'
                                }`}
                              >
                                {pickText(binding.manifestAction.label, lang)}
                              </button>
                            );
                          })
                        ) : item.entryRoute ? (
                          <button
                            type="button"
                            onClick={() => handleOpenInApp(item)}
                            className="min-h-[28px] max-[760px]:min-h-[36px] px-3 py-1 rounded-[8px] text-[13.5px] font-medium whitespace-nowrap bg-[var(--ws-brand)] text-[var(--ws-on-primary)] hover:brightness-95"
                          >
                            {t('timeline.actions.openInApp', 'Open in app')}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
              {needsYouItems.length > INITIAL_SECTION_LIMIT && !showAllNeeds && (
                <button
                  type="button"
                  onClick={() => setShowAllNeeds(true)}
                  className="mt-2 text-[13px] font-medium text-[var(--ws-brand)] hover:underline"
                >
                  {t('timeline.actions.showMore', 'Show more')} ({needsYouItems.length - INITIAL_SECTION_LIMIT})
                </button>
              )}
            </section>
          )}

          {/* 4. Đang làm (In progress) */}
          {filteredInProgress.length > 0 && (
            <section className="mt-6" id="timeline-in-progress" data-testid="timeline-section-in-progress">
              <div className="flex items-center gap-2 mb-2 min-h-[28px]">
                <h2 className="text-[15px] font-semibold text-[var(--ws-ink)]">
                  {t('timeline.sections.inProgress', 'In progress')}
                </h2>
                <span className="px-2 py-0.5 rounded-full text-[12.5px] font-medium bg-[var(--ws-hover)] text-[var(--ws-ink)]">
                  {filteredInProgress.length}
                </span>
              </div>
              <div className="rounded-[16px] border border-[var(--ws-line)] bg-[var(--ws-surface)] overflow-hidden divide-y divide-[var(--ws-line)]">
                {visibleInProgress.map((item) => {
                  const actorName = resolveActorName(item.actorUserId);
                  const detail = pickText(item.detail, lang);
                  const reason = pickText(item.reason, lang);
                  const isOpen = openItemUid === item.uid;
                  const initials = resolveActorInitials(item.actorUserId, actorName || item.sourceName);
                  return (
                    <div
                      key={item.uid}
                      className={`px-3.5 py-3 flex items-center gap-3 transition-colors ${
                        isOpen ? 'bg-[var(--ws-tint)]' : ''
                      }`}
                    >
                      <span
                        className="w-7 h-7 rounded-full flex items-center justify-center text-[12px] font-semibold text-white flex-none"
                        style={{ backgroundColor: getAvatarColor(item.actorUserId || item.sourceSlug) }}
                        aria-hidden="true"
                      >
                        {initials}
                      </span>
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() => setOpenItemUid((cur) => (cur === item.uid ? null : item.uid))}
                          className="text-left font-medium text-[15px] leading-[1.35] text-[var(--ws-ink)] hover:underline underline-offset-2 block"
                        >
                          {item.title}
                        </button>
                        <p className="mt-0.5 text-[13px] text-[var(--ws-muted)]">
                          {[
                            actorName,
                            reason ||
                              (detail && item.progress === null
                                ? `${detail}, ${t('timeline.savedAt', {
                                    time: formatDraftSavedTime(item.at, lang),
                                    defaultValue: `saved at ${formatDraftSavedTime(item.at, lang)}`,
                                  })}`
                                : detail),
                          ]
                            .filter(Boolean)
                            .join('. ')}
                          {item.progress !== null ? `, ${item.progress}%` : ''}
                        </p>
                        {item.progress !== null && (
                          <div className="mt-1.5 h-1 rounded-full bg-[var(--ws-hover)] overflow-hidden">
                            <div
                              className="h-full rounded-full bg-[var(--ws-brand)] transition-[width] duration-300"
                              style={{ width: `${item.progress}%` }}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {filteredInProgress.length > INITIAL_SECTION_LIMIT && !showAllInProgress && (
                <button
                  type="button"
                  onClick={() => setShowAllInProgress(true)}
                  className="mt-2 text-[13px] font-medium text-[var(--ws-brand)] hover:underline"
                >
                  {t('timeline.actions.showMore', 'Show more')} ({filteredInProgress.length - INITIAL_SECTION_LIMIT})
                </button>
              )}
            </section>
          )}

          {/* 5. Đã xong (Completed timeline) */}
          {!isEmptyInstance && (
            <section className="mt-7" id="timeline-done" data-testid="timeline-section-done">
              <div className="flex flex-wrap items-center gap-2 mb-2 min-h-[28px]">
                <h2 className="text-[15px] font-semibold text-[var(--ws-ink)] mr-auto">
                  {t('timeline.sections.done', 'Completed')}
                  {activeFilterHeadingSuffix}
                </h2>

                {/* Segmented filter by person */}
                <div
                  role="group"
                  aria-label={t('timeline.filters.byPersonAria', 'Filter by person')}
                  className="inline-flex items-center bg-[var(--ws-hover)] rounded-[9px] p-0.5"
                >
                  {(
                    [
                      ['all', t('timeline.filters.all', 'All')],
                      ['me', t('timeline.filters.me', 'Mine')],
                      ...(isOwner ? [['staff', t('timeline.filters.staff', 'Team')]] : []),
                      ...(hasAiItems ? [['ai', t('timeline.filters.ai', 'AI')]] : []),
                    ] as Array<['all' | 'me' | 'staff' | 'ai', string]>
                  ).map(([key, label]) => {
                    const active = personFilter === key && sidebarFilter.kind === 'all';
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setPersonFilter(key);
                          if (sidebarFilter.kind !== 'all') clearSidebarFilter();
                        }}
                        className={`min-h-[26px] max-[760px]:min-h-[34px] px-2.5 rounded-[7px] text-[13px] transition-colors ${
                          active
                            ? 'bg-[var(--ws-surface)] text-[var(--ws-ink)] font-medium shadow-sm'
                            : 'text-[var(--ws-muted)] hover:text-[var(--ws-ink)]'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                {/* App filter using shared @webbios/ui Select */}
                <div className="w-[155px]">
                  <Select
                    aria-label={t('timeline.filters.byAppAria', 'Filter by app')}
                    value={sidebarFilter.kind === 'app' ? sidebarFilter.slug : appFilter}
                    options={appFilterOptions}
                    onChange={(e) => {
                      const val = e.target.value;
                      setAppFilter(val);
                      if (sidebarFilter.kind === 'app') {
                        setSidebarFilter(val ? { kind: 'app', slug: val } : { kind: 'all' });
                      }
                    }}
                  />
                </div>
              </div>

              {groupedDoneByDay.length === 0 ? (
                !isFirstLoad && (
                <p className="text-[13.5px] text-[var(--ws-muted)] py-3">
                  {t('timeline.filters.noMatches', 'No items match the current filter.')}{' '}
                  {(personFilter !== 'all' || appFilter || sidebarFilter.kind !== 'all') && (
                    <button
                      type="button"
                      onClick={() => {
                        setPersonFilter('all');
                        setAppFilter('');
                        clearSidebarFilter();
                      }}
                      className="text-[var(--ws-brand)] underline underline-offset-2"
                    >
                      {t('timeline.filters.viewAll', 'View all')}
                    </button>
                  )}
                </p>
                )
              ) : (
                <div>
                  {groupedDoneByDay.map(([dayKey, items]) => (
                    <div key={dayKey} className="mt-4">
                      <p className="text-[13px] font-medium text-[var(--ws-muted)] mb-1">
                        {formatDayHeading(
                          dayKey,
                          lang,
                          t('timeline.days.today', 'Today'),
                          t('timeline.days.yesterday', 'Yesterday')
                        )}
                      </p>
                      <div className="relative">
                        {items.map((item, idx) => {
                          const actorName = resolveActorName(item.actorUserId);
                          const verb = pickText(item.verb, lang);
                          const detail = pickText(item.detail, lang);
                          const isExpanded = Boolean(expandedSteps[item.uid]);
                          const isLast = idx === items.length - 1;
                          const initials = resolveActorInitials(item.actorUserId, actorName || item.sourceName);
                          return (
                            <div
                              key={item.uid}
                              className="relative grid grid-cols-[42px_28px_minmax(0,1fr)] max-[760px]:grid-cols-[28px_minmax(0,1fr)] gap-x-3 py-2"
                            >
                              {!isLast && (
                                <span
                                  aria-hidden="true"
                                  className="absolute left-[67px] max-[760px]:left-[13px] top-[40px] bottom-[-4px] w-[2px] bg-[var(--ws-line)]"
                                />
                              )}
                              <time className="text-[13px] text-[var(--ws-muted)] pt-1 text-right tabular-nums max-[760px]:col-start-2 max-[760px]:row-start-2 max-[760px]:text-left max-[760px]:pt-0">
                                {formatClock(item.at)}
                              </time>
                              <span
                                className="w-7 h-7 rounded-full flex items-center justify-center text-[12px] font-semibold text-white flex-none max-[760px]:row-span-2"
                                style={{ backgroundColor: getAvatarColor(item.actorUserId || item.sourceSlug) }}
                                aria-hidden="true"
                              >
                                {initials}
                              </span>
                              <div className="min-w-0 pt-0.5">
                                <p className="text-[14.5px] text-[var(--ws-ink)] leading-[1.45]">
                                  {actorName ? (
                                    <>
                                      {actorName} {verb}{' '}
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setOpenItemUid((cur) => (cur === item.uid ? null : item.uid))
                                        }
                                        className="font-medium hover:underline underline-offset-2 text-left"
                                      >
                                        {getItemTitle(item, lang)}
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setOpenItemUid((cur) => (cur === item.uid ? null : item.uid))
                                        }
                                        className="font-medium hover:underline underline-offset-2 text-left"
                                      >
                                        {getItemTitle(item, lang)}
                                      </button>{' '}
                                      {verb}
                                    </>
                                  )}
                                  {detail && (
                                    <span className="text-[var(--ws-muted)] text-[13px]"> ({detail})</span>
                                  )}
                                </p>

                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-0.5">
                                  {item.steps.length > 0 && (
                                    <button
                                      type="button"
                                      aria-expanded={isExpanded}
                                      onClick={() =>
                                        setExpandedSteps((prev) => ({
                                          ...prev,
                                          [item.uid]: !prev[item.uid],
                                        }))
                                      }
                                      className="inline-flex items-center gap-1 text-[13px] text-[var(--ws-muted)] hover:text-[var(--ws-ink)] min-h-[24px]"
                                    >
                                      {isExpanded ? (
                                        <ChevronUp className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                                      ) : (
                                        <ChevronDown className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                                      )}
                                      <span>
                                        {t('timeline.actions.stepsCount', {
                                          count: item.steps.length,
                                          defaultValue: `${item.steps.length} steps`,
                                        })}
                                      </span>
                                    </button>
                                  )}

                                  {item.actions.map((binding) => {
                                    const key = `${item.sourceSlug}:${item.id}:${binding.id}`;
                                    return (
                                      <button
                                        key={binding.id}
                                        type="button"
                                        disabled={busyActionKey === key}
                                        data-testid={`timeline-done-action-${binding.id}-${item.id}`}
                                        onClick={() => handleActionClick(item, binding)}
                                        className="inline-flex items-center gap-1 text-[13px] text-[var(--ws-muted)] hover:text-[var(--ws-ink)] min-h-[24px] disabled:opacity-50"
                                      >
                                        {pickText(binding.manifestAction.label, lang)}
                                      </button>
                                    );
                                  })}
                                </div>

                                {isExpanded && item.steps.length > 0 && (
                                  <ol className="mt-1.5 px-3 py-2 rounded-[11px] bg-[var(--ws-hover)] text-[13px] space-y-1">
                                    {item.steps.map((st, sIdx) => {
                                      const stepActor = resolveActorName(st.actorUserId);
                                      return (
                                        <li key={sIdx} className="grid grid-cols-[minmax(44px,auto)_minmax(0,1fr)] gap-2">
                                          <time className="text-[var(--ws-muted)] tabular-nums whitespace-nowrap">
                                            {formatStepTimestamp(st.at, lang)}
                                          </time>
                                          <span className="text-[var(--ws-ink)]">
                                            {stepActor ? `${stepActor}: ` : ''}
                                            {pickText(st.text, lang)}
                                          </span>
                                        </li>
                                      );
                                    })}
                                  </ol>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {canLoadMoreDays && (
                <div className="mt-4">
                  <button
                    type="button"
                    data-testid="timeline-load-earlier"
                    disabled={isLoadingEarlier}
                    onClick={() => void handleLoadEarlier()}
                    className="min-h-[28px] px-3 py-1 rounded-[8px] border border-[var(--ws-edge)] bg-[var(--ws-surface)] hover:bg-[var(--ws-hover)] text-[13px] font-medium text-[var(--ws-ink)] disabled:opacity-50"
                  >
                    {t('timeline.actions.loadEarlier', 'Load earlier days')}
                  </button>
                </div>
              )}

              {/* 6. Disclosure */}
              <details className="mt-6 pt-3 border-t border-[var(--ws-line)] text-[13px] text-[var(--ws-muted)]">
                <summary className="cursor-pointer font-medium hover:text-[var(--ws-ink)]">
                  {t('timeline.disclosure.summary', 'What does the Timeline record?')}
                </summary>
                <p className="mt-1.5 max-w-[62ch] leading-relaxed">
                  {t(
                    'timeline.disclosure.body',
                    'Only completed or active work with concrete outcomes: articles submitted, edited, approved, published or unpublished, media uploads and deletions, system settings, and app updates. It never counts working hours or clicks, and never shows private chats. Owners see team activity; other accounts see only their own work.'
                  )}
                </p>
              </details>
            </section>
          )}
        </div>
      </div>

      {/* Right-side Detail Pane (bottom sheet on <= 860px) */}
      {openItem && (
        <>
          <div
            className="hidden max-[860px]:block fixed inset-0 z-20 bg-black/40"
            onClick={() => setOpenItemUid(null)}
            aria-hidden="true"
          />
          <aside
            role="complementary"
            aria-label={t('timeline.actions.detailPaneAria', 'Item details')}
            data-testid="timeline-detail-pane"
            className="w-[372px] flex-none border-l border-[var(--ws-line)] bg-[var(--ws-bg)] overflow-y-auto px-4 py-3 pb-10 max-[860px]:fixed max-[860px]:inset-x-0 max-[860px]:bottom-0 max-[860px]:top-[12vh] max-[860px]:w-full max-[860px]:z-30 max-[860px]:border-l-0 max-[860px]:rounded-t-[20px] max-[860px]:shadow-2xl"
          >
            <header className="flex items-center gap-2 mb-3">
              <span className="flex-1 text-[13px] text-[var(--ws-muted)] truncate">
                {openItem.sourceName}
              </span>
              {openItem.entryRoute && (
                <button
                  type="button"
                  onClick={() => handleOpenInApp(openItem)}
                  className="inline-flex items-center gap-1 min-h-[28px] px-2.5 rounded-[8px] border border-[var(--ws-edge)] bg-[var(--ws-surface)] hover:bg-[var(--ws-hover)] text-[13px] font-medium text-[var(--ws-ink)] whitespace-nowrap"
                >
                  <span>{t('timeline.actions.openInApp', 'Open in app')}</span>
                  <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpenItemUid(null)}
                aria-label={t('timeline.actions.closeDetail', 'Close details')}
                className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--ws-muted)] hover:bg-[var(--ws-hover)] hover:text-[var(--ws-ink)]"
              >
                <X className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />
              </button>
            </header>

            {openItem.previewText && (
              <div className="mb-3.5 p-3.5 rounded-[14px] bg-[var(--ws-hover)] text-[14px] leading-relaxed text-[var(--ws-ink)]">
                <p className="whitespace-pre-wrap break-words">{openItem.previewText}</p>
              </div>
            )}

            <h3 className="text-[18px] leading-[1.3] font-medium text-[var(--ws-ink)]">
              {getItemTitle(openItem, lang)}
            </h3>
            <p className="mt-1 text-[13px] text-[var(--ws-muted)]">
              {[resolveActorName(openItem.actorUserId), pickText(openItem.detail, lang)]
                .filter(Boolean)
                .join(' · ')}
            </p>
            {openItem.reason && (
              <p className="mt-1.5 text-[13px] text-amber-700 dark:text-amber-400">
                {pickText(openItem.reason, lang)}
              </p>
            )}

            {openItem.actions.length > 0 && (
              <div className="flex flex-wrap gap-2 my-3.5">
                {openItem.actions.map((binding, idx) => {
                  const key = `${openItem.sourceSlug}:${openItem.id}:${binding.id}`;
                  return (
                    <button
                      key={binding.id}
                      type="button"
                      disabled={busyActionKey === key}
                      onClick={() => handleActionClick(openItem, binding)}
                      className={`min-h-[30px] px-3 py-1 rounded-[8px] text-[13.5px] font-medium whitespace-nowrap disabled:opacity-50 ${
                        idx === 0
                          ? 'bg-[var(--ws-brand)] text-[var(--ws-on-primary)] hover:brightness-95'
                          : 'border border-[var(--ws-edge)] bg-[var(--ws-surface)] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]'
                      }`}
                    >
                      {pickText(binding.manifestAction.label, lang)}
                    </button>
                  );
                })}
              </div>
            )}

            {openItem.steps.length > 0 && (
              <div className="mt-5">
                <h4 className="text-[13.5px] font-semibold text-[var(--ws-ink)] mb-1.5">
                  {t('timeline.actions.whoDidWhat', 'Activity history')}
                </h4>
                <ol className="px-3 py-2 rounded-[11px] bg-[var(--ws-hover)] text-[13px] space-y-1.5">
                  {openItem.steps.map((st, idx) => {
                    const stepActor = resolveActorName(st.actorUserId);
                    return (
                      <li key={idx} className="grid grid-cols-[minmax(44px,auto)_minmax(0,1fr)] gap-2">
                        <time className="text-[var(--ws-muted)] tabular-nums whitespace-nowrap">
                          {formatStepTimestamp(st.at, lang)}
                        </time>
                        <span className="text-[var(--ws-ink)]">
                          {stepActor ? `${stepActor}: ` : ''}
                          {pickText(st.text, lang)}
                        </span>
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}
          </aside>
        </>
      )}

      {/* 10-second Reverse Action Notice (e.g. Gỡ bài after Duyệt và đăng) */}
      {reverseNotice && (
        <div
          role="status"
          data-testid="timeline-reverse-notice"
          className="fixed left-1/2 -translate-x-1/2 bottom-6 max-[760px]:bottom-24 z-40 bg-[#1a1a1a] text-white rounded-[12px] px-4 py-2.5 shadow-xl flex items-center gap-3.5 max-w-[92vw] text-[13.5px]"
        >
          <span>{reverseNotice.message}</span>
          <button
            type="button"
            data-testid="timeline-reverse-action-btn"
            onClick={() => void handleReverseNoticeClick()}
            className="text-[#9fd0ff] font-medium hover:underline whitespace-nowrap"
          >
            {reverseNotice.actionLabel}
          </button>
          <button
            type="button"
            onClick={() => setReverseNotice(null)}
            aria-label={t('common.close', 'Close')}
            className="text-white/70 hover:text-white"
          >
            <X className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
          </button>
        </div>
      )}

      <WorkspacePreviewNoticeDialog title={previewModal} onClose={() => setPreviewModal(null)} />

      <ChatImageDialog
        open={imageDialogRequest !== null}
        conversationId={activeConversation?.id ?? null}
        initialRequestText={imageDialogRequest?.requestText ?? ''}
        initialPrompt={imageDialogRequest?.initialPrompt}
        initialAspectRatio={imageDialogRequest?.initialAspectRatio}
        selectedTextModel={composerProps.selectedModel}
        canManageAiSettings={composerProps.canManageAiSettings}
        onEnsureConversation={ensureConversationId}
        onClose={() => setImageDialogRequest(null)}
        onAnswerInTextOnly={(text) => {
          composerProps.onDraftChange('');
          setShowInlineChat(true);
          void sendMessage(text);
        }}
        onImageStarted={(convId) => {
          composerProps.onDraftChange('');
          void selectConversation(convId);
          navigate(`/c/${encodeURIComponent(convId)}`);
        }}
        onGoToAiSettings={() => navigate('/settings/ai')}
        onGoToAiUsage={() => navigate('/settings/ai?tab=usage')}
      />
    </div>
  );
}

export default TimelinePage;

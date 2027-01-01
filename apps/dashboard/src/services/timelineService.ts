/**
 * Timeline Data Client & Untrusted App Feed Sanitizer (Stage 1).
 *
 * Security & Resilience Invariants:
 * - Every App feed response is treated as untrusted: malformed items are dropped while valid
 *   items are preserved; text is plain text only (never HTML); action `body` is capped to at most
 *   10 flat primitive values; action method, path, labels, and `reverseActionId` ALWAYS come
 *   from the signed manifest (`activityFeed.actions`), never from the feed response.
 * - Each request is bounded to an 8-second timeout so a slow or failing App never blocks Core
 *   or other Apps.
 * - Every action sends an `Idempotency-Key` header.
 */

import { webbios } from '../api';
import type {
  WorkspaceActivityFeedAction,
  WorkspaceActivityFeedCapability,
  WorkspaceActivityFeedLocalizedText,
} from './aiWorkspaceService';

export const TIMELINE_REQUEST_TIMEOUT_MS = 8_000;
const MAX_ACTION_BODY_KEYS = 10;
const MAX_PREVIEW_CHARS = 600;
const MAX_STEPS = 20;
const MAX_TEXT_CHARS = 400;

export type TimelineItemState = 'needs_you' | 'in_progress' | 'done';

export interface TimelineStepItem {
  at: string;
  actorUserId: string | null;
  text: WorkspaceActivityFeedLocalizedText;
}

export interface TimelineItemActionBinding {
  id: string;
  body: Record<string, string | number | boolean>;
  manifestAction: WorkspaceActivityFeedAction;
}

export interface TimelineFeedItem {
  uid: string; // globally unique key `${sourceSlug}:${state}:${id}:${at}`
  id: string;
  sourceSlug: string; // 'core' or app.slug
  sourceName: string;
  category: string; // 'core' | 'media' | 'system' | app.slug
  entryRoute: string | null;
  openSubPathTemplate: string | null;
  state: TimelineItemState;
  title: string;
  titleLocalized?: WorkspaceActivityFeedLocalizedText;
  kind: WorkspaceActivityFeedLocalizedText;
  verb: WorkspaceActivityFeedLocalizedText;
  detail: WorkspaceActivityFeedLocalizedText | null;
  reason: string | WorkspaceActivityFeedLocalizedText | null;
  actorUserId: string | null;
  onBehalfOfUserId: string | null;
  aiAssisted: boolean;
  at: string;
  progress: number | null;
  actions: TimelineItemActionBinding[];
  previewText: string | null;
  steps: TimelineStepItem[];
}

export interface TimelinePerson {
  id: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface AppFeedDescriptor {
  slug: string;
  name: string;
  entryRoute: string | null;
  activityFeed: WorkspaceActivityFeedCapability;
}

function parseLocalizedText(raw: unknown, maxLen = MAX_TEXT_CHARS): WorkspaceActivityFeedLocalizedText | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const vi = typeof rec.vi === 'string' ? rec.vi.trim().slice(0, maxLen) : '';
  const en = typeof rec.en === 'string' ? rec.en.trim().slice(0, maxLen) : '';
  if (!vi && !en) return null;
  return { vi: vi || en, en: en || vi };
}

function parseOptionalReason(raw: unknown): string | WorkspaceActivityFeedLocalizedText | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().slice(0, 1000);
    return trimmed || null;
  }
  return parseLocalizedText(raw, 1000);
}

function parseFlatActionBody(raw: unknown): Record<string, string | number | boolean> | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ACTION_BODY_KEYS) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of entries) {
    if (!k || k.length > 64) return null;
    if (typeof v === 'string') {
      out[k] = v.slice(0, 500);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else {
      return null;
    }
  }
  return out;
}

function isValidIsoTimestamp(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  return Number.isFinite(Date.parse(raw));
}

/**
 * Strictly validate untrusted items from an App's `activityFeed` endpoint.
 * Drops malformed items individually while preserving all valid items.
 * Never trusts paths, methods, or labels from the feed response.
 */
export function parseUntrustedAppFeedItems(
  rawList: unknown,
  app: AppFeedDescriptor
): TimelineFeedItem[] {
  if (!Array.isArray(rawList)) return [];
  const manifestActionsById = new Map<string, WorkspaceActivityFeedAction>(
    app.activityFeed.actions.map((a) => [a.id, a])
  );

  const items: TimelineFeedItem[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;

    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || id.length > 128) continue;

    const state = rec.state;
    if (state !== 'needs_you' && state !== 'in_progress' && state !== 'done') continue;

    const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 200) : '';
    if (!title) continue;

    if (!isValidIsoTimestamp(rec.at)) continue;

    const kind = parseLocalizedText(rec.kind, 80);
    const verb = parseLocalizedText(rec.verb, 160);
    if (!kind || !verb) continue;

    const detail = rec.detail === null || rec.detail === undefined ? null : parseLocalizedText(rec.detail, 200);
    const reason = parseOptionalReason(rec.reason);
    const actorUserId =
      typeof rec.actorUserId === 'string' && rec.actorUserId.trim()
        ? rec.actorUserId.trim().slice(0, 64)
        : null;
    const onBehalfOfUserId =
      typeof rec.onBehalfOfUserId === 'string' && rec.onBehalfOfUserId.trim()
        ? rec.onBehalfOfUserId.trim().slice(0, 64)
        : null;
    const aiAssisted = rec.aiAssisted === true;

    let progress: number | null = null;
    if (typeof rec.progress === 'number' && Number.isFinite(rec.progress)) {
      progress = Math.max(0, Math.min(100, Math.round(rec.progress)));
    }

    // Bind actions strictly against signed manifest actions
    const actions: TimelineItemActionBinding[] = [];
    if (Array.isArray(rec.actions)) {
      for (const rawAct of rec.actions) {
        if (!rawAct || typeof rawAct !== 'object' || Array.isArray(rawAct)) continue;
        const aRec = rawAct as Record<string, unknown>;
        const actId = typeof aRec.id === 'string' ? aRec.id.trim() : '';
        const manifestAction = manifestActionsById.get(actId);
        if (!manifestAction) continue;
        const body = parseFlatActionBody(aRec.body);
        if (!body) continue;
        actions.push({ id: actId, body, manifestAction });
      }
    }

    let previewText: string | null = null;
    if (rec.preview && typeof rec.preview === 'object' && !Array.isArray(rec.preview)) {
      const t = (rec.preview as Record<string, unknown>).text;
      if (typeof t === 'string' && t.trim()) {
        previewText = t.trim().slice(0, MAX_PREVIEW_CHARS);
      }
    }

    const steps: TimelineStepItem[] = [];
    if (Array.isArray(rec.steps)) {
      for (const rawStep of rec.steps) {
        if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
        const sRec = rawStep as Record<string, unknown>;
        if (!isValidIsoTimestamp(sRec.at)) continue;
        const text = parseLocalizedText(sRec.text, 240);
        if (!text) continue;
        steps.push({
          at: sRec.at,
          actorUserId:
            typeof sRec.actorUserId === 'string' && sRec.actorUserId.trim()
              ? sRec.actorUserId.trim().slice(0, 64)
              : null,
          text,
        });
      }
    }
    const boundedSteps = steps.slice(-MAX_STEPS);

    items.push({
      uid: `${app.slug}:${state}:${id}:${rec.at}`,
      id,
      sourceSlug: app.slug,
      sourceName: app.name,
      category: app.slug,
      entryRoute: app.entryRoute,
      openSubPathTemplate: app.activityFeed.openSubPathTemplate,
      state,
      title,
      kind,
      verb,
      detail,
      reason,
      actorUserId,
      onBehalfOfUserId,
      aiAssisted,
      at: rec.at,
      progress,
      actions,
      previewText,
      steps: boundedSteps,
    });
  }

  return items;
}

export function parseCoreTimelineItems(rawList: unknown, coreLabel: string): TimelineFeedItem[] {
  if (!Array.isArray(rawList)) return [];
  const items: TimelineFeedItem[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 200) : '';
    if (!id || !title || !isValidIsoTimestamp(rec.at)) continue;
    const kind = parseLocalizedText(rec.kind, 80);
    const verb = parseLocalizedText(rec.verb, 160);
    if (!kind || !verb) continue;

    const steps: TimelineStepItem[] = [];
    if (Array.isArray(rec.steps)) {
      for (const s of rec.steps) {
        if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
        const sRec = s as Record<string, unknown>;
        if (!isValidIsoTimestamp(sRec.at)) continue;
        const text = parseLocalizedText(sRec.text, 240);
        if (!text) continue;
        steps.push({
          at: sRec.at,
          actorUserId: typeof sRec.actorUserId === 'string' ? sRec.actorUserId : null,
          text,
        });
      }
    }

    const titleLocalized = rec.titleLocalized
      ? parseLocalizedText(rec.titleLocalized, 200) ?? undefined
      : undefined;

    items.push({
      uid: `core:done:${id}:${rec.at}`,
      id,
      sourceSlug: 'core',
      sourceName: coreLabel,
      category: typeof rec.category === 'string' ? rec.category : 'system',
      entryRoute: null,
      openSubPathTemplate: null,
      state: 'done',
      title,
      titleLocalized,
      kind,
      verb,
      detail: rec.detail ? parseLocalizedText(rec.detail, 200) : null,
      reason: null,
      actorUserId: typeof rec.actorUserId === 'string' ? rec.actorUserId : null,
      onBehalfOfUserId: null,
      aiAssisted: false,
      at: rec.at,
      progress: null,
      actions: [],
      previewText: null,
      steps: steps.slice(-MAX_STEPS),
    });
  }
  return items;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('TIMELINE_REQUEST_TIMEOUT'));
    }, timeoutMs);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function createActionIdempotencyKey(appSlug: string, itemId: string, actionId: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `tl_${appSlug}_${actionId}_${itemId}_${rand}`.slice(0, 128);
}

export const timelineService = {
  async fetchCoreTimeline(params: {
    since: string;
    before?: string;
    limit?: number;
    coreLabel: string;
  }): Promise<{ items: TimelineFeedItem[]; truncated: boolean }> {
    const qs = new URLSearchParams();
    qs.set('since', params.since);
    if (params.before) qs.set('before', params.before);
    qs.set('limit', String(params.limit ?? 100));
    qs.set('tzOffset', String(new Date().getTimezoneOffset()));

    const resp = (await withTimeout(
      webbios.client.get(`/timeline?${qs.toString()}`),
      TIMELINE_REQUEST_TIMEOUT_MS
    )) as { success?: boolean; data?: { items?: unknown[]; truncated?: boolean } } | null;

    const rawItems = resp?.data?.items ?? [];
    return {
      items: parseCoreTimelineItems(rawItems, params.coreLabel),
      truncated: Boolean(resp?.data?.truncated),
    };
  },

  async fetchAppActivityFeed(
    app: AppFeedDescriptor,
    params: { since: string; before?: string; limit?: number }
  ): Promise<{ items: TimelineFeedItem[]; truncated: boolean }> {
    const qs = new URLSearchParams();
    qs.set('since', params.since);
    if (params.before) qs.set('before', params.before);
    qs.set('limit', String(params.limit ?? 100));
    qs.set('tzOffset', String(new Date().getTimezoneOffset()));

    const resp = (await withTimeout(
      webbios.client.requestAppGateway(app.slug, `${app.activityFeed.listRoute}?${qs.toString()}`, {
        method: 'GET',
      }),
      TIMELINE_REQUEST_TIMEOUT_MS
    )) as { success?: boolean; data?: { items?: unknown[]; truncated?: boolean } } | null;

    const rawItems = resp?.data?.items ?? [];
    return {
      items: parseUntrustedAppFeedItems(rawItems, app),
      truncated: Boolean(resp?.data?.truncated),
    };
  },

  async fetchStaffPeople(): Promise<TimelinePerson[]> {
    const resp = (await withTimeout(
      webbios.client.get('/timeline/people'),
      TIMELINE_REQUEST_TIMEOUT_MS
    )) as { success?: boolean; data?: { people?: TimelinePerson[] } } | null;
    return Array.isArray(resp?.data?.people) ? resp.data.people : [];
  },

  async fetchPeopleByIds(ids: string[]): Promise<TimelinePerson[]> {
    const unique = Array.from(new Set(ids.filter((id) => id && id.trim()))).slice(0, 50);
    if (unique.length === 0) return [];
    const qs = new URLSearchParams({ ids: unique.join(',') });
    const resp = (await withTimeout(
      webbios.client.get(`/timeline/people?${qs.toString()}`),
      TIMELINE_REQUEST_TIMEOUT_MS
    )) as { success?: boolean; data?: { people?: TimelinePerson[] } } | null;
    return Array.isArray(resp?.data?.people) ? resp.data.people : [];
  },

  async executeFeedAction(params: {
    appSlug: string;
    itemId: string;
    action: WorkspaceActivityFeedAction;
    body: Record<string, string | number | boolean>;
    message?: string;
    idempotencyKey: string;
  }): Promise<unknown> {
    const resolvedPath = params.action.pathTemplate.replace(
      ':id',
      encodeURIComponent(params.itemId)
    );
    const payload: Record<string, unknown> = { ...params.body };
    if (params.action.input === 'message' && typeof params.message === 'string') {
      payload.message = params.message.trim();
    }
    return webbios.client.requestAppGateway(params.appSlug, resolvedPath, {
      method: params.action.method,
      body: JSON.stringify(payload),
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': params.idempotencyKey,
      },
    });
  },
};

function getItemLocalDayKey(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function findOldestDoneAt(items: TimelineFeedItem[]): string | null {
  let oldest: string | null = null;
  let oldestMs = Infinity;
  for (const item of items) {
    if (item.state !== 'done') continue;
    const ms = Date.parse(item.at);
    if (!Number.isFinite(ms)) continue;
    if (ms < oldestMs) {
      oldestMs = ms;
      oldest = item.at;
    }
  }
  return oldest;
}

export function mergeRefreshPreservingOlderPages(
  prevItems: TimelineFeedItem[],
  freshItems: TimelineFeedItem[],
  freshSinceIso: string,
  freshTruncated: boolean
): TimelineFeedItem[] {
  const freshUids = new Set(freshItems.map((i) => i.uid));
  const freshDoneIdDayKeys = new Set(
    freshItems
      .filter((i) => i.state === 'done')
      .map((i) => `${i.sourceSlug}:${i.id}:${getItemLocalDayKey(i.at)}`)
  );
  const oldestFreshDoneAt = freshTruncated ? findOldestDoneAt(freshItems) : null;
  const retainBeforeMs = Date.parse(oldestFreshDoneAt ?? freshSinceIso);
  const retainedOlder = prevItems.filter((i) => {
    if (i.state !== 'done') return false;
    if (freshUids.has(i.uid)) return false;
    if (freshDoneIdDayKeys.has(`${i.sourceSlug}:${i.id}:${getItemLocalDayKey(i.at)}`)) return false;
    const itemMs = Date.parse(i.at);
    return Number.isFinite(itemMs) && Number.isFinite(retainBeforeMs) && itemMs < retainBeforeMs;
  });
  return [...freshItems, ...retainedOlder];
}

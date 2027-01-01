import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAuth } from '../App';
import { useWorkspace } from './WorkspaceContext';
import {
  timelineService,
  type AppFeedDescriptor,
  type TimelinePerson,
} from '../services/timelineService';

export type TimelineSidebarFilter =
  | { kind: 'all' }
  | { kind: 'person'; id: string }
  | { kind: 'app'; slug: string };

interface TimelineContextValue {
  needsYouCount: number;
  setNeedsYouCount: (count: number) => void;
  staffPeople: TimelinePerson[];
  feedApps: AppFeedDescriptor[];
  sidebarFilter: TimelineSidebarFilter;
  setSidebarFilter: (next: TimelineSidebarFilter) => void;
  togglePersonFilter: (personId: string) => void;
  toggleAppFilter: (appSlug: string) => void;
  clearSidebarFilter: () => void;
}

const TimelineContext = createContext<TimelineContextValue | null>(null);

export function TimelineProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, user } = useAuth();
  const { capabilities } = useWorkspace();
  const [needsYouCount, setNeedsYouCount] = useState(0);
  const [staffPeople, setStaffPeople] = useState<TimelinePerson[]>([]);
  const [sidebarFilter, setSidebarFilter] = useState<TimelineSidebarFilter>({ kind: 'all' });

  const isOwner = user?.role === 'owner';

  const feedApps = useMemo<AppFeedDescriptor[]>(() => {
    const rawApps = capabilities?.apps ?? [];
    return rawApps
      .filter(
        (
          a
        ): a is typeof a & {
          activityFeed: NonNullable<typeof a.activityFeed>;
        } => Boolean(a.activityFeed?.enabled === true)
      )
      .map((a) => ({
        slug: a.slug,
        name: a.name,
        entryRoute: a.entryRoute ?? null,
        activityFeed: a.activityFeed,
      }));
  }, [capabilities?.apps]);

  // Reset state across auth boundaries
  useEffect(() => {
    if (!isAuthenticated || !user?.id) {
      setNeedsYouCount(0);
      setStaffPeople([]);
      setSidebarFilter({ kind: 'all' });
      return;
    }
    if (!isOwner) {
      setStaffPeople([]);
      return;
    }
    let cancelled = false;
    timelineService
      .fetchStaffPeople()
      .then((people) => {
        if (!cancelled) {
          setStaffPeople(people.filter((p) => p.id !== user.id));
        }
      })
      .catch(() => {
        if (!cancelled) setStaffPeople([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, user?.id, isOwner]);

  const value = useMemo<TimelineContextValue>(
    () => ({
      needsYouCount,
      setNeedsYouCount,
      staffPeople,
      feedApps,
      sidebarFilter,
      setSidebarFilter,
      togglePersonFilter: (personId: string) =>
        setSidebarFilter((prev) =>
          prev.kind === 'person' && prev.id === personId
            ? { kind: 'all' }
            : { kind: 'person', id: personId }
        ),
      toggleAppFilter: (appSlug: string) =>
        setSidebarFilter((prev) =>
          prev.kind === 'app' && prev.slug === appSlug
            ? { kind: 'all' }
            : { kind: 'app', slug: appSlug }
        ),
      clearSidebarFilter: () => setSidebarFilter({ kind: 'all' }),
    }),
    [needsYouCount, staffPeople, feedApps, sidebarFilter]
  );

  return <TimelineContext.Provider value={value}>{children}</TimelineContext.Provider>;
}

export function useTimeline(): TimelineContextValue {
  const ctx = useContext(TimelineContext);
  if (!ctx) {
    throw new Error('useTimeline must be used inside TimelineProvider');
  }
  return ctx;
}

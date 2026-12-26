import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { FollowedSeriesBridge, SeriesFollowedEmitter } from '../../../shared/bridge';
import type { ExternalMetadataMatch } from '../../../shared/bridge';
import { useAdultFiltered } from '../../../shared/context/adult-filter';
import { useStrings } from '../../../shared/i18n';
import type { Strings } from '../../../shared/i18n';
import { EventBus, useEvent } from '../../../shared/managers/events';
import { SerialsService, SerialService } from '../../../shared/services/serials';
import { ChapterEvents } from '../../../shared/tools/chapters';
import { FollowedSyncTool, SeriesTool, SerieTool, SerieEvents, serieDigestResolvedPayload } from '../../../shared/tools/serials';
import { SeriesDigestIndex, type SeriesDigestIndexEntry } from '../../../shared/managers/store';
import { StartScreenPrefs } from '../../../shared/tools/startup';
import { LibraryEvents } from '../library.events';
import { LibraryPrefs, DEFAULT_SORT_MODE, DEFAULT_VIEW_MODE } from '../library.prefs';
import { LibraryTool, type LibraryEntry } from '../library.tool';
import type { LibrarySortMode, LibraryViewMode, UseLibraryOptions } from '../library.types';

// Debounce for the background reconcile after a cross-screen chapter-read event: marking several
// chapters in quick succession collapses into one reload, not one per mark.
const RECONCILE_DEBOUNCE_MS = 400;

// A card past this scroll offset (px) with the user scrolling up shows the scroll-to-top button.
const SCROLL_TOP_THRESHOLD = 300;

// After a force-refresh that actually reached the network, the "Atualizado às HH:MM:SS" banner
// stays up this long, then hides itself. A cache-first mount never shows this variant.
const BANNER_CONFIRMED_MS = 4000;

// Older than this and the data is "stale" — matches :content-digest's SERIAL cache TTL (15 min),
// the same window buildSerialsDigest itself uses to decide a background refresh is due.
const STALE_AFTER_MS = 15 * 60 * 1000;

// A just-assembled Library list, shared across every useLibrary instance so the SECOND screen to
// mount (Library <-> Following) — or the FIRST one after a splash that pre-fetched — paints it
// synchronously instead of flashing a spinner over identical data.
//
// It is a plain module variable, not React state / Context: one copy per JS bundle lifetime, no
// re-render fan-out, nobody subscribes. Best-effort by construction — any screen that needs the
// list still fetches it itself; this only lets a producer hand it off so a consumer can skip that
// fetch. Producers: load()'s .then() here, and seedLibrary() (called by the splash). Consumers:
// the useReducer lazy initializer + the mount effect below. `null` until the first producer runs
// (e.g. a deeplink straight into a series, then navigating up to Library — nothing seeded it, so
// that mount just does a normal load). Not persisted (that was the rc57 Store snapshot, dropped
// for its allocation cost) — the Kotlin per-series cache is the cold-start source.
let lastAssembled: { entries: LibraryEntry[]; lastUpdatedEpochMs: number | null; atEpochMs: number } | null = null;

// A mount reuses lastAssembled without its own fetch only while it's this fresh; older than this,
// the mount does a normal background load() instead.
const HANDOFF_FRESH_MS = 30 * 1000;

function freshHandoff(): { entries: LibraryEntry[]; lastUpdatedEpochMs: number | null } | null {
  if (lastAssembled && Date.now() - lastAssembled.atEpochMs < HANDOFF_FRESH_MS) {
    return { entries: lastAssembled.entries, lastUpdatedEpochMs: lastAssembled.lastUpdatedEpochMs };
  }
  return null;
}

// Producer entry point for code OUTSIDE useLibrary — the splash calls this with the list it
// already fetched, so the first Library/Following screen mounts with data and no fetch. Same
// channel the Library <-> Following handoff uses; a subsequent real load() overwrites it.
export function seedLibrary(entries: LibraryEntry[], lastUpdatedEpochMs: number | null): void {
  lastAssembled = { entries, lastUpdatedEpochMs, atEpochMs: Date.now() };
}

let libraryInstanceSeq = 0;

// What the freshness strip under the header shows. 'confirmed' is the transient post-refresh
// state; 'offline' means the last load failed but we're still showing cached rows; 'stale' means
// the newest cached row is past STALE_AFTER_MS; 'none' hides the strip.
export type LibraryBannerState =
  | { kind: 'none' }
  | { kind: 'confirmed'; atEpochMs: number }
  | { kind: 'stale'; sinceEpochMs: number }
  | { kind: 'offline'; sinceEpochMs: number | null };

// ── state ────────────────────────────────────────────────────────────────────
// `data` is ALWAYS the raw unsorted, unfiltered list exactly as assembleLibrary produced it. The
// reducer never sorts or filters — sorting is a pure view concern (see the useMemo in the hook),
// so changing sortMode is a single field write, not a data rebuild, and never a refetch.

interface State {
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  data: LibraryEntry[];
  sortMode: LibrarySortMode;
  // Newest per-series cache timestamp reported by the last successful SerialsService.get()
  // (SerialsDigest.lastUpdatedEpochMs). null until the first success / on an empty library.
  lastUpdatedEpochMs: number | null;
  // Set when a load fails while `data` still holds cached rows — drives the 'offline' banner.
  loadFailed: boolean;
  // Set right after a force-refresh that reached the network — drives the transient 'confirmed'
  // banner. Cleared on a timer (BANNER_CONFIRMED_MS) and on any non-forced load.
  confirmedAtEpochMs: number | null;
  // True when initState() seeded this instance from a fresh handoff (the other tab, or the
  // splash). The mount effect uses it to decide whether to fetch — an empty seeded list (a
  // genuinely empty library) must NOT trigger a fetch, so this can't be inferred from data.length.
  hydratedFromHandoff: boolean;
}

type Action =
  | { type: 'LOADING' }
  | { type: 'REFRESHING' }
  | { type: 'LOADED'; data: LibraryEntry[]; lastUpdatedEpochMs: number | null; forced: boolean }
  // Data assembled by ANOTHER useLibrary instance (or by lastAssembled on mount). Same effect on
  // state as LOADED with forced=false, but it must never trigger a load() or an emit — that's what
  // keeps the cross-screen handoff from looping.
  | { type: 'HYDRATE'; data: LibraryEntry[]; lastUpdatedEpochMs: number | null }
  | { type: 'ERROR'; error: string }
  | { type: 'CLEAR_CONFIRMED' }
  | { type: 'SET_SORT_MODE'; mode: LibrarySortMode }
  | { type: 'SET_FOLLOWED_IDS'; ids: string[] }
  | { type: 'TOGGLE_FOLLOW'; seriesId: string }
  // `t` rides along on the two actions that change a count: the row carries its labels already
  // localized, so whoever changes a number must hand the reducer the strings to rebuild them.
  // Keeps the reducer pure — it never reaches for a context.
  | { type: 'PATCH_ENTRY'; seriesId: string; patch: Partial<LibraryEntry>; t: Strings }
  // The language changed. Rows carry their labels already built, so they'd otherwise keep the
  // previous language until the next load — rebuild every label in place, from the raw fields
  // each row already holds. No refetch: nothing about the DATA changed, only how it reads.
  | { type: 'RELABEL'; t: Strings }
  | { type: 'ADJUST_READ'; seriesId: string; delta: number; t: Strings };

// Pure view transform — sort a list by the current mode. Not in the reducer: called by a useMemo
// keyed on (data, sortMode) so it re-runs only when one of those actually changes.
function sortEntries(data: LibraryEntry[], mode: LibrarySortMode): LibraryEntry[] {
  if (mode === 'ALPHABETICAL') {
    return [...data].sort((a, b) => a.name.localeCompare(b.name));
  }
  return [...data].sort((a, b) => {
    const ta = a.lastChapterAddedEpochMs ?? 0;
    const tb = b.lastChapterAddedEpochMs ?? 0;
    if (tb !== ta) {return tb - ta;}
    return a.name.localeCompare(b.name);
  });
}

// Recomputes progress + every derived label after an in-place count change (a cross-screen mark
// or a lazy enrichment landing). Clamps the chapter count first, then delegates to the shared
// normalizer so a label never drifts from the number it describes.
function withRecomputedProgress(entry: LibraryEntry, t: Strings): LibraryEntry {
  if (entry.readChapters == null || entry.chapterCount == null || entry.chapterCount <= 0) {
    return SerieTool.relabel({ card: entry, t });
  }
  const readChapters = Math.max(0, Math.min(entry.chapterCount, entry.readChapters));
  return SerieTool.relabel({ card: { ...entry, readChapters }, t });
}

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'LOADING':
      return { ...state, loading: true, error: null };
    case 'REFRESHING':
      return { ...state, refreshing: true, error: null };
    case 'LOADED':
      return {
        ...state,
        loading: false,
        refreshing: false,
        error: null,
        loadFailed: false,
        data: action.data,
        lastUpdatedEpochMs: action.lastUpdatedEpochMs,
        confirmedAtEpochMs: action.forced ? Date.now() : null,
      };
    case 'HYDRATE':
      // Reference-equality guard: the same array handed back (a re-emit we already applied) is a
      // no-op, so it can't drive an extra render.
      if (state.data === action.data && !state.loading) {
        return state;
      }
      return {
        ...state,
        loading: false,
        refreshing: false,
        error: null,
        loadFailed: false,
        data: action.data,
        lastUpdatedEpochMs: action.lastUpdatedEpochMs,
      };
    case 'ERROR':
      // Keep whatever `data` is already on screen — only flag the failure so the banner can say
      // "offline". A hard error with no data at all is still surfaced via `error`.
      return { ...state, loading: false, refreshing: false, error: action.error, loadFailed: true };
    case 'CLEAR_CONFIRMED':
      return state.confirmedAtEpochMs == null ? state : { ...state, confirmedAtEpochMs: null };
    case 'SET_SORT_MODE':
      return state.sortMode === action.mode ? state : { ...state, sortMode: action.mode };
    case 'SET_FOLLOWED_IDS': {
      const followed = new Set(action.ids);
      // No-op if nothing changed — avoids a re-render when the emitter fires with the same set.
      if (state.data.every(e => e.isFollowed === followed.has(e.id))) {
        return state;
      }
      return { ...state, data: state.data.map(e => ({ ...e, isFollowed: followed.has(e.id) })) };
    }
    case 'TOGGLE_FOLLOW':
      return {
        ...state,
        data: state.data.map(e => (e.id === action.seriesId ? { ...e, isFollowed: !e.isFollowed } : e)),
      };
    case 'PATCH_ENTRY': {
      const idx = state.data.findIndex(e => e.id === action.seriesId);
      if (idx === -1) {
        return state;
      }
      const patched = withRecomputedProgress({ ...state.data[idx], ...action.patch }, action.t);
      const next = state.data.slice();
      next[idx] = patched;
      return { ...state, data: next };
    }
    case 'RELABEL': {
      if (state.data.length === 0) {
        return state;
      }
      return { ...state, data: state.data.map(entry => SerieTool.relabel({ card: entry, t: action.t })) };
    }
    case 'ADJUST_READ': {
      const idx = state.data.findIndex(e => e.id === action.seriesId);
      if (idx === -1) {
        return state;
      }
      const e = state.data[idx];
      if (e.readChapters == null || e.chapterCount == null || e.chapterCount <= 0) {
        return state;
      }
      const next = state.data.slice();
      next[idx] = withRecomputedProgress(
        { ...e, readChapters: Math.max(0, Math.min(e.chapterCount, e.readChapters + action.delta)) },
        action.t,
      );
      return { ...state, data: next };
    }
  }
}

// How much a chapter-read change moves a series' READ count. With prevStatus known, only a real
// crossing of the READ boundary counts; without it, an optimistic ±1 the clamp + reload reconcile.
function readCountDelta(readStatus: string, prevStatus: string | undefined): number {
  if (prevStatus != null) {
    if (prevStatus !== 'READ' && readStatus === 'READ') {return 1;}
    if (prevStatus === 'READ' && readStatus !== 'READ') {return -1;}
    return 0;
  }
  return readStatus === 'READ' ? 1 : -1;
}

const initial: State = {
  loading: true,
  refreshing: false,
  error: null,
  data: [],
  sortMode: DEFAULT_SORT_MODE,
  lastUpdatedEpochMs: null,
  loadFailed: false,
  confirmedAtEpochMs: null,
  hydratedFromHandoff: false,
};

// Lazy reducer initializer — runs once, BEFORE the first render. If a producer (the other tab, or
// the splash) left a fresh list, start from it with loading already false, so this instance never
// renders a spinner frame. Otherwise start from `initial` and let the mount effect fetch.
function initState(): State {
  const handoff = freshHandoff();
  if (!handoff) {
    return initial;
  }
  return {
    ...initial,
    loading: false,
    data: handoff.entries,
    lastUpdatedEpochMs: handoff.lastUpdatedEpochMs,
    hydratedFromHandoff: true,
  };
}

// ── list assembly (the hook owns "when/how to fetch", like serie.hooks.ts's own load) ─────────

// Reads whatever the persistent SeriesDigestIndex already has for these ids (a series the user
// opened before). Missing → not in the map. Runs for every id up front, in one pass — no per-id
// event, no per-id dispatch.
async function readIndexFor(ids: string[]): Promise<Map<string, SeriesDigestIndexEntry>> {
  const out = new Map<string, SeriesDigestIndexEntry>();
  const settled = await Promise.allSettled(ids.map(id => SeriesDigestIndex.get(id)));
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled' && result.value) {
      out.set(ids[i], result.value);
    }
  });
  return out;
}

// Fetches every followed series' digest (full=false — the card only needs counts) in parallel and
// returns the per-series index projection. It does NOT emit SerieEvents.digestResolved per series
// — that event is the SerieScreen's channel for a user-opened series; firing it here for every
// followed series would bounce straight back into this hook's own listener (a re-render per
// followed series). The results are folded into the assembled list directly instead.
async function loadFollowedDigests(
  followedIds: string[],
  force: boolean,
): Promise<Map<string, SeriesDigestIndexEntry>> {
  const out = new Map<string, SeriesDigestIndexEntry>();
  if (followedIds.length === 0) {
    return out;
  }
  const settled = await Promise.allSettled(followedIds.map(seriesId => SerialService.get({ seriesId, force })));
  settled.forEach((result, i) => {
    if (result.status !== 'fulfilled' || !result.value.isSuccess) {
      return;
    }
    const payload = serieDigestResolvedPayload(result.value);
    out.set(followedIds[i], {
      readChapters: payload.readChapters,
      totalChapters: payload.totalChapters,
      publicationStatus: payload.publicationStatus,
    });
  });
  return out;
}

function settledOr<T>(result: PromiseSettledResult<T>, fallback: T): T {
  return result.status === 'fulfilled' ? result.value : fallback;
}

// Assembles LibraryEntry[] from the batch sources.
//
// `light` (the default now) is the fast path: ONE cache-first SerialsService.get() for the list +
// whatever the SeriesDigestIndex cache already holds locally (series opened before). It does NOT
// fetch a per-series digest for every followed series, nor the batch BFF match — those two were
// the ~17-25s / heap-blowing tail on device (see Task 038). The Library/Following screen fills
// each card in lazily, per viewport (enrichEntries below).
//
// `light: false` keeps the old all-at-once behaviour (list + batch BFF + every followed digest +
// full index) for any caller that genuinely needs the whole thing up front. Nothing uses it
// today; kept because the cost of removing vs. keeping is a wash and it documents the contrast.
//
// Only SerialsService.get() is critical — if it rejects or comes back a Failure, this rejects.
// Everything else degrades that piece and the rest of the list still renders.
//
// Exported so the splash can run the same assembly on boot and hand the result to seedLibrary().
export async function assembleLibrary({
  force,
  light = true,
  t,
}: {
  force: boolean;
  light?: boolean;
  // Needed because the row shape now carries its labels already localized (SerieTool.normalize
  // .card). The caller passes its own strings, so a language switch re-assembles with the new
  // ones instead of leaving stale labels behind.
  t: Strings;
}): Promise<{ entries: LibraryEntry[]; lastUpdatedEpochMs: number | null }> {
  // const t0 = Date.now(); // re-enable with the timing traces below (backlog 015-telemetria-interna-debug)
  const [serialsResult, followedResult] = await Promise.allSettled([
    SerialsService.get({ force }),
    FollowedSeriesBridge.getAllIds(),
  ]);

  if (serialsResult.status !== 'fulfilled') {
    throw serialsResult.reason instanceof Error ? serialsResult.reason : new Error(String(serialsResult.reason));
  }
  if (!serialsResult.value.isSuccess) {
    throw new Error(serialsResult.value.error.message ?? serialsResult.value.error.code ?? 'serials digest failed');
  }
  const digest = serialsResult.value;
  const series = SeriesTool.normalize({ serials: digest.serials });
  const followedIds = settledOr(followedResult, [] as string[]);
  const followedSet = new Set(followedIds);
  // Having read anything is what unlocks the Dashboard tab (for good — see StartScreenPrefs).
  // Raised from here because the list is already in hand and this runs on every launch.
  if (series.some(s => (s.pages?.read ?? 0) > 0)) {
    StartScreenPrefs.unlockDashboard();
  }
  // Assemble timing trace — kept for the debug task (backlog 015-telemetria-interna-debug).
  // console.log(`[library] assemble light=${light} serials=${series.length} listMs=${Date.now() - t0}`);

  let matches: (ExternalMetadataMatch | null)[] = [];
  let indexBySeriesId: Map<string, SeriesDigestIndexEntry> = new Map();

  if (light) {
    // Read the local index for the FOLLOWED series only, never the whole library —
    // SeriesDigestIndex.get is one Room bridge call each, so reading all N (300+) was the "light"
    // assembly's real cost. Followed is a small set and it's what the Following tab renders; a
    // non-followed card gets its index/digest via the viewport enrichment below.
    indexBySeriesId = await readIndexFor(followedIds);
  } else {
    const [matchesResult] = await Promise.allSettled([
      SerialsService.externalDetails.sync({
        series: series.map(s => ({ seriesId: s.id, seriesName: s.name })),
      }),
    ]);
    matches = settledOr(matchesResult, [] as (ExternalMetadataMatch | null)[]);

    const freshDigests = await loadFollowedDigests(followedIds, force);
    const idsNeedingIndex = series.map(s => s.id).filter(id => !freshDigests.has(id));
    const staleIndex = await readIndexFor(idsNeedingIndex);
    indexBySeriesId = new Map<string, SeriesDigestIndexEntry>([...staleIndex, ...freshDigests]);
  }
  // console.log(`[library] assemble done light=${light} totalMs=${Date.now() - t0}`);
  return {
    entries: LibraryTool.normalize({ series, matches, indexBySeriesId, followedIds: followedSet, t }),
    lastUpdatedEpochMs: digest.lastUpdatedEpochMs,
  };
}

// ── lazy per-viewport enrichment ─────────────────────────────────────────────

// How many entries past the last visible one to enrich ahead (scroll direction only — scrolling
// back up almost always hits already-enriched cards).
const ENRICH_LOOKAHEAD = 10;
// Max concurrent enrich fetches. The all-at-once version fired N and blew the heap; this caps it.
const ENRICH_CONCURRENCY = 4;

// Runs `worker` over `items` with at most `limit` in flight at once.
async function mapWithLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await worker(items[idx]).catch(() => undefined);
    }
  });
  await Promise.all(runners);
}

// ── hook ─────────────────────────────────────────────────────────────────────

export function useLibrary({ filter, prefsKey = 'library' }: UseLibraryOptions = {}) {
  const [state, dispatch] = useReducer(reducer, undefined, initState);
  // Rows carry their labels already localized, so assembly and every count patch need the
  // strings. Held in a ref as well: the callbacks below are deliberately dependency-free
  // (stable identities for the FlatList), and must read the CURRENT strings, not the ones
  // captured when they were created.
  const t = useStrings();
  const tRef = useRef(t);
  const previousTRef = useRef(t);
  tRef.current = t;

  // Rows hold their labels as finished strings, so a language change has to rewrite them — the
  // list itself is still valid, only its wording is stale. Compared against the PREVIOUS value
  // rather than run on every render: the first render's rows were already built with these
  // strings, and re-labelling them would be a wasted pass over the whole list.
  useEffect(() => {
    if (previousTRef.current !== t) {
      previousTRef.current = t;
      dispatch({ type: 'RELABEL', t });
    }
  }, [t]);
  const [viewMode, setViewModeState] = useState<LibraryViewMode>(DEFAULT_VIEW_MODE);
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadInFlightRef = useRef(false);
  const loadRef = useRef<(force?: boolean) => void>(() => {});
  const enrichSeriesRef = useRef<(seriesId: string, seriesName: string) => Promise<void>>(async () => {});
  // Stable id for THIS instance — lets the assembled-list listener below ignore its own emit.
  const instanceIdRef = useRef<string>('');
  if (instanceIdRef.current === '') {
    instanceIdRef.current = `lib-${(libraryInstanceSeq += 1)}`;
  }

  // "Already enriched (or in flight)" series ids — reset whenever a fresh list replaces state.data
  // (a load/refresh/hydrate), NOT on a per-card PATCH_ENTRY (that would loop: patch → reset →
  // re-enrich → patch). See onViewableIndices below.
  const enrichedRef = useRef<Set<string>>(new Set());
  const enrichInFlightRef = useRef(false);

  // Assemble (or refresh) the list. Guards against a second concurrent run (mount kicks one, and
  // a cross-screen event could kick another before the first settles). No RN-side snapshot write —
  // SerialsService.get() is cache-first on the Kotlin side, so a warm mount is already fast.
  //
  // On success it publishes LibraryEvents.assembled (and fills the module-level lastAssembled) so
  // the OTHER LibraryScreen (Library <-> Following) can paint the same list without re-fetching.
  // This is the ONLY emit; the listener never re-emits and never calls load(), so there is no
  // cycle — see library.events.ts.
  const load = useCallback((force = false) => {
    if (loadInFlightRef.current) {
      return;
    }
    loadInFlightRef.current = true;
    dispatch(force ? { type: 'REFRESHING' } : { type: 'LOADING' });
    assembleLibrary({ force, t: tRef.current })
      .then(({ entries, lastUpdatedEpochMs }) => {
        enrichedRef.current = new Set();
        dispatch({ type: 'LOADED', data: entries, lastUpdatedEpochMs, forced: force });
        seedLibrary(entries, lastUpdatedEpochMs);
        EventBus.emit(LibraryEvents.assembled, {
          instanceId: instanceIdRef.current,
          entries,
          lastUpdatedEpochMs,
          assembledAtEpochMs: Date.now(),
        });
      })
      .catch((e: unknown) => dispatch({ type: 'ERROR', error: e instanceof Error ? e.message : 'Unknown error' }))
      .finally(() => {
        loadInFlightRef.current = false;
      });
  }, []);
  loadRef.current = load;

  // Mount: initState() may have seeded this instance from a fresh handoff (the other tab, or the
  // splash just pre-fetched) — that producer already refreshed, so skip this mount's own fetch.
  // Only fetch on a cold start (no fresh handoff). The Kotlin per-series cache keeps that fast.
  useEffect(() => {
    if (!state.hydratedFromHandoff) {
      loadRef.current(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The other LibraryScreen finished assembling while this one is mounted (both tabs alive). Take
  // its list as-is. HYDRATE only — no load(), no re-emit — so this can never bounce back.
  useEvent(LibraryEvents.assembled, ({ instanceId, entries, lastUpdatedEpochMs }) => {
    if (instanceId === instanceIdRef.current) {
      return;
    }
    enrichedRef.current = new Set();
    dispatch({ type: 'HYDRATE', data: entries, lastUpdatedEpochMs });
  });

  // Persisted view/sort prefs for this tab.
  useEffect(() => {
    LibraryPrefs.getViewMode(prefsKey).then(setViewModeState).catch(() => {});
    LibraryPrefs.getSortMode(prefsKey).then(mode => dispatch({ type: 'SET_SORT_MODE', mode })).catch(() => {});
  }, [prefsKey]);

  // A series' digest resolved elsewhere (the user opened its SerieScreen) — patch that one card's
  // chapter counts in place. One dispatch per event, and the reducer no-ops if the series isn't
  // in the list. publicationStatus isn't patched (the event carries the raw string, not the
  // card's normalized enum) — the next load picks it up from the warmed index.
  useEvent(SerieEvents.digestResolved, ({ seriesId, readChapters, totalChapters }) => {
    if (readChapters == null && totalChapters == null) {return;}
    dispatch({
      type: 'PATCH_ENTRY',
      seriesId,
      t: tRef.current,
      patch: {
        ...(readChapters != null ? { readChapters } : {}),
        ...(totalChapters != null ? { chapterCount: totalChapters } : {}),
      },
    });
  });

  // Follow state changed from another screen while this tab stays mounted. The reducer no-ops if
  // the set is unchanged, so an idle emit costs nothing.
  useEffect(() => {
    const sub = SeriesFollowedEmitter.addListener('seriesFollowedIds', (ids: string[]) => {
      dispatch({ type: 'SET_FOLLOWED_IDS', ids });
    });
    return () => sub.remove();
  }, []);

  // Chapter read/unread from another screen — optimistic in-place move, then one debounced
  // background reload to reconcile the aggregate.
  //
  // A card that never had its chapter digest enriched yet (still showing page-based progress,
  // no readChapters/chapterCount — see LibraryEntry's doc) can't be adjusted in place:
  // ADJUST_READ/withRecomputedProgress both no-op on it (nothing to increment). Left alone, it
  // would keep showing the stale page-based fraction (e.g. "99%") until the next full reload
  // happens to land after the server-side count caught up — which is exactly the "Following says
  // 99%, opening the series shows 100%, going back finally corrects it" bug. So for that case,
  // re-enrich this one series right away instead of waiting on the debounced reload: it fetches
  // the real chapter digest and PATCH_ENTRYs the card out of page-based mode immediately.
  useEvent(ChapterEvents.readStatusChanged, ({ chapter, changed, phase }) => {
    if (phase === 'confirmed') {return;}
    const entry = state.data.find(e => e.id === chapter.seriesId);
    if (entry && (entry.readChapters == null || entry.chapterCount == null)) {
      enrichSeriesRef.current(chapter.seriesId, entry.name);
      return;
    }
    const base = readCountDelta(changed.readStatus, changed.prevStatus);
    const delta = phase === 'reverted' ? -base : base;
    if (delta !== 0) {
      dispatch({ type: 'ADJUST_READ', seriesId: chapter.seriesId, delta, t: tRef.current });
    }
    if (reconcileTimerRef.current) {clearTimeout(reconcileTimerRef.current);}
    reconcileTimerRef.current = setTimeout(() => loadRef.current(false), RECONCILE_DEBOUNCE_MS);
  });
  useEffect(
    () => () => {
      if (reconcileTimerRef.current) {clearTimeout(reconcileTimerRef.current);}
    },
    [],
  );

  // Favorites are asked for again too, on their own: the list doesn't wait, and what changed
  // arrives through SeriesFollowedEmitter.
  const refresh = useCallback(() => {
    FollowedSyncTool.sync({ force: true });
    return load(true);
  }, [load]);

  const setViewMode = useCallback(
    (mode: LibraryViewMode) => {
      setViewModeState(mode);
      LibraryPrefs.setViewMode(prefsKey, mode);
    },
    [prefsKey],
  );

  const setSortMode = useCallback(
    (mode: LibrarySortMode) => {
      dispatch({ type: 'SET_SORT_MODE', mode });
      LibraryPrefs.setSortMode(prefsKey, mode);
    },
    [prefsKey],
  );

  const toggleSortMode = useCallback(() => {
    setSortMode(state.sortMode === 'RECENTLY_UPDATED' ? 'ALPHABETICAL' : 'RECENTLY_UPDATED');
  }, [state.sortMode, setSortMode]);

  const toggleViewMode = useCallback(() => {
    setViewMode(viewMode === 'GRID' ? 'LIST' : 'GRID');
  }, [viewMode, setViewMode]);

  // ── derived view state — sort + filter live here, not in the reducer ─────────
  // Re-runs only when the raw list, the sort mode or the filter actually change. The toggle just
  // flips sortMode; this re-orders the list already in hand, no fetch, no re-normalization.
  const sortedAndFiltered = useMemo(() => {
    const sorted = sortEntries(state.data, state.sortMode);
    return filter ? sorted.filter(filter) : sorted;
  }, [state.data, state.sortMode, filter]);

  // The adult filter is the last step, applied here at read time: state.data stays the raw list, so
  // changing the mode never touches the reducer, the cache or the enrichment.
  const data = useAdultFiltered({ items: sortedAndFiltered, idOf: entry => entry.id });

  // Freshness strip state. 'confirmed' wins right after a successful force-refresh (transient);
  // then 'offline' if the last load failed but rows are still shown; then 'stale' if the newest
  // cached row is old; else 'none'.
  const bannerState = useMemo<LibraryBannerState>(() => {
    if (state.confirmedAtEpochMs != null) {
      return { kind: 'confirmed', atEpochMs: state.confirmedAtEpochMs };
    }
    if (state.loadFailed && state.data.length > 0) {
      return { kind: 'offline', sinceEpochMs: state.lastUpdatedEpochMs };
    }
    if (
      state.lastUpdatedEpochMs != null &&
      Date.now() - state.lastUpdatedEpochMs >= STALE_AFTER_MS
    ) {
      return { kind: 'stale', sinceEpochMs: state.lastUpdatedEpochMs };
    }
    return { kind: 'none' };
  }, [state.confirmedAtEpochMs, state.loadFailed, state.data.length, state.lastUpdatedEpochMs]);

  // Auto-hide the 'confirmed' strip after BANNER_CONFIRMED_MS.
  useEffect(() => {
    if (state.confirmedAtEpochMs == null) {
      return;
    }
    const timer = setTimeout(() => dispatch({ type: 'CLEAR_CONFIRMED' }), BANNER_CONFIRMED_MS);
    return () => clearTimeout(timer);
  }, [state.confirmedAtEpochMs]);

  // Alphabet index: letter → first row index, only meaningful in LIST + ALPHABETICAL.
  const alphabetIndex = useMemo<Map<string, number>>(() => {
    if (viewMode !== 'LIST' || state.sortMode !== 'ALPHABETICAL') {return new Map();}
    const map = new Map<string, number>();
    data.forEach((entry, index) => {
      const letter = entry.name[0]?.toUpperCase() ?? '#';
      if (!map.has(letter)) {map.set(letter, index);}
    });
    return map;
  }, [data, viewMode, state.sortMode]);

  // GRID needs an even item count for a clean 2-column grid — pad with one null tail cell.
  const paddedData = useMemo<(LibraryEntry | null)[]>(
    () => (viewMode === 'GRID' && data.length % 2 !== 0 ? [...data, null] : data),
    [viewMode, data],
  );

  const [showScrollTop, setShowScrollTop] = useState(false);
  const lastOffsetY = useRef(0);
  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = e.nativeEvent.contentOffset.y;
    const scrollingUp = y < lastOffsetY.current;
    lastOffsetY.current = y;
    setShowScrollTop(scrollingUp && y > SCROLL_TOP_THRESHOLD);
  }, []);
  const hideScrollTop = useCallback(() => setShowScrollTop(false), []);

  // ── lazy per-viewport enrichment ───────────────────────────────────────────
  // The list renders from the light assembly (name + cover + whatever the index cache had). This
  // fills the rest of each card in — chapter counts / progress / status (SerialService.get) and
  // the BFF match (SerialService.externalDetail.sync, per-item) — but only for series near the
  // viewport, and only once each (enrichedRef, declared up top; reset on a fresh list). `data`
  // here is the sorted/filtered list, so viewable indices map straight onto it.
  const dataRef = useRef(data);
  dataRef.current = data;

  const enrichSeries = useCallback(async (seriesId: string, seriesName: string) => {
    // const t0 = Date.now(); // re-enable with the enrich timing trace below (backlog 015-telemetria-interna-debug)
    const [digestRes, matchRes] = await Promise.allSettled([
      SerialService.get({ seriesId }),
      SerialService.externalDetail.sync({ seriesId, seriesName }),
    ]);
    // Per-series enrich timing — kept for the debug task (backlog 015-telemetria-interna-debug).
    // console.log(`[library] enrich ${seriesId} ms=${Date.now() - t0}`);

    const patch: Partial<LibraryEntry> = {};
    if (digestRes.status === 'fulfilled' && digestRes.value.isSuccess) {
      const p = serieDigestResolvedPayload(digestRes.value);
      if (p.readChapters != null) { patch.readChapters = p.readChapters; }
      if (p.totalChapters != null) { patch.chapterCount = p.totalChapters; }
    }
    if (matchRes.status === 'fulfilled' && matchRes.value) {
      const m = matchRes.value;
      if (m.downloadedChapters != null) { patch.downloadedChapters = m.downloadedChapters; }
      patch.hasErrors = m.hasErrors;
      // The raw provider string goes in as-is; relabel (run by the reducer) maps it.
      if (m.status != null) { patch.rawPublicationStatus = m.status; }
    }
    if (Object.keys(patch).length > 0) {
      dispatch({ type: 'PATCH_ENTRY', seriesId, patch, t: tRef.current });
    }
  }, []);
  enrichSeriesRef.current = enrichSeries;

  // Called by the FlatList's onViewableItemsChanged. Takes the visible index range, expands it by
  // ENRICH_LOOKAHEAD downward, drops anything already enriched, and works through the rest
  // ENRICH_CONCURRENCY at a time. If a batch is already running, the new ids are queued (kept in
  // pendingEnrichRef) rather than marked-and-dropped, so scrolling during a batch never loses a
  // card.
  const pendingEnrichRef = useRef<LibraryEntry[]>([]);

  const drainEnrichQueue = useCallback(() => {
    if (enrichInFlightRef.current) { return; }
    const batch = pendingEnrichRef.current;
    if (batch.length === 0) { return; }
    pendingEnrichRef.current = [];
    enrichInFlightRef.current = true;
    // console.log(`[library] enrich batch n=${batch.length}`);
    mapWithLimit(batch, ENRICH_CONCURRENCY, e => enrichSeries(e.id, e.name)).finally(() => {
      enrichInFlightRef.current = false;
      drainEnrichQueue();
    });
  }, [enrichSeries]);

  const onViewableIndices = useCallback((firstVisible: number, lastVisible: number) => {
    const list = dataRef.current;
    if (list.length === 0) { return; }
    const end = Math.min(list.length - 1, lastVisible + ENRICH_LOOKAHEAD);
    for (let i = Math.max(0, firstVisible); i <= end; i++) {
      const e = list[i];
      if (e && !enrichedRef.current.has(e.id)) {
        enrichedRef.current.add(e.id);
        pendingEnrichRef.current.push(e);
      }
    }
    drainEnrichQueue();
  }, [drainEnrichQueue]);

  return {
    loading: state.loading,
    refreshing: state.refreshing,
    error: state.error,
    bannerState,
    data,
    // The raw list BEFORE `filter` — the screen needs this to tell "the library is genuinely
    // empty" (unfilteredCount === 0) apart from "a filter matched nothing" (data.length === 0 but
    // unfilteredCount > 0), which call for different empty-state messages.
    unfilteredCount: state.data.length,
    paddedData,
    viewMode,
    sortMode: state.sortMode,
    alphabetIndex,
    showScrollTop,
    hideScrollTop,
    handleScroll,
    onViewableIndices,
    refresh,
    setViewMode,
    setSortMode,
    toggleSortMode,
    toggleViewMode,
  };
}

// Test-only: clear the cross-instance handoff cache between test cases (it's module-level state,
// so it would otherwise leak from one test into the next).
export function __resetLibraryHandoff(): void {
  lastAssembled = null;
  libraryInstanceSeq = 0;
}

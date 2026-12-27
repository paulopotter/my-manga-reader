import type { Strings } from '../../shared/i18n';
import { DateTool } from '../../shared/tools/date';
import { DEFAULT_HOME_SETTINGS, type HomeSettings } from '../../shared/tools/home-settings';
import { SerieTool, type Serie } from '../../shared/tools/serials';
import type { DashboardData, DashboardItem, DashboardStats, LocalProgress } from './dashboard.types';

// DashboardTool — pure functions that shape the Dashboard's rails from the series list the
// Library already loads (SerialsService.get → SeriesTool.normalize). Local to this screen: nothing
// else asks for these rails. No fetch, no cache — the hook feeds it.

export const DASHBOARD_LIMITS = {
  continueReading: 10,
  followedUpdated: 10,
  recentlyUpdated: 10,
  unfinished: 10,
  recentlyAdded: 10,
} as const;

// How many series are looked at (their digests fetched) to order the rails of what is being read: the
// order depends on the chapters, which only the digest has, so it takes more than what the rail shows.
export const DASHBOARD_POOLS = {
  continueReading: 30,
  unfinished: 20,
} as const;

// "Continue reading" is for what is being read lately; a series left alone longer than this is in "not
// finished yet" until it is read again.
export const CONTINUE_WINDOW_DAYS = 30;

// Digests fetched beyond the rail size, so a candidate that turns out to have nothing to resume
// (every chapter read) does not leave the rail short.
export const CONTINUE_CANDIDATE_BUFFER = 4;

// Kavita reports "never" as year 1, which reads as a huge negative epoch.
function validEpoch(ms: number | undefined): number | undefined {
  return ms != null && ms > 0 ? ms : undefined;
}

function chapterAddedOf(serie: Serie): number | undefined {
  return validEpoch(serie.lastUpdatesUTC?.chapterAdded);
}

function createdOf(serie: Serie): number | undefined {
  return validEpoch(serie.lastUpdatesUTC?.created);
}

function readDateOf(serie: Serie): number | undefined {
  return validEpoch(serie.lastUpdatesUTC?.readDate);
}

function isFullyRead(serie: Serie): boolean {
  const pages = serie.pages;
  return pages != null && pages.total > 0 && pages.read >= pages.total;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// The chapter's number as a plain comparable value; undefined for a special or one with no number.
function numberOf(chapter: Serie['chapters'][number]): number | undefined {
  if (chapter.isSpecial) {return undefined;}
  return chapter.decimalNumber ?? chapter.number;
}

// Whether the digest has an unread chapter numbered beyond the highest one already read — i.e. a
// real new chapter at the end of the series, not an old one that turned up in the middle. A series
// with nothing read yet (or whose numbers cannot be compared) counts as yes: there is no "last read"
// to be behind.
function hasNewChapterAtEnd(digest: Serie): boolean {
  const readNumbers = digest.chapters.filter(c => c.readStatus === 'READ').map(numberOf).filter((n): n is number => n != null);
  if (readNumbers.length === 0) {return true;}
  const highestRead = Math.max(...readNumbers);
  const unread = digest.chapters.filter(c => c.readStatus !== 'READ').map(numberOf);
  // An unread chapter we cannot number is given the benefit of the doubt.
  return unread.some(n => n == null || n > highestRead);
}

function isInProgress(serie: Serie): boolean {
  const pages = serie.pages;
  return pages != null && pages.read > 0 && pages.read < pages.total;
}

const QUARTER_HOUR_MS = 15 * 60 * 1000;
const MAX_ZONE_OFFSET_MS = 14 * 60 * 60 * 1000;

// A series the user hid from "continue reading" stays hidden while its last read date is still the one
// it had when hidden; reading it again makes that date newer, and it is back.
// Dates remembered by older versions were in the server's local time, not UTC: the same reading then
// shows up later by exactly a zone offset, to the millisecond, and is not a new one.
function isHidden({ serie, hidden }: { serie: Serie; hidden: ReadonlyMap<string, number> }): boolean {
  const hiddenAt = hidden.get(serie.id);
  if (hiddenAt == null) {return false;}
  const later = (readDateOf(serie) ?? 0) - hiddenAt;
  return later <= 0 || (hiddenAt > 0 && later <= MAX_ZONE_OFFSET_MS && later % QUARTER_HOUR_MS === 0);
}

// How far behind the reader is in a series: how many chapters are left (specials aside), and whether
// they are caught up — all that is missing is the last chapter, or only what arrived after they last
// read. Unknown without the series' digest (the list has no chapters), which counts as not caught up.
function progressOf({ serie, digest }: { serie: Serie; digest: Serie | undefined }): { caughtUp: boolean; missing: number } {
  const numbered = (digest?.chapters ?? []).filter(chapter => !chapter.isSpecial);
  const missing = numbered.filter(chapter => chapter.readStatus !== 'READ');
  if (missing.length === 0) {return { caughtUp: false, missing: 0 };}
  const last = Math.max(...numbered.map(numberOf).filter((n): n is number => n != null));
  const readAt = readDateOf(serie);
  const onlyTheLast = missing.length === 1 && numberOf(missing[0]) === last;
  const onlyNewOnes = readAt != null && missing.every(chapter => (DateTool.parse.to.epochMs(chapter.createdUtc) ?? 0) > readAt);
  return { caughtUp: onlyTheLast || onlyNewOnes, missing: missing.length };
}

// The order of the rails of what is being read: first the series the reader is caught up with (fewest
// chapters left first, then the one read longest ago), then the others, most recently read first.
function orderByProgress({ series, digests }: { series: Serie[]; digests: ReadonlyMap<string, Serie> }): Serie[] {
  return series
    .map(serie => ({ serie, readAt: readDateOf(serie) ?? 0, ...progressOf({ serie, digest: digests.get(serie.id) }) }))
    .sort((a, b) => {
      if (a.caughtUp !== b.caughtUp) {return a.caughtUp ? -1 : 1;}
      return a.caughtUp ? a.missing - b.missing || a.readAt - b.readAt : b.readAt - a.readAt;
    })
    .map(({ serie }) => serie);
}

const NO_DIGESTS: ReadonlyMap<string, Serie> = new Map();

const NOT_HIDDEN: ReadonlyMap<string, number> = new Map();

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

// How far into the chapter to resume the reader is. The server's count (pages read) can lag what the
// reader just did — a novel is one "page" whose position only the device keeps, and the progress of a
// comic reaches the server in batches — so the device's own record wins when it is the newer of the two.
function resumeFraction({
  pages,
  status,
  local,
}: {
  pages: { count?: number; readCount?: number; resumePoint?: { recordedAtEpochMs?: number } } | undefined;
  status: string;
  local: LocalProgress | undefined;
}): number | undefined {
  const count = pages?.count;
  if (pages == null || count == null || count <= 0) {return undefined;}
  const server = status === 'IN_PROGRESS' && (pages.readCount ?? 0) > 0 ? clamp01(pages.readCount! / count) : undefined;
  if (local == null) {return server;}
  const device = clamp01((local.page + local.scrollFraction) / count);
  const recordedByServer = pages.resumePoint?.recordedAtEpochMs ?? 0;
  return device > 0 && local.updatedAtEpochMs >= recordedByServer ? device : server;
}

function baseItem({ serie, t }: { serie: Serie; t: Strings }): DashboardItem {
  return { seriesId: serie.id, name: serie.name, coverUrl: serie.coverImage.url, badge: SerieTool.formatBadge({ fileFormat: serie.fileFormat, t }) };
}

function updatedCaption({ serie, t }: { serie: Serie; t: Strings }): string | undefined {
  const added = chapterAddedOf(serie);
  return added != null ? DateTool.format.to.relative(added, t) : undefined;
}

export const DashboardTool = {
  // When the series was last read (epoch ms), 0 when never — what "hide from continue reading" remembers.
  lastReadOf({ serie }: { serie: Serie }): number {
    return readDateOf(serie) ?? 0;
  },

  progressOf,

  // The series "continue reading" chooses from: started, not finished, read in the last
  // CONTINUE_WINDOW_DAYS days, most recently read first, and not hidden by the user (`hidden`: series
  // id → its last read date when hidden). The order they are shown in is decided in `build`, with their
  // digests. Series-level pages are
  // all the list row carries, so a series whose pages are all read (and got a new chapter since) is not
  // seen here.
  continueCandidates({
    series,
    limit,
    hidden = NOT_HIDDEN,
    now = Date.now(),
  }: {
    series: Serie[];
    limit: number;
    hidden?: ReadonlyMap<string, number>;
    now?: number;
  }): Serie[] {
    const since = now - CONTINUE_WINDOW_DAYS * DAY_MS;
    return series
      .filter(s => isInProgress(s) && (readDateOf(s) ?? 0) >= since && !isHidden({ serie: s, hidden }))
      .sort((a, b) => (readDateOf(b) ?? 0) - (readDateOf(a) ?? 0))
      .slice(0, limit);
  },

  // One "continue reading" tile from a series digest (it carries the resume point and each
  // chapter's page counts). Null when there is nothing left to resume.
  continueItem({ serie, t, local }: { serie: Serie; t: Strings; local?: LocalProgress }): DashboardItem | null {
    const resume = serie.resumePoint;
    if (!resume) {return null;}
    const chapter = serie.chapters.find(c => c.id === resume.stoppedAtChapterId);
    const number = chapter?.isSpecial ? chapter.specialLabel : (chapter?.decimalNumber ?? chapter?.number);
    const fraction = resumeFraction({ pages: chapter?.pages, status: resume.status, local });
    return {
      ...baseItem({ serie, t }),
      chapterId: resume.stoppedAtChapterId,
      caption: number != null ? t.dashboardChapter.replace('{0}', String(number)) : undefined,
      progressFraction: fraction,
      progressLabel: fraction != null ? t.dashboardPercentRead.replace('{0}', String(Math.round(fraction * 100))) : undefined,
    };
  },

  // What a "continue reading" tile is made of, as one string: two digests of the same series with
  // the same signature draw the same tile, so a reload that changed nothing can leave the screen alone.
  continueSignature(serie: Serie): string {
    const resume = serie.resumePoint;
    const chapter = resume ? serie.chapters.find(c => c.id === resume.stoppedAtChapterId) : undefined;
    return JSON.stringify([
      serie.id,
      serie.name,
      serie.coverImage.url,
      resume?.stoppedAtChapterId,
      resume?.status,
      chapter?.isSpecial,
      chapter?.specialLabel,
      chapter?.decimalNumber,
      chapter?.number,
      chapter?.pages?.count,
      chapter?.pages?.readCount,
      // What the order of the rail depends on (see progressOf).
      serie.chapters.filter(c => c.readStatus !== 'READ').map(c => c.id),
    ]);
  },

  sameContinue({ previous, next }: { previous: Serie[]; next: Serie[] }): boolean {
    return (
      previous.length === next.length &&
      previous.every((serie, index) => DashboardTool.continueSignature(serie) === DashboardTool.continueSignature(next[index]))
    );
  },

  // The ids "continue reading" chooses from. The rails of things to do leave them out — a series is on
  // the Home once — until its digest is known and it turns out not to fit (see `build`).
  continueIds({ candidates }: { candidates: Serie[] }): Set<string> {
    return new Set(candidates.map(serie => serie.id));
  },

  // Followed series that got a chapter after the last time the user read them, newest first (plus a
  // buffer, since some will turn out to have nothing left to read). Series in `exclude` are left out.
  followedUpdatedCandidates({
    series,
    followedIds,
    exclude,
    limit,
  }: {
    series: Serie[];
    followedIds: Set<string>;
    exclude: Set<string>;
    limit: number;
  }): Serie[] {
    return series
      .filter(s => followedIds.has(s.id) && !exclude.has(s.id))
      .filter(s => {
        const added = chapterAddedOf(s);
        return added != null && added > (readDateOf(s) ?? 0);
      })
      .sort((a, b) => chapterAddedOf(b)! - chapterAddedOf(a)!)
      .slice(0, limit + CONTINUE_CANDIDATE_BUFFER);
  },

  // The "followed series updated" tiles. `digests` holds what is known of each candidate's own digest:
  // a digest says what is left to read (nothing left → the series is not shown, the point of this rail),
  // `null` means it could not be had (the tile stays, with the time of the update instead of a chapter),
  // and no entry means it is still on its way (the tile waits, so it never shows one thing and then another).
  followedUpdated({
    candidates,
    digests,
    exclude,
    limit,
    onlyNewAtEnd = DEFAULT_HOME_SETTINGS.followedOnlyNewAtEnd,
    t,
  }: {
    candidates: Serie[];
    digests: Map<string, Serie | null>;
    exclude: Set<string>;
    limit: number;
    // Leave out a series whose only unread chapters are older than the last one read.
    onlyNewAtEnd?: boolean;
    t: Strings;
  }): DashboardItem[] {
    const items: DashboardItem[] = [];
    for (const serie of candidates) {
      if (exclude.has(serie.id) || !digests.has(serie.id)) {continue;}
      const digest = digests.get(serie.id);
      if (digest == null) {
        items.push({ ...baseItem({ serie, t }), caption: updatedCaption({ serie, t }) });
        continue;
      }
      const resume = digest.resumePoint;
      if (!resume) {continue;}
      if (onlyNewAtEnd && !hasNewChapterAtEnd(digest)) {continue;}
      const chapter = digest.chapters.find(c => c.id === resume.stoppedAtChapterId);
      const number = chapter?.isSpecial ? chapter.specialLabel : (chapter?.decimalNumber ?? chapter?.number);
      items.push({
        ...baseItem({ serie, t }),
        caption: number != null ? t.dashboardNextChapter.replace('{0}', String(number)) : undefined,
      });
    }
    return items.slice(0, limit);
  },

  // Whether two sets of known candidate digests would draw the same tiles, so a reload that changed
  // nothing can leave the screen alone.
  sameDigests({ previous, next }: { previous: Map<string, Serie | null>; next: Map<string, Serie | null> }): boolean {
    if (previous.size !== next.size) {return false;}
    for (const [id, digest] of next) {
      if (!previous.has(id)) {return false;}
      const before = previous.get(id);
      if ((before == null) !== (digest == null)) {return false;}
      if (before != null && digest != null && DashboardTool.continueSignature(before) !== DashboardTool.continueSignature(digest)) {return false;}
    }
    return true;
  },

  // `hideFullyRead`: a series whose every page is read has nothing to offer, so it is left out.
  recentlyUpdated({
    series,
    limit,
    hideFullyRead = DEFAULT_HOME_SETTINGS.recentlyUpdatedHideFullyRead,
    t,
  }: {
    series: Serie[];
    limit: number;
    hideFullyRead?: boolean;
    t: Strings;
  }): DashboardItem[] {
    return series
      .filter(s => chapterAddedOf(s) != null && !(hideFullyRead && isFullyRead(s)))
      .sort((a, b) => chapterAddedOf(b)! - chapterAddedOf(a)!)
      .slice(0, limit)
      .map(s => ({ ...baseItem({ serie: s, t }), caption: updatedCaption({ serie: s, t }) }));
  },

  // The series that are started and not finished (any series, followed or not), most recently read
  // first, that "continue reading" does not already own. A hidden one is not here either: it would only
  // turn up in this rail the moment it left the other.
  unfinishedCandidates({
    series,
    exclude,
    limit,
    hidden = NOT_HIDDEN,
  }: {
    series: Serie[];
    exclude: Set<string>;
    limit: number;
    hidden?: ReadonlyMap<string, number>;
  }): Serie[] {
    return series
      .filter(s => !exclude.has(s.id) && isInProgress(s) && !isHidden({ serie: s, hidden }))
      .sort((a, b) => (readDateOf(b) ?? 0) - (readDateOf(a) ?? 0))
      .slice(0, limit);
  },

  // In the same order as "continue reading" (see orderByProgress), with no limit of days. A series whose
  // digest (`digests`, by id) has not arrived is placed by its last read date alone; one whose digest
  // says nothing is left to read is dropped. The tile is the one of "continue reading" (it opens the
  // chapter the reader stopped at) without the progress; until the digest arrives there is no chapter to
  // open, so it says none and opens the series.
  unfinished({
    series,
    exclude,
    limit,
    hidden,
    digests = NO_DIGESTS,
    t,
  }: {
    series: Serie[];
    exclude: Set<string>;
    limit: number;
    hidden?: ReadonlyMap<string, number>;
    digests?: ReadonlyMap<string, Serie>;
    t: Strings;
  }): DashboardItem[] {
    const pool = DashboardTool.unfinishedCandidates({ series, exclude, limit: series.length, hidden }).filter(s => {
      const digest = digests.get(s.id);
      return digest == null || digest.resumePoint != null;
    });
    return orderByProgress({ series: pool, digests }).slice(0, limit).map(s => {
      const digest = digests.get(s.id);
      const resumed = digest ? DashboardTool.continueItem({ serie: digest, t }) : null;
      return { ...baseItem({ serie: s, t }), chapterId: resumed?.chapterId, caption: resumed?.caption };
    });
  },

  // What the rails above "followed series updated" own, known from the list alone (so nothing moves when
  // digests arrive): "continue reading"'s series and the ones "not finished yet" lists. A series is on the
  // Home once, and the one that is started and unfinished belongs to those rails, not to this one.
  followedOwners({
    series,
    continueIds,
    hidden,
  }: {
    series: Serie[];
    continueIds: Set<string>;
    hidden?: ReadonlyMap<string, number>;
  }): Set<string> {
    const owners = new Set(continueIds);
    DashboardTool.unfinishedCandidates({ series, exclude: continueIds, limit: DASHBOARD_POOLS.unfinished, hidden }).forEach(s => owners.add(s.id));
    return owners;
  },

  // Series that appeared in the library most recently (not "got a chapter" — that is
  // recentlyUpdated), within the last `settings.newInLibraryWindowDays` days. Optionally leaves out the
  // ones that are followed or being read: they are already somewhere on the Home.
  recentlyAdded({
    series,
    followedIds = new Set<string>(),
    limit,
    settings = DEFAULT_HOME_SETTINGS,
    now = Date.now(),
    t,
  }: {
    series: Serie[];
    followedIds?: Set<string>;
    limit: number;
    settings?: HomeSettings;
    now?: number;
    t: Strings;
  }): DashboardItem[] {
    const since = now - settings.newInLibraryWindowDays * DAY_MS;
    return series
      .filter(s => createdOf(s) != null && createdOf(s)! >= since)
      .filter(s => !(settings.newInLibraryHideFollowedAndReading && (followedIds.has(s.id) || isInProgress(s))))
      .sort((a, b) => createdOf(b)! - createdOf(a)!)
      .slice(0, limit)
      .map(s => ({ ...baseItem({ serie: s, t }), caption: DateTool.format.to.relative(createdOf(s)!, t) }));
  },

  stats({ series, followedIds }: { series: Serie[]; followedIds: Set<string> }): DashboardStats {
    return {
      series: series.length,
      followed: series.filter(s => followedIds.has(s.id)).length,
      inProgress: series.filter(isInProgress).length,
    };
  },

  // `continueSeries` are the digests of DashboardTool.continueCandidates, already fetched;
  // `unfinishedDigests` those of DashboardTool.unfinishedCandidates, by id;
  // `continueIds` is DashboardTool.continueIds; `followedDigests` what is known of the digests of
  // DashboardTool.followedUpdatedCandidates (see followedUpdated).
  build({
    series,
    followedIds,
    continueSeries,
    continueIds,
    unfinishedDigests = NO_DIGESTS,
    followedDigests,
    localProgress,
    hidden,
    settings = DEFAULT_HOME_SETTINGS,
    now,
    t,
  }: {
    series: Serie[];
    followedIds: Set<string>;
    continueSeries: Serie[];
    continueIds: Set<string>;
    unfinishedDigests?: ReadonlyMap<string, Serie>;
    followedDigests: Map<string, Serie | null>;
    // The device's own reading positions, by chapter id.
    localProgress: Map<string, LocalProgress>;
    // Series the user hid from "continue reading", by id → last read date when hidden.
    hidden?: ReadonlyMap<string, number>;
    // What the user chose about which series the rails show.
    settings?: HomeSettings;
    now?: number;
    t: Strings;
  }): DashboardData {
    const rows = new Map(series.map(serie => [serie.id, serie]));
    const continueDigests = new Map(continueSeries.map(digest => [digest.id, digest]));
    // Placed by the list row (its last read date is the freshest there is), drawn from the digest.
    const continueReading = orderByProgress({ series: continueSeries.map(digest => rows.get(digest.id) ?? digest), digests: continueDigests })
      .map(({ id }) => continueDigests.get(id)!)
      .map(serie => DashboardTool.continueItem({ serie, t, local: localProgress.get(serie.resumePoint?.stoppedAtChapterId ?? '') }))
      .filter((item): item is DashboardItem => item != null)
      .slice(0, DASHBOARD_LIMITS.continueReading);
    // A candidate that has its digest and still did not fit goes to "not finished yet".
    const notInUnfinished = new Set([...continueIds].filter(id => !continueDigests.has(id)));
    continueReading.forEach(item => notInUnfinished.add(item.seriesId));
    const unfinished = DashboardTool.unfinished({
      series,
      exclude: notInUnfinished,
      limit: DASHBOARD_LIMITS.unfinished,
      hidden,
      digests: new Map([...unfinishedDigests, ...continueDigests]),
      t,
    });
    // What "continue reading" owns or shows is not repeated in the rails below it, and the series that
    // are started and unfinished stay out of "followed series updated" (see followedOwners). The
    // candidates are chosen with the owners known up front (the hook fetches exactly those); a series
    // that turns out to be shown by "continue reading" after all (promoted from beyond its limit) is
    // dropped later.
    const shown = new Set(continueIds);
    [...continueReading, ...unfinished].forEach(item => shown.add(item.seriesId));
    const owners = DashboardTool.followedOwners({ series, continueIds, hidden });
    const candidates = DashboardTool.followedUpdatedCandidates({
      series,
      followedIds,
      exclude: owners,
      limit: DASHBOARD_LIMITS.followedUpdated,
    });
    const followedUpdated = DashboardTool.followedUpdated({
      candidates,
      digests: followedDigests,
      exclude: new Set([...shown, ...owners]),
      limit: DASHBOARD_LIMITS.followedUpdated,
      onlyNewAtEnd: settings.followedOnlyNewAtEnd,
      t,
    });
    return {
      continueReading,
      followedUpdated,
      unfinished,
      recentlyUpdated: DashboardTool.recentlyUpdated({
        series,
        limit: DASHBOARD_LIMITS.recentlyUpdated,
        hideFullyRead: settings.recentlyUpdatedHideFullyRead,
        t,
      }),
      recentlyAdded: DashboardTool.recentlyAdded({ series, followedIds, limit: DASHBOARD_LIMITS.recentlyAdded, settings, now, t }),
      stats: DashboardTool.stats({ series, followedIds }),
    };
  },
};

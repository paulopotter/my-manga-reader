import { ChapterTool, type SerieChapter } from '../chapters';
import { EventBus, EventsManager } from '../../managers/events';
import type { ContentEvent } from '../../managers/events';
import { NotificationEvents } from '../../services/notifications';
import { FollowedSeriesBridge } from '../../bridge';
import { FollowedSyncTool } from './followed-sync.tool';
import type { Strings } from '../../i18n';
import type {
  ChapterDigestSuccess,
  ExternalMetadataMatch,
  ImageDescriptor,
  SerialDigestSuccess,
  SerialMetadata,
  SerialResumePoint,
  ServerActiveInfo,
} from '../../bridge';

// SerieChapter is re-exported from chapters/ (its actual home — ChapterTool.normalize) via
// shared/tools/index.ts already; not re-exported again from here to avoid the ambiguous-export
// combination TypeScript otherwise flags on `export * from './chapters'` + `export * from
// './serials'` both naming it.

import {
  DEFAULT_METADATA_SOURCE_PREFERENCES,
  MetadataSourcesTool,
  type DisputedMetadataField,
  type MetadataSourcePreferences,
} from '../metadata-sources';

// SerieTool — the normalizer for the "series" domain: turns SerialDigest (or any future raw
// source) into a stable, canonical shape every screen/component reads the same way, regardless
// of where the data actually came from. Each chapter is normalized by ChapterTool (chapter's own
// domain — Domain Composition: Series delegates downward to Chapter), never re-implemented here.

export interface Serie {
  id: string;
  name: string;
  library?: SerialDigestSuccess['library'];
  lastUpdatesUTC?: SerialDigestSuccess['lastUpdatesUTC'];
  coverImage: ImageDescriptor;
  chapters: SerieChapter[];
  // Which chapter to resume at ("in progress" > first unread > first unfinished, or absent when
  // every chapter is fully read) — already decided by the Kotlin digest builder (SerialDigest.
  // chapters.resumePoint), never recomputed here.
  resumePoint?: SerialResumePoint;
  otherNames?: SerialDigestSuccess['otherNames'];
  sortName?: string;
  otherIds?: SerialDigestSuccess['otherIds'];
  colors?: SerialDigestSuccess['colors'];
  metadata?: SerialDigestSuccess['metadata'];
  // How the series' files are stored ('epub' = a novel, 'pdf', 'image'/'archive' = comics…).
  fileFormat?: string;
  // Page-level read progress — present when this Serie came from the batch listing
  // (SeriesTool.normalize, which only has Kavita's series-level pagesRead/totalPages, no
  // per-chapter data). Absent when it came from SerieTool.normalize (a full digest), where
  // progress is derived from `chapters` instead. Named/nested per the digest's own convention
  // (chapters.readCount/total, pages.count/readCount on ChapterDigest).
  pages?: {
    read: number;
    total: number;
  };
  resolvedAtEpochMs: number;
  server: ServerActiveInfo;
  events: SerieEventsContract; // not present on SerialDigestSuccess — added by this normalizer
}

// What can happen to a serie, as the serie domain itself declares it. Armed on every normalized
// serie; only whoever actually opens one calls `exec` (see EventsManager's own doc).
export interface SerieEventsContract {
  opened: ContentEvent;
}

// Exported for the same reason chapterEvents is: anything holding a serie's id (a test fixture,
// a future caller that doesn't go through normalize) can build the same contract.
export function serieEvents({ seriesId }: { seriesId: string }): SerieEventsContract {
  const events = EventsManager.build({ domain: 'serie', content: { seriesId } });
  return {
    // Opening the serie is what "consumes" a notification that identified no chapter (a new
    // serie, or an event whose publisher carried no chapter detail) — see
    // NotificationEvents.contentConsumed's own doc. Chapter-specific rows are never touched by
    // this: those wait for their own chapter to be opened.
    ...events.opened({
      after: () => EventBus.emit(NotificationEvents.contentConsumed, { content: { seriesId } }),
    }),
  };
}

// ── metadata: picking between the two servers ────────────────────────────────────────────────

// The enrichment match this digest carries, or undefined when enrichment wasn't asked for, was
// asked for and failed, or simply has no entry for this series. All three are the same thing
// here: nothing to put on the other side of the dispute.
function enrichmentOf(metadata?: SerialMetadata): ExternalMetadataMatch | undefined {
  const external = metadata?.external;
  return external?.isSuccess ? (external.match ?? undefined) : undefined;
}

// Where the two servers' answers for the same field get reconciled, once, for everyone. This is
// the serial domain's own job — a screen resolving it would mean the Library and the serial page
// could each decide differently about the very same field.
//
// The resulting `metadata` keeps the CONTENT server's shape (that's what components already
// read); only the values may come from the other server. Fields only one server answers are left
// exactly as they are — nothing to dispute.
function resolveMetadata({
  metadata,
  preferences,
}: {
  metadata?: SerialMetadata;
  preferences?: MetadataSourcePreferences;
}): SerialMetadata | undefined {
  const enrichment = enrichmentOf(metadata);
  if (!metadata || !enrichment) {return metadata;}

  const prefs = preferences ?? DEFAULT_METADATA_SOURCE_PREFERENCES;
  const resolve = <T,>(field: DisputedMetadataField, fromEnrichment: T | undefined, fromContent: T | undefined) =>
    MetadataSourcesTool.resolve({ field, preferences: prefs, fromEnrichment, fromContent });

  return {
    ...metadata,
    description: resolve('summary', enrichment.summary, metadata.description),
    // The enrichment server names genres as plain strings; the content server gives each an id.
    // Normalizing to the content shape keeps every component reading one thing — the id falls
    // back to the name, which is what a caller uses as a React key.
    genres: resolve('genres', enrichment.genres?.map((name: string) => ({ id: name, name })), metadata.genres) ?? [],
    publicationStatus: resolve('status', enrichment.status, metadata.publicationStatus),
    // `otherNames` is the content server's counterpart of alternative titles, but it lives on the
    // Serie itself rather than in metadata — so alternativeTitles stays uncontested here and is
    // read straight off the match by whoever renders it.
  };
}

// ── SerialCard — one serial, shaped for a card/list row ──────────────────────────────────────

export type PublicationStatus = 'ONGOING' | 'COMPLETED' | 'CANCELLED' | 'ON_HIATUS' | 'ABANDONED';

// What ONE row renders. Composed by SerialTool.normalize.card from a Serie plus whatever
// enrichment the caller happens to have. Every label is already a localized string — the card is
// a dumb component. Fields a caller can't supply are simply absent and the card omits that line.
export interface SerialCard {
  id: string;
  name: string;
  coverUrl: string;
  progressFraction: number; // 0..1
  progressLabel: string;
  readStatus: 'UNREAD' | 'IN_PROGRESS' | 'READ';
  readStatusLabel: string;
  isFollowed: boolean;
  readChapters?: number;
  chapterCount?: number;
  chapterCountLabel?: string;
  // Raw provider status as it arrived, kept so a caller patching this field in place writes what
  // it has (the provider's own string) and lets relabel map it — same shape as the raw counts below.
  rawPublicationStatus?: string;
  publicationStatus?: PublicationStatus;
  publicationLabel?: string;
  // Raw counts kept alongside their label: the Library patches these as its per-card
  // enrichment lands, then rebuilds the labels through SerieTool.relabel.
  downloadedChapters?: number;
  totalChapters?: number;
  downloadedLabel?: string;
  hasErrors?: boolean;
  errorsLabel?: string;
  // Epoch ms — only for the Library's RECENTLY_UPDATED sort; the card itself never shows it.
  lastChapterAddedEpochMs?: number;
  // "Novel" / "PDF" — what the series is made of when it is not a comic, already localized.
  formatLabel?: string;
}

// The optional extras a caller may already have. The Library has all of them (its external-metadata match + its
// persistent digest index + the followed set); Search has only isFollowed.
export interface SerialCardEnrichment {
  isFollowed?: boolean;
  // Real chapter counts — from the Library's SeriesDigestIndex. Absent → page-based progress.
  readChapters?: number;
  totalChapters?: number;
  // From the external-metadata source, when the caller has one.
  publicationStatus?: string;
  // Next source tried when `publicationStatus` is missing OR unrecognized — the two sources
  // speak different vocabularies, so an unknown string here must fall through rather than win.
  fallbackPublicationStatus?: string;
  // How many chapters the external source has, and how many of those are downloaded. Separate
  // from `totalChapters` above, which counts what the content server itself reports.
  downloadedChapters?: number;
  externalTotalChapters?: number;
  hasErrors?: boolean;
}

// Which raw strings mean each status. Written this way round — status → its synonyms — for two
// reasons: the Record is keyed by the enum, so adding a status to PublicationStatus without
// listing its raw spellings fails to compile; and the synonyms of one status stay together
// instead of scattering as repeated values. Two provider vocabularies land here: the external source's
// ("ongoing", "publishing_finished", …) and Kavita's own ("OnGoing", "Hiatus", …).
const RAW_PUBLICATION_STATUS: Record<PublicationStatus, string[]> = {
  ONGOING: ['ongoing'],
  COMPLETED: ['completed', 'ended', 'publishing_finished'],
  CANCELLED: ['cancelled'],
  ON_HIATUS: ['on_hiatus', 'hiatus'],
  ABANDONED: ['abandoned'],
};

// The lookup direction the code actually needs, inverted once at module load.
const PUBLICATION_STATUS_BY_RAW: Record<string, PublicationStatus> = Object.fromEntries(
  Object.entries(RAW_PUBLICATION_STATUS).flatMap(([status, raws]) =>
    raws.map(raw => [raw, status as PublicationStatus]),
  ),
);

// Raw provider status → the card's enum, case-insensitively. Unknown/empty → undefined (no
// badge): the input is an arbitrary string off the network, so "I don't recognize this" is a
// normal outcome, not an error. Private: a caller never asks for this on its own, it's a step
// of normalize.card.
function publicationStatusFrom(raw: string | undefined): PublicationStatus | undefined {
  return raw ? PUBLICATION_STATUS_BY_RAW[raw.toLowerCase()] : undefined;
}

function clamp01(n: number): number {
  if (Number.isNaN(n) || n < 0) {
    return 0;
  }
  return n > 1 ? 1 : n;
}

// Chapter counts when the caller has them, else Kavita's series-level page progress.
function resolveProgress(
  serial: Serie,
  enrichment: SerialCardEnrichment | undefined,
): { fraction: number; readStatus: SerialCard['readStatus']; readChapters?: number; chapterCount?: number } {
  const rc = enrichment?.readChapters;
  const tc = enrichment?.totalChapters;
  if (rc != null && tc != null && tc > 0) {
    const fraction = clamp01(rc / tc);
    return {
      fraction,
      readStatus: rc <= 0 ? 'UNREAD' : rc >= tc ? 'READ' : 'IN_PROGRESS',
      readChapters: rc,
      chapterCount: tc,
    };
  }
  const read = serial.pages?.read ?? 0;
  const total = serial.pages?.total ?? 0;
  const fraction = total > 0 ? clamp01(read / total) : 0;
  return { fraction, readStatus: fraction <= 0 ? 'UNREAD' : fraction >= 1 ? 'READ' : 'IN_PROGRESS' };
}

// "3/12 caps." — undefined when either half is missing, so the card omits the line entirely.
function countLabel(read: number | undefined, total: number | undefined, t: Strings): string | undefined {
  if (read == null || total == null) {
    return undefined;
  }
  return `${read}/${total} ${t.chaptersFormat}`;
}

// What the source holds vs. what the provider delivers and the source accepts. Only the gap is
// worth showing: "12/40 caps." when the provider has more than the source holds, a bare
// "40 caps." when nothing is missing (or the accepted count is unknown). undefined without a
// downloaded count, so the card omits the line.
function downloadedLabel(downloaded: number | undefined, accepted: number | undefined, t: Strings): string | undefined {
  if (downloaded == null) {
    return undefined;
  }
  if (accepted == null || downloaded >= accepted) {
    return `${downloaded} ${t.chaptersFormat}`;
  }
  return `${downloaded}/${accepted} ${t.chaptersFormat}`;
}

// status → the string that names it. Keyed by the enum, so a new status that nobody gave a
// label to fails to compile rather than rendering blank.
const PUBLICATION_LABEL_KEY: Record<PublicationStatus, keyof Strings> = {
  ONGOING: 'publicationOngoing',
  COMPLETED: 'publicationCompleted',
  CANCELLED: 'publicationCancelled',
  ON_HIATUS: 'publicationOnHiatus',
  ABANDONED: 'publicationAbandoned',
};

const READ_STATUS_LABEL_KEY: Record<SerialCard['readStatus'], keyof Strings> = {
  UNREAD: 'readStatusUnread',
  IN_PROGRESS: 'readStatusReading',
  READ: 'readStatusRead',
};

function publicationLabel(status: PublicationStatus, t: Strings): string {
  return t[PUBLICATION_LABEL_KEY[status]];
}

function readStatusLabel(status: SerialCard['readStatus'], t: Strings): string {
  return t[READ_STATUS_LABEL_KEY[status]];
}

export const SerieTool = {
  // A label for what a series is made of, when it is not a comic: an EPUB is a novel, a PDF says PDF
  // (it may be a scanned comic, so it is not called a novel). Comics get none, to keep tiles clean.
  formatBadge({ fileFormat, t }: { fileFormat?: string; t: Strings }): string | undefined {
    if (fileFormat === 'epub') {return t.serieBadgeNovel;}
    if (fileFormat === 'pdf') {return t.serieBadgePdf;}
    return undefined;
  },

  // Which chapter is "continue from" — the same 2-level cascade the Kotlin digest builder uses
  // (SerialDigest.chapters.resumePoint, see _contract-design-notes.md): first IN_PROGRESS chapter
  // in reading order → else first UNREAD chapter in reading order → else null (everything read,
  // "reread" state). The Kotlin resumePoint is authoritative on a real fetch; this recomputes it
  // locally between fetches so an optimistic mark (single or batch) reflects immediately without
  // a round trip. Sorts by decimalNumber ?? number ascending internally — READING order, never
  // the display sort (which the user may have set to DESCENDING).
  resolveResumeChapterId(chapters: SerieChapter[]): string | null {
    const ordered = [...chapters].sort((a, b) => {
      const na = a.decimalNumber ?? a.number;
      const nb = b.decimalNumber ?? b.number;
      if (na != null && nb != null && na !== nb) {return na - nb;}
      if (na != null && nb == null) {return -1;}
      if (na == null && nb != null) {return 1;}
      return a.title.localeCompare(b.title);
    });
    return (
      ordered.find(c => c.readStatus === 'IN_PROGRESS')?.id ??
      ordered.find(c => c.readStatus === 'UNREAD')?.id ??
      null
    );
  },

  normalize: {
    // Discards a chapter that failed to resolve (isSuccess: false) instead of surfacing it in
    // the canonical list — the screen never needs to know a specific chapter failed, at least
    // for now.
    // [metadataSourcePreferences] decides, per field, which server's answer wins when both have
    // one (see resolveMetadata below). Optional: absent, the built-in default applies, which is
    // exactly what the app does before the user ever visits that setting.
    digest({ digest, metadataSourcePreferences }: { digest: SerialDigestSuccess; metadataSourcePreferences?: MetadataSourcePreferences }): Serie {
      return {
        id: digest.id,
        name: digest.name,
        library: digest.library,
        fileFormat: digest.fileFormat,
        lastUpdatesUTC: digest.lastUpdatesUTC,
        coverImage: digest.coverImage,
        chapters: (digest.chapters?.list ?? [])
          .filter((c): c is ChapterDigestSuccess => c.isSuccess)
          .map(chapter => ChapterTool.normalize({ chapter, seriesId: digest.id })),
        resumePoint: digest.chapters?.resumePoint,
        otherNames: digest.otherNames,
        sortName: digest.sortName,
        otherIds: digest.otherIds,
        colors: digest.colors,
        // Kavita's series-level page progress — present on both a full digest and a minimal
        // list-row digest (SerialsDigest). LibraryTool falls back to this when there's no chapters
        // block yet.
        pages: digest.pages,
        metadata: resolveMetadata({ metadata: digest.metadata, preferences: metadataSourcePreferences }),
        resolvedAtEpochMs: digest.resolvedAtEpochMs,
        server: digest.server,
        events: serieEvents({ seriesId: digest.id }),
      };
    },

    // → SerialCard, the shape ONE row renders (grid card or its list variant). Every label is
    // resolved here, with `t`, because the card is a dumb component: it takes strings, never an
    // enum and never i18n of its own. The optional fields are the enrichments only some callers
    // have — the Library passes its external match and digest-index counts, Search passes neither and
    // the card simply renders without those lines.
    card({ serial, t, enrichment }: {
      serial: Serie;
      t: Strings;
      enrichment?: SerialCardEnrichment;
    }): SerialCard {
      const progress = resolveProgress(serial, enrichment);
      // Cascade over MAPPED values, never raw ones: an unrecognized status string must fall
      // through to the next source, not win the ?? and resolve to undefined. The raw string that
      // won is kept alongside, so relabel can redo this without the original sources.
      const rawPublicationStatus = [
        enrichment?.publicationStatus,
        enrichment?.fallbackPublicationStatus,
        serial.metadata?.publicationStatus,
      ].find(raw => publicationStatusFrom(raw) != null);
      const publicationStatus = publicationStatusFrom(rawPublicationStatus);
      return {
        id: serial.id,
        name: serial.name,
        coverUrl: serial.coverImage.url,
        progressFraction: progress.fraction,
        progressLabel: `${Math.round(progress.fraction * 100)}%`,
        readStatus: progress.readStatus,
        readStatusLabel: readStatusLabel(progress.readStatus, t),
        isFollowed: enrichment?.isFollowed ?? false,
        readChapters: progress.readChapters,
        chapterCount: progress.chapterCount,
        chapterCountLabel: countLabel(progress.readChapters, progress.chapterCount, t),
        rawPublicationStatus,
        publicationStatus,
        publicationLabel: publicationStatus ? publicationLabel(publicationStatus, t) : undefined,
        downloadedChapters: enrichment?.downloadedChapters,
        totalChapters: enrichment?.externalTotalChapters,
        downloadedLabel: downloadedLabel(enrichment?.downloadedChapters, enrichment?.externalTotalChapters, t),
        hasErrors: enrichment?.hasErrors,
        errorsLabel: enrichment?.hasErrors ? t.hasErrors : undefined,
        lastChapterAddedEpochMs: serial.lastUpdatesUTC?.chapterAdded,
        formatLabel: SerieTool.formatBadge({ fileFormat: serial.fileFormat, t }),
      };
    },
  },

  // Rebuilds every derived field (progress + labels) from the card's own raw numbers. A caller
  // that patches a count in place (the Library's lazy enrichment) runs the row through this so a
  // label never disagrees with the number beside it. Pure — no fetch, no domain lookup.
  relabel({ card, t }: { card: SerialCard; t: Strings }): SerialCard {
    const hasChapters = card.readChapters != null && card.chapterCount != null && card.chapterCount > 0;
    const fraction = hasChapters ? clamp01(card.readChapters! / card.chapterCount!) : card.progressFraction;
    // A patch may have written only the raw string; map it here so the enum and its label stay
    // in step with whatever the caller last wrote.
    const status = publicationStatusFrom(card.rawPublicationStatus) ?? card.publicationStatus;
    const readStatus: SerialCard['readStatus'] = hasChapters
      ? card.readChapters! <= 0
        ? 'UNREAD'
        : card.readChapters! >= card.chapterCount!
          ? 'READ'
          : 'IN_PROGRESS'
      : card.readStatus;
    return {
      ...card,
      progressFraction: fraction,
      progressLabel: `${Math.round(fraction * 100)}%`,
      readStatus,
      readStatusLabel: readStatusLabel(readStatus, t),
      chapterCountLabel: countLabel(card.readChapters, card.chapterCount, t),
      publicationStatus: status,
      publicationLabel: status ? publicationLabel(status, t) : undefined,
      downloadedLabel: downloadedLabel(card.downloadedChapters, card.totalChapters, t),
      errorsLabel: card.hasErrors ? t.hasErrors : undefined,
    };
  },

  // What this device says. FollowedSyncTool keeps it in step with the enrichment server.
  isFollowed(seriesId: string): Promise<boolean> {
    return FollowedSeriesBridge.isFollowed({ seriesId });
  },

  // Same optimistic/confirm/revert shape as ChapterTool.mark.read/unread — onUpdate fires
  // immediately with the optimistic value (the opposite of prevValue, defaulting to `true` when
  // the caller doesn't know the current state), then again once the device is written (confirming
  // it) or that write fails (reverting). The enrichment server is told in the background and never
  // reverts the star by failing; if it answers with a newer change, SeriesFollowedEmitter carries
  // it to the screens. The returned Promise is a
  // convenience for a caller that only wants the immediate value.
  toggleFollow({
    seriesId,
    prevValue,
    onUpdate,
  }: {
    seriesId: string;
    prevValue?: boolean;
    onUpdate?: (isFollowed: boolean) => void;
  }): Promise<boolean> {
    const optimistic = !(prevValue ?? false);
    onUpdate?.(optimistic);

    FollowedSyncTool.toggle({ seriesId })
      .then(() => onUpdate?.(optimistic))
      .catch(() => onUpdate?.(!optimistic));

    return Promise.resolve(optimistic);
  },
};

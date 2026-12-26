import { NativeEventEmitter, NativeModules } from 'react-native';
import type { ProviderInfo, UrlProbeResult } from './server';

// Mirrors :external-metadata-server's ExternalMetadataServer (android/external-metadata-server)
// via ExternalMetadataBridgeModule.kt — same generalizer shape as ServerBridge (server.ts), with
// its own active-group state and match/matches namespaces instead of a content tree.

export interface ExternalMetadataGroupInfo {
  id: string;
  name: string;
  providerId: string;
  credentialsJson: string;
  healthCheckPath: string;
  linkedServerGroupId?: string;
}

export interface ExternalMetadataUrlInfo {
  id: string;
  groupId: string;
  url: string;
  timeoutMs: number;
  priority: number;
  linkedServerUrlId?: string;
}

export interface ExternalMetadataGroupFullInfo {
  id: string;
  name: string;
  providerId: string;
  urls: ExternalMetadataUrlInfo[];
}

export interface ExternalMetadataActiveInfo {
  groupId: string;
  groupName: string;
  providerId: string;
  urlId: string;
  url: string;
  timeoutMs: number;
  priority: number;
}

export interface ExternalMetadataAlternativeTitle {
  label: string;
  value: string;
}

// Ids the enrichment provider knows this series by on other services. Every field is optional —
// knowing one id says nothing about knowing the others.
export interface ExternalMetadataExternalIds {
  malId?: number;
  anilistId?: number;
  nexusId?: number;
  onyxreaderId?: number;
}

// `slug` is the enrichment provider's own handle for the series — a lookup RESULT, never an
// identity to store: it derives from the title, so it changes when a series is retitled. The
// stable key is the content server's own id.
//
// Which fields arrive depends on the call: a single-series lookup fills everything the provider
// knows, while the batch fills only what a listing carries (status, chapter counts, hasErrors).
// So an absent descriptive field means "not answered by THIS call", never "the provider has
// none" — don't read absence off a batch result.
export interface ExternalMetadataMatch {
  seriesId: string;
  slug?: string;
  status: string;
  downloadedChapters?: number;
  totalChapters?: number;
  latestChapterLabel?: string;
  hasErrors: boolean;
  // Series the provider stopped tracking upstream — an editorial fact, not an error.
  abandoned: boolean;
  summary?: string;
  author?: string;
  // Always present, empty included: an empty list is a real answer, distinct from "not asked".
  genres: string[];
  alternativeTitles: ExternalMetadataAlternativeTitle[];
  externalIds?: ExternalMetadataExternalIds;
}

// One series' favorite state on the enrichment server. No date when the server states none.
export interface ExternalMetadataFavorite {
  seriesId: string;
  isFavorite: boolean;
  changedAtEpochMs?: number;
}

interface ExternalMetadataBridgeModuleInterface {
  // providers
  listProviders(): Promise<ProviderInfo[]>;

  // groups
  listGroups(): Promise<ExternalMetadataGroupInfo[]>;
  getGroup(groupId: string): Promise<ExternalMetadataGroupInfo | null>;
  addGroup(
    name: string,
    providerId: string,
    credentialsJson: string,
    healthCheckPath: string,
    linkedServerGroupId: string | undefined,
  ): Promise<ExternalMetadataGroupInfo>;
  updateGroup(
    groupId: string,
    name: string | undefined,
    credentialsJson: string | undefined,
    healthCheckPath: string | undefined,
    linkedServerGroupId: string | undefined,
  ): Promise<ExternalMetadataGroupInfo>;
  removeGroup(groupId: string): Promise<void>;

  // group(id) urls
  getGroupUrls(groupId: string): Promise<ExternalMetadataUrlInfo[]>;
  getGroupInfo(groupId: string): Promise<ExternalMetadataGroupFullInfo>;
  addGroupUrl(
    groupId: string,
    url: string,
    timeoutMs: number,
    priority: number,
    linkedServerUrlId: string | undefined,
  ): Promise<ExternalMetadataUrlInfo>;
  // timeoutMs / priority: pass -1 for "leave unchanged" — see ServerBridge.updateGroupUrl.
  updateGroupUrl(
    groupId: string,
    urlId: string,
    url: string | undefined,
    timeoutMs: number,
    priority: number,
    linkedServerUrlId: string | undefined,
  ): Promise<ExternalMetadataUrlInfo>;
  removeGroupUrl(groupId: string, urlId: string): Promise<void>;
  validateGroupUrls(groupId: string): Promise<ExternalMetadataUrlInfo>;
  // Point check on one typed-in URL — never changes which URL is active (unlike
  // validateGroupUrls). Same contract as :server's testGroupUrl.
  testGroupUrl(groupId: string, url: string): Promise<UrlProbeResult>;
  getGroupActive(groupId: string): Promise<ExternalMetadataUrlInfo | null>;

  // active group
  setActiveGroup(groupId: string): Promise<void>;
  reauthenticateActiveGroup(groupId: string): Promise<void>;
  getActiveGroupId(): Promise<string | null>;
  getActive(): Promise<ExternalMetadataUrlInfo | null>;
  getActiveInfo(): Promise<ExternalMetadataActiveInfo | null>;
  getActiveGroupInfo(): Promise<ExternalMetadataGroupFullInfo | null>;

  // match (singular)
  matchSync(seriesId: string, seriesName: string): Promise<ExternalMetadataMatch | null>;
  matchSyncByGroup(groupId: string, seriesId: string, seriesName: string): Promise<ExternalMetadataMatch | null>;
  matchSyncByServerId(
    kavitaServerGroupId: string,
    seriesId: string,
    seriesName: string,
  ): Promise<ExternalMetadataMatch | null>;
  matchSyncByServerUrl(
    kavitaUrl: string,
    seriesId: string,
    seriesName: string,
  ): Promise<ExternalMetadataMatch | null>;

  // matches (batch) — positional: result[i] corresponds to seriesIds[i]/seriesNames[i], null
  // meaning "no match found for this one" — never a shorter array.
  matchesSync(seriesIds: string[], seriesNames: string[]): Promise<(ExternalMetadataMatch | null)[]>;
  matchesSyncByGroup(
    groupId: string,
    seriesIds: string[],
    seriesNames: string[],
  ): Promise<(ExternalMetadataMatch | null)[]>;
  matchesSyncByServerId(
    kavitaServerGroupId: string,
    seriesIds: string[],
    seriesNames: string[],
  ): Promise<(ExternalMetadataMatch | null)[]>;
  matchesSyncByServerUrl(
    kavitaUrl: string,
    seriesIds: string[],
    seriesNames: string[],
  ): Promise<(ExternalMetadataMatch | null)[]>;

  // favorites — null from get/set: the server does not know this series. set answers with what is in
  // force there, which may differ from what was sent (the newest change wins).
  listFavorites(): Promise<ExternalMetadataFavorite[]>;
  getFavorite(seriesId: string, seriesName: string): Promise<ExternalMetadataFavorite | null>;
  setFavorite(
    seriesId: string,
    seriesName: string,
    isFavorite: boolean,
    changedAtEpochMs: number,
  ): Promise<ExternalMetadataFavorite | null>;
}

export const ExternalMetadataBridge: ExternalMetadataBridgeModuleInterface =
  NativeModules.ExternalMetadataBridgeModule;

// Announced when a series' enrichment finished AFTER the screen already rendered without it —
// the fetch outran the window the digest waits, or a stale entry was refreshed in the background.
// Carries no data: the result is already cached, so a listener re-reads through the normal digest
// path (where the user's own source preferences are applied) rather than taking data from here.
export interface ExternalMetadataResolvedEvent {
  seriesId: string;
  providerId: string;
  // false = the work finished and failed. The screen keeps what it has and says so.
  ok: boolean;
}

export const EXTERNAL_METADATA_RESOLVED_EVENT = 'externalMetadataResolved';

export const ExternalMetadataEmitter = new NativeEventEmitter(
  NativeModules.ExternalMetadataBridgeModule,
);

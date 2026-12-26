import { NativeModules } from 'react-native';

// Mirrors FollowedSeriesBridgeModule.kt (android/app) 1:1 — RN→Kotlin bridge for
// FollowedSeriesDao (:core, Room): the favorites as this device knows them. Kept as its own small
// bridge so its callers depend only on this DAO, not a broad series module.

export interface FollowedSeriesRow {
  seriesId: string;
  followedAtMs: number;
  // Absent until the enrichment server confirmed this favorite.
  syncedAtMs?: number;
}

interface FollowedSeriesBridgeModuleInterface {
  toggle(params: { seriesId: string }): Promise<void>;
  isFollowed(params: { seriesId: string }): Promise<boolean>;
  getAllIds(): Promise<string[]>;
  getAll(): Promise<FollowedSeriesRow[]>;
  // These two write only if the row still has [expectedFollowedAtMs], and resolve false when it does
  // not: the user changed it while the server was being asked.
  confirmSynced(params: { seriesId: string; expectedFollowedAtMs: number; followedAtMs: number }): Promise<boolean>;
  unfollowFromRemote(params: { seriesId: string; expectedFollowedAtMs: number }): Promise<boolean>;
  followFromRemote(params: { seriesId: string; followedAtMs: number }): Promise<void>;
}

// The native module itself takes positional args — this thin object wraps each call so the rest
// of the RN codebase only ever sees the named-argument shape above.
const native: {
  toggle(seriesId: string): Promise<void>;
  isFollowed(seriesId: string): Promise<boolean>;
  getAllIds(): Promise<string[]>;
  getAll(): Promise<FollowedSeriesRow[]>;
  confirmSynced(seriesId: string, expectedFollowedAtMs: number, followedAtMs: number): Promise<boolean>;
  unfollowFromRemote(seriesId: string, expectedFollowedAtMs: number): Promise<boolean>;
  followFromRemote(seriesId: string, followedAtMs: number): Promise<void>;
} = NativeModules.FollowedSeriesBridgeModule;

export const FollowedSeriesBridge: FollowedSeriesBridgeModuleInterface = {
  toggle: ({ seriesId }) => native.toggle(seriesId),
  isFollowed: ({ seriesId }) => native.isFollowed(seriesId),
  getAllIds: () => native.getAllIds(),
  getAll: () => native.getAll(),
  confirmSynced: ({ seriesId, expectedFollowedAtMs, followedAtMs }) =>
    native.confirmSynced(seriesId, expectedFollowedAtMs, followedAtMs),
  unfollowFromRemote: ({ seriesId, expectedFollowedAtMs }) => native.unfollowFromRemote(seriesId, expectedFollowedAtMs),
  followFromRemote: ({ seriesId, followedAtMs }) => native.followFromRemote(seriesId, followedAtMs),
};

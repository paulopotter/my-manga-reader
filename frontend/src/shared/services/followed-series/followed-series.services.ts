import { FollowedSeriesBridge } from '../../bridge';
import type { FollowedSeriesRow } from '../../bridge';

// Layer 4 — thin wrapper over FollowedSeriesBridge (the local "followed" set, Room). No cache, no
// transformation. A screen toggles through SerieTool.toggleFollow (optimistic + sync); what a screen
// needs from here is only WHICH series are followed. The rest serves FollowedSyncTool.
export const FollowedSeriesService = {
  ids: {
    get(): Promise<string[]> {
      return FollowedSeriesBridge.getAllIds();
    },
  },
  list(): Promise<FollowedSeriesRow[]> {
    return FollowedSeriesBridge.getAll();
  },
  toggle({ seriesId }: { seriesId: string }): Promise<void> {
    return FollowedSeriesBridge.toggle({ seriesId });
  },
  remote: {
    confirm(args: { seriesId: string; expectedFollowedAtMs: number; followedAtMs: number }): Promise<boolean> {
      return FollowedSeriesBridge.confirmSynced(args);
    },
    follow(args: { seriesId: string; followedAtMs: number }): Promise<void> {
      return FollowedSeriesBridge.followFromRemote(args);
    },
    unfollow(args: { seriesId: string; expectedFollowedAtMs: number }): Promise<boolean> {
      return FollowedSeriesBridge.unfollowFromRemote(args);
    },
  },
};

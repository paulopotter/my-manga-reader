const mockBridge = {
  getAllIds: jest.fn(),
  getAll: jest.fn(),
  toggle: jest.fn(),
  confirmSynced: jest.fn(),
  followFromRemote: jest.fn(),
  unfollowFromRemote: jest.fn(),
};
jest.mock('../../bridge', () => ({
  get FollowedSeriesBridge() { return mockBridge; },
}));

import { FollowedSeriesService } from './followed-series.services';

describe('FollowedSeriesService', () => {
  it('ids.get returns the followed ids straight from the bridge', async () => {
    mockBridge.getAllIds.mockResolvedValue(['1', '2']);
    await expect(FollowedSeriesService.ids.get()).resolves.toEqual(['1', '2']);
  });

  it('list and toggle go straight to the bridge', async () => {
    mockBridge.getAll.mockResolvedValue([{ seriesId: '1', followedAtMs: 5 }]);
    await expect(FollowedSeriesService.list()).resolves.toEqual([{ seriesId: '1', followedAtMs: 5 }]);
    FollowedSeriesService.toggle({ seriesId: '1' });
    expect(mockBridge.toggle).toHaveBeenCalledWith({ seriesId: '1' });
  });

  it('remote.* forward their arguments', () => {
    const confirm = { seriesId: '1', expectedFollowedAtMs: 5, followedAtMs: 6 };
    FollowedSeriesService.remote.confirm(confirm);
    FollowedSeriesService.remote.follow({ seriesId: '1', followedAtMs: 6 });
    FollowedSeriesService.remote.unfollow({ seriesId: '1', expectedFollowedAtMs: 5 });
    expect(mockBridge.confirmSynced).toHaveBeenCalledWith(confirm);
    expect(mockBridge.followFromRemote).toHaveBeenCalledWith({ seriesId: '1', followedAtMs: 6 });
    expect(mockBridge.unfollowFromRemote).toHaveBeenCalledWith({ seriesId: '1', expectedFollowedAtMs: 5 });
  });
});

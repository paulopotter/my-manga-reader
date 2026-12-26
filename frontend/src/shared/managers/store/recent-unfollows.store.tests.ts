const mockGet = jest.fn();
const mockPut = jest.fn();
jest.mock('../caches', () => ({
  CacheManager: { persistent: { get: (...a: unknown[]) => mockGet(...a), put: (...a: unknown[]) => mockPut(...a) } },
}));

import { RECENT_UNFOLLOW_TTL_MS, RecentUnfollows } from './recent-unfollows.store';

let stored: string | null;

beforeEach(() => {
  stored = null;
  mockGet.mockReset().mockImplementation(async () => (stored == null ? null : { value: stored }));
  mockPut.mockReset().mockImplementation(async ({ value }: { value: string }) => {stored = value;});
});

describe('RecentUnfollows', () => {
  it('is empty when nothing was unfavorited, or the entry is unreadable', async () => {
    expect((await RecentUnfollows.get()).size).toBe(0);
    stored = '{not json';
    expect((await RecentUnfollows.get()).size).toBe(0);
  });

  it('remembers for 24 hours, counted per series', async () => {
    const now = Date.now();
    stored = JSON.stringify({ old: now - RECENT_UNFOLLOW_TTL_MS - 1, recent: now - 1000 });
    expect([...(await RecentUnfollows.get()).keys()]).toEqual(['recent']);

    await RecentUnfollows.remember({ seriesId: 'new', atEpochMs: now });
    expect(JSON.parse(stored!)).toEqual({ recent: now - 1000, new: now });
    expect(mockPut).toHaveBeenCalledWith(expect.objectContaining({ ttlMs: RECENT_UNFOLLOW_TTL_MS }));
  });

  it('loses nothing when several change at once', async () => {
    const now = Date.now();
    await Promise.all(['a', 'b', 'c'].map(seriesId => RecentUnfollows.remember({ seriesId, atEpochMs: now })));
    expect([...(await RecentUnfollows.get()).keys()]).toEqual(['a', 'b', 'c']);
  });

  it('forgets one, but not a newer unfollow than the one given', async () => {
    const now = Date.now();
    await RecentUnfollows.remember({ seriesId: 'a', atEpochMs: now });
    await RecentUnfollows.forget({ seriesId: 'a', atEpochMs: now - 5 });
    expect((await RecentUnfollows.get()).get('a')).toBe(now);
    await RecentUnfollows.forget({ seriesId: 'a' });
    expect((await RecentUnfollows.get()).size).toBe(0);
  });

  it('a failed write is reported and does not block the next one', async () => {
    mockPut.mockRejectedValueOnce(new Error('disk'));
    await expect(RecentUnfollows.remember({ seriesId: 'a', atEpochMs: 1 })).rejects.toThrow('disk');
    const now = Date.now();
    await RecentUnfollows.remember({ seriesId: 'b', atEpochMs: now });
    expect((await RecentUnfollows.get()).get('b')).toBe(now);
  });
});

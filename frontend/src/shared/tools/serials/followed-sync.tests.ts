import { AppState } from 'react-native';
import type { ExternalMetadataFavorite, FollowedSeriesRow } from '../../bridge';

// An in-memory device and an in-memory server, so each case reads as "both sides before → after".
const mockLocal = new Map<string, FollowedSeriesRow>();
const mockUnfollows = new Map<string, number>();

const mockToggle = jest.fn();
jest.mock('../../services/followed-series', () => ({
  FollowedSeriesService: {
    list: jest.fn(async () => [...mockLocal.values()]),
    toggle: (...a: unknown[]) => mockToggle(...a),
    remote: {
      confirm: jest.fn(async ({ seriesId, expectedFollowedAtMs, followedAtMs }) => {
        if (mockLocal.get(seriesId)?.followedAtMs !== expectedFollowedAtMs) {return false;}
        mockLocal.set(seriesId, { seriesId, followedAtMs, syncedAtMs: 1 });
        return true;
      }),
      follow: jest.fn(async ({ seriesId, followedAtMs }) => {
        if (!mockLocal.has(seriesId)) {mockLocal.set(seriesId, { seriesId, followedAtMs, syncedAtMs: 1 });}
      }),
      unfollow: jest.fn(async ({ seriesId, expectedFollowedAtMs }) => {
        if (mockLocal.get(seriesId)?.followedAtMs !== expectedFollowedAtMs) {return false;}
        return mockLocal.delete(seriesId);
      }),
    },
  },
}));

const mockForget = jest.fn();
jest.mock('../../managers/store/recent-unfollows.store', () => ({
  RecentUnfollows: {
    get: jest.fn(async () => new Map(mockUnfollows)),
    remember: jest.fn(async ({ seriesId, atEpochMs }) => {mockUnfollows.set(seriesId, atEpochMs);}),
    forget: (...a: unknown[]) => mockForget(...a),
  },
}));

const mockList = jest.fn();
const mockGet = jest.fn();
const mockSet = jest.fn();
jest.mock('../../services/favorites', () => ({
  FavoritesService: { list: (...a: unknown[]) => mockList(...a) },
  FavoriteService: { get: (...a: unknown[]) => mockGet(...a), set: (...a: unknown[]) => mockSet(...a) },
}));

const mockSerials = jest.fn();
jest.mock('../../services/serials', () => ({ SerialsService: { get: (...a: unknown[]) => mockSerials(...a) } }));

const mockGroups = jest.fn();
jest.mock('../../services/servers', () => ({
  ExternalsService: { groups: { list: (...a: unknown[]) => mockGroups(...a) } },
}));

import {
  decideFollowedSync,
  FollowedSyncTool,
  registerFollowedSyncOnForeground,
  type FollowedSyncAction,
} from './followed-sync.tool';

const T = 1_000;
const row = (over: Partial<FollowedSeriesRow> = {}): FollowedSeriesRow => ({ seriesId: '1', followedAtMs: T, ...over });
const remote = (isFavorite: boolean, changedAtEpochMs?: number): ExternalMetadataFavorite => ({
  seriesId: '1',
  isFavorite,
  changedAtEpochMs,
});

beforeEach(() => {
  mockLocal.clear();
  mockUnfollows.clear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  mockGroups.mockReset().mockResolvedValue([{ id: 'g' }]);
  mockSerials.mockReset().mockResolvedValue({
    isSuccess: true,
    serials: [{ isSuccess: true, id: '1', name: 'One' }, { isSuccess: false }],
  });
  mockList.mockReset().mockResolvedValue([]);
  mockGet.mockReset().mockResolvedValue(null);
  mockSet.mockReset().mockImplementation(async ({ seriesId, isFavorite, changedAtEpochMs }) => ({
    seriesId,
    isFavorite,
    changedAtEpochMs,
  }));
  mockForget.mockReset().mockImplementation(async ({ seriesId, atEpochMs }) => {
    if (atEpochMs == null || mockUnfollows.get(seriesId) === atEpochMs) {mockUnfollows.delete(seriesId);}
  });
  mockToggle.mockReset().mockImplementation(async ({ seriesId }) => {
    if (!mockLocal.delete(seriesId)) {mockLocal.set(seriesId, { seriesId, followedAtMs: Date.now() });}
  });
});

describe('decideFollowedSync — the rules, one by one', () => {
  const unsent = { local: row() };
  const confirmed = { local: row({ syncedAtMs: 1 }) };
  const unfollowed = { unfollowedAtMs: T };

  const cases: [string, Parameters<typeof decideFollowedSync>[0], FollowedSyncAction][] = [
    ['favorite not sent, absent', unsent, 'sendFollow'],
    ['favorite not sent, older false', { ...unsent, remote: remote(false, T - 1) }, 'sendFollow'],
    ['favorite not sent, undated false', { ...unsent, remote: remote(false) }, 'sendFollow'],
    ['favorite not sent, newer false', { ...unsent, remote: remote(false, T + 1) }, 'unfollow'],
    ['favorite not sent, true', { ...unsent, remote: remote(true) }, 'confirm'],
    ['favorite confirmed, true', { ...confirmed, remote: remote(true, T) }, 'none'],
    ['favorite confirmed, dated false', { ...confirmed, remote: remote(false, T + 1) }, 'unfollow'],
    ['favorite confirmed, undated false', { ...confirmed, remote: remote(false) }, 'unfollow'],
    ['favorite confirmed, absent', confirmed, 'ask'],
    ['unfavorited, newer true', { ...unfollowed, remote: remote(true, T + 1) }, 'follow'],
    ['unfavorited, older true', { ...unfollowed, remote: remote(true, T - 1) }, 'sendUnfollow'],
    ['unfavorited, undated true', { ...unfollowed, remote: remote(true) }, 'sendUnfollow'],
    ['unfavorited, false', { ...unfollowed, remote: remote(false, T) }, 'forgetUnfollow'],
    ['unfavorited, absent', unfollowed, 'ask'],
    ['nothing, true', { remote: remote(true) }, 'follow'],
    ['nothing, false', { remote: remote(false, T) }, 'none'],
    ['nothing, absent', {}, 'none'],
  ];

  it.each(cases)('%s', (_name, state, action) => {
    expect(decideFollowedSync(state)).toBe(action);
  });
});

describe('FollowedSyncTool.sync', () => {
  const sync = () => FollowedSyncTool.sync({ force: true });

  it('first sync: sends every existing favorite, with its date and name, and loses none', async () => {
    mockLocal.set('1', row());
    mockLocal.set('2', row({ seriesId: '2' }));
    await sync();
    expect(mockSet).toHaveBeenCalledWith({ seriesId: '1', seriesName: 'One', isFavorite: true, changedAtEpochMs: T });
    expect(mockSet).toHaveBeenCalledWith({ seriesId: '2', seriesName: '', isFavorite: true, changedAtEpochMs: T });
    expect([...mockLocal.values()].map(r => r.syncedAtMs)).toEqual([1, 1]);
  });

  it('brings the favorites of another device, dated or not', async () => {
    mockList.mockResolvedValue([remote(true, T), { seriesId: '2', isFavorite: true }]);
    await sync();
    expect(mockLocal.get('1')).toEqual({ seriesId: '1', followedAtMs: T, syncedAtMs: 1 });
    expect(mockLocal.has('2')).toBe(true);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('confirms, and removes, what the server already decided', async () => {
    mockLocal.set('1', row());
    mockLocal.set('2', row({ seriesId: '2', syncedAtMs: 1 }));
    mockLocal.set('3', row({ seriesId: '3' }));
    mockList.mockResolvedValue([remote(true, T + 5), { seriesId: '2', isFavorite: false }, { seriesId: '3', isFavorite: true }]);
    await sync();
    expect(mockLocal.get('1')).toEqual({ seriesId: '1', followedAtMs: T + 5, syncedAtMs: 1 });
    expect(mockLocal.has('2')).toBe(false);
    expect(mockLocal.get('3')).toEqual({ seriesId: '3', followedAtMs: T, syncedAtMs: 1 });
  });

  it('settles the recent unfollows', async () => {
    mockUnfollows.set('1', T);
    mockUnfollows.set('2', T);
    mockUnfollows.set('3', T);
    mockList.mockResolvedValue([
      remote(true, T + 1),
      { seriesId: '2', isFavorite: true, changedAtEpochMs: T - 1 },
      { seriesId: '3', isFavorite: false },
    ]);
    await sync();
    expect([...mockLocal.keys()]).toEqual(['1']);
    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ seriesId: '2', isFavorite: false, changedAtEpochMs: T }));
    expect(mockUnfollows.size).toBe(0);
  });

  it('asks about a known favorite missing from the list, and only an answer changes it', async () => {
    mockLocal.set('1', row({ syncedAtMs: 1 }));
    await sync();
    expect(mockLocal.has('1')).toBe(true);
    mockGet.mockRejectedValueOnce(new Error('offline'));
    await sync();
    expect(mockLocal.has('1')).toBe(true);
    mockGet.mockResolvedValue(remote(false));
    await sync();
    expect(mockLocal.has('1')).toBe(false);
  });

  it('asks about an unfollow missing from the list, and sends it if still a favorite there', async () => {
    mockUnfollows.set('1', T);
    mockGet.mockResolvedValue(remote(true));
    await sync();
    expect(mockSet).toHaveBeenCalledWith({ seriesId: '1', seriesName: 'One', isFavorite: false, changedAtEpochMs: T });
    expect(mockUnfollows.size).toBe(0);
  });

  it('obeys the answer when the server had something newer than what was sent', async () => {
    mockLocal.set('1', row());
    mockUnfollows.set('2', T);
    mockList.mockResolvedValue([{ seriesId: '2', isFavorite: true, changedAtEpochMs: T - 1 }]);
    mockSet.mockImplementation(async ({ seriesId, isFavorite }) => ({ seriesId, isFavorite: !isFavorite, changedAtEpochMs: T + 9 }));
    await sync();
    expect(mockLocal.has('1')).toBe(false);
    expect(mockLocal.get('2')?.followedAtMs).toBe(T + 9);
    expect(mockUnfollows.size).toBe(0);
  });

  it('keeps a change waiting when the server does not know the series', async () => {
    mockLocal.set('1', row());
    mockUnfollows.set('2', T);
    mockList.mockResolvedValue([{ seriesId: '2', isFavorite: true }]);
    mockSet.mockResolvedValue(null);
    await sync();
    expect(mockLocal.get('1')).toEqual(row());
    expect(mockUnfollows.get('2')).toBe(T);
  });

  it('one series failing does not stop the others, and is retried with the same date', async () => {
    mockLocal.set('1', row());
    mockLocal.set('2', row({ seriesId: '2' }));
    mockSet.mockRejectedValueOnce(new Error('500'));
    await sync();
    expect([...mockLocal.values()].filter(r => r.syncedAtMs)).toHaveLength(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/unsent=1 failed=1 firstError=500$/));
    mockSet.mockClear();
    mockList.mockResolvedValue([{ seriesId: '2', isFavorite: true, changedAtEpochMs: T }]);
    await sync();
    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ seriesId: '1', changedAtEpochMs: T }));
  });

  it('a list that cannot be read changes nothing', async () => {
    mockLocal.set('1', row());
    mockLocal.set('2', row({ seriesId: '2', syncedAtMs: 1 }));
    mockList.mockRejectedValue(new Error('offline'));
    await sync();
    expect(mockLocal.size).toBe(2);
    expect(mockSet).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('still syncs when the names cannot be read', async () => {
    mockLocal.set('1', row());
    mockSerials.mockRejectedValue(new Error('x'));
    await sync();
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ seriesId: '1', seriesName: '' }));
    mockLocal.set('1', row());
    mockSerials.mockResolvedValue({ isSuccess: false });
    await sync();
    expect(mockLocal.get('1')?.syncedAtMs).toBe(1);
  });

  it('does not favorite again a series unfavorited while the server was being asked', async () => {
    mockUnfollows.set('1', T);
    mockGet.mockImplementation(async () => {
      mockUnfollows.set('1', T + 50);
      return remote(true, T + 1);
    });
    await sync();
    expect(mockLocal.has('1')).toBe(false);
    expect(mockUnfollows.get('1')).toBe(T + 50);
  });

  it('does nothing without an enrichment server', async () => {
    mockGroups.mockResolvedValue([]);
    mockLocal.set('1', row());
    await sync();
    await FollowedSyncTool.push({ seriesId: '1' });
    expect(mockList).not.toHaveBeenCalled();
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('runs once for simultaneous callers, and at most once a minute unless forced', async () => {
    await Promise.all([sync(), sync()]);
    expect(mockList).toHaveBeenCalledTimes(1);
    await FollowedSyncTool.sync();
    expect(mockList).toHaveBeenCalledTimes(1);
    const later = Date.now() + 61_000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    await FollowedSyncTool.sync();
    expect(mockList).toHaveBeenCalledTimes(2);
    (Date.now as jest.Mock).mockRestore();
  });
});

describe('FollowedSyncTool.toggle', () => {
  // toggle leaves the push running on its own; one more push waits in line behind it.
  const settled = async () => {
    await new Promise<void>(resolve => {setImmediate(() => resolve());});
    await FollowedSyncTool.push({ seriesId: 'none' });
  };

  it('favorites here first, then tells the server', async () => {
    mockUnfollows.set('1', T);
    await FollowedSyncTool.toggle({ seriesId: '1' });
    expect(mockLocal.has('1')).toBe(true);
    expect(mockUnfollows.size).toBe(0);
    await settled();
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ seriesId: '1', isFavorite: true }));
    expect(mockLocal.get('1')?.syncedAtMs).toBe(1);
  });

  it('unfavorites with a date later than the favorite, even with this clock behind', async () => {
    const ahead = Date.now() + 3_600_000;
    mockLocal.set('1', row({ followedAtMs: ahead, syncedAtMs: 1 }));
    await FollowedSyncTool.toggle({ seriesId: '1' });
    expect(mockLocal.has('1')).toBe(false);
    await settled();
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ isFavorite: false, changedAtEpochMs: ahead + 1 }));
    expect(mockUnfollows.size).toBe(0);
  });

  it('a server that is down never undoes the tap, and the change stays waiting', async () => {
    mockSet.mockRejectedValue(new Error('offline'));
    await expect(FollowedSyncTool.toggle({ seriesId: '1' })).resolves.toBeUndefined();
    await settled();
    expect(mockLocal.get('1')?.syncedAtMs).toBeUndefined();
    expect(mockLocal.has('1')).toBe(true);
    await FollowedSyncTool.toggle({ seriesId: '1' });
    await settled();
    expect(mockLocal.has('1')).toBe(false);
    expect(mockUnfollows.has('1')).toBe(true);
  });

  it('a device write that fails is reported and leaves no unfollow behind', async () => {
    mockLocal.set('1', row({ syncedAtMs: 1 }));
    mockToggle.mockRejectedValue(new Error('disk'));
    await expect(FollowedSyncTool.toggle({ seriesId: '1' })).rejects.toThrow('disk');
    await settled();
    expect(mockLocal.has('1')).toBe(true);
    expect(mockUnfollows.size).toBe(0);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('push sends nothing for a favorite the server already has', async () => {
    mockLocal.set('1', row({ syncedAtMs: 1 }));
    await FollowedSyncTool.push({ seriesId: '1' });
    expect(mockSet).not.toHaveBeenCalled();
  });
});

describe('registerFollowedSyncOnForeground', () => {
  it('registers once and syncs only when the app comes back', () => {
    const listen = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() } as never);
    const syncSpy = jest.spyOn(FollowedSyncTool, 'sync').mockResolvedValue();
    registerFollowedSyncOnForeground();
    registerFollowedSyncOnForeground();
    expect(listen).toHaveBeenCalledTimes(1);
    const onChange = listen.mock.calls[0]![1];
    onChange('active');
    onChange('background');
    expect(syncSpy).not.toHaveBeenCalled();
    onChange('active');
    onChange('inactive');
    onChange('active');
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });
});

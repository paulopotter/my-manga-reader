import { CacheManager } from '../caches';

// RecentUnfollows — the series unfavorited in the last 24 hours, by the date it happened. An unfollow
// deletes its row, so this is what lets a sync tell "removed here, tell the server" from "never a
// favorite here". A cache on purpose: an unfollow the server has not heard of after a day is
// forgotten, rather than kept for every series ever unfavorited.
//
// One entry holds them all (the cache cannot list by domain), so the 24 hours are checked per series.

export const RECENT_UNFOLLOW_TTL_MS = 24 * 60 * 60 * 1000;

const ENTRY = { key: 'recent-unfollows', domain: 'recentUnfollows' };

// Every change is read-modify-write on the same entry: one at a time, or two would lose one.
let tail: Promise<unknown> = Promise.resolve();

async function read(): Promise<Record<string, number>> {
  const entry = await CacheManager.persistent.get({ key: ENTRY.key });
  if (!entry) {return {};}
  try {
    const oldest = Date.now() - RECENT_UNFOLLOW_TTL_MS;
    const stored = JSON.parse(entry.value) as Record<string, number>;
    return Object.fromEntries(Object.entries(stored).filter(([, at]) => at > oldest));
  } catch {
    return {};
  }
}

function change(apply: (current: Record<string, number>) => Record<string, number>): Promise<void> {
  const run = tail.then(async () => {
    const next = apply(await read());
    await CacheManager.persistent.put({ ...ENTRY, value: JSON.stringify(next), ttlMs: RECENT_UNFOLLOW_TTL_MS });
  });
  tail = run.catch(() => undefined);
  return run;
}

export const RecentUnfollows = {
  // Series id → when it was unfavorited (epoch ms).
  async get(): Promise<Map<string, number>> {
    await tail;
    return new Map(Object.entries(await read()));
  },

  remember({ seriesId, atEpochMs }: { seriesId: string; atEpochMs: number }): Promise<void> {
    return change(current => ({ ...current, [seriesId]: atEpochMs }));
  },

  // With [atEpochMs], only if that is still the remembered one — a newer unfollow stays.
  forget({ seriesId, atEpochMs }: { seriesId: string; atEpochMs?: number }): Promise<void> {
    return change(current => {
      if (atEpochMs != null && current[seriesId] !== atEpochMs) {return current;}
      return Object.fromEntries(Object.entries(current).filter(([id]) => id !== seriesId));
    });
  },
};

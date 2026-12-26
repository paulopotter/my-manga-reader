import { AppState } from 'react-native';
import type { ExternalMetadataFavorite, FollowedSeriesRow } from '../../bridge';
import { RecentUnfollows } from '../../managers/store/recent-unfollows.store';
import { FavoriteService, FavoritesService } from '../../services/favorites';
import { FollowedSeriesService } from '../../services/followed-series';
import { SerialsService } from '../../services/serials';
import { ExternalsService } from '../../services/servers';
import { ConcurrencyTool } from '../concurrency';

// FollowedSyncTool — keeps this device's favorites and the enrichment server's in step, newest change
// winning. The device is always written first and never waits: a server that is down only means the
// change goes out on a later sync, with the date it really happened.

export const SYNC_MIN_INTERVAL_MS = 60_000;
const SYNC_CONCURRENCY = 4;

export type FollowedSyncAction =
  | 'none'
  | 'confirm' // the server agrees: mark the favorite as known there
  | 'sendFollow'
  | 'sendUnfollow'
  | 'follow'
  | 'unfollow'
  | 'forgetUnfollow'
  | 'ask'; // missing from the list — ask about this one series before touching anything

// What to do about ONE series, given what each side says. Pure.
//
// A series missing from the server's list was never a favorite there, OR is there under a series the
// server could not tie to our id. A favorite not sent yet is simply sent; the other cases ask.
export function decideFollowedSync({
  local,
  unfollowedAtMs,
  remote,
}: {
  local?: FollowedSeriesRow;
  unfollowedAtMs?: number;
  remote?: ExternalMetadataFavorite;
}): FollowedSyncAction {
  const remoteIsNewerThan = (at: number) => remote?.changedAtEpochMs != null && remote.changedAtEpochMs > at;

  if (local) {
    if (local.syncedAtMs != null) {
      if (!remote) {return 'ask';}
      return remote.isFavorite ? 'none' : 'unfollow';
    }
    if (remote?.isFavorite) {return 'confirm';}
    return remoteIsNewerThan(local.followedAtMs) ? 'unfollow' : 'sendFollow';
  }

  if (unfollowedAtMs != null) {
    if (!remote) {return 'ask';}
    if (!remote.isFavorite) {return 'forgetUnfollow';}
    return remoteIsNewerThan(unfollowedAtMs) ? 'follow' : 'sendUnfollow';
  }

  return remote?.isFavorite ? 'follow' : 'none';
}

// Pushes and syncs go one at a time: a list read before a tap must not be applied after it.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => undefined);
  return run;
}

// Local toggles have their own line, so a tap never waits on the network.
let toggles: Promise<unknown> = Promise.resolve();

let syncing: Promise<void> | null = null;
let lastSyncAt = 0;

async function hasServer(): Promise<boolean> {
  return (await ExternalsService.groups.list()).length > 0;
}

// The name only helps the server find a series it has no id for; without it the id still works.
function nameLookup(): (seriesId: string) => Promise<string> {
  let names: Promise<Map<string, string>> | null = null;
  return async seriesId => {
    names ??= SerialsService.get({})
      .then(digest => new Map(digest.isSuccess ? digest.serials.flatMap(s => (s.isSuccess ? [[s.id, s.name] as const] : [])) : []))
      .catch(() => new Map<string, string>());
    return (await names).get(seriesId) ?? '';
  };
}

interface SeriesState {
  seriesId: string;
  local?: FollowedSeriesRow;
  unfollowedAtMs?: number;
  remote?: ExternalMetadataFavorite;
}

async function followFromServer({ seriesId, unfollowedAtMs, remote }: SeriesState): Promise<void> {
  // An unfollow made while the server was being asked is newer than its answer.
  if ((await RecentUnfollows.get()).get(seriesId) !== unfollowedAtMs) {return;}
  await FollowedSeriesService.remote.follow({ seriesId, followedAtMs: remote?.changedAtEpochMs ?? Date.now() });
  if (unfollowedAtMs != null) {await RecentUnfollows.forget({ seriesId, atEpochMs: unfollowedAtMs });}
}

async function sendFollow({ seriesId, local, seriesName }: { seriesId: string; local: FollowedSeriesRow; seriesName: string }): Promise<void> {
  const sent = local.followedAtMs;
  const answer = await FavoriteService.set({ seriesId, seriesName, isFavorite: true, changedAtEpochMs: sent });
  if (!answer) {return;}
  if (answer.isFavorite) {
    await FollowedSeriesService.remote.confirm({
      seriesId,
      expectedFollowedAtMs: sent,
      followedAtMs: answer.changedAtEpochMs ?? sent,
    });
  } else {
    await FollowedSeriesService.remote.unfollow({ seriesId, expectedFollowedAtMs: sent });
  }
}

async function sendUnfollow({ seriesId, unfollowedAtMs, seriesName }: { seriesId: string; unfollowedAtMs: number; seriesName: string }): Promise<void> {
  const answer = await FavoriteService.set({ seriesId, seriesName, isFavorite: false, changedAtEpochMs: unfollowedAtMs });
  if (!answer) {return;}
  if (answer.isFavorite) {
    await followFromServer({ seriesId, unfollowedAtMs, remote: answer });
  } else {
    await RecentUnfollows.forget({ seriesId, atEpochMs: unfollowedAtMs });
  }
}

async function apply({ state, nameOf }: { state: SeriesState; nameOf: (seriesId: string) => Promise<string> }): Promise<void> {
  const { seriesId, local, unfollowedAtMs, remote } = state;
  switch (decideFollowedSync({ local, unfollowedAtMs, remote })) {
    case 'none':
      return;
    case 'confirm':
      await FollowedSeriesService.remote.confirm({
        seriesId,
        expectedFollowedAtMs: local!.followedAtMs,
        followedAtMs: remote!.changedAtEpochMs ?? local!.followedAtMs,
      });
      return;
    case 'unfollow':
      await FollowedSeriesService.remote.unfollow({ seriesId, expectedFollowedAtMs: local!.followedAtMs });
      return;
    case 'follow':
      await followFromServer(state);
      return;
    case 'forgetUnfollow':
      await RecentUnfollows.forget({ seriesId, atEpochMs: unfollowedAtMs });
      return;
    case 'sendFollow':
      await sendFollow({ seriesId, local: local!, seriesName: await nameOf(seriesId) });
      return;
    case 'sendUnfollow':
      await sendUnfollow({ seriesId, unfollowedAtMs: unfollowedAtMs!, seriesName: await nameOf(seriesId) });
      return;
    case 'ask': {
      const answer = await FavoriteService.get({ seriesId, seriesName: await nameOf(seriesId) });
      // Unknown there: no reason to change anything here.
      if (answer) {await apply({ state: { ...state, remote: answer }, nameOf });}
    }
  }
}

async function runSync(): Promise<void> {
  if (!(await hasServer())) {return;}
  // The server first: whatever the user taps from here on is read below, and is newer.
  const remote = new Map((await FavoritesService.list()).map(f => [f.seriesId, f] as const));
  const [rows, unfollows] = await Promise.all([FollowedSeriesService.list(), RecentUnfollows.get()]);
  const local = new Map(rows.map(row => [row.seriesId, row] as const));

  const nameOf = nameLookup();
  let failed = 0;
  let firstError: unknown;
  await ConcurrencyTool.each({
    items: [...new Set([...remote.keys(), ...local.keys(), ...unfollows.keys()])],
    limit: SYNC_CONCURRENCY,
    task: seriesId =>
      apply({
        state: { seriesId, local: local.get(seriesId), unfollowedAtMs: unfollows.get(seriesId), remote: remote.get(seriesId) },
        nameOf,
      }),
    onError: error => {
      failed++;
      firstError ??= error;
    },
  });
  lastSyncAt = Date.now();
  // unsent: favorites the server still has not confirmed — a series it does not know is not a failure.
  const after = await FollowedSeriesService.list();
  const unsent = after.filter(row => row.syncedAtMs == null).length;
  console.log(
    `[favorites] sync local=${local.size}→${after.length} remote=${remote.size} unfollows=${unfollows.size} unsent=${unsent} failed=${failed}` +
      (firstError instanceof Error ? ` firstError=${firstError.message}` : ''),
  );
}

async function runPush(seriesId: string): Promise<void> {
  if (!(await hasServer())) {return;}
  const local = (await FollowedSeriesService.list()).find(row => row.seriesId === seriesId);
  const seriesName = await nameLookup()(seriesId);
  if (local) {
    if (local.syncedAtMs == null) {await sendFollow({ seriesId, local, seriesName });}
    return;
  }
  const unfollowedAtMs = (await RecentUnfollows.get()).get(seriesId);
  if (unfollowedAtMs != null) {await sendUnfollow({ seriesId, unfollowedAtMs, seriesName });}
}

async function toggleLocal(seriesId: string): Promise<void> {
  const row = (await FollowedSeriesService.list()).find(r => r.seriesId === seriesId);
  if (!row) {
    await FollowedSeriesService.toggle({ seriesId });
    await RecentUnfollows.forget({ seriesId }).catch(() => undefined);
    return;
  }
  // Remembered before the row goes away, so an app killed in between still knows about it. Always
  // later than the follow it undoes, even if this device's clock runs behind the server's.
  const atEpochMs = Math.max(Date.now(), row.followedAtMs + 1);
  await RecentUnfollows.remember({ seriesId, atEpochMs }).catch(() => undefined);
  try {
    await FollowedSeriesService.toggle({ seriesId });
  } catch (error) {
    await RecentUnfollows.forget({ seriesId, atEpochMs }).catch(() => undefined);
    throw error;
  }
}

let foregroundRegistered = false;

export const FollowedSyncTool = {
  // Settles as soon as this device is written; telling the server happens on its own.
  toggle({ seriesId }: { seriesId: string }): Promise<void> {
    const run = toggles.then(() => toggleLocal(seriesId));
    toggles = run.catch(() => undefined);
    run.then(() => FollowedSyncTool.push({ seriesId })).catch(() => undefined);
    return run;
  },

  // Sends the change waiting for this series, if any. Never rejects: what fails goes on a next sync.
  push({ seriesId }: { seriesId: string }): Promise<void> {
    return enqueue(() => runPush(seriesId)).catch(() => undefined);
  },

  // Reads the server's whole list and settles every difference. Never rejects; a list that cannot be
  // read changes nothing. Without [force], at most once per SYNC_MIN_INTERVAL_MS.
  sync({ force = false }: { force?: boolean } = {}): Promise<void> {
    if (syncing) {return syncing;}
    if (!force && Date.now() - lastSyncAt < SYNC_MIN_INTERVAL_MS) {return Promise.resolve();}
    syncing = enqueue(runSync)
      .catch(error => console.log(`[favorites] sync failed, nothing changed: ${error instanceof Error ? error.message : error}`))
      .finally(() => {syncing = null;});
    return syncing;
  },
};

// Another device may have changed a favorite while this app was in the background. Idempotent.
export function registerFollowedSyncOnForeground(): void {
  if (foregroundRegistered) {return;}
  foregroundRegistered = true;
  // Opening the app also reports 'active', before any server is resolved: the splash syncs then.
  let wasInBackground = false;
  AppState.addEventListener('change', state => {
    if (state === 'background') {wasInBackground = true;}
    if (state !== 'active' || !wasInBackground) {return;}
    wasInBackground = false;
    FollowedSyncTool.sync();
  });
}

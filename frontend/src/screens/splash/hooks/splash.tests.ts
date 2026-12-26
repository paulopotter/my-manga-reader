import { renderHook, act, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';

jest.mock('../../../shared/bridge/startup', () => ({
  StartupBridge: { markUiReady: jest.fn() },
}));

// warmLibrary reads the effective locale here (it runs detached from the React tree, so there's
// no LanguageContext to read from) — resolves to the pt-BR fallback in these tests.
jest.mock('../../../shared/bridge/config', () => ({
  ConfigRepository: { getAppLocale: jest.fn().mockResolvedValue('pt-BR') },
}));

const listeners: Record<string, (payload: unknown) => void> = {};
jest.mock('../../../native/OtaModule', () => ({
  OtaModule: {
    getOtaPolicy: jest.fn(),
    getOtaState: jest.fn(),
    acknowledgePolicy: jest.fn(),
    applyOtaUpdate: jest.fn(),
  },
  OtaEmitter: {
    addListener: (name: string, cb: (payload: unknown) => void) => {
      listeners[name] = cb;
      return { remove: () => { delete listeners[name]; } };
    },
  },
}));

jest.mock('../../../shared/services/servers', () => ({
  ServersService: { groups: { list: jest.fn() } },
  ServerService: {
    group: { active: { set: jest.fn() } },
    auth: { reauthenticate: jest.fn() },
  },
  ExternalsService: { groups: { list: jest.fn().mockResolvedValue([]) } },
  ExternalService: { group: { active: { set: jest.fn() } } },
}));

jest.mock('../../library/hooks/library.hooks', () => ({
  assembleLibrary: jest.fn(),
  seedLibrary: jest.fn(),
}));

const mockNetInfoFetch = jest.fn();
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: (...a: unknown[]) => mockNetInfoFetch(...a) },
}));

const mockSync = jest.fn();
jest.mock('../../../shared/tools/serials', () => ({
  ...jest.requireActual('../../../shared/tools/serials'),
  FollowedSyncTool: { sync: (...a: unknown[]) => mockSync(...a) },
}));

import { StartupBridge } from '../../../shared/bridge/startup';
import { OtaModule } from '../../../native/OtaModule';
import { ServersService, ServerService } from '../../../shared/services/servers';
import { assembleLibrary, seedLibrary } from '../../library/hooks/library.hooks';
import { runSplashBoot, useSplash } from './splash.hooks';

const markUiReady = StartupBridge.markUiReady as jest.Mock;
const getOtaPolicy = OtaModule.getOtaPolicy as jest.Mock;
const getOtaState = OtaModule.getOtaState as jest.Mock;
const acknowledgePolicy = OtaModule.acknowledgePolicy as jest.Mock;
const listGroups = ServersService.groups.list as jest.Mock;
const setActiveGroup = ServerService.group.active.set as jest.Mock;
const reauthenticate = ServerService.auth.reauthenticate as jest.Mock;
const assemble = assembleLibrary as jest.Mock;
const seed = seedLibrary as jest.Mock;

function emit(name: string, payload?: unknown) {
  act(() => { listeners[name]?.(payload); });
}

const noopSteps = { onStep: () => {}, onProgress: () => {} };

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(listeners)) { delete listeners[k]; }
  markUiReady.mockResolvedValue(null);
  getOtaPolicy.mockResolvedValue(null);
  getOtaState.mockResolvedValue({ phase: 'idle', progress: -1, policy: null });
  acknowledgePolicy.mockResolvedValue(undefined);
  listGroups.mockResolvedValue([{ id: 'g1', name: 'S1' }]);
  mockNetInfoFetch.mockResolvedValue({ isConnected: true });
  setActiveGroup.mockResolvedValue(undefined);
  reauthenticate.mockResolvedValue(undefined);
  assemble.mockResolvedValue({ entries: [], lastUpdatedEpochMs: null });
  seed.mockReturnValue(undefined);
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
});

// ── runSplashBoot (pure) ─────────────────────────────────────────────────────

describe('runSplashBoot', () => {
  it('no server → destination setup, nothing else runs', async () => {
    listGroups.mockResolvedValue([]);
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'setup' });
    expect(setActiveGroup).not.toHaveBeenCalled();
    expect(assemble).not.toHaveBeenCalled();
  });

  it('groups.list rejects → treated as no server → setup', async () => {
    listGroups.mockRejectedValue(new Error('bridge'));
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'setup' });
  });

  it('server + auth ok → activates groups[0], warms the library (light), lands on home', async () => {
    const r = await runSplashBoot(noopSteps);
    expect(setActiveGroup).toHaveBeenCalledWith({ groupId: 'g1' });
    expect(assemble).toHaveBeenCalledTimes(1);
    expect(seed).toHaveBeenCalledTimes(1);
    expect(r.destination).toEqual({ kind: 'home' });
  });

  it('syncs the favorites in the background, without holding the splash', async () => {
    mockSync.mockReturnValue(new Promise(() => {}));
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'home' });
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it('navigates anyway if the warm-up outlasts the cap, then seeds when it finishes', async () => {
    jest.useFakeTimers();
    let resolveAssemble!: (v: { entries: []; lastUpdatedEpochMs: null }) => void;
    assemble.mockReturnValue(new Promise(res => { resolveAssemble = res; }));

    const p = runSplashBoot(noopSteps);
    // flush the awaited server/auth microtasks, then fire the safety cap
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(2000);

    const r = await p;
    expect(r.destination).toEqual({ kind: 'home' });
    expect(seed).not.toHaveBeenCalled(); // assemble still pending when the splash gave up

    resolveAssemble({ entries: [], lastUpdatedEpochMs: null });
    await jest.advanceTimersByTimeAsync(0);
    expect(seed).toHaveBeenCalledTimes(1); // background warm-up still seeded after the fact

    jest.useRealTimers();
  });

  it('setActiveGroup fails once → reauthenticate + retry → home', async () => {
    setActiveGroup.mockRejectedValueOnce(new Error('401')).mockResolvedValueOnce(undefined);
    const r = await runSplashBoot(noopSteps);
    expect(reauthenticate).toHaveBeenCalledWith({ groupId: 'g1' });
    expect(setActiveGroup).toHaveBeenCalledTimes(2);
    expect(r.destination).toEqual({ kind: 'home' });
  });

  it('setActiveGroup and reauth both fail with an actual invalid-credentials error → setup, no warm-up', async () => {
    setActiveGroup.mockRejectedValue(new Error('Invalid API key (401)'));
    reauthenticate.mockRejectedValue(new Error('Authentication failed: HTTP 403'));
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'setup' });
    expect(assemble).not.toHaveBeenCalled();
  });

  it('setActiveGroup and reauth both fail with a network/unknown error → home (server unreachable, not a credentials problem)', async () => {
    setActiveGroup.mockRejectedValue(new Error('Request timed out after 8000ms: http://kavita.local'));
    reauthenticate.mockRejectedValue(new Error('Unable to resolve host'));
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'home' });
  });

  it('no network connection at all → home without even attempting setActiveGroup (can\'t tell credentials apart from offline)', async () => {
    mockNetInfoFetch.mockResolvedValue({ isConnected: false });
    const r = await runSplashBoot(noopSteps);
    expect(setActiveGroup).not.toHaveBeenCalled();
    expect(r.destination).toEqual({ kind: 'home' });
  });

  it('a warm-up failure does not change the destination', async () => {
    assemble.mockRejectedValue(new Error('digest down'));
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'home' });
    expect(seed).not.toHaveBeenCalled();
  });

  // ── deep link (a notification tap's consumed-once URI, see MainActivity.getIntent()'s own doc) ──

  it('a pending deeplink://series/:id redirects there instead of home, after the normal boot still succeeds', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('deeplink://series/42');
    const r = await runSplashBoot(noopSteps);
    expect(setActiveGroup).toHaveBeenCalledWith({ groupId: 'g1' }); // the deep link never skips auth
    expect(r.destination).toEqual({ kind: 'serial', seriesId: '42' });
  });

  it('a pending deeplink://reader/:seriesId/:chapterId redirects there instead of home', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('deeplink://reader/42/101');
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'reader', seriesId: '42', chapterId: '101' });
  });

  it('a deep link never overrides setup — invalid credentials still wins', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('deeplink://series/42');
    setActiveGroup.mockRejectedValue(new Error('Invalid API key (401)'));
    reauthenticate.mockRejectedValue(new Error('Authentication failed: HTTP 403'));
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'setup' });
  });

  it('no pending deep link (normal reopen) → home as before', async () => {
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'home' });
  });

  it('an unparseable/unrelated initial URL is ignored → home', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('deeplink://something/unexpected');
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'home' });
  });

  it('getInitialURL rejecting is treated the same as no deep link → home', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockRejectedValue(new Error('native error'));
    const r = await runSplashBoot(noopSteps);
    expect(r.destination).toEqual({ kind: 'home' });
  });

  it('drives progress forward through the steps', async () => {
    const seen: number[] = [];
    await runSplashBoot({ onStep: () => {}, onProgress: v => seen.push(v) });
    expect(seen[0]).toBeLessThan(seen[seen.length - 1]);
    expect(seen[seen.length - 1]).toBe(1);
  });
});

// ── useSplash (hook) ─────────────────────────────────────────────────────────

describe('useSplash — mount', () => {
  it('signals native, then resolves navigate to the hub on a healthy boot', async () => {
    const { result } = renderHook(() => useSplash());
    expect(markUiReady).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(result.current.navigate).toEqual({ index: 0, routes: [{ name: 'hub' }] }),
    );
  });

  it('no server → navigate to setup', async () => {
    listGroups.mockResolvedValue([]);
    const { result } = renderHook(() => useSplash());
    await waitFor(() =>
      expect(result.current.navigate).toEqual({ index: 0, routes: [{ name: 'setup' }] }),
    );
  });

  it('progress ends at 1 on a healthy boot', async () => {
    const { result } = renderHook(() => useSplash());
    await waitFor(() => expect(result.current.progress).toBe(1));
  });

  // A pending deep link (series/reader) still lands the splash's own navigate on the hub —
  // React Navigation's own `linking` prop (linking.config.ts) resolves the actual URL into
  // Serie/Reader on its own, independently of this boot graph. See navActionFor's own doc.
  it('a pending series deep link still resolves navigate to the hub', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('deeplink://series/42');
    const { result } = renderHook(() => useSplash());
    await waitFor(() => expect(result.current.navigate).toEqual({ index: 0, routes: [{ name: 'hub' }] }));
  });

  it('a pending reader deep link still resolves navigate to the hub', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('deeplink://reader/42/101');
    const { result } = renderHook(() => useSplash());
    await waitFor(() => expect(result.current.navigate).toEqual({ index: 0, routes: [{ name: 'hub' }] }));
  });
});

describe('useSplash — OTA required is a hard stop', () => {
  it('required → no RN alert (native dialog covers it), navigate stays null even though the graph would finish', async () => {
    getOtaPolicy.mockResolvedValue({ mode: 'required', releaseNotesUrl: 'https://n' });
    const { result } = renderHook(() => useSplash());
    // Let the boot graph run to completion — a healthy boot would resolve `home`.
    await waitFor(() => expect(seed).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    // required never draws its own SplashAlert — MainActivity's native dialog is the block.
    expect(result.current.otaAlert).toBeNull();
    // ...and the redirect is discarded: the splash just freezes.
    expect(result.current.navigate).toBeNull();
  });
});

describe('useSplash — highly_recommended (alert, no download, no button)', () => {
  it('shows a dismissible 2-button alert; dismiss clears it and acknowledges', async () => {
    getOtaPolicy.mockResolvedValue({ mode: 'highly_recommended', releaseNotesUrl: 'https://n' });
    const { result } = renderHook(() => useSplash());
    await waitFor(() => expect(result.current.otaAlert).not.toBeNull());
    expect(result.current.otaAlert!.buttons).toHaveLength(2);
    act(() => { result.current.otaAlert!.buttons[0].onPress(); });
    await waitFor(() => expect(result.current.otaAlert).toBeNull());
    expect(OtaModule.acknowledgePolicy).toHaveBeenCalledTimes(1);
  });

  it('holds the redirect while the alert is up, releases it after dismiss', async () => {
    getOtaPolicy.mockResolvedValue({ mode: 'highly_recommended', releaseNotesUrl: 'https://n' });
    const { result } = renderHook(() => useSplash());
    await waitFor(() => expect(seed).toHaveBeenCalled());
    await waitFor(() => expect(result.current.otaAlert).not.toBeNull());
    expect(result.current.navigate).toBeNull();
    act(() => { result.current.otaAlert!.buttons[0].onPress(); });
    await waitFor(() =>
      expect(result.current.navigate).toEqual({ index: 0, routes: [{ name: 'hub' }] }),
    );
  });

  it('"view notes" opens the URL', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
    getOtaPolicy.mockResolvedValue({ mode: 'highly_recommended', releaseNotesUrl: 'https://notes' });
    const { result } = renderHook(() => useSplash());
    await waitFor(() => expect(result.current.otaAlert).not.toBeNull());
    act(() => { result.current.otaAlert!.buttons[1].onPress(); });
    expect(openURL).toHaveBeenCalledWith('https://notes');
    openURL.mockRestore();
  });
});

describe('useSplash — recommended (no alert, bg download, update button + grace)', () => {
  it('never shows an alert', async () => {
    getOtaPolicy.mockResolvedValue({ mode: 'recommended', releaseNotesUrl: 'https://n' });
    const { result } = renderHook(() => useSplash());
    await waitFor(() => expect(seed).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(result.current.otaAlert).toBeNull();
  });

  it('once the bundle is staged, holds the redirect for the grace period, then navigates + acknowledges', async () => {
    jest.useFakeTimers();
    getOtaPolicy.mockResolvedValue({ mode: 'recommended', releaseNotesUrl: 'https://n' });
    getOtaState.mockResolvedValue({ phase: 'ready', progress: 1, policy: null });
    const { result } = renderHook(() => useSplash());

    // Boot graph + the "ready" pull both settle → button is up, decision is ready, but held.
    await act(async () => { await jest.advanceTimersByTimeAsync(2100); });
    expect(result.current.otaUpdateReady).toBe(true);
    expect(result.current.navigate).toBeNull();
    expect(OtaModule.acknowledgePolicy).not.toHaveBeenCalled();

    // Grace elapses → acknowledge + redirect.
    await act(async () => { await jest.advanceTimersByTimeAsync(5000); });
    expect(OtaModule.acknowledgePolicy).toHaveBeenCalledTimes(1);
    expect(result.current.navigate).toEqual({ index: 0, routes: [{ name: 'hub' }] });

    jest.useRealTimers();
  });

  it('otaBundleReady flips otaUpdateReady', async () => {
    const { result } = renderHook(() => useSplash());
    await waitFor(() => expect(getOtaState).toHaveBeenCalled());
    emit('otaBundleReady');
    await waitFor(() => expect(result.current.otaUpdateReady).toBe(true));
  });
});

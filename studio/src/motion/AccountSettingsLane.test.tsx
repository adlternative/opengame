// @vitest-environment happy-dom
import { installMotionLane } from '../utils/motionLaneTestUtils';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { guardLaneDraft } from '../utils/motionLane';
import { safeLocalStorage } from '../utils/safeStorage';
import { probeHostedAccountAfterSignIn, signOutHostedAccount, readHostedAccountSummary, resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { beginLaneLogout, resetOdSilentSignInAfterSignIn } from './odSilentSignIn';
import { setPrivateSwrIdentity, subscribePrivateAccountChanged } from './swrCache';

const hooks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./tracking', () => ({ trackMotion: vi.fn(async () => 'queued'), isBrowserTrackingSuppressed: () => true }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
const storage = safeLocalStorage()!;
beforeEach(installMotionLane);
afterEach(() => { storage.clear(); document.body.innerHTML = ''; vi.clearAllMocks(); });

function simulateBrowserEvent(target: EventTarget, event: Event) {
  return target.dispatchEvent(event);
}
const canLeave = () => simulateBrowserEvent(window, new Event('beforeunload', { cancelable: true }));

it('keeps regular logout independent of the shared pending state without the marker', async () => {
  document.head.querySelector('meta[data-motion-lane]')?.remove();
  const replace = vi.fn();
  vi.stubGlobal('location', Object.assign(new URL('https://app.example/settings'), { replace }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
  try {
    const logout = signOutHostedAccount();
    expect(storage.getItem('ogsd.logoutPending.v1')).toBeNull();
    await logout;
    expect(replace).toHaveBeenCalledWith('/');
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['https://app.example', 'https://game-ogsd.example.test'])('guards drafts until logout succeeds on %s', async origin => {
  const replace = vi.fn();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ok: false }))
    .mockResolvedValueOnce(new Response('<html>Unavailable</html>'))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('location', Object.assign(new URL('/settings', origin), { replace }));
  vi.stubGlobal('fetch', fetcher);
  resetOdSilentSignInAfterSignIn();
  const release = guardLaneDraft();
  const pendingAtBroadcast = vi.fn(() => storage.getItem('ogsd.logoutPending.v1'));
  const unsubscribe = subscribePrivateAccountChanged(pendingAtBroadcast);
  try {
    setPrivateSwrIdentity({ userId: 'previous', workspaceId: 'old' });
    storage.removeItem('om:account-change');
    const logout = signOutHostedAccount();
    expect(storage.getItem('om_od_silent_signin_opt_out')).toBe('1');
    expect(JSON.parse(storage.getItem('ogsd.logoutPending.v1')!)).toEqual({
      revision: expect.any(String), startedAt: expect.any(Number), from: 'game',
    });
    await expect(logout).rejects.toThrow('Could not sign out');
    await expect(signOutHostedAccount()).rejects.toThrow('Could not sign out');
    await expect(signOutHostedAccount()).rejects.toThrow('Could not sign out');
    expect(canLeave()).toBe(false);
    expect(storage.getItem('ogsd.logoutPending.v1')).not.toBeNull();
    expect(storage.getItem('om:account-change')).toBeNull();
    resetOdSilentSignInAfterSignIn();
    expect(storage.getItem('om_od_silent_signin_opt_out')).toBe('1');
    expect(replace).not.toHaveBeenCalled();
    replace.mockImplementation(() => { expect(canLeave()).toBe(true); });
    await signOutHostedAccount();
    expect(pendingAtBroadcast).toHaveReturnedWith(null);
    expect(fetcher).toHaveBeenCalledTimes(4);
    for (const call of fetcher.mock.calls) expect(call).toEqual(['/auth/logout', { method: 'POST', credentials: 'same-origin' }]);
    expect(storage.getItem('ogsd.logoutPending.v1')).toBeNull();
    expect(storage.getItem('om_od_silent_signin_opt_out')).toBe('1');
    expect(storage.getItem('om:swr:v1:private-scope')).toBeNull();
    expect(JSON.parse(storage.getItem('om:account-change')!)).toMatchObject({ signedOut: true, revision: expect.any(String) });
    expect(replace).toHaveBeenCalledWith('/');
  } finally {
    release?.();
    unsubscribe();
    storage.removeItem('ogsd.logoutPending.v1');
    resetOdSilentSignInAfterSignIn();
    vi.unstubAllGlobals();
  }
});

it('keeps the opt-out on same-account refresh and broadcasts the verified new identity', async () => {
  vi.stubGlobal('location', new URL('https://game-ogsd.example.test/explore'));
  setCachedCloudDisklessMode(true);
  resetAccountSummaryCacheForTest();
  setPrivateSwrIdentity({ userId: 'first', workspaceId: 'ws' });
  storage.setItem('om_od_silent_signin_opt_out', '1');
  const summary = (id: string) => ({ authenticated: true, user: { id }, activeWorkspace: { id: 'ws' } });
  hooks.request.mockResolvedValue(summary('first'));
  let refresh!: ReturnType<typeof useAccountSummary>['refresh'];
  function Account() {
    refresh = useAccountSummary().refresh;
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement('div')));
  try {
    await act(async () => root!.render(<Account />));
    expect(storage.getItem('om_od_silent_signin_opt_out')).toBe('1');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('Connection lost')));
    await expect(signOutHostedAccount()).rejects.toThrow('Connection lost');
    const pending = storage.getItem('ogsd.logoutPending.v1');
    expect(JSON.parse(pending!)).toMatchObject({ from: 'game', userId: 'first' });
    await act(async () => { await refresh(true, false); });
    expect(storage.getItem('ogsd.logoutPending.v1')).toBe(pending);
    storage.removeItem('om:account-change');
    hooks.request.mockResolvedValue(summary('second'));
    await act(async () => { await refresh(true, false); });
    expect(storage.getItem('ogsd.logoutPending.v1')).toBeNull();
    expect(storage.getItem('om_od_silent_signin_opt_out')).toBeNull();
    expect(JSON.parse(storage.getItem('om:account-change')!)).toEqual({ signedOut: false, revision: expect.any(String) });
  } finally {
    act(() => root?.unmount());
    root = undefined;
    resetAccountSummaryCacheForTest();
    setCachedCloudDisklessMode(null);
    setPrivateSwrIdentity(null);
    storage.removeItem('om_od_silent_signin_opt_out');
    vi.unstubAllGlobals();
  }
});

it.each(['401', 'anonymous'])('retires a failed game logout on confirmed %s without automatic sign-in', async result => {
  vi.stubGlobal('location', new URL('https://game-ogsd.example.test/'));
  resetAccountSummaryCacheForTest();
  try {
    beginLaneLogout('previous');
    if (result === '401') hooks.request.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));
    else hooks.request.mockResolvedValueOnce({ authenticated: false });
    await readHostedAccountSummary(false, false);
    expect(storage.getItem('ogsd.logoutPending.v1')).toBeNull();
    expect(storage.getItem('om_od_silent_signin_opt_out')).toBe('1');
    resetOdSilentSignInAfterSignIn();
    expect(storage.getItem('om_od_silent_signin_opt_out')).toBeNull();
  } finally {
    storage.removeItem('ogsd.logoutPending.v1');
    resetOdSilentSignInAfterSignIn();
    vi.unstubAllGlobals();
  }
});

it('releases retained draft warnings on confirmed cross-tab sign-out', async () => {
  const replace = vi.fn(canLeave);
  vi.stubGlobal('location', Object.assign(new URL('https://game-ogsd.example.test/settings'), { replace }));
  const release = guardLaneDraft();
  try {
    expect(canLeave()).toBe(false);
    setPrivateSwrIdentity({ userId: 'previous', workspaceId: 'old' });
    storage.removeItem('om:swr:v1:private-scope');
    storage.setItem('om:account-change', JSON.stringify({ revision: crypto.randomUUID(), signedOut: true }));
    simulateBrowserEvent(window, new StorageEvent('storage', { key: 'om:account-change', storageArea: storage }));
    await Promise.resolve();
    expect(replace).toHaveBeenCalledWith('/');
    expect(replace).toHaveReturnedWith(true);
  } finally {
    release?.();
    resetAccountSummaryCacheForTest();
    resetOdSilentSignInAfterSignIn();
    vi.unstubAllGlobals();
  }
});

it.each([401, 200])('settles a pending logout when the session probe confirms a guest with %i', async status => {
  vi.stubGlobal('location', new URL('https://game-ogsd.example.test/'));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ authenticated: false }, { status })));
  try {
    beginLaneLogout('previous');
    expect(await probeHostedAccountAfterSignIn()).toBeNull();
    expect(hooks.request).not.toHaveBeenCalled();
    expect(storage.getItem('ogsd.logoutPending.v1')).toBeNull();
    expect(storage.getItem('om_od_silent_signin_opt_out')).toBe('1');
  } finally {
    vi.unstubAllGlobals();
  }
});

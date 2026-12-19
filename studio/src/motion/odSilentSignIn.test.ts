// @vitest-environment jsdom
import { installMotionLane } from '../utils/motionLaneTestUtils';
import { safeLocalStorage } from '../utils/safeStorage';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ cloud: true, desktop: false }));
vi.mock('./entitlementModalBus', () => ({ isCloudWebMode: () => env.cloud }));
vi.mock('../utils/platformHost', () => ({ isDesktopApp: () => env.desktop }));

import {
  beginLaneLogout,
  finishLaneLogout,
  isOdSilentSignInOptedOut,
  isOdSilentSignInPending,
  markOdSilentSignInResolved,
  OD_SILENT_SIGNIN_OPT_OUT_KEY,
  OD_SILENT_SIGNIN_TIMEOUT_MS,
  odSilentSignInFrame,
  optOutOfOdSilentSignIn,
  resetOdSilentSignInAfterSignIn,
  resetOdSilentSignInForTest,
  silentSignInFrameUrl,
  startOdSilentSignInIfEligible,
} from './odSilentSignIn';
import { getBrowserTrackingDeviceId } from './trackingDeviceId';

const originalRun = odSilentSignInFrame.run;

beforeEach(() => {
  env.cloud = true;
  env.desktop = false;
  resetOdSilentSignInForTest();
  window.localStorage.clear();
});

afterEach(() => {
  odSilentSignInFrame.run = originalRun;
  vi.useRealTimers();
  document.body.innerHTML = '';
  Reflect.deleteProperty(navigator, 'doNotTrack');
});

it('targets a prompt=none sign-in that lands on the lightweight same-origin page with browser device_id', () => {
  const target = new URL(silentSignInFrameUrl(), 'https://apps.example.test');
  expect(target.pathname).toBe('/auth/login');
  expect(target.searchParams.get('prompt')).toBe('none');
  expect(target.searchParams.get('hook_id')).toBe('silent_sync');
  expect(target.searchParams.get('returnTo')).toBe('/auth/silent-complete');
  expect(target.searchParams.get('device_id')).toBe(getBrowserTrackingDeviceId());
});

it('omits browser device_id from the silent sign-in URL when browser tracking is suppressed', () => {
  Object.defineProperty(navigator, 'doNotTrack', { value: '1', configurable: true });
  const target = new URL(silentSignInFrameUrl(), 'https://apps.example.test');
  expect(target.searchParams.get('hook_id')).toBe('silent_sync');
  expect(target.searchParams.has('device_id')).toBe(false);
});

it('runs one background sync on the first signed-out resolution and shares it with concurrent reads', async () => {
  let settle!: () => void;
  const run = vi.fn(() => new Promise<boolean>(resolve => { settle = () => resolve(true); }));
  odSilentSignInFrame.run = run;

  const first = startOdSilentSignInIfEligible();
  expect(first).not.toBeNull();
  expect(isOdSilentSignInPending()).toBe(true);
  expect(startOdSilentSignInIfEligible()).toBe(first);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(silentSignInFrameUrl(), OD_SILENT_SIGNIN_TIMEOUT_MS);

  settle();
  await first;
  expect(isOdSilentSignInPending()).toBe(false);
  // The page already had its one attempt; later 401s publish signed-out directly.
  expect(startOdSilentSignInIfEligible()).toBeNull();
});

it('never syncs after the first resolution, so an expired session mid-work keeps the page as is', () => {
  odSilentSignInFrame.run = vi.fn(() => Promise.resolve(false));
  markOdSilentSignInResolved();
  expect(startOdSilentSignInIfEligible()).toBeNull();
  expect(odSilentSignInFrame.run).not.toHaveBeenCalled();
});

it('keeps Studio signed out after a manual sign-out until the user signs in again', () => {
  odSilentSignInFrame.run = vi.fn(() => Promise.resolve(false));
  optOutOfOdSilentSignIn();
  expect(isOdSilentSignInOptedOut()).toBe(true);
  expect(startOdSilentSignInIfEligible()).toBeNull();

  resetOdSilentSignInAfterSignIn();
  resetOdSilentSignInForTest();
  expect(window.localStorage.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBeNull();
  expect(startOdSilentSignInIfEligible()).not.toBeNull();
});

it('skips local Studio and the desktop shell', () => {
  odSilentSignInFrame.run = vi.fn(() => Promise.resolve(false));
  env.cloud = false;
  expect(startOdSilentSignInIfEligible()).toBeNull();
  resetOdSilentSignInForTest();
  env.cloud = true;
  env.desktop = true;
  expect(startOdSilentSignInIfEligible()).toBeNull();
  expect(odSilentSignInFrame.run).not.toHaveBeenCalled();
});

it('loads a hidden frame and settles on load or after the timeout, removing the frame', async () => {
  vi.useFakeTimers();
  const pending = originalRun('/auth/silent-complete', 5000);
  const frame = document.body.querySelector('iframe')!;
  expect(frame).not.toBeNull();
  expect(frame.hidden).toBe(true);
  expect(frame.getAttribute('aria-hidden')).toBe('true');
  vi.advanceTimersByTime(5000);
  expect(await pending).toBe(false);
  expect(document.body.querySelector('iframe')).toBeNull();

  const loaded = originalRun('/auth/silent-complete', 5000);
  document.body.querySelector('iframe')!.dispatchEvent(new Event('load'));
  expect(await loaded).toBe(true);
  expect(document.body.querySelector('iframe')).toBeNull();
});

it('leaves the lane pending marker untouched on other hosts', () => {
  safeLocalStorage()!.setItem('ogsd.logoutPending.v1', 'pending');
  expect(beginLaneLogout()).toBeNull();
  expect(isOdSilentSignInOptedOut()).toBe(false);
});

it('does not clear a newer logout from another tab or auto-login with inaccessible storage', () => {
  installMotionLane();
  vi.stubGlobal('location', new URL('https://game-ogsd.example.test/'));
  try {
    const first = beginLaneLogout();
    const next = JSON.stringify({ from: 'motion', revision: crypto.randomUUID(), startedAt: Date.now() });
    safeLocalStorage()!.setItem('ogsd.logoutPending.v1', next);
    finishLaneLogout(first);
    expect(safeLocalStorage()!.getItem('ogsd.logoutPending.v1')).toBe(next);
    resetOdSilentSignInAfterSignIn();
    expect(isOdSilentSignInOptedOut()).toBe(true);
    safeLocalStorage()!.removeItem('ogsd.logoutPending.v1');
    resetOdSilentSignInAfterSignIn();
    expect(isOdSilentSignInOptedOut()).toBe(false);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
    expect(isOdSilentSignInOptedOut()).toBe(true);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

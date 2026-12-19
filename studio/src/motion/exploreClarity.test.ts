// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExploreClarityController } from './exploreClarity';
import {
  TRACKING_RUNTIME_CONFIG_ELEMENT_ID,
  buildBrowserTrackingRuntimeConfig,
  serializeTrackingRuntimeConfigTag,
} from '../../../shared/tracking-runtime-config.ts';

function setLocationUrl(url: string) {
  const parsed = new URL(url);
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: parsed,
  });
}

function mountTrackingConfig(clarityProjectId?: string) {
  const existing = document.getElementById(TRACKING_RUNTIME_CONFIG_ELEMENT_ID);
  existing?.remove();
  if (!clarityProjectId) return;
  const config = buildBrowserTrackingRuntimeConfig({
    posthogEnabled: false,
    protocol: 'v2',
    clarityProjectId,
  });
  const tag = serializeTrackingRuntimeConfigTag(config);
  const template = document.createElement('template');
  template.innerHTML = tag;
  document.head.appendChild(template.content.firstElementChild!);
}

afterEach(() => {
  vi.useRealTimers();
  document.head.innerHTML = '';
  delete (window as unknown as Record<string, unknown>).clarity;
  delete (window as unknown as Record<string, unknown>).__OPENMOTION_DESKTOP__;
  Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: null });
  Object.defineProperty(navigator, 'globalPrivacyControl', { configurable: true, value: false });
});

describe('Explore-only Microsoft Clarity controller (Plan A)', () => {
  it('stays silent when clarityProjectId is unset, on loopback, on desktop, or under DNT', () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'readyState', { configurable: true, value: 'complete' });

    // Unset config
    setLocationUrl('https://app.open-design.ai/explore');
    const c1 = createExploreClarityController({ isTestMode: false });
    c1.sync(true, { locale: 'en', pathname: '/explore' });
    vi.advanceTimersByTime(2000);
    expect(document.querySelector('script[data-openmotion-clarity="1"]')).toBeNull();

    // Loopback origin
    mountTrackingConfig('og123456');
    setLocationUrl('http://127.0.0.1:4173/explore');
    const c2 = createExploreClarityController({ isTestMode: false });
    c2.sync(true, { locale: 'en', pathname: '/explore' });
    vi.advanceTimersByTime(2000);
    expect(document.querySelector('script[data-openmotion-clarity="1"]')).toBeNull();

    // Desktop Electron shell
    setLocationUrl('https://app.open-design.ai/explore');
    (window as unknown as Record<string, unknown>).__OPENMOTION_DESKTOP__ = { platform: 'darwin' };
    const c3 = createExploreClarityController({ isTestMode: false });
    c3.sync(true, { locale: 'en', pathname: '/explore' });
    vi.advanceTimersByTime(2000);
    expect(document.querySelector('script[data-openmotion-clarity="1"]')).toBeNull();
    delete (window as unknown as Record<string, unknown>).__OPENMOTION_DESKTOP__;

    // DNT enabled
    Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: '1' });
    const c4 = createExploreClarityController({ isTestMode: false });
    c4.sync(true, { locale: 'en', pathname: '/explore' });
    vi.advanceTimersByTime(2000);
    expect(document.querySelector('script[data-openmotion-clarity="1"]')).toBeNull();
  });

  it('defers script injection, sets Consent v2 with ad_Storage denied, and stops permanently when leaving Explore', () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'readyState', { configurable: true, value: 'complete' });
    setLocationUrl('https://app.open-design.ai/explore');
    mountTrackingConfig('og987654');

    const controller = createExploreClarityController({ isTestMode: false });
    controller.sync(true, { locale: 'zh-CN', pathname: '/explore' });

    // Deferred: should not inject synchronously before idle timer fires.
    expect(controller.getState().scheduled).toBe(true);
    expect(document.querySelector('script[data-openmotion-clarity="1"]')).toBeNull();

    vi.advanceTimersByTime(400);

    const script = document.querySelector<HTMLScriptElement>('script[data-openmotion-clarity="1"]');
    expect(script).not.toBeNull();
    expect(script?.async).toBe(true);
    expect(script?.src).toBe('https://www.clarity.ms/tag/og987654');
    expect(controller.getState().started).toBe(true);

    const queued = ((window as unknown as { clarity?: { q?: unknown[][] } }).clarity?.q ?? []).map(args => Array.from(args));
    expect(queued).toContainEqual(['consentv2', { ad_Storage: 'denied', analytics_Storage: 'granted' }]);
    expect(queued).toContainEqual(['set', 'surface', 'opengame_explore']);
    expect(queued).toContainEqual(['set', 'locale', 'zh-CN']);
    expect(queued).toContainEqual(['set', 'page_path', '/explore']);

    // Leaving Explore into Studio immediately calls clarity('stop').
    controller.sync(false);
    expect(controller.getState().stopped).toBe(true);
    const afterStop = ((window as unknown as { clarity?: { q?: unknown[][] } }).clarity?.q ?? []).map(args => Array.from(args));
    expect(afterStop[afterStop.length - 1]).toEqual(['stop']);

    // Returning to Explore in the same SPA session does not resurrect Clarity (Plan A).
    const countBeforeReturn = afterStop.length;
    controller.sync(true, { locale: 'zh-CN', pathname: '/explore' });
    vi.advanceTimersByTime(2000);
    expect(((window as unknown as { clarity?: { q?: unknown[][] } }).clarity?.q ?? []).length).toBe(countBeforeReturn);
    expect(document.querySelectorAll('script[data-openmotion-clarity="1"]').length).toBe(1);
  });

  it('cancels deferred Clarity injection and stays stopped permanently if leaving Explore before idle load fires', () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'readyState', { configurable: true, value: 'complete' });
    setLocationUrl('https://app.open-design.ai/explore');
    mountTrackingConfig('og555666');

    const controller = createExploreClarityController({ isTestMode: false });

    // An initial non-Explore sync(false) before ever visiting Explore must not lock out Explore.
    controller.sync(false);
    expect(controller.getState().stopped).toBe(false);

    controller.sync(true, { locale: 'en', pathname: '/explore' });
    expect(controller.getState().scheduled).toBe(true);

    // User immediately clicks into Studio before Clarity loads.
    controller.sync(false);
    vi.advanceTimersByTime(2000);

    expect(controller.getState().started).toBe(false);
    expect(controller.getState().scheduled).toBe(false);
    expect(controller.getState().stopped).toBe(true);
    expect(document.querySelector('script[data-openmotion-clarity="1"]')).toBeNull();

    // Returning to Explore in the same SPA session must not re-schedule or inject Clarity (Plan A).
    controller.sync(true, { locale: 'en', pathname: '/explore' });
    vi.advanceTimersByTime(2000);

    expect(controller.getState().started).toBe(false);
    expect(controller.getState().scheduled).toBe(false);
    expect(controller.getState().stopped).toBe(true);
    expect(document.querySelector('script[data-openmotion-clarity="1"]')).toBeNull();
  });
});

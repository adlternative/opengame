// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validProperties } from '../../../tracking/core';
import { omEvents } from '../../../tracking/events';
import { buildBrowserTrackingRuntimeConfig } from '../../../shared/tracking-runtime-config';
import { V2RouteContext } from '../router/V2RouteContext';
import { EntitlementModalHost, preloadEntitlementPromoModal } from './EntitlementModalHost';
import {
  configureTrackingV2,
  flushTrackingV2,
  resetTrackingV2ForTests,
  syncV2ActivePageContext,
} from './trackingV2';
import {
  isEntitlementModalOpen,
  markExternalCheckoutPending,
  openEntitlementModal,
} from './entitlementModalBus';

const mocks = vi.hoisted(() => ({
  gatewayRequest: vi.fn(),
  trackMotion: vi.fn(),
}));

vi.mock('../i18n/I18n', () => ({ useI18n: () => ({ t: (text: string) => text, locale: 'en' }) }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: mocks.gatewayRequest }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./tracking', () => ({ trackMotion: mocks.trackMotion }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

async function triggerWindowReturn() {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

describe('EntitlementModalHost checkout-return telemetry', () => {
  it('emits valid entitlement_refresh_result on successful plan refresh and rejects private fields', async () => {
    const entryId = '11111111-1111-4111-8111-111111111111';
    mocks.gatewayRequest.mockResolvedValueOnce({ billing: { plan: 'Go Plus', unavailable: false } });
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<EntitlementModalHost />));

    markExternalCheckoutPending('header_pricing', entryId);
    await triggerWindowReturn();

    expect(mocks.trackMotion).toHaveBeenCalledWith('entitlement_refresh_result', {
      page_name: expect.any(String),
      plan_changed: false,
      outcome: 'success',
      hook_id: 'header_pricing',
      entry_id: entryId,
    });
    const payload = mocks.trackMotion.mock.calls[0][1];
    expect(validProperties(omEvents, 'entitlement_refresh_result', payload)).toBe(true);
    expect(validProperties(omEvents, 'entitlement_refresh_result', { ...payload, prompt: 'secret' })).toBe(false);
  });

  it('reports failure without placeholder plan_after when billing is unavailable', async () => {
    const entryId = '22222222-2222-4222-8222-222222222222';
    mocks.gatewayRequest.mockResolvedValueOnce({ billing: { plan: 'unknown', unavailable: true } });
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<EntitlementModalHost />));

    markExternalCheckoutPending('studio_free_gate', entryId);
    await triggerWindowReturn();

    expect(mocks.trackMotion).toHaveBeenCalledWith('entitlement_refresh_result', {
      page_name: expect.any(String),
      plan_changed: false,
      outcome: 'failure',
      hook_id: 'studio_free_gate',
      entry_id: entryId,
    });
    const payload = mocks.trackMotion.mock.calls[0][1];
    expect(validProperties(omEvents, 'entitlement_refresh_result', payload)).toBe(true);
  });

  it.each(['bf_hero', 'bf_hub', 'model_hub_bf_pill'] as const)('emits valid entitlement_refresh_result for %s checkout returns', async hookId => {
    const entryId = '33333333-3333-4333-8333-333333333333';
    mocks.gatewayRequest.mockResolvedValueOnce({ billing: { plan: 'Pro', unavailable: false } });
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<EntitlementModalHost />));

    markExternalCheckoutPending(hookId, entryId);
    await triggerWindowReturn();

    expect(mocks.trackMotion).toHaveBeenCalledWith('entitlement_refresh_result', {
      page_name: expect.any(String),
      plan_changed: false,
      outcome: 'success',
      hook_id: hookId,
      entry_id: entryId,
    });
    const payload = mocks.trackMotion.mock.calls[0][1];
    expect(validProperties(omEvents, 'entitlement_refresh_result', payload)).toBe(true);
  });

  it('mounts synchronously on click after preload and toggles the global open-state signal', async () => {
    await preloadEntitlementPromoModal();

    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<EntitlementModalHost />));

    expect(isEntitlementModalOpen()).toBe(false);
    expect(document.querySelector('.om-epm-modal')).toBeNull();

    // Synchronous mount in a single act() commit without Suspense deferral.
    act(() => {
      openEntitlementModal({ mode: 'guest', hookId: 'assets_empty' });
    });

    expect(document.querySelector('.om-epm-modal')).not.toBeNull();
    expect(isEntitlementModalOpen()).toBe(true);

    act(() => {
      document.querySelector<HTMLButtonElement>('.om-epm-close')?.click();
    });

    expect(document.querySelector('.om-epm-modal')).toBeNull();
    expect(isEntitlementModalOpen()).toBe(false);
  });

  it('deduplicates self-initiated v2 modal exposures, propagates adopted entry_id to EntitlementPromoModal clicks, and honors caller entryId', async () => {
    await preloadEntitlementPromoModal();
    const sent: Array<{ event_name: string; properties: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          events?: Array<{ event_name: string; properties: Record<string, unknown> }>;
        };
        if (Array.isArray(body.events)) sent.push(...body.events);
        return Response.json({ ok: true });
      }),
    );
    configureTrackingV2(
      buildBrowserTrackingRuntimeConfig({
        protocol: 'v2',
        env: 'test',
        surface: 'cloud_web',
        posthogEnabled: true,
        allowlistEnabled: true,
        appVersion: '2.0.0',
        appCommit: '1234567',
        testRunId: '55555555-5555-4555-8555-555555555555',
      }),
    );
    const routeArrival = {
      arrivalKey: 'home:my_works',
      page: 'home' as const,
      scene: 'my_works' as const,
      studio: 'none' as const,
      workType: 'none' as const,
    };
    syncV2ActivePageContext(routeArrival);

    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    try {
      act(() => {
        root!.render(
          <V2RouteContext.Provider value={{ arrival: routeArrival, suppressed: false }}>
            <EntitlementModalHost />
          </V2RouteContext.Provider>,
        );
      });

      // 1. First self-initiated open emits 1 element_viewed with canonical page/scene.
      act(() => {
        openEntitlementModal({ mode: 'upgrade', hookId: 'studio_free_gate' });
      });
      await flushTrackingV2();
      const firstViews = sent.filter(e => e.event_name === 'element_viewed');
      expect(firstViews).toHaveLength(1);
      const firstEntryId = firstViews[0]!.properties.entry_id as string;
      expect(firstViews[0]!.properties).toMatchObject({
        page: 'home',
        scene: 'my_works',
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'free_limit_gate',
      });

      // Close and reopen self-initiated modal in same visit: 0 duplicate views, dismiss click adopts firstEntryId.
      act(() => {
        document.querySelector<HTMLButtonElement>('.om-epm-close')?.click();
      });
      act(() => {
        openEntitlementModal({ mode: 'upgrade', hookId: 'studio_free_gate' });
      });
      act(() => {
        document.querySelector<HTMLButtonElement>('.om-epm-close')?.click();
      });
      await flushTrackingV2();

      expect(sent.filter(e => e.event_name === 'element_viewed')).toHaveLength(1);
      const clicks = sent.filter(e => e.event_name === 'element_clicked');
      expect(clicks).toHaveLength(2);
      expect(clicks[0]!.properties).toMatchObject({
        page: 'home',
        scene: 'my_works',
        element: 'dismiss',
        entry_id: firstEntryId,
      });
      expect(clicks[1]!.properties).toMatchObject({
        page: 'home',
        scene: 'my_works',
        element: 'dismiss',
        entry_id: firstEntryId,
      });

      // 2. Caller-seeded entryId gets its own namespaced viewKey and preserves callerEntryId.
      const callerEntryId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
      act(() => {
        openEntitlementModal({ mode: 'upgrade', hookId: 'studio_free_gate', entryId: callerEntryId });
      });
      await flushTrackingV2();
      const allViews = sent.filter(e => e.event_name === 'element_viewed');
      expect(allViews).toHaveLength(2);
      expect(allViews[1]!.properties.entry_id).toBe(callerEntryId);
    } finally {
      resetTrackingV2ForTests();
      vi.unstubAllGlobals();
    }
  });
});

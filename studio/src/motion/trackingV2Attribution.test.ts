// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBrowserTrackingRuntimeConfig } from '../../../shared/tracking-runtime-config.ts';
import {
  configureTrackingV2,
  flushTrackingV2,
  resetTrackingV2ForTests,
  syncV2ActivePageContext,
  trackV2ElementClicked,
  trackV2ElementViewed,
} from './trackingV2';

type SentEvent = { event_name: string; studio: string; work_type: string; properties: Record<string, unknown> };

function runtimeConfig() {
  return buildBrowserTrackingRuntimeConfig({
    posthogEnabled: true,
    allowlistEnabled: true,
    protocol: 'v2',
    env: 'test',
    surface: 'cloud_web',
    appVersion: '2.0.0',
    appCommit: '1234567',
    testRunId: '55555555-5555-4555-8555-555555555555',
  });
}

describe('Tracking v2 client studio attribution', () => {
  let sent: SentEvent[];

  beforeEach(() => {
    resetTrackingV2ForTests();
    Object.defineProperty(navigator, 'doNotTrack', { value: '0', configurable: true });
    sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { events?: SentEvent[] };
        sent.push(...(body.events ?? []));
        return Response.json({ ok: true });
      }),
    );
    configureTrackingV2(runtimeConfig());
  });

  afterEach(() => {
    resetTrackingV2ForTests();
    vi.unstubAllGlobals();
  });

  it('inherits the active route studio for element events on that route that omit a studio', async () => {
    syncV2ActivePageContext({ page: 'studio', scene: 'game', studio: 'game', workType: 'game' });
    expect(trackV2ElementClicked({ page: 'studio', area: 'studio_toolbar', element: 'export' })).toBe('queued');
    expect(trackV2ElementViewed({ page: 'studio', area: 'studio_toolbar', element: 'publish' })).toBe('queued');
    // An explicit studio, including `none`, always wins.
    expect(
      trackV2ElementClicked({ page: 'studio', area: 'studio_toolbar', element: 'share' }, { studio: 'none' }),
    ).toBe('queued');
    // Events that name another page keep their own (missing) studio.
    expect(trackV2ElementClicked({ page: 'explore', area: 'header', element: 'pricing_entry' })).toBe('queued');
    await flushTrackingV2();

    const byElement = new Map(sent.map(event => [event.properties.element, event]));
    expect(byElement.get('export')?.studio).toBe('game');
    expect(byElement.get('publish')?.studio).toBe('game');
    // work_type is never inferred from the route.
    expect(byElement.get('export')?.work_type).toBe('none');
    expect(byElement.get('share')?.studio).toBe('none');
    expect(byElement.get('pricing_entry')?.studio).toBe('none');
  });

  it('keeps platform routes on studio=none', async () => {
    syncV2ActivePageContext({ page: 'explore', scene: 'gallery', studio: 'none', workType: 'none' });
    expect(trackV2ElementClicked({ page: 'explore', area: 'header', element: 'pricing_entry' })).toBe('queued');
    await flushTrackingV2();
    expect(sent[0]?.studio).toBe('none');
  });
});

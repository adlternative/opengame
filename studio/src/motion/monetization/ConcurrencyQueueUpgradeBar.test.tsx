// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18n';
import {
  ConcurrencyQueueUpgradeBar,
  hasPotentialConcurrencyQueue,
  isPlanConcurrencyUpgradeable,
  resolveConcurrencyQueueBannerState,
  resolvePlanConcurrencySlotCap,
  type ConcurrencyQueueJobLike,
} from './ConcurrencyQueueUpgradeBar';
import { MonetizationGateModal } from './MonetizationGateModal';
import { closeMonetizationGate, getMonetizationGateSnapshot } from './monetizationGateBus';

vi.mock('../entitlementModalBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../entitlementModalBus')>();
  return {
    ...actual,
    openEntitlementModal: vi.fn(),
  };
});

function makeNineVideoBatch(queueReason: 'concurrency_limit' | 'server_busy' = 'concurrency_limit'): ConcurrencyQueueJobLike[] {
  const list: ConcurrencyQueueJobLike[] = [];
  for (let i = 1; i <= 4; i += 1) {
    list.push({ state: 'running', stage: 'generating', concurrencyLimit: 4 });
  }
  for (let i = 5; i <= 9; i += 1) {
    list.push({
      state: 'queued',
      stage: queueReason === 'concurrency_limit' ? 'queued_concurrency' : 'queued_busy',
      queueReason,
      concurrencyLimit: 4,
    });
  }
  return list;
}

const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 0));

describe('ConcurrencyQueueUpgradeBar (unmocked useAccountSummary)', () => {
  let host: HTMLDivElement;
  let root: Root;
  let accountResponse: Record<string, unknown>;
  let accountFetchCount: number;
  let pendingAccountPromise: Promise<Response> | null;

  beforeEach(() => {
    vi.clearAllMocks();
    closeMonetizationGate();
    accountResponse = { state: 'signed-in', plan: 'free', billingUnavailable: false };
    accountFetchCount = 0;
    pendingAccountPromise = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('settings/account')) {
          accountFetchCount += 1;
          if (pendingAccountPromise) return pendingAccountPromise;
          return Response.json(accountResponse);
        }
        return Response.json({});
      }),
    );
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    closeMonetizationGate();
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
  });

  it('enforces fail-closed plan eligibility and avoids false slot saturation when plan is unknown or BYOK', () => {
    expect(resolvePlanConcurrencySlotCap('free')).toBe(3);
    expect(resolvePlanConcurrencySlotCap('go')).toBe(10);
    expect(resolvePlanConcurrencySlotCap('plus')).toBe(20);
    expect(resolvePlanConcurrencySlotCap('pro')).toBe(30);
    expect(resolvePlanConcurrencySlotCap('max')).toBe(30);
    expect(resolvePlanConcurrencySlotCap('ultra')).toBe(100);

    for (const upgradeable of ['free', 'team_basic', 'go', 'team_go', 'plus', 'team_plus']) {
      expect(isPlanConcurrencyUpgradeable(upgradeable)).toBe(true);
    }
    for (const nonUpgradeable of [
      null,
      undefined,
      '',
      'unknown',
      'cloud',
      'team',
      'pro',
      'max',
      'ultra',
      'enterprise',
      'team_pro',
      'team_max',
      'team_ultra',
      'team_enterprise',
    ]) {
      expect(isPlanConcurrencyUpgradeable(nonUpgradeable)).toBe(false);
    }

    // Without reportedLimit or explicit concurrency_limit, an unknown plan must never default to Free (3) and falsely trigger slotSaturated.
    const threeRunningOneNormalQueued: ConcurrencyQueueJobLike[] = [
      { state: 'running' },
      { state: 'running' },
      { state: 'running' },
      { state: 'queued' },
    ];
    expect(resolveConcurrencyQueueBannerState(threeRunningOneNormalQueued, null)).toBeNull();
    expect(resolveConcurrencyQueueBannerState(threeRunningOneNormalQueued, 'unknown')).toBeNull();
    expect(resolveConcurrencyQueueBannerState(threeRunningOneNormalQueued, 'free')).toEqual({
      activeCount: 3,
      queuedCount: 1,
      limitCount: 3,
      canUpgrade: true,
    });

    // Non-OpenDesign BYOK GenerationJob (`model.provider: 'fal'`) is excluded.
    expect(
      hasPotentialConcurrencyQueue([
        { state: 'queued', queueReason: 'concurrency_limit', model: { provider: 'fal' } },
      ]),
    ).toBe(false);

    const nineVideos = makeNineVideoBatch('concurrency_limit');
    expect(resolveConcurrencyQueueBannerState(nineVideos, 'free')).toEqual({
      activeCount: 4,
      queuedCount: 5,
      limitCount: 4,
      canUpgrade: true,
    });
    expect(resolveConcurrencyQueueBannerState(nineVideos, 'pro')?.canUpgrade).toBe(false);
    expect(resolveConcurrencyQueueBannerState(nineVideos, null)?.canUpgrade).toBe(false);
    expect(resolveConcurrencyQueueBannerState(makeNineVideoBatch('server_busy'), 'free')).toBeNull();
  });

  it('does not fetch account summary when idle, single-job queued without concurrency limit, or pure server_busy', async () => {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <div>
            <ConcurrencyQueueUpgradeBar jobs={[]} />
            <ConcurrencyQueueUpgradeBar jobs={[{ state: 'queued', model: { provider: 'account' } }]} />
            <ConcurrencyQueueUpgradeBar jobs={makeNineVideoBatch('server_busy')} />
          </div>
        </I18nProvider>,
      );
      await flushMicrotasks();
    });

    expect(accountFetchCount).toBe(0);
    expect(host.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).toBeNull();
  });

  it('hydrates account summary on demand and fails closed for Pro/Max/Ultra/Enterprise, unhydrated, signed-out, billingUnavailable, and unknown plans', async () => {
    // 1. Pre-hydration (in-flight account fetch) must stay fail-closed with zero flash.
    let resolvePending!: (res: Response) => void;
    pendingAccountPromise = new Promise<Response>(resolve => {
      resolvePending = resolve;
    });

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <ConcurrencyQueueUpgradeBar jobs={makeNineVideoBatch('concurrency_limit')} />
        </I18nProvider>,
      );
      await flushMicrotasks();
    });

    expect(accountFetchCount).toBe(1);
    expect(host.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).toBeNull();

    // 2. Resolving as signed-in `pro` keeps the upgrade bar hidden (regression test for QA P0 repro).
    await act(async () => {
      resolvePending(Response.json({ state: 'signed-in', plan: 'pro', billingUnavailable: false }));
      await flushMicrotasks();
    });
    pendingAccountPromise = null;
    expect(host.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).toBeNull();

    // 3. Top plans, signed-out, billingUnavailable, and unknown/cloud plans all fail closed on fresh mount.
    for (const candidate of [
      { state: 'signed-in', plan: 'max', billingUnavailable: false },
      { state: 'signed-in', plan: 'ultra', billingUnavailable: false },
      { state: 'signed-in', plan: 'enterprise', billingUnavailable: false },
      { state: 'signed-in', plan: 'team_pro', billingUnavailable: false },
      { state: 'signed-out' },
      { state: 'signed-in', plan: 'free', billingUnavailable: true },
      { state: 'signed-in', plan: 'unknown', billingUnavailable: false },
      { state: 'signed-in', plan: 'cloud', billingUnavailable: false },
      { state: 'signed-in', billingUnavailable: false },
    ]) {
      accountResponse = candidate;
      await act(async () => {
        root.unmount();
      });
      root = createRoot(host);
      await act(async () => {
        root.render(
          <I18nProvider initialLocale="zh-CN">
            <ConcurrencyQueueUpgradeBar jobs={makeNineVideoBatch('concurrency_limit')} />
          </I18nProvider>,
        );
        await flushMicrotasks();
      });
      expect(host.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).toBeNull();
    }
  });

  it('hydrates account summary on demand for Free/Go/Plus, renders the non-blocking upgrade bar, and forwards studioId to the dialog', async () => {
    accountResponse = { state: 'signed-in', plan: 'free', billingUnavailable: false };

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <div>
            <ConcurrencyQueueUpgradeBar jobs={makeNineVideoBatch('concurrency_limit')} studioId="motion" />
            <MonetizationGateModal />
          </div>
        </I18nProvider>,
      );
      await flushMicrotasks();
    });

    expect(accountFetchCount).toBeGreaterThanOrEqual(1);
    const bar = host.querySelector('[data-testid="concurrency-queue-upgrade-bar"]');
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain('当前套餐 4 个运行中，5 个排队等待中');
    expect(bar!.textContent).toContain('升级套餐并行提速');

    const cta = host.querySelector<HTMLButtonElement>('[data-testid="concurrency-queue-upgrade-cta"]');
    expect(cta).not.toBeNull();
    await act(async () => {
      cta!.click();
      await flushMicrotasks();
    });

    expect(getMonetizationGateSnapshot()?.studioId).toBe('motion');
    const dialog = document.querySelector('[data-testid="concurrency-gate-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('4/4');
  });
});

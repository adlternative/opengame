// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiUrl } from '../../../shared/api-paths';
import type { ScenarioRun } from '../../../shared/scenario-runs';
import { findScenario } from '../../../shared/scenarios';
import { I18nProvider } from '../i18n/I18n';
import { clearIntegrationInfoCache } from '../motion/useIntegrationInfo';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { clearAdsStudioSeed } from './adsStudioSeed';
import { ScenarioWorkspace } from './ScenarioWorkspace';
import { clearScenarioListCache } from './scenarioClient';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RUN_ID = '11111111-1111-4111-8111-111111111111';

function makeRun(): ScenarioRun {
  const scenario = findScenario('black-friday')!;
  const steps: ScenarioRun['steps'] = {};
  for (const step of scenario.steps) {
    steps[step.id] = {
      stepId: step.id,
      status: step.type === 'brief' ? 'in-progress' : 'todo',
      iterations: [],
      activeIterationId: null,
      bindings: {},
      draft: {},
      links: {},
    };
  }
  const now = Date.now();
  return {
    schemaVersion: 1,
    id: RUN_ID,
    scenarioId: 'black-friday',
    title: 'Holiday tote campaign',
    locale: 'en',
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    revision: 1,
    brief: { productName: 'Holiday Weekender Tote' },
    activeStepId: 'brief',
    steps,
    pool: [],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  clearScenarioListCache();
  clearAdsStudioSeed();
  clearIntegrationInfoCache();
  setCachedCloudDisklessMode(null);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  setCachedCloudDisklessMode(null);
  clearIntegrationInfoCache();
  vi.restoreAllMocks();
});

describe('ScenarioWorkspace cloud Agent handoff guard', () => {
  it('fails closed when cloud runtime is detected synchronously or integration fetch fails', async () => {
    const run = makeRun();
    setCachedCloudDisklessMode(true);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/integration')) {
        return new Promise<Response>(() => {});
      }
      if (url === apiUrl('phase1/call')) {
        return jsonResponse({ runs: [], run });
      }
      return jsonResponse({ models: [], status: { providers: [] } });
    });

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioWorkspace
            scenarioId="black-friday"
            runId={run.id}
            stepId={null}
            mode="studio"
            active
            onRoute={vi.fn()}
            onExplore={vi.fn()}
            onOpenHub={vi.fn()}
            onOpenDesignProject={vi.fn()}
            onOpenMotionProject={vi.fn().mockResolvedValue(true)}
            onOpenModelHub={vi.fn()}
            onOpenBlackFriday={vi.fn()}
            onOpenTemplateLibrary={vi.fn()}
            onOpenStudioScene={vi.fn()}
            onOpenProviders={vi.fn()}
            onOpenMcp={vi.fn()}
          />
        </I18nProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 20));
    });

    const blockedBanner = container.querySelector('[data-agent-blocked="true"]');
    expect(blockedBanner?.textContent).toContain('coming to Cloud soon');
    const skipBtn = container.querySelector('.om-ads-demo-link') as HTMLButtonElement | null;
    expect(skipBtn?.disabled).toBe(true);

    // Also fail closed when integration endpoint fails even without cloud-diskless meta.
    vi.restoreAllMocks();
    clearIntegrationInfoCache();
    setCachedCloudDisklessMode(false);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/integration')) {
        return jsonResponse({ error: 'offline' }, 503);
      }
      if (url === apiUrl('phase1/call')) {
        return jsonResponse({ runs: [], run });
      }
      return jsonResponse({ models: [], status: { providers: [] } });
    });

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioWorkspace
            scenarioId="black-friday"
            runId={run.id}
            stepId={null}
            mode="studio"
            active
            onRoute={vi.fn()}
            onExplore={vi.fn()}
            onOpenHub={vi.fn()}
            onOpenDesignProject={vi.fn()}
            onOpenMotionProject={vi.fn().mockResolvedValue(true)}
            onOpenModelHub={vi.fn()}
            onOpenBlackFriday={vi.fn()}
            onOpenTemplateLibrary={vi.fn()}
            onOpenStudioScene={vi.fn()}
            onOpenProviders={vi.fn()}
            onOpenMcp={vi.fn()}
          />
        </I18nProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 30));
    });

    expect(container.querySelector('[data-agent-blocked="true"]')).not.toBeNull();
    const skipBtn2 = container.querySelector('.om-ads-demo-link') as HTMLButtonElement | null;
    expect(skipBtn2?.disabled).toBe(true);
  });
});

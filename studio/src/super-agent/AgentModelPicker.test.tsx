// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AgentModelPicker } from './AgentModelPicker';
import { I18nProvider } from '../i18n/I18n';
import type { LocalAgent } from '../../../shared/local-agents';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ''; setCachedCloudDisklessMode(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const agent = (id: string, label: string): LocalAgent => ({ id, label, bin: id, icon: id, website: 'https://example.invalid', installed: true, auth: 'signed-in', checkedAt: 'now', models: [] });
const choices = [
  { id: 'pi', label: 'Pi', agent: agent('pi', 'Pi'), ready: true },
  { id: 'gemini', label: 'Gemini CLI', agent: agent('gemini', 'Gemini CLI'), ready: true },
];

async function mount(props: {
  compact?: boolean;
  noRunnableAgent?: boolean;
  open?: boolean;
  offline?: boolean;
  mediaToolsExpected?: boolean;
  runtimesLoading?: boolean;
  onRefreshRuntimes?: () => void;
  selection?: { runtimeId?: string; engine: string; model: string; reasoning: string };
  onChangeSelection?: (next: unknown) => void;
  models?: LocalAgent['models'];
}, reuse = false) {
  const available = props.models ? [{ ...choices[0], agent: { ...choices[0].agent, models: props.models } }] : choices;
  if (!reuse) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); }
  await act(async () => root.render(
    <I18nProvider initialLocale="en">
      <AgentModelPicker
        open={props.open ?? true}
        onOpenChange={() => {}}
        selection={(props.selection ?? { engine: 'pi', model: 'default', reasoning: 'default' }) as never}
        activeAgent={props.selection ? undefined : available[0].agent}
        activeRuntime={undefined}
        compact={props.compact}
        noRunnableAgent={props.noRunnableAgent}
        runtimeOnline={!props.offline}
        runtimesLoading={props.runtimesLoading}
        onRefreshRuntimes={props.onRefreshRuntimes}
        engineChoices={props.offline ? available.map(choice => ({ ...choice, ready: false })) : available}
        browsingEngine="pi"
        inspectingEngine={null}
        onBrowseEngine={() => {}}
        onChangeSelection={props.onChangeSelection ?? (() => {})}
        onOpenAgentSettings={() => {}}
        mediaToolsExpected={props.mediaToolsExpected}
      />
    </I18nProvider>,
  ));
}

it('reflects Agent availability in the compact trigger and keeps the connection action visible', async () => {
  await mount({ compact: true, open: false });
  const trigger = document.querySelector<HTMLButtonElement>('.om-sa-model-trigger')!;
  expect(trigger.querySelector('.om-sa-status-dot[data-ready]')).toBeTruthy();
  expect(trigger.getAttribute('aria-label')).toContain('Pi');
  await mount({ compact: true, open: false, offline: true }, true);
  expect(trigger.querySelector('.om-sa-status-dot[data-ready]')).toBeNull();
  expect(trigger.getAttribute('aria-label')).toContain('Unavailable');
  await mount({ compact: true, open: false, noRunnableAgent: true }, true);
  expect(trigger.hasAttribute('data-compact')).toBe(false);
  expect(trigger.textContent).toBe('Connect Agent');
});

it('names the engine the switch button actually offers for Agents without media tools', async () => {
  const onChangeSelection = vi.fn();
  await mount({ onChangeSelection });
  const note = document.querySelector('[data-agent-capability="no-media-tools"]');
  expect(note?.textContent).toContain('Switch to Gemini CLI to create media.');
  expect(note?.textContent).not.toContain('Codex');
  await act(async () => (document.querySelector('[data-agent-capability-action="switch"]') as HTMLButtonElement).click());
  expect(onChangeSelection).toHaveBeenCalledWith(expect.objectContaining({ engine: 'gemini', model: 'default' }));
});

it('hides the media hint when the conversation runs without media tools', async () => {
  await mount({ mediaToolsExpected: false });
  expect(document.querySelector('[data-agent-capability="no-media-tools"]')).toBeNull();
});

it('shows cloud model availability while Pilot is unavailable without offering a local connection or leaking antigravity', async () => {
  vi.stubGlobal('__OM_SOURCE_PRODUCT__', 'opengame');
  setCachedCloudDisklessMode(true);
  const onRefreshRuntimes = vi.fn();
  await mount({
    offline: true,
    onRefreshRuntimes,
    selection: { engine: 'antigravity', model: 'default', reasoning: 'default' },
  });
  const trigger = document.querySelector('.om-sa-model-trigger');
  expect(trigger?.textContent).toContain('Cloud models');
  expect(trigger?.textContent).not.toContain('antigravity');
  expect(document.body.textContent).toContain('Cloud models are temporarily unavailable.');
  expect(document.body.textContent).not.toMatch(/Connect Agent|Connected Computers|Manage Local Agents/);

  const retryButton = document.querySelector<HTMLButtonElement>('.om-sa-model-empty-cta');
  expect(retryButton?.textContent).toContain('Retry');
  await act(async () => retryButton!.click());
  expect(onRefreshRuntimes).toHaveBeenCalledTimes(1);
});

it('shows a loading state in cloud mode instead of unavailable or antigravity while runtimes are still loading', async () => {
  vi.stubGlobal('__OM_SOURCE_PRODUCT__', 'opengame');
  setCachedCloudDisklessMode(true);
  await mount({
    offline: true,
    runtimesLoading: true,
    selection: { engine: 'antigravity', model: 'default', reasoning: 'default' },
  });
  const trigger = document.querySelector('.om-sa-model-trigger');
  expect(trigger?.textContent).toContain('Loading cloud models…');
  expect(trigger?.textContent).not.toContain('antigravity');
  expect(document.body.textContent).not.toContain('Cloud models are temporarily unavailable.');
  expect(document.querySelector('.om-sa-model-loading')).toBeTruthy();
});

it('uses model artwork in the composer and the cloud list regardless of the routing provider', async () => {
  vi.stubGlobal('__OM_SOURCE_PRODUCT__', 'opengame');
  setCachedCloudDisklessMode(true);
  const families = [
    ['anthropic/claude-sonnet-5', 'claude'],
    ['zhipu/glm-5.4', 'glm'],
    ['openai/hy4', 'hunyuan'],
    ['openai/mimo-v2.6-pro', 'mimo'],
    ['openai/muse-spark-1.2', 'muse'],
    ['openai/step-5', 'stepfun'],
    ['openai/gpt-5.3-codex', 'codex'],
    ['deepseek/deepseek-v4.1-flash-1214', 'deepseek'],
  ];
  await mount({
    compact: true,
    mediaToolsExpected: false,
    selection: { engine: 'pi', model: families[0][0], reasoning: 'default' },
    models: families.map(([id]) => ({ id, label: id, source: 'alias' })),
  });
  expect(document.querySelector('.om-sa-model-trigger .om-provider-avatar')?.getAttribute('data-provider')).toBe('claude');
  const rows = [...document.querySelectorAll('.om-sa-model-list [role=option]')];
  for (const [id, brand] of families) {
    const row = rows.find(option => option.textContent === id);
    expect(row?.querySelector('.om-provider-avatar')?.getAttribute('data-provider')).toBe(brand);
  }
});

it('pins bookmarked cloud models once, searches the full list, and removes empty group labels', async () => {
  vi.stubGlobal('__OM_SOURCE_PRODUCT__', 'opengame');
  setCachedCloudDisklessMode(true);
  localStorage.setItem('om.superAgent.favoriteModels.v1', JSON.stringify([{ engine: 'pi', model: 'beta' }]));
  try {
    await mount({ mediaToolsExpected: false, models: [
      { id: 'alpha', label: 'Alpha', source: 'alias' },
      { id: 'beta', label: 'Beta', source: 'alias' },
    ] });
    const models = () => [...document.querySelectorAll('.om-sa-model-list [role=option]')].map(row => row.textContent);
    const labels = () => [...document.querySelectorAll('.om-sa-model-section-label')].map(label => label.textContent);
    expect(document.querySelector('.om-sa-model-rail')).toBeNull();
    expect(models()).toEqual(['Beta', 'Alpha']);
    expect(labels()).toEqual(['Favorites', 'All']);

    const search = document.querySelector<HTMLInputElement>('.om-sa-model-search input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'alpha');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(models()).toEqual(['Alpha']);
    expect(labels()).toEqual([]);
    await act(async () => document.querySelector<HTMLButtonElement>('.om-sa-model-search-clear')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Remove from favorites"]')!.click());
    expect(models()).toEqual(['Alpha', 'Beta']);
    expect(labels()).toEqual([]);
    expect(localStorage.getItem('om.superAgent.favoriteModels.v1')).toBe('[]');
  } finally {
    localStorage.removeItem('om.superAgent.favoriteModels.v1');
  }
});

it('renders the model picker popover with the opaque floating-surface override class (OPEND-6659)', async () => {
  await mount({ mediaToolsExpected: false, models: [{ id: 'alpha', label: 'Alpha', source: 'alias' }] });
  const popup = document.querySelector<HTMLElement>('.om-sa-model-popover');
  expect(popup).toBeTruthy();
  expect(popup?.classList.contains('hf-od-floating-surface')).toBe(true);
  const superAgentCss = readFileSync(path.resolve(__dirname, 'superAgent.css'), 'utf8');
  expect(superAgentCss).toMatch(
    /:root\[data-motion-ui\]\s+\.hf-od-floating-surface\.om-sa-model-popover[\s\S]*?background:\s*var\(--motion-floating-surface\)[\s\S]*?backdrop-filter:\s*none/,
  );
});

it('shows the Year-End upgrade bar during the campaign and hides it for Ultra subscribers', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-12-15T12:00:00+08:00'));
  try {
    setCachedCloudDisklessMode(true);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'signed-in', plan: 'free' })));
    await mount({});
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const bar = document.querySelector<HTMLAnchorElement>('.om-sa-model-yearend-bar');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('target')).toBe('_blank');
    expect(bar?.getAttribute('rel')).toBe('noopener noreferrer');

    act(() => root.unmount());
    document.body.innerHTML = '';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'signed-in', plan: 'ultra' })));
    await mount({});
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(document.querySelector('.om-sa-model-yearend-bar')).toBeNull();
  } finally {
    setCachedCloudDisklessMode(false);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

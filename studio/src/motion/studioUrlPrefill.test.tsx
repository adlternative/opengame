// @vitest-environment happy-dom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AssetDraft } from './AssetComposer';
import { CreativeWorkspace } from './CreativeWorkspace';
import { mediaEditorDestination, studioDraftKey } from './creativeStudios';
import { clearPersistedStudioDraft } from './authRecoveryStore';
import { readStudioUrlPrefill, applyStudioUrlPrefill } from './studioUrlPrefill';
import type { StudioCreation } from './CreativeWorkspace';

vi.mock('../i18n/I18n', () => ({ useI18n: () => ({ t: (text: string) => text, locale: 'en' }) }));
vi.mock('./useMediaCatalog', () => ({ useMediaCatalog: () => ({ catalog: undefined, failed: false, retry: vi.fn() }) }));
vi.mock('../utils/cloudFeatures', () => ({ useCloudFeatureEnabled: () => false }));

let lastStudioProp: StudioCreation | undefined;
vi.mock('./AssetsPage', () => ({
  AssetsPage: ({ studio }: { studio?: StudioCreation }) => {
    lastStudioProp = studio;
    return <div data-testid="assets-page" data-prompt={studio?.initialDraft?.prompt ?? ''} />;
  },
}));

let host: HTMLDivElement;
let root: Root;
let originalUrl: string;
let originalState: unknown;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  lastStudioProp = undefined;
  originalUrl = window.location.href;
  originalState = window.history.state;
  clearPersistedStudioDraft('cinema/text-to-video');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState(originalState, '', originalUrl);
  clearPersistedStudioDraft('cinema/text-to-video');
  vi.restoreAllMocks();
});

it('parses prompt, ratio/aspect, and duration according to modality while skipping remix links', () => {
  expect(readStudioUrlPrefill(new URLSearchParams('ratio=9:16&duration=10s&prompt=Neon%20dragon'), 'video')).toEqual({
    prompt: 'Neon dragon',
    shotPreferences: { aspect: '9:16', duration: 10 },
  });
  expect(readStudioUrlPrefill(new URLSearchParams('aspect=3:4&duration=10s&prompt=Glass%20vase'), 'image')).toEqual({
    prompt: 'Glass vase',
    shotPreferences: { aspect: '3:4' },
  });
  expect(readStudioUrlPrefill(new URLSearchParams('prompt=Narration&ratio=16:9&duration=5s'), 'audio')).toEqual({
    prompt: 'Narration',
  });
  expect(readStudioUrlPrefill(new URLSearchParams('remix=sd26-hfl-532&prompt=Ignored'), 'video')).toBeNull();
  expect(readStudioUrlPrefill(new URLSearchParams('prompt=%20%20&ratio=invalid&duration=0s'), 'video')).toBeNull();
});

it('merges URL prefills cleanly over stale drafts and preserves prompt on ratio-only overrides', () => {
  const stale: AssetDraft = {
    modality: 'video',
    prompt: 'Old prompt',
    parameters: { ratio: '16:9', duration: 5 },
    references: [{ reference: { assetId: 'A', versionId: 'A-v1' }, name: 'A' }],
    source: { hubId: 'seedance-2-6', templateId: 'sd26-hfl-532' },
  };
  expect(applyStudioUrlPrefill('video', stale, { prompt: 'New prompt', shotPreferences: { aspect: '9:16', duration: 10 } }, 'opendesign:doubao-seedance-2-6-261215')).toEqual({
    modality: 'video',
    prompt: 'New prompt',
    preferredModel: undefined,
    model: 'opendesign:doubao-seedance-2-6-261215',
    shotPreferences: { aspect: '9:16', duration: 10 },
    parameters: undefined,
    references: [],
    source: undefined,
  });
  expect(applyStudioUrlPrefill('video', stale, { shotPreferences: { aspect: '4:3', duration: 8 } })).toEqual({
    modality: 'video',
    prompt: 'Old prompt',
    preferredModel: undefined,
    model: undefined,
    shotPreferences: { aspect: '4:3', duration: 8 },
    parameters: undefined,
    references: stale.references,
    source: stale.source,
  });
});

it('prefills CreativeWorkspace initialDraft once from URL params and cleans the URL without losing route or history state', async () => {
  const basePath = '/cinema/text-to-video?tab=community&hub=seedance-2-6&model=opendesign%3Adoubao-seedance-2-6-261215';
  window.history.replaceState({ idx: 4 }, '', `${basePath}&ratio=9%3A16&duration=10s&prompt=A%20neon%20dragon#keep`);
  const destination = mediaEditorDestination('text-to-video', 'opendesign:doubao-seedance-2-6-261215');
  const key = studioDraftKey(destination, null);
  const drafts = createRef<Map<string, AssetDraft>>();
  drafts.current = new Map<string, AssetDraft>([
    [key, {
      modality: 'video',
      prompt: 'Stale draft',
      parameters: { ratio: '16:9', duration: 5 },
      references: [],
      source: { hubId: 'seedance-2-6', templateId: 'sd26-hfl-532' },
    }],
  ]);

  await act(async () => root.render(
    <CreativeWorkspace
      active
      visit={1}
      destination={destination}
      studioTab="community"
      communityHub="seedance-2-6"
      skill={null}
      hasProject={false}
      drafts={drafts}
      onNavigate={vi.fn()}
      onOpenStudio={vi.fn()}
      onCollection={vi.fn()}
      onExplore={vi.fn()}
    />,
  ));

  expect(lastStudioProp?.initialDraft).toMatchObject({
    modality: 'video',
    prompt: 'A neon dragon',
    model: 'opendesign:doubao-seedance-2-6-261215',
    shotPreferences: { aspect: '9:16', duration: 10 },
    parameters: undefined,
    references: [],
    source: undefined,
  });
  expect(window.location.pathname + window.location.search + window.location.hash).toBe(`${basePath}#keep`);
  expect(window.history.state).toEqual({ idx: 4 });
  expect(drafts.current.get(key)?.prompt).toBe('A neon dragon');
});

it('does not consume URL prefill params when inactive or when remix is present', async () => {
  const remixUrl = '/cinema/text-to-video?tab=community&hub=seedance-2-6&remix=sd26-hfl-532&prompt=Ignored';
  window.history.replaceState({ idx: 1 }, '', remixUrl);
  const drafts = createRef<Map<string, AssetDraft>>();
  drafts.current = new Map();
  const destination = mediaEditorDestination('text-to-video');

  await act(async () => root.render(
    <CreativeWorkspace
      active
      visit={1}
      destination={destination}
      studioTab="community"
      communityHub="seedance-2-6"
      skill={null}
      hasProject={false}
      drafts={drafts}
      onNavigate={vi.fn()}
      onOpenStudio={vi.fn()}
      onCollection={vi.fn()}
      onExplore={vi.fn()}
    />,
  ));
  expect(lastStudioProp?.initialDraft).toBeUndefined();
  expect(window.location.pathname + window.location.search).toBe(remixUrl);
});

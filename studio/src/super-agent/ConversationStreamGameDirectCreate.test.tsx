// @vitest-environment happy-dom
// Leaderboard actions: Remix stages the reference template with an editable prompt and focuses the
// composer without auto-sending, while Create-original auto-sends once and clears stale attachments.
import { act } from 'react';
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import { ComposerHandoff, createComposerHandoff } from './ComposerHandoff';
import { ComposerPromptEditor } from './ComposerPromptEditor';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { NearScreenIntersectionObserver } from '../hooks/intersectionObserverTestUtils';
import { I18nProvider } from '../i18n/I18n';
import { bundledCommunityItems } from '../motion/game/gameCommunityFeedData';
import { setCloudFeatureOverridesForTest } from '../utils/cloudFeatures';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../utils/cloudRuntime';
import { ConversationStream } from './ConversationStream';

const uploadFile = vi.hoisted(() => vi.fn());
vi.mock('./superAgentClient', async importOriginal => ({
  ...(await importOriginal<typeof import('./superAgentClient')>()),
  uploadSuperAgentFile: uploadFile,
}));

vi.mock('../motion/tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

beforeEach(() => {
  uploadFile.mockReset();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('IntersectionObserver', NearScreenIntersectionObserver);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/cloud-api/games')) {
      return new Response(JSON.stringify({ games: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  if (root) act(() => { root!.unmount(); });
  root = null;
  container?.remove();
  container = null;
  setCachedCloudDisklessMode(null);
  setCloudFeatureOverridesForTest(null);
  vi.unstubAllGlobals();
});

type SendMeta = { hiddenInstructions?: string; contextTags?: { label: string }[]; overrideAttachments?: SuperAgentResourceAttachment[] };
type SendPayload = { text: string; meta?: SendMeta };

type Harness = {
  sends: SendPayload[];
  attachmentChanges: SuperAgentResourceAttachment[][];
  releaseSend: () => void;
};

function renderStream(
  attachments: SuperAgentResourceAttachment[] = [],
  sidebarOpen = false,
  mode: 'game' | 'motion' | null = 'game',
  handoff: ReturnType<typeof createComposerHandoff> | null = null,
): Harness {
  const sends: SendPayload[] = [];
  const attachmentChanges: SuperAgentResourceAttachment[][] = [];
  let resolveSend: ((value: boolean) => void) | null = null;
  const harness: Harness = {
    sends,
    attachmentChanges,
    releaseSend: () => resolveSend?.(true),
  };
  act(() => {
    const stream = (
      <I18nProvider initialLocale="en">
        <ConversationStream
          active
          chat={null}
          requestedMode={mode}
          isGameStudioRoute={mode === 'game'}
          loading={false}
          loadFailed={false}
          sending={false}
          sidebarOpen={sidebarOpen}
          viewerOpen={false}
          counts={null}
          attachments={attachments}
          agents={[{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [{ id: 'gpt-5', label: 'GPT-5', reasoning: ['medium'] }] }]}
          selection={{ engine: 'codex', model: 'gpt-5', reasoning: 'medium' }}
          permissionMode="auto"
          onRetryLoad={vi.fn()}
          onOpenSidebar={vi.fn()}
          onToggleViewer={vi.fn()}
          onRenameChat={vi.fn()}
          onChangeSelection={vi.fn()}
          onChangePermissionMode={vi.fn()}
          onSend={(text, meta) => new Promise<boolean>(resolve => {
            // The pending promise keeps the first submit in flight so a second pick can be checked mid-flight.
            sends.push({ text, meta });
            resolveSend = resolve;
          })}
          onStop={vi.fn()}
          onApprove={vi.fn()}
          onAttachmentsChange={next => attachmentChanges.push(next)}
          onOpenArtifactId={vi.fn()}
          onOpenFilePath={vi.fn()}
          onOpenWebUrl={vi.fn()}
          onCopyText={vi.fn()}
          onOpenAgentSettings={vi.fn()}
          onOpenMcp={vi.fn()}
          onError={vi.fn()}
        />
      </I18nProvider>
    );
    root!.render(handoff ? <ComposerHandoff.Provider value={handoff}>{stream}</ComposerHandoff.Provider> : stream);
  });
  return harness;
}

async function coldDraft(prompt: string) {
  const handoff = createComposerHandoff();
  act(() => {
    root!.render(
      <ComposerHandoff.Provider value={handoff}>
        <ComposerPromptEditor ariaLabel="Message" placeholder="Game"
          onChange={vi.fn()} onTriggerChange={vi.fn()} />
      </ComposerHandoff.Provider>,
    );
  });
  await act(async () => {
    handoff.editor![0].update(() => {
      const text = $createTextNode(prompt);
      $getRoot().clear().append($createParagraphNode().append(text));
      text.selectEnd();
    });
  });
  return handoff;
}

it.each([['@', 'at'], ['/', 'slash']])('opens the %s menu on the first cold trigger', async (trigger, source) => {
  const handoff = await coldDraft(trigger);
  const harness = renderStream([], false, 'game', handoff);
  await flush();
  expect(document.querySelector(`.om-sa-mention-menu[data-source="${source}"]`)).toBeTruthy();
  expect(harness.sends).toHaveLength(0);
});

it('sends a signed-in cold draft once through the normal Game submit path', async () => {
  const prompt = 'Build a puzzle game';
  const handoff = await coldDraft(prompt);
  handoff.submit = prompt;
  const harness = renderStream([], false, 'game', handoff);
  await flush();
  expect(harness.sends.map(send => send.text)).toEqual([prompt]);
  await act(async () => { harness.releaseSend(); });
  await flush();
  expect(harness.sends).toHaveLength(1);
});

it.each(['success', 'failed', 'edited'])('waits for retained paste uploads when retrying Send after a cold load failure (%s)', async outcome => {
  const prompt = 'Build a puzzle game';
  const handoff = await coldDraft(prompt);
  // A failed workspace import retains the pasted files. Retrying Send adds the prompt.
  const file = new File(['sprite'], 'sprite.png', { type: 'image/png' });
  handoff.files.push(file);
  handoff.submit = prompt;
  const attachment = { kind: 'file', id: 'sprite', title: file.name, filePath: file.name, mimeType: file.type, sizeBytes: file.size };
  let finish!: () => void;
  uploadFile.mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => outcome === 'failed' ? reject(new Error('Upload failed')) : resolve(attachment);
  }));
  const harness = renderStream([], false, 'game', handoff);
  await flush();
  expect(uploadFile).toHaveBeenCalledTimes(1);
  expect(harness.sends).toHaveLength(0);
  if (outcome === 'edited') {
    await act(async () => {
      handoff.editor![0].update(() => { $getRoot().clear().append($createParagraphNode().append($createTextNode('New draft'))); });
    });
  }
  await act(async () => { finish(); });
  await flush();
  if (outcome === 'success') {
    expect(harness.sends).toHaveLength(1);
    expect(harness.sends[0]?.text).toContain(prompt);
    expect(harness.sends[0]?.meta?.overrideAttachments).toEqual([attachment]);
    await act(async () => { harness.releaseSend(); });
    expect(harness.sends).toHaveLength(1);
  } else {
    expect(harness.sends).toHaveLength(0);
  }
});

async function openShowcaseTab(id: 'leaderboards' | 'assets' | 'news') {
  const tab = container!.querySelector<HTMLButtonElement>(`[role="tab"][data-tab-id="${id}"]`);
  expect(tab).toBeTruthy();
  await act(async () => { tab!.click(); });
  await flush();
}

const boardAction = (board: 'market_trends' | 'opportunities') =>
  container!.querySelector<HTMLButtonElement>(`[data-board="${board}"] .om-game-board-action`);

it('prefills the current composer from hosted News and Free assets, leaving both drafts editable', async () => {
  setCachedCloudDisklessMode(true);
  setCloudFeatureOverridesForTest({ gameStudio: true });
  setCloudAuthHint('guest');
  const post = { ...bundledCommunityItems[0], id: 'hosted-news', sourceUrl: 'https://example.com/hosted-news' };
  const kitId = 'opengame-kits:vehicles/city_bus';
  const catalog = vi.fn(() => Response.json({ models: [{ id: kitId, title: 'City bus', thumbnailUrl: '/motion-api/model-catalog/kit-preview/vehicles/city_bus.png' }] }));
  vi.mocked(fetch).mockImplementation(async input => {
    const path = new URL(String(input), location.origin).pathname;
    if (path === '/motion-api/model-catalog/search') return catalog();
    if (path.endsWith('/games/community-feed')) return Response.json({ source: 'remote', items: [post], authenticated: false });
    return Response.json({ games: [], counts: {}, total: 0, nextOffset: null });
  });
  const harness = renderStream();
  await openShowcaseTab('news');
  const editor = container!.querySelector<HTMLElement>('.om-sa-composer [contenteditable="true"]')!;
  let create: HTMLButtonElement | undefined;
  await vi.waitFor(() => {
    create = [...container!.querySelectorAll<HTMLButtonElement>(`[data-community-item="${post.id}"] button`)].find(button => button.textContent?.includes('Make one like this'));
    expect(create).toBeDefined();
  });
  await act(async () => create!.click());
  expect(editor.textContent).toContain(post.sourceUrl);
  expect(harness.sends).toEqual([]);

  await openShowcaseTab('assets');
  expect(catalog).toHaveBeenCalledOnce();
  await act(async () => container!.querySelector<HTMLButtonElement>('.om-game-asset')!.click());
  expect(editor.textContent).toContain(kitId);
  expect(document.activeElement).toBe(editor);
  expect(harness.sends).toEqual([]);
});

it('uses the composer model picker on the Game Studio landing and keeps a way to reopen the sidebar', async () => {
  renderStream([], true);
  await flush();
  expect(container!.querySelector('.om-sa-stream-head')).toBeNull();
  const picker = container!.querySelector<HTMLButtonElement>('.om-sa-composer-send .om-sa-model-trigger[data-compact]')!;
  expect(picker.querySelector('.om-sa-status-dot')).toBeTruthy();
  expect(picker.getAttribute('aria-label')).toContain('GPT-5');
  const actions = container!.querySelectorAll('.om-sa-composer-send button');
  expect(actions[0]).toBe(picker);
  expect(actions[1].classList.contains('om-sa-settings-trigger')).toBe(true);
  expect(container!.querySelector('.om-sa-composer-tools .om-sa-model-trigger')).toBeNull();
  expect(container!.querySelector('.om-sa-composer-top-bar')).toBeTruthy();

  renderStream();
  await flush();
  expect(container!.querySelector('.om-sa-stream-head [aria-label="Open sidebar"]')).toBeTruthy();
});

it('stages a leaderboard Remix pick as a reference template with an editable prompt and focuses the composer without auto-sending', async () => {
  const harness = renderStream();
  await flush();
  await openShowcaseTab('leaderboards');

  const remix = boardAction('market_trends');
  expect(remix?.getAttribute('data-action')).toBe('remix');
  await act(async () => {
    remix!.click();
  });
  await flush();

  // Clicking Remix must not auto-send; user confirms or edits before sending.
  expect(harness.sends).toHaveLength(0);
  const remixChip = container!.querySelector('.om-sa-composer-chips .om-sa-game-remix-chip');
  expect(remixChip).toBeTruthy();
  const editor = container!.querySelector<HTMLElement>('.om-sa-composer [contenteditable="true"]');
  expect(editor?.textContent?.trim()).toMatch(/^Make a game based on .+\.$/);
  expect(document.activeElement === editor || Boolean(editor?.contains(document.activeElement))).toBe(true);

  const sendBtn = container!.querySelector<HTMLButtonElement>('.om-sa-send-btn');
  expect(sendBtn?.disabled).toBe(false);
  await act(async () => {
    sendBtn!.click();
  });
  await flush();

  expect(harness.sends).toHaveLength(1);
  expect(harness.sends[0].text).toMatch(/^Make a game based on .+\.$/);
  const remixLabels = harness.sends[0].meta?.contextTags?.map(tag => tag.label) ?? [];
  const remixLabel = remixLabels.find(label => label.startsWith('Remix · '));
  expect(remixLabel).toBeTruthy();
  expect(harness.sends[0].meta?.hiddenInstructions).toContain(`Template: ${remixLabel!.slice('Remix · '.length)}`);

  await act(async () => { harness.releaseSend(); });
  await flush();
});

it.each(['leaderboard', 'featured card'])('replaces an untouched Motion example on a game %s and sends only the game request', async entry => {
  renderStream([], false, 'motion');
  await flush();
  const intro = [...container!.querySelectorAll<HTMLButtonElement>('.om-sa-prompt-starter-card')]
    .find(button => button.textContent?.includes('3D intro'));
  await act(async () => { intro!.click(); });
  await flush();
  const body = () => container!.querySelector('.om-sa-composer-editor')?.textContent;
  const example = body();
  expect(example).toContain('3D orbital brand intro');

  const harness = renderStream();
  await flush();
  expect(body()).toBe(example);
  if (entry === 'leaderboard') {
    await openShowcaseTab('leaderboards');
    await act(async () => { boardAction('market_trends')!.click(); });
  } else {
    const card = [...container!.querySelectorAll<HTMLButtonElement>('.om-sa-prompt-starter-card')]
      .find(button => button.textContent?.includes('Apex Drift 3D'))!;
    await act(async () => card.click());
  }
  await flush();
  const remixPrompt = body();
  expect(remixPrompt).toMatch(entry === 'leaderboard' ? /^Make a game based on .+\.$/ : /midnight neon highway/);
  if (entry === 'featured card') {
    expect(container!.querySelector('.om-sa-game-remix-chip')?.textContent).toContain('Apex Drift 3D');
  }
  expect(container!.querySelectorAll('.om-sa-game-remix-chip')).toHaveLength(1);
  expect(harness.sends).toHaveLength(0);
  await act(async () => { container!.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click(); });
  await flush();
  expect(harness.sends[0].text).toBe(remixPrompt);
  expect(harness.sends[0].meta?.hiddenInstructions).not.toContain(example);
  await act(async () => { harness.releaseSend(); });
});

it('replaces an untouched home prompt on Remix while retaining a manually attached file', async () => {
  const file: SuperAgentResourceAttachment = { kind: 'file', id: 'manual', title: 'hero.png' };
  const home = renderStream([file], false, null);
  await flush();
  const launch = [...container!.querySelectorAll<HTMLButtonElement>('.om-sa-prompt-starter-card')]
    .find(button => button.textContent?.includes('Product launch film'));
  await act(async () => { launch!.click(); });
  await flush();
  expect(home.attachmentChanges).toEqual([]);
  expect(container!.querySelector('.om-sa-composer-editor')?.textContent).toContain('Aesthetics');
  expect(container!.querySelector('.om-sa-composer-chips')?.textContent).toBe('hero.png');
  const game = renderStream([file]);
  await flush();
  await openShowcaseTab('leaderboards');
  await act(async () => { boardAction('market_trends')!.click(); });
  await flush();
  expect(game.attachmentChanges).toEqual([]);
  expect(container!.querySelector('.om-sa-composer-chips')?.textContent).toContain('hero.png');
  expect(container!.querySelector('.om-sa-composer-editor')?.textContent).not.toContain('Aesthetics');
  expect(container!.querySelector('.om-sa-composer-editor')?.textContent).toMatch(/^Make a game based on .+\.$/);
});

it('auto-sends a leaderboard Create-original pick exactly once while clearing prior game attachments and the template', async () => {
  const staleGame: SuperAgentResourceAttachment = { kind: 'game-project', id: 'g-prior', title: 'Prior Game' };
  const harness = renderStream([staleGame]);
  await flush();
  await openShowcaseTab('leaderboards');

  // Every board is on one level, so the blue-ocean column is already on the page.
  expect(container!.querySelector('[data-board-chip="opportunities"]')).toBeTruthy();

  const createOriginal = boardAction('opportunities');
  expect(createOriginal?.getAttribute('title')).toMatch(/^Create a game: /);
  await act(async () => { createOriginal!.click(); });
  await flush();

  expect(harness.sends).toHaveLength(1);
  expect(harness.sends[0].text.length).toBeGreaterThan(0);
  expect(harness.sends[0].meta?.contextTags?.map(tag => tag.label).some(label => label.startsWith('Remix · ')) ?? false).toBe(false);
  expect(harness.sends[0].meta?.hiddenInstructions ?? '').not.toContain('Template: ');
  // The stale game attachment is cleared before the turn is composed.
  expect(harness.attachmentChanges.length).toBeGreaterThan(0);
  expect(harness.attachmentChanges[0].some(attachment => attachment.kind === 'game-project')).toBe(false);
  expect(harness.attachmentChanges.every(next => next.every(attachment => attachment.kind !== 'game-project'))).toBe(true);

  await act(async () => { harness.releaseSend(); });
  await flush();
});

it('places random inspiration after the Game Studio examples and fills the draft without sending', async () => {
  const harness = renderStream();
  await flush();
  const row = container!.querySelector('.om-sa-prompt-starters')!;
  const inspiration = row.querySelector<HTMLButtonElement>('.om-sa-inspire-btn')!;
  expect(row.lastElementChild).toBe(inspiration);
  expect(inspiration.previousElementSibling?.classList.contains('om-sa-prompt-starter-card')).toBe(true);
  expect(container!.querySelectorAll('.om-sa-inspire-btn')).toHaveLength(1);
  expect(container!.querySelector('.om-sa-composer-tools .om-sa-inspire-btn')).toBeNull();
  const editor = container!.querySelector('.om-sa-composer-editor')!;
  await act(async () => inspiration.click());
  const first = editor.textContent;
  expect(first?.trim()).toBeTruthy();
  await act(async () => inspiration.click());
  expect(editor.textContent?.trim()).toBeTruthy();
  expect(editor.textContent).not.toBe(first);
  expect(harness.sends).toHaveLength(0);
});

it('places random inspiration after Motion cards and replaces the selected suggestion without sending', async () => {
  const harness = renderStream([], false, 'motion');
  await flush();
  expect(container!.querySelector('.om-sa-composer-send .om-sa-model-trigger[data-compact]')).toBeTruthy();
  expect(container!.querySelector('.om-sa-composer-tools .om-sa-model-trigger')).toBeNull();
  const row = container!.querySelector('.om-sa-prompt-starters')!;
  const cards = row.querySelectorAll<HTMLButtonElement>('.om-sa-prompt-starter-card');
  expect(cards).toHaveLength(4);
  expect(row.lastElementChild?.textContent).toBe('Random inspiration');
  expect(container!.querySelectorAll('.om-sa-inspire-btn')).toHaveLength(1);
  await act(async () => cards[1]!.click());
  const editor = container!.querySelector('.om-sa-composer-editor')!;
  const prompt = editor.textContent;
  expect(prompt).toContain('3D orbital brand intro');
  await act(async () => row.querySelector<HTMLButtonElement>('.om-sa-inspire-btn')!.click());
  expect(editor.textContent).not.toContain(prompt);
  expect(editor.textContent?.trim()).toBeTruthy();
  expect(row.querySelector('[data-active="true"]')).toBeNull();
  expect(harness.sends).toHaveLength(0);
});

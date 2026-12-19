import test from 'node:test';
import assert from 'node:assert/strict';
import type { AttachmentRef, ModelSelection, StreamUpdate } from '@powerformer-internal/pilot-sdk';
import {
  buildPilotInput,
  conversationEntryMode,
  formatTurnContext,
  pilotPublishInstructions,
  resolveCloudTurnClarification,
  resolveDesignProjectCategory,
  type PilotGame,
} from '../gateway/cloud/pilot/input.ts';
import { playableFilesDigest, shelfFilesDigest } from '../gateway/cloud/pilot/delivery.ts';
import { TURN_CONTEXT_MAX_BYTES } from '../shared/agent-turn-context.ts';
import {
  PILOT_MESSAGES,
  pilotFailureMessage,
  pilotInputRequestId,
  pilotTurnTokenAccess,
  runPilotTurn,
  type PilotInputClient,
  type PilotInputState,
  type PilotSession,
  type PilotSessions,
  type PilotTurn,
  type PilotTurnDeps,
} from '../gateway/cloud/pilot/run.ts';
import { ATTACHMENT_MESSAGES } from '../gateway/cloud/shelf/attachments.ts';
import { PilotSessionError } from '../gateway/cloud/pilot/sessions.ts';
import { issuePilotTurnTokens } from '../src/auth/pilot-turn-grants.ts';
import { verifyPilotTurnRefreshToken, verifyPilotTurnToken, type PilotTurnClaims } from '../src/auth/pilot-turn-token.ts';
import { InMemoryAuthStore } from '../src/auth/store.ts';
import {
  inferSuperAgentIntent,
  resolveSuperAgentTurnTrack,
  resolveTurnChatIntent,
  resolveTurnContextClarification,
  type PilotMediaPolicy,
  type SuperAgentChat,
} from '../shared/super-agent.ts';

class FakeSdkError extends Error {
  readonly code: string;
  readonly uncertain: boolean;
  constructor(code: string, uncertain = false) {
    super(code);
    this.code = code;
    this.uncertain = uncertain;
  }
}

const game: PilotGame = {
  title: 'Star Runner',
  description: 'An endless runner through an asteroid field.',
  controls: 'Arrow keys to steer',
  remixOf: null,
  genre: 'action',
  style: null,
  setting: null,
  orientation: 'portrait',
  status: 'draft',
  updatedAt: '2026-12-01T00:00:00.000Z',
} as PilotGame;

function chat(overrides: Partial<SuperAgentChat> = {}): SuperAgentChat {
  return {
    id: 'chat-1',
    title: 'Game',
    engine: 'pilot',
    permissionMode: 'default',
    createdAt: 0,
    updatedAt: 0,
    state: 'running',
    messages: [],
    artifacts: [],
    approvals: [],
    ...overrides,
  } as SuperAgentChat;
}

/** A send Pilot refuses with this code. */
type Refusal = 'request_conflict' | 'input_too_large' | 'quota_exceeded' | 'workspace_forbidden' | 'authorization_unavailable' | 'unknown_model'
  | 'model_not_entitled' | 'unsupported_attachment';
type Step = 'ok' | 'uncertain' | 'hang' | 'not_found' | Refusal;
const REFUSALS = new Set<Step>([
  'request_conflict', 'input_too_large', 'quota_exceeded', 'workspace_forbidden', 'authorization_unavailable', 'unknown_model',
  'model_not_entitled', 'unsupported_attachment',
]);

/** A Pilot stand-in that records which inputs it holds and can fail sends on request. */
class FakePilot implements PilotInputClient {
  readonly held = new Map<string, Map<string, string>>(); // sessionId -> requestId -> text
  readonly sends: {
    sessionId: string; requestId: string; text: string; persisted: unknown; model?: ModelSelection;
    attachments?: readonly AttachmentRef[];
    mcpToken?: string; mcpRefreshToken?: string; mcpTokenExpiresIn?: number; mediaPolicy?: PilotMediaPolicy;
  }[] = [];
  readonly sessions = new Set<string>(['s-1']);
  steps: Step[] = [];
  readonly cancellations: string[] = [];
  lookups = 0;
  lookupError?: FakeSdkError;
  final: Extract<PilotInputState, { state: 'completed' | 'failed' | 'cancelled' }> | 'hang' = {
    requestId: '', state: 'completed', finalCursor: 'c-1', reason: null,
  };
  /** Snapshot of the persisted conversation record, taken by each send. */
  persisted: () => unknown = () => undefined;

  createSession(): never { throw new Error('Session creation belongs to the session fixture'); }
  getSession(): never { throw new Error('Session verification belongs to the session fixture'); }
  events(): never { throw new Error('No event sink is configured'); }
  async readHistory() { return { items: [], next: null }; }

  cancel(sessionId: string, requestId = 'cancel') {
    return { requestId, execute: async () => {
      this.cancellations.push(sessionId);
      return { commandId: `cmd-${requestId}` };
    } };
  }

  sendInput(
    sessionId: string,
    text: string,
    requestId = 'generated',
    options?: {
      model?: ModelSelection;
      attachments?: readonly AttachmentRef[];
      mcpToken?: string;
      mcpRefreshToken?: string;
      mcpTokenExpiresIn?: number;
      mediaPolicy?: PilotMediaPolicy;
    },
  ) {
    return {
      requestId,
      execute: async (signal?: AbortSignal) => {
        this.sends.push({
          sessionId,
          requestId,
          text,
          persisted: this.persisted(),
          ...(options?.model ? { model: options.model } : {}),
          mediaPolicy: options?.mediaPolicy,
          ...(options?.attachments ? { attachments: options.attachments } : {}),
          ...(options?.mcpToken ? { mcpToken: options.mcpToken } : {}),
          ...(options?.mcpRefreshToken ? { mcpRefreshToken: options.mcpRefreshToken } : {}),
          ...(options?.mcpTokenExpiresIn ? { mcpTokenExpiresIn: options.mcpTokenExpiresIn } : {}),
          ...(options?.mediaPolicy !== undefined ? { mediaPolicy: options.mediaPolicy } : {}),
        });
        const step = this.steps.shift() ?? 'ok';
        if (step === 'hang') {
          await new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new FakeSdkError('aborted')), { once: true }));
        }
        if (step === 'not_found' || !this.sessions.has(sessionId)) throw new FakeSdkError('not_found');
        if (REFUSALS.has(step)) throw new FakeSdkError(step);
        const inputs = this.held.get(sessionId) ?? new Map<string, string>();
        this.held.set(sessionId, inputs);
        if (!inputs.has(requestId)) inputs.set(requestId, text);
        if (step === 'uncertain') throw new FakeSdkError('result_uncertain', true);
        return { commandId: `cmd-${requestId}` };
      },
    };
  }

  async getInput(sessionId: string, requestId: string): Promise<PilotInputState> {
    this.lookups++;
    if (this.lookupError) throw this.lookupError;
    if (!this.held.get(sessionId)?.has(requestId)) throw new FakeSdkError('not_found');
    return { requestId, state: 'processing', finalCursor: null, reason: null };
  }

  async waitForInput(_sessionId: string, requestId: string, signal?: AbortSignal) {
    if (this.final === 'hang') {
      return new Promise<never>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new FakeSdkError('aborted')), { once: true }));
    }
    return { ...this.final, requestId };
  }
}

function setup(options: {
  chat?: SuperAgentChat;
  session?: Partial<PilotSession>;
  summary?: string;
  ensureError?: Error;
} = {}) {
  const record = options.chat ?? chat();
  const turn: PilotTurn = { chat: record };
  const pilot = new FakePilot();
  const writes: unknown[] = [];
  const calls: string[] = [];
  let sessionCount = 1;
  const sessions: PilotSessions = {
    async ensureSession() {
      calls.push('ensure');
      if (options.ensureError) throw options.ensureError;
      return { sessionId: 's-1', fresh: false, game: { gameId: 'g-1' }, projects: [], ...options.session };
    },
    async rebuildSession() {
      calls.push('rebuild');
      sessionCount++;
      const sessionId = `s-${sessionCount}`;
      pilot.sessions.add(sessionId);
      return { sessionId, fresh: true, game: { gameId: 'g-1' }, projects: [] };
    },
    async sessionSummary() {
      calls.push('summary');
      return options.summary ?? 'The user asked for a space runner.';
    },
    createPilotClient: () => pilot,
    async mountAttachments(_turn, session, shelfProjectId) {
      calls.push(`mount-attachments:${session.sessionId}:${shelfProjectId}`);
    },
  };
  const controller = new AbortController();
  pilot.persisted = () => structuredClone(writes.at(-1));
  const deps: PilotTurnDeps = {
    sessions,
    readGame: async gameId => {
      if (gameId !== 'g-1') throw new Error('Game not found');
      return game;
    },
    persist: async () => {
      writes.push(structuredClone(record.remote ?? {}));
    },
    signal: controller.signal,
    sendDeadlineMs: 50,
  };
  return { record, turn, pilot, writes, calls, controller, deps };
}

const turnInput = { requestId: 'req-1', text: 'Make the ship faster' };
const sendId = pilotInputRequestId('chat-1', 'req-1');

const activeRecord = { studio: 'game' as const, projectId: 'g-1', shelfProjectId: 'shelf-1', access: 'rw' as const, addedAt: 1 };

test('pilot input: user text first, then the turn context; local-only instructions are not part of it', () => {
  const text = buildPilotInput({ text: 'Make the ship faster', turnContext: formatTurnContext('game', { record: activeRecord, game }, []) });
  assert.ok(text.startsWith('Make the ship faster\n\n<opendesign_turn_context>\n'));
  assert.match(text, /<entry_mode>game<\/entry_mode>/);
  assert.match(text, /<active_project studio="game" category="game" id="g-1">/);
  assert.match(text, /<title>Star Runner<\/title>/);
  assert.match(text, /<mount writable="true">\/workspace\/projects\/g-1\/<\/mount>/);
  assert.match(text, /<status>draft<\/status>/);
  assert.match(text, /<controls>Arrow keys to steer<\/controls>/);
  assert.doesNotMatch(text, /openmotion-task-instructions|openmotion-compacted-history|opendesign_compacted_history|openmotion-game-context/);
  assert.equal(buildPilotInput({ text: 'Hi' }), 'Hi');
  assert.match(buildPilotInput({ text: 'Hi', summary: 'Earlier work' }), /<opendesign_compacted_history>\n[^]*Earlier work\n<\/opendesign_compacted_history>$/);
  assert.match(
    buildPilotInput({ text: 'Publish', publishInstructions: 'Use the publish Skill reference references/crazygames.md.' }),
    /<opendesign_publish_context>\nUse the publish Skill reference references\/crazygames\.md\.\n<\/opendesign_publish_context>$/,
  );
  assert.equal(buildPilotInput({ text: 'a\0b' }), 'ab');
});

test('pilot input: feeds selfTest, cover + gameplayScreenshots (capped at 3), real design categories, and reference ownership', async () => {
  const verifiedGame: PilotGame = {
    ...game,
    status: 'ready',
    playUrl: '/motion-api/games/ref-game/play/index.html',
    cover: '/motion-api/games/ref-game/play/assets/cover.png',
    gameplayScreenshots: [
      'assets/cover.png',
      'assets/playtest-shot-1.png',
      'assets/playtest-shot-2.png',
      'assets/playtest-shot-3.png',
    ],
    selfTestVerification: {
      playableSourceDigest: 'digest-1',
      shelfRevision: 'r2',
      outcome: 'verified',
      updatedAt: '2026-12-09T00:00:00.000Z',
    },
  };
  const block = formatTurnContext(
    'design',
    {
      record: { studio: 'design', projectId: 'deck-1', shelfProjectId: 'shelf-deck', access: 'rw', addedAt: 10 },
      title: 'Neon Drift Pitch',
      scenario: 'deck',
      status: 'draft',
    },
    [
      {
        record: { studio: 'game', projectId: 'ref-game', shelfProjectId: 'shelf-ref-game', access: 'ro', addedAt: 9 },
        game: verifiedGame,
      },
      {
        record: { studio: 'design', projectId: 'poster-ref', shelfProjectId: 'shelf-poster', access: 'ro', addedAt: 8 },
        title: 'Key Art Poster',
        scenario: 'poster',
        ownership: 'public_snapshot',
      },
      {
        record: { studio: 'design', projectId: 'unknown-design', shelfProjectId: 'shelf-proto', access: 'ro', addedAt: 7 },
        scenario: 'unrecognized-mode',
      },
    ],
  );
  assert.match(block, /<active_project studio="design" category="slides" id="deck-1">/);
  assert.match(block, /<title>Neon Drift Pitch<\/title>/);
  assert.match(block, /<project studio="game" category="game" id="ref-game">/);
  assert.match(block, /<mount writable="false" access="owned">\/workspace\/refs\/ref-game\/<\/mount>/);
  assert.match(block, /<self_test>verified<\/self_test>/);
  assert.match(
    block,
    /<screenshots>\/workspace\/refs\/ref-game\/assets\/cover\.png, \/workspace\/refs\/ref-game\/assets\/playtest-shot-1\.png, \/workspace\/refs\/ref-game\/assets\/playtest-shot-2\.png<\/screenshots>/,
  );
  assert.doesNotMatch(block, /playtest-shot-3\.png/);
  assert.match(block, /<project studio="design" category="poster" id="poster-ref">[^]*<mount writable="false" access="public_snapshot">\/workspace\/refs\/poster-ref\/<\/mount>/);
  assert.match(block, /<project studio="design" category="prototype" id="unknown-design">/);

  for (const [target, expectedRef] of [
    ['crazygames', 'references/crazygames.md'],
    ['xiaohongshu', 'references/xiaohongshu-minitool.md'],
    ['openpaas', 'references/openpaas-runtime3.md'],
    ['playgama', 'references/playgama.md'],
  ] as const) {
    const instructions = await pilotPublishInstructions(
      { id: 'g-1', kind: 'game-project', title: 'Star Runner', publishTarget: target, publishAction: 'fix', versionId: 'r2' },
      { gameId: 'g-1', shelfProjectId: 'shelf-1' },
      'https://studio.example',
      'portrait',
      async () => 'r2',
    );
    assert.ok(instructions?.includes(`Use the publish Skill reference ${expectedRef}`), instructions);
    assert.doesNotMatch(instructions ?? '', /openmotion-game|skills-v2\/publish/);
  }

  // Compliance publish handoff: Yellow surgical fix carries allowlisted rules + pre/post compliance audit instructions
  const complianceFix = await pilotPublishInstructions(
    {
      id: 'g-1',
      kind: 'game-project',
      title: 'My Garden',
      publishTarget: 'compliance',
      publishAction: 'fix',
      versionId: 'r14',
      publishChecks: ['raw-emoji-sprite-slop', 'untrusted-client-injection'],
    },
    { gameId: 'g-1', shelfProjectId: 'shelf-1' },
    'https://studio.example',
    'portrait',
    async () => 'r14',
  );
  assert.ok(complianceFix?.includes('references/game-original-remake.md'), complianceFix);
  assert.ok(complianceFix?.includes('raw-emoji-sprite-slop'), complianceFix);
  assert.ok(complianceFix?.includes('verifier="compliance", params={triage:true, chinaStore:false}'), complianceFix);
  assert.doesNotMatch(complianceFix ?? '', /untrusted-client-injection|openmotion_/);

  const complianceChinaFix = await pilotPublishInstructions(
    {
      id: 'g-1',
      kind: 'game-project',
      title: 'My Garden',
      publishTarget: 'compliance',
      publishAction: 'fix',
      versionId: 'r14',
      publishChinaStore: true,
      publishChecks: ['missing-health-game-notice'],
    },
    { gameId: 'g-1', shelfProjectId: 'shelf-1' },
    'https://studio.example',
    'portrait',
    async () => 'r14',
  );
  assert.ok(complianceChinaFix?.includes('missing-health-game-notice'), complianceChinaFix);
  assert.ok(complianceChinaFix?.includes('chinaStore:true'), complianceChinaFix);

  await assert.rejects(
    () => pilotPublishInstructions(
      { id: 'g-1', kind: 'game-project', title: 'My Garden', publishTarget: 'compliance', publishAction: 'fix', versionId: 'r13' },
      { gameId: 'g-1', shelfProjectId: 'shelf-1' },
      'https://studio.example',
      'portrait',
      async () => 'r14',
    ),
    /publish_revision_changed|no longer current/,
  );

  // Compliance remake on an owned template copy enforces revision matching, includes title/prompt on create,
  // and sequences capture_cover -> provenance -> passing compliance audit -> COMMERCIAL_AUDIT.md -> ready.
  const complianceRemake = await pilotPublishInstructions(
    {
      id: 'g-copy-1',
      kind: 'game-project',
      title: 'Cocos Demo Copy',
      versionId: 'r2',
      publishTarget: 'compliance',
      publishAction: 'remake',
      publishChecks: ['cocos-runtime-dir', 'evil-prompt'],
    },
    { gameId: 'g-copy-1', shelfProjectId: 'shelf-copy-1' },
    'https://studio.example',
    'portrait',
    async () => 'r2',
  );
  assert.ok(complianceRemake?.includes('references/game-original-remake.md'), complianceRemake);
  assert.ok(complianceRemake?.includes('cocos-runtime-dir'), complianceRemake);
  assert.ok(complianceRemake?.includes('opendesign_project_write(action="create", studio="game", requestId=..., title=..., prompt=...)'), complianceRemake);
  assert.ok(complianceRemake?.includes('action="capture_cover") BEFORE finalizing provenance'), complianceRemake);
  assert.ok(complianceRemake?.includes('write that passing markdownReport to COMMERCIAL_AUDIT.md'), complianceRemake);
  assert.doesNotMatch(complianceRemake ?? '', /evil-prompt|opendesign_present|openmotion_/);

  await assert.rejects(
    () => pilotPublishInstructions(
      {
        id: 'g-copy-1',
        kind: 'game-project',
        title: 'Cocos Demo Copy',
        versionId: 'r1',
        publishTarget: 'compliance',
        publishAction: 'remake',
      },
      { gameId: 'g-copy-1', shelfProjectId: 'shelf-copy-1' },
      'https://studio.example',
      'portrait',
      async () => 'r2',
    ),
    /publish_revision_changed|no longer current/,
  );

  await assert.rejects(
    () => pilotPublishInstructions(
      { id: 'tmpl-1', kind: 'game-project', title: 'Unmounted Template', publishTarget: 'compliance', publishAction: 'remake' },
      { gameId: 'tmpl-1' },
      'https://studio.example',
      'portrait',
    ),
    /Reopen Publish/,
  );

  await assert.rejects(
    () => pilotPublishInstructions(
      { id: 'g-1', kind: 'game-project', title: 'My Garden', publishTarget: 'compliance', publishAction: 'guide' },
      { gameId: 'g-1', shelfProjectId: 'shelf-1' },
      'https://studio.example',
      'portrait',
    ),
    /Reopen Publish/,
  );

  const baseFiles = [
    { path: 'index.html', size: 120, etag: 'e-html' },
    { path: 'main.js', size: 340, etag: 'e-js' },
  ];
  const withScreenshots = [
    ...baseFiles,
    { path: 'assets/cover.png', size: 2048, etag: 'e-cover-1' },
    { path: 'assets/playtest-shot-1.png', size: 1024, etag: 'e-shot-1' },
    { path: 'assets/custom-shot.png', size: 1024, etag: 'e-custom' },
  ];
  assert.equal(
    shelfFilesDigest(baseFiles),
    shelfFilesDigest(withScreenshots, { gameplayScreenshots: ['assets/custom-shot.png'] }),
  );
  assert.equal(
    playableFilesDigest(baseFiles),
    playableFilesDigest([...withScreenshots, { path: 'tuning.json', size: 50, etag: 'e-tune' }], {
      gameplayScreenshots: ['assets/custom-shot.png'],
    }),
  );
});

test('pilot input: the turn context lists other projects read-only or writable and stays within its byte budget', () => {
  const block = formatTurnContext('super-agent', { record: activeRecord, game: { ...game, description: '星'.repeat(5000) + '"\n'.repeat(500) } }, [
    { record: { studio: 'game', projectId: 'ref-1', shelfProjectId: 'shelf-r', access: 'ro', addedAt: 2 } },
    { record: { studio: 'game', projectId: 'local-1', access: 'rw', addedAt: 3 }, game: { ...game, title: 'Other' } },
  ]);
  assert.ok(Buffer.byteLength(block) <= TURN_CONTEXT_MAX_BYTES, `${Buffer.byteLength(block)} bytes`);
  assert.match(block, /<description>星/);
  assert.match(block, /<project studio="game" category="game" id="ref-1">\n\s+<title>ref-1<\/title>\n\s+<mount writable="false" access="owned">\/workspace\/refs\/ref-1\/<\/mount>/);
  assert.match(block, /<project studio="game" category="game" id="local-1">\n\s+<title>Other<\/title>\n\s+<status>/);
  assert.equal(conversationEntryMode({ projectKind: 'game' }), 'game');
  assert.equal(conversationEntryMode({}), 'super-agent');
});

test('pilot turn: records the send ID before sending, then sends user text with the turn context', async () => {
  const { record, pilot, writes, turn, deps } = setup();
  const outcome = await runPilotTurn(turn, turnInput, deps);
  assert.deepEqual(outcome, { state: 'idle', game: { gameId: 'g-1' } });
  assert.equal(sendId, 'og-turn:chat-1:req-1');
  assert.equal(pilot.sends.length, 1);
  const [send] = pilot.sends;
  assert.equal(send.requestId, sendId);
  assert.equal(send.sessionId, 's-1');
  assert.deepEqual((send.persisted as any).activeInput.requestId, sendId);
  assert.equal((send.persisted as any).activeInput.sessionId, 's-1');
  assert.ok(send.text.startsWith('Make the ship faster\n\n<opendesign_turn_context>'));
  assert.match(send.text, /<active_project studio="game" category="game" id="g-1">\n\s+<title>Star Runner<\/title>/);
  assert.doesNotMatch(send.text, /compacted-history/);
  assert.equal(record.remote?.activeInput, undefined, 'cleared once the turn completed');
  assert.equal((writes.at(-1) as any).activeInput, undefined);
});

test('pilot turn: does not send an input whose record could not be stored (OPEND-6664)', async () => {
  const { pilot, turn, deps } = setup();
  const saveFailed = Object.assign(new Error('The conversation could not be saved.'), { code: 'CONVERSATION_SAVE_FAILED' });
  deps.record = async () => { throw saveFailed; };
  await assert.rejects(runPilotTurn(turn, turnInput, deps), saveFailed);
  assert.equal(pilot.sends.length, 0);
});

const WORKSPACE_ID = '0f0c3b8e-1d2a-4c5b-9e7f-1234567890ab';
const USER_ID = '7a6b5c4d-3e2f-4a1b-8c9d-abcdef012345';
const SECRET = 'pilot-turn-token-test-secret-0123456789';

/** An issuer backed by the real grant code and an in-memory store, recording what it issued and revoked. */
function tokenIssuer(options: { fail?: boolean } = {}) {
  const store = new InMemoryAuthStore();
  const issued: PilotTurnClaims[] = [];
  const revoked: string[] = [];
  const issuer = {
    async issue(claims: PilotTurnClaims) {
      if (options.fail) throw new Error('database unavailable');
      issued.push(claims);
      return issuePilotTurnTokens(store, SECRET, claims);
    },
    async revoke(turnId: string) {
      revoked.push(turnId);
      await store.revokePilotTurnGrant(turnId);
    },
  };
  return { store, issued, revoked, turnToken: { workspaceId: WORKSPACE_ID, userId: USER_ID, issuer } };
}

test('pilot turn: each send carries the OpenGame MCP tokens of this input, issued once', async () => {
  const { pilot, turn, deps } = setup();
  const tokens = tokenIssuer();
  pilot.sessions.delete('s-1');
  const outcome = await runPilotTurn(turn, turnInput, { ...deps, turnToken: tokens.turnToken });
  assert.deepEqual(outcome, { state: 'idle', game: { gameId: 'g-1' } });
  assert.equal(pilot.sends.length, 2, 'sent once, then again to the rebuilt session');
  assert.equal(tokens.issued.length, 1, 'the resend carries the same tokens');
  const [first, second] = pilot.sends;
  assert.equal(second.mcpToken, first.mcpToken);
  assert.equal(second.mcpRefreshToken, first.mcpRefreshToken);
  const claims = { workspaceId: WORKSPACE_ID, userId: USER_ID, chatId: 'chat-1', turnId: sendId };
  assert.deepEqual(verifyPilotTurnToken(first.mcpToken, SECRET), claims);
  assert.equal(claims.turnId, (first.persisted as any).activeInput.requestId);
  assert.equal(verifyPilotTurnToken(first.mcpToken, 'another-secret-0123456789-0123456789'), null);
  assert.deepEqual(verifyPilotTurnRefreshToken(first.mcpRefreshToken, SECRET), { ...claims, generation: 0, nonce: verifyPilotTurnRefreshToken(first.mcpRefreshToken, SECRET)!.nonce });
  // The tool token lasts as long as the turn's grant, 90 minutes by default, so Pilot need not refresh (OPEND-6432).
  assert.equal(first.mcpTokenExpiresIn, 90 * 60);
  assert.deepEqual(tokens.revoked, [sendId], 'the turn end revokes its tokens');
  assert.ok((await tokens.store.findPilotTurnGrant(sendId))?.revokedAt);
});

test('pilot turn: a failed turn also revokes its tokens', async () => {
  const { pilot, turn, deps } = setup();
  const tokens = tokenIssuer();
  pilot.steps = ['quota_exceeded'];
  const outcome = await runPilotTurn(turn, turnInput, { ...deps, turnToken: tokens.turnToken });
  assert.equal(outcome.state, 'failed');
  assert.ok(pilot.sends[0].mcpRefreshToken);
  assert.deepEqual(tokens.revoked, [sendId]);
});

test('pilot turn: without an issuer or a working one the input is sent without tokens', async () => {
  const unconfigured = setup();
  await runPilotTurn(unconfigured.turn, turnInput, unconfigured.deps);
  assert.equal(unconfigured.pilot.sends[0].mcpToken, undefined);

  const failing = setup();
  const broken = tokenIssuer({ fail: true });
  const sent = await runPilotTurn(failing.turn, turnInput, { ...failing.deps, turnToken: broken.turnToken });
  assert.deepEqual(sent, { state: 'idle', game: { gameId: 'g-1' } });
  assert.equal(failing.pilot.sends[0].mcpToken, undefined);
  assert.equal(failing.pilot.sends[0].mcpRefreshToken, undefined);

});

test('pilot turn: a conversation without a game gets tokens without a game, for the Motion tools (OPEND-6350)', async () => {
  const gameless = setup({ session: { game: undefined } });
  const tokens = tokenIssuer();
  const outcome = await runPilotTurn(gameless.turn, turnInput, { ...gameless.deps, turnToken: tokens.turnToken });
  assert.deepEqual(outcome, { state: 'idle' });
  assert.equal(tokens.issued.length, 1);
  assert.equal('gameId' in tokens.issued[0], false);
  const accessToken = gameless.pilot.sends[0].mcpToken;
  assert.ok(accessToken);
  const claims = verifyPilotTurnToken(accessToken, SECRET);
  assert.ok(claims);
  assert.equal('gameId' in claims, false);
  assert.equal(claims.turnId, tokens.issued[0].turnId);
  assert.equal(tokens.store.pilotTurnGrants.get(claims.turnId)?.gameId ?? null, null);
});

test('pilot turn token: issued for the owner of a cloud data directory', () => {
  const dataDir = '/data';
  const storeDir = `/data/ws/${WORKSPACE_ID}/u/${USER_ID}`;
  const { issuer } = tokenIssuer().turnToken;
  assert.deepEqual(pilotTurnTokenAccess(storeDir, dataDir, issuer), { workspaceId: WORKSPACE_ID, userId: USER_ID, issuer });
  assert.equal(pilotTurnTokenAccess(storeDir, undefined, issuer), undefined);
  assert.equal(pilotTurnTokenAccess(storeDir, dataDir, undefined), undefined);
  assert.equal(pilotTurnTokenAccess('/srv/opengame-local', dataDir, issuer), undefined);
  assert.equal(pilotTurnTokenAccess('/data/ws/not-a-uuid/u/someone', dataDir, issuer), undefined);
});

test('pilot turn: a fresh session carries the summary; a chat without a game names no active project', async () => {
  const { pilot, turn, deps } = setup({ session: { fresh: true, game: undefined } });
  await runPilotTurn(turn, turnInput, deps);
  const [send] = pilot.sends;
  assert.match(send.text, /<opendesign_turn_context><entry_mode>super-agent<\/entry_mode><clarification>forbid<\/clarification><\/opendesign_turn_context>/);
  assert.match(send.text, /<opendesign_compacted_history>[^]*space runner/);
});

test('pilot turn: a new game conversation without a game names its mode and the options sent with the turn', async () => {
  const { pilot, turn, deps } = setup({ session: { game: undefined } });
  turn.chat.intent = 'game';
  turn.chat.messages.push({ id: 'u-1', role: 'user', text: 'Make a runner', mode: 'game', createdAt: 1, contextTags: [
    { kind: 'mode', label: 'Game', source: 'explicit' },
    { kind: 'param', label: 'Platformer', optionKey: 'gameGenre', source: 'explicit' },
    { kind: 'param', label: '9:16', optionKey: 'gameOrientation', source: 'default' },
    { kind: 'param', label: 'Legacy setting' },
  ] });
  (turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-1';
  await runPilotTurn(turn, turnInput, deps);
  const [send] = pilot.sends;
  assert.match(send.text, /<opendesign_turn_context><entry_mode>game<\/entry_mode><clarification>no_card<\/clarification><requested_options><option key="mode">game<\/option><option key="gameGenre">Platformer<\/option><\/requested_options><default_options><option key="gameOrientation">9:16<\/option><option>Legacy setting<\/option><\/default_options><\/opendesign_turn_context>/);
  assert.equal(conversationEntryMode({ intent: 'video' }), 'motion');
});

test('pilot turn: card-capable blank Turn 1 omits <clarification> while follow-up and eval turns emit forbid', async () => {
  const cardCapable = setup({ session: { game: undefined } });
  cardCapable.turn.chat.intent = 'game';
  cardCapable.turn.chat.messages.push({
    id: 'u-card-1',
    role: 'user',
    text: 'Make a cozy game',
    createdAt: 1,
    interactionTrack: 'creative-align',
    supportsChoiceCard: true,
  });
  (cardCapable.turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-card-1';
  await runPilotTurn(cardCapable.turn, turnInput, cardCapable.deps);
  assert.match(
    cardCapable.pilot.sends[0].text,
    /<opendesign_turn_context><entry_mode>game<\/entry_mode><\/opendesign_turn_context>/,
  );

  const evalTurn = setup({ session: { game: undefined } });
  evalTurn.turn.chat.intent = 'game';
  evalTurn.turn.chat.remote = { evalSkillsVersion: '2.0.1' };
  evalTurn.turn.chat.messages.push({
    id: 'u-eval-1',
    role: 'user',
    text: 'Make a cozy game',
    createdAt: 1,
    interactionTrack: 'creative-align',
    supportsChoiceCard: true,
  });
  (evalTurn.turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-eval-1';
  await runPilotTurn(evalTurn.turn, turnInput, evalTurn.deps);
  assert.match(
    evalTurn.pilot.sends[0].text,
    /<opendesign_turn_context><entry_mode>game<\/entry_mode><clarification>forbid<\/clarification><\/opendesign_turn_context>/,
  );
});

test('pilot turn: neutral cross-modality and bugfix prompts keep entry_mode super-agent and direct/failFast emit forbid (OPEND-6880)', async () => {
  // 1) Cross-modality, bugfix, and classic-title non-game prompts in neutral super-agent never pollute <entry_mode> or lock to coding/classic forbid.
  const crossModalityPrompts = [
    '帮我做一个游戏宣传片',
    '做一份游戏商业计划书 PPT',
    '帮我做一个独立游戏官网',
    '给游戏配 BGM',
    '修复小游戏里的报错',
    '改 game.js bug',
    '围棋文化介绍 PPT',
  ];
  for (const [idx, prompt] of crossModalityPrompts.entries()) {
    const run = setup({ session: { game: undefined } });
    run.turn.chat.intent = resolveTurnChatIntent({
      currentIntent: run.turn.chat.intent,
      text: prompt,
      messages: run.turn.chat.messages,
    });
    const track = resolveSuperAgentTurnTrack({
      requestedSupportsChoiceCard: true,
      isFollowUpTurn: false,
      hasExternalHandoff: false,
      isTemplateOrRemix: false,
      hasAttachments: false,
      hasExistingArtifacts: false,
      isCoding: run.turn.chat.intent === 'coding',
      resolvedIntent: run.turn.chat.intent,
      promptText: prompt,
    });
    const turnClarification = resolveTurnContextClarification(track);
    const msgId = `u-neutral-${idx}`;
    run.turn.chat.messages.push({
      id: msgId,
      role: 'user',
      text: prompt,
      createdAt: idx + 1,
      interactionTrack: track.interactionTrack,
      supportsChoiceCard: track.supportsChoiceCard,
      ...(turnClarification ? { clarification: turnClarification } : {}),
    });
    (run.turn as { turnUserMessageId?: string }).turnUserMessageId = msgId;
    await runPilotTurn(run.turn, { requestId: `req-neutral-${idx}`, text: prompt }, run.deps);
    assert.equal(
      run.pilot.sends[0].text,
      `${prompt}\n\n<opendesign_turn_context><entry_mode>super-agent</entry_mode></opendesign_turn_context>`,
      `neutral prompt should keep super-agent with omitted clarification: ${prompt}`,
    );

    // Simulating Turn 1 completing without an artifact (e.g. Choice Card reply) must keep intent neutral on Turn 2.
    run.turn.chat.intent = inferSuperAgentIntent(run.turn.chat);
    assert.equal(run.turn.chat.intent, 'chat', `inferSuperAgentIntent must stay chat after Turn 1: ${prompt}`);
    assert.equal(conversationEntryMode(run.turn.chat), 'super-agent', `Turn 2 entry_mode must stay super-agent: ${prompt}`);
  }

  // 2) Explicit direct track emits <clarification>forbid</clarification> rather than degrading to no_card.
  const directRun = setup({ session: { game: undefined } });
  directRun.turn.chat.interactionTrack = 'direct';
  directRun.turn.chat.messages.push({
    id: 'u-direct-1',
    role: 'user',
    text: 'Make a cozy game',
    createdAt: 1,
    interactionTrack: 'direct',
    supportsChoiceCard: false,
  });
  (directRun.turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-direct-1';
  await runPilotTurn(directRun.turn, { requestId: 'req-direct-1', text: 'Make a cozy game' }, directRun.deps);
  assert.match(
    directRun.pilot.sends[0].text,
    /<opendesign_turn_context><entry_mode>super-agent<\/entry_mode><clarification>forbid<\/clarification><\/opendesign_turn_context>/,
  );

  // 3) failFastOnApproval without evalSkillsVersion emits <clarification>forbid</clarification> even when supportsChoiceCard is true.
  const failFastRun = setup({ session: { game: undefined } });
  failFastRun.turn.chat.messages.push({
    id: 'u-ff-1',
    role: 'user',
    text: 'Make a cozy game',
    createdAt: 1,
    interactionTrack: 'creative-align',
    supportsChoiceCard: true,
  });
  (failFastRun.turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-ff-1';
  await runPilotTurn(
    failFastRun.turn,
    { requestId: 'req-ff-1', text: 'Make a cozy game', failFastOnApproval: true },
    failFastRun.deps,
  );
  assert.match(
    failFastRun.pilot.sends[0].text,
    /<opendesign_turn_context><entry_mode>super-agent<\/entry_mode><clarification>forbid<\/clarification><\/opendesign_turn_context>/,
  );

  // 4) Non-card client resolved via resolveTurnContextClarification ('no_card') still emits no_card (not forbid).
  const noCardTrack = resolveSuperAgentTurnTrack({
    requestedSupportsChoiceCard: false,
    isFollowUpTurn: false,
    hasExternalHandoff: false,
    isTemplateOrRemix: false,
    hasAttachments: false,
    hasExistingArtifacts: false,
    isCoding: false,
    resolvedIntent: 'chat',
    promptText: 'something about cats',
  });
  const noCardRun = setup({ session: { game: undefined } });
  noCardRun.turn.chat.interactionTrack = noCardTrack.interactionTrack;
  noCardRun.turn.chat.messages.push({
    id: 'u-nocard-1',
    role: 'user',
    text: 'something about cats',
    createdAt: 1,
    interactionTrack: noCardTrack.interactionTrack,
    supportsChoiceCard: noCardTrack.supportsChoiceCard,
    clarification: resolveTurnContextClarification(noCardTrack),
  });
  (noCardRun.turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-nocard-1';
  assert.equal(
    resolveCloudTurnClarification(noCardRun.turn, {
      hasActiveOrReferencedProjects: false,
      hasAttachments: false,
      hasPublishSelection: false,
      supportsChoiceCard: false,
    }),
    'no_card',
  );
  await runPilotTurn(noCardRun.turn, { requestId: 'req-nocard-1', text: 'something about cats' }, noCardRun.deps);
  assert.match(
    noCardRun.pilot.sends[0].text,
    /<opendesign_turn_context><entry_mode>super-agent<\/entry_mode><clarification>no_card<\/clarification><\/opendesign_turn_context>/,
  );
});

test('pilot turn: the turn context lists the conversation\'s other projects, newest first', async () => {
  const projects = [
    { studio: 'game' as const, projectId: 'old', shelfProjectId: 'shelf-old', access: 'ro' as const, addedAt: 1 },
    { studio: 'game' as const, projectId: 'g-1', shelfProjectId: 'shelf-1', access: 'rw' as const, addedAt: 2 },
    { studio: 'game' as const, projectId: 'new', shelfProjectId: 'shelf-new', access: 'rw' as const, addedAt: 3 },
  ];
  const { pilot, turn, deps } = setup({ session: { game: { gameId: 'g-1', shelfProjectId: 'shelf-1' }, projects } });
  turn.chat.projectKind = 'game';
  await runPilotTurn(turn, turnInput, deps);
  const [send] = pilot.sends;
  assert.match(send.text, /<entry_mode>game<\/entry_mode>/);
  assert.match(send.text, /<active_project studio="game" category="game" id="g-1">[^]*\/workspace\/projects\/g-1\/<\/mount>/);
  assert.match(send.text, /<project studio="game" category="game" id="new">[^]*\/workspace\/projects\/new\/<\/mount>[^]*<project studio="game" category="game" id="old">[^]*\/workspace\/refs\/old\/<\/mount>/);
});

test('pilot turn: feeds game selfTest/screenshots and design artifact scenario + public_snapshot ownership into turnContext', async () => {
  const projects = [
    { studio: 'game' as const, projectId: 'g-ref', shelfProjectId: 'shelf-ref', access: 'ro' as const, addedAt: 1 },
    { studio: 'design' as const, projectId: 'd-slides', shelfProjectId: 'shelf-slides', access: 'rw' as const, addedAt: 2 },
  ];
  const { pilot, turn, deps } = setup({ session: { game: undefined, projects } });
  turn.chat.projectKind = 'design';
  turn.chat.activeArtifactId = 'design:d-slides';
  turn.chat.artifacts.push({
    id: 'design:d-slides',
    kind: 'design-project',
    projectId: 'd-slides',
    title: 'Launch Deck',
    scenario: 'deck',
    createdAt: 1,
    updatedAt: 1,
  });
  deps.readGame = async gameId => {
    assert.equal(gameId, 'g-ref');
    return {
      ...game,
      title: 'Public Drift',
      source: 'template',
      cover: 'assets/cover.png',
      gameplayScreenshots: ['assets/playtest-shot-1.png'],
      selfTestVerification: {
        playableSourceDigest: 'd-1',
        shelfRevision: 'r1',
        outcome: 'verified',
        updatedAt: '2026-12-09T00:00:00.000Z',
      },
    };
  };
  await runPilotTurn(turn, { requestId: 'req-deck', text: 'Build a 5-slide pitch deck for this game' }, deps);
  const [send] = pilot.sends;
  assert.match(send.text, /<entry_mode>design<\/entry_mode>/);
  assert.match(send.text, /<active_project studio="design" category="slides" id="d-slides">[^]*<title>Launch Deck<\/title>/);
  assert.match(send.text, /<project studio="game" category="game" id="g-ref">[^]*<mount writable="false" access="public_snapshot">\/workspace\/refs\/g-ref\/<\/mount>/);
  assert.match(send.text, /<self_test>verified<\/self_test>/);
  assert.match(send.text, /<screenshots>\/workspace\/refs\/g-ref\/assets\/cover\.png, \/workspace\/refs\/g-ref\/assets\/playtest-shot-1\.png<\/screenshots>/);
});

test('pilot turn: keeps visible G1 as writable active_project over G2 across both empty-cover and distinct-cover dual-game chats (OPEND-6599)', async () => {
  for (const covers of [
    { g1: undefined, g2: undefined },
    { g1: 'assets/cover-g1.png', g2: 'assets/cover-g2.png' },
  ]) {
    const projects = [
      { studio: 'game' as const, projectId: 'g1', shelfProjectId: 'shelf-g1', access: 'rw' as const, addedAt: 1 },
      { studio: 'game' as const, projectId: 'g2', shelfProjectId: 'shelf-g2', access: 'rw' as const, addedAt: 2 },
    ];
    const { pilot, turn, deps } = setup({
      session: { game: { gameId: 'g2', shelfProjectId: 'shelf-g2' }, projects },
    });
    turn.chat.artifacts.push(
      { id: 'game:g1@4', kind: 'game-project', projectId: 'g1', title: 'Alpha Star', createdAt: 1, updatedAt: 1 },
      { id: 'game:g2@2', kind: 'game-project', projectId: 'g2', title: 'Beta Drift', createdAt: 2, updatedAt: 2 },
    );
    turn.chat.activeArtifactId = 'game:g1@4';
    deps.readGame = async gameId => ({
      ...game,
      title: gameId === 'g1' ? 'Alpha Star' : 'Beta Drift',
      cover: gameId === 'g1' ? covers.g1 : covers.g2,
    });
    await runPilotTurn(turn, { requestId: `req-cover-${covers.g1 ?? 'empty'}`, text: 'Only update the cover for Alpha Star (g1)' }, deps);
    const [send] = pilot.sends;
    assert.match(send.text, /<active_project studio="game" category="game" id="g1">[^]*<title>Alpha Star<\/title>[^]*<mount writable="true">\/workspace\/projects\/g1\/<\/mount>/);
    assert.match(send.text, /<referenced_projects>[^]*<project studio="game" category="game" id="g2">[^]*<title>Beta Drift<\/title>/);
    if (covers.g2) {
      assert.match(send.text, /<screenshots>\/workspace\/projects\/g2\/assets\/cover-g2\.png<\/screenshots>/);
    }
  }
});

test('pilot turn: a completed input reports the revisions Pilot committed for each project', async () => {
  const { pilot, turn, deps } = setup();
  pilot.final = { ...(pilot.final as object), revisions: { 'shelf-1': 'r-9', 'shelf-2': ' ', 'shelf-3': 4 } } as unknown as typeof pilot.final;
  assert.deepEqual(await runPilotTurn(turn, turnInput, deps), { state: 'idle', game: { gameId: 'g-1' }, revisions: { 'shelf-1': 'r-9' } });
});

test('pilot turn: an uncertain send is resent with the same ID and Pilot holds the input once', async () => {
  const { record, pilot, turn, deps } = setup();
  pilot.steps = ['uncertain'];
  const outcome = await runPilotTurn(turn, turnInput, deps);
  assert.deepEqual(outcome, { state: 'idle', game: { gameId: 'g-1' } });
  assert.equal(pilot.sends.length, 2);
  assert.deepEqual(pilot.sends.map(send => send.requestId), [sendId, sendId]);
  assert.equal(pilot.sends[0].text, pilot.sends[1].text);
  assert.deepEqual(pilot.sends.map(send => send.mediaPolicy), [{ version: 1, mode: 'forbid' }, { version: 1, mode: 'forbid' }]);
  assert.equal(pilot.held.get('s-1')?.size, 1);
  assert.equal(record.remote?.activeInput, undefined);
});

test('pilot turn: after two uncertain sends, Pilot is asked whether it holds the input', async () => {
  const { pilot, turn, deps } = setup();
  pilot.steps = ['uncertain', 'uncertain'];
  assert.deepEqual(await runPilotTurn(turn, turnInput, deps), { state: 'idle', game: { gameId: 'g-1' } });
  assert.equal(pilot.sends.length, 2);
  assert.equal(pilot.lookups, 1);
});

test('pilot turn: when Pilot does not hold the input after uncertain sends, it is sent once more', async () => {
  const { pilot, turn, deps } = setup();
  pilot.steps = ['hang', 'hang', 'ok'];
  assert.deepEqual(await runPilotTurn(turn, turnInput, deps), { state: 'idle', game: { gameId: 'g-1' } });
  assert.equal(pilot.sends.length, 3);
  assert.equal(pilot.lookups, 1);
  assert.equal(pilot.held.get('s-1')?.size, 1);
});

test('pilot turn: a send that stays uncertain concludes nothing and keeps the send record (OPEND-6671)', async () => {
  const { record, pilot, turn, deps } = setup();
  pilot.steps = ['hang', 'hang', 'hang'];
  const outcome = await runPilotTurn(turn, turnInput, deps);
  assert.deepEqual(outcome, { state: 'unreachable' });
  assert.equal(pilot.sends.length, 3);
  assert.equal(record.remote?.activeInput?.requestId, sendId);

  const second = setup();
  second.pilot.steps = ['uncertain', 'uncertain'];
  second.pilot.lookupError = new FakeSdkError('result_uncertain', true);
  assert.deepEqual(await runPilotTurn(second.turn, turnInput, second.deps), { state: 'unreachable' });
  assert.equal(second.pilot.sends.length, 2);
  assert.equal(second.record.remote?.activeInput?.requestId, sendId);
});

test('pilot turn: a missing session is rebuilt and the same ID is sent to it with the summary', async () => {
  const { record, pilot, writes, calls, turn, deps } = setup();
  pilot.sessions.delete('s-1');
  const outcome = await runPilotTurn(turn, turnInput, deps);
  assert.deepEqual(outcome, { state: 'idle', game: { gameId: 'g-1' } });
  assert.deepEqual(calls, ['ensure', 'rebuild', 'summary']);
  assert.deepEqual(pilot.sends.map(send => [send.sessionId, send.requestId]), [['s-1', sendId], ['s-2', sendId]]);
  assert.equal((pilot.sends[1].persisted as any).activeInput.sessionId, 's-2');
  assert.match(pilot.sends[1].text, /<opendesign_compacted_history>/);
  assert.ok(writes.length >= 2);
  assert.equal(record.remote?.activeInput, undefined);
});

for (const [code, message, guidance] of [
  ['model_not_entitled', PILOT_MESSAGES.modelNotEntitled, 'upgrade'],
  ['quota_exceeded', PILOT_MESSAGES.quotaExceeded, 'top_up'],
  ['rate_limited', PILOT_MESSAGES.rateLimited],
] as const) {
  test(`pilot turn: preserves ${code} when mounting attachments after a missing-session send`, async () => {
    const { record, pilot, turn, deps } = setup();
    pilot.steps = ['not_found'];
    deps.attachments = {
      hasFiles: true,
      conversationProject: async () => 'chat-project-1',
      handOver: async () => ({ text: '', attachments: [] }),
    };
    const mounts: string[] = [];
    deps.sessions.mountAttachments = async (_turn, session) => {
      mounts.push(session.sessionId);
      if (session.sessionId === 's-2') throw new PilotSessionError(code, 'Mount rejected');
    };

    const outcome = await runPilotTurn(turn, turnInput, deps);
    assert.deepEqual(mounts, ['s-1', 's-2']);
    assert.deepEqual(pilot.sends.map(send => send.sessionId), ['s-1']);
    assert.equal(record.remote?.activeInput, undefined);
    assert.deepEqual(outcome, {
      state: 'failed', error: message, ...(guidance && { pilotFailure: { code, canContinue: false, guidance } }),
    });
  });
}

test('pilot media policy snapshot survives session rebuild and uncertain retry', async () => {
  const { record, pilot, turn, deps } = setup();
  const input = { ...turnInput, mediaPolicy: { version: 1 as const, mode: 'forbid' as const } };
  let current: PilotMediaPolicy = input.mediaPolicy;
  deps.resolveMediaPolicy = async () => current;
  pilot.steps = ['not_found', 'uncertain', 'ok'];
  const rebuild = deps.sessions.rebuildSession;
  deps.sessions.rebuildSession = async turn => {
    current = { version: 1, mode: 'auto' };
    turn.chat.permissionMode = 'auto';
    turn.chat.generationAutoApproved = true;
    return rebuild(turn);
  };
  assert.equal((await runPilotTurn(turn, input, deps)).state, 'idle');
  assert.equal(pilot.sends.length, 3);
  for (const send of pilot.sends) {
    assert.equal(send.requestId, sendId);
    assert.deepEqual(send.mediaPolicy, { version: 1, mode: 'forbid' });
    assert.deepEqual((send.persisted as any).activeInput.mediaPolicy, send.mediaPolicy);
  }
  assert.equal(record.remote?.activeInput, undefined);
});

test('pilot media policy: same-request retries keep their persisted policy and legacy records fail closed', async () => {
  for (const snapshot of [
    { version: 1, mode: 'ask' } as const,
    { version: 1, mode: 'forbid' } as const,
    undefined,
    { version: 2, mode: 'auto' } as unknown as PilotMediaPolicy,
    { version: 1, mode: 'unknown' } as unknown as PilotMediaPolicy,
  ]) {
    const { record, pilot, turn, deps } = setup();
    record.remote = { activeInput: { requestId: sendId, sessionId: 's-1', startedAt: 1, mediaPolicy: snapshot } };
    assert.equal((await runPilotTurn(turn, { ...turnInput, mediaPolicy: { version: 1, mode: 'auto' } }, deps)).state, 'idle');
    assert.equal(pilot.sends[0].requestId, sendId);
    assert.deepEqual(pilot.sends[0].mediaPolicy, { version: 1, mode: snapshot?.mode === 'ask' ? 'ask' : 'forbid' });
    assert.deepEqual((pilot.sends[0].persisted as any).activeInput.mediaPolicy, pilot.sends[0].mediaPolicy);
  }
});

test('pilot media policy: a tighter policy during session rebuild uses a new ID and a restricted snapshot', async () => {
  const { record, pilot, turn, deps } = setup();
  const tokens = tokenIssuer();
  deps.turnToken = tokens.turnToken;
  let current: PilotMediaPolicy = { version: 1, mode: 'auto' };
  deps.resolveMediaPolicy = async () => current;
  pilot.sessions.delete('s-1');
  const rebuild = deps.sessions.rebuildSession;
  deps.sessions.rebuildSession = async turn => {
    current = { version: 1, mode: 'forbid' };
    const session = await rebuild(turn);
    deps.sessions.ensureSession = async () => ({ ...session, fresh: false });
    return session;
  };
  const input = { ...turnInput, mediaPolicy: { version: 1 as const, mode: 'auto' as const } };
  assert.equal((await runPilotTurn(turn, input, deps)).state, 'idle');
  assert.equal(pilot.sends.length, 2);
  const [old, next] = pilot.sends;
  assert.equal(old.requestId, sendId);
  assert.notEqual(next.requestId, old.requestId);
  assert.deepEqual(old.mediaPolicy, { version: 1, mode: 'auto' });
  assert.deepEqual(next.mediaPolicy, { version: 1, mode: 'forbid' });
  assert.match(next.text, /<opendesign_compacted_history>/, 'a replacement in the newly rebuilt session preserves its undelivered summary');
  assert.deepEqual((next.persisted as any).activeInput.mediaPolicy, next.mediaPolicy);
  assert.equal((next.persisted as any).activeInput.originalRequestId, sendId);
  assert.deepEqual(tokens.issued.map(claim => claim.turnId), [old.requestId, next.requestId]);
  assert.deepEqual(tokens.revoked, [old.requestId, next.requestId]);
  assert.equal(verifyPilotTurnToken(next.mcpToken, SECRET)?.turnId, next.requestId);
  assert.notEqual(next.mcpToken, old.mcpToken);
  assert.equal(record.remote?.activeInput, undefined);
});

test('pilot turn: a session missing twice fails the turn and clears the send record', async () => {
  const { record, pilot, calls, turn, deps } = setup();
  pilot.steps = ['not_found', 'not_found'];
  const outcome = await runPilotTurn(turn, turnInput, deps);
  assert.deepEqual(outcome, { state: 'failed', error: PILOT_MESSAGES.sessionLost });
  assert.deepEqual(calls.filter(call => call === 'rebuild'), ['rebuild']);
  assert.equal(pilot.sends.length, 2);
  assert.equal(record.remote?.activeInput, undefined);
});

test('pilot turn: stopping during the send does not retry and keeps the send record', async () => {
  const { record, pilot, controller, turn, deps } = setup();
  pilot.steps = ['hang'];
  const pending = runPilotTurn(turn, turnInput, { ...deps, sendDeadlineMs: 10_000 });
  await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort();
  assert.deepEqual(await pending, { state: 'stopped' });
  assert.equal(pilot.sends.length, 1);
  assert.equal(pilot.lookups, 0);
  assert.equal(record.remote?.activeInput?.requestId, sendId);
});

for (const exit of ['wait failure', 'local Stop'] as const) {
  test(`pilot turn: after ${exit} the next turn starts after the earlier input's last settled event`, async t => {
    const cursor = { sessionId: 's-1', value: '0' };
    const { record, pilot, writes, turn, deps, controller } = setup({ chat: chat({ remote: { cursor } }) });
    const subscriptions: Array<[string, string | null | undefined]> = [];
    const messages: string[] = [];
    const applied = Promise.withResolvers<void>();
    let streamClosed = false;
    t.mock.method(pilot, 'events', async function* (sessionId: string, { after, signal }: { after?: string | null; signal: AbortSignal }) {
      subscriptions.push([sessionId, after]);
      const firstTurn = subscriptions.length === 1;
      for (let i = Number(after) + 1; i <= (firstTurn ? 1 : 2); i++) {
        yield { kind: 'settled', event: {
          v: 1, cursor: String(i), type: 'assistant', entryId: i, text: `Answer ${i}`, calls: [],
          usage: { input: 1, output: 1, total: 2, cost: 0 }, outcome: 'stop',
        } } satisfies StreamUpdate;
      }
      if (firstTurn) {
        applied.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        streamClosed = true;
        throw new Error('Stream disconnected');
      }
    });
    t.mock.method(pilot, 'waitForInput', async (_sessionId: string, requestId: string) => {
      if (requestId === sendId) {
        if (pilot.cancellations.length) return { requestId, state: 'cancelled', finalCursor: null, reason: 'aborted' };
        await applied.promise;
        if (exit === 'wait failure') throw new Error('Could not read input state');
        record.remote!.activeInput!.stopRequested = true;
        controller.abort();
      }
      return { requestId, state: 'completed', finalCursor: requestId === sendId ? '1' : '2', reason: null };
    });
    // The earlier input ended without a final cursor, so the next turn reads where the session's history ends.
    t.mock.method(pilot, 'readHistory', async () => ({ items: [{
      v: 1, cursor: '1', type: 'assistant', entryId: 1, text: 'Answer 1', calls: [],
      usage: { input: 1, output: 1, total: 2, cost: 0 }, outcome: 'stop',
    }], next: null }));
    deps.onEvent = event => { if (event.type === 'message.complete') messages.push(event.text); };

    assert.deepEqual(await runPilotTurn(turn, turnInput, deps), exit === 'local Stop'
      ? { state: 'stopped' } : { state: 'unreachable' });
    assert.equal(streamClosed, true);
    const persisted = writes.at(-1) as NonNullable<SuperAgentChat['remote']>;
    assert.equal(persisted.activeInput?.requestId, sendId);
    assert.equal(persisted.activeInput?.settledReplies, 1);
    // The next turn reads the durable record and reconciles the earlier input itself.
    record.remote = structuredClone(persisted);
    const next = await runPilotTurn(turn, { ...turnInput, requestId: 'req-2' }, {
      ...deps, signal: new AbortController().signal,
    });
    assert.equal(next.state, 'idle');
    assert.deepEqual(pilot.cancellations, ['s-1']);
    assert.deepEqual(subscriptions, [['s-1', '0'], ['s-1', '1']]);
    assert.deepEqual(messages, ['Answer 1', 'Answer 2']);
    assert.deepEqual(record.remote.cursor, { sessionId: 's-1', value: '2' });
  });
}

test('pilot turn: a session or game failure fails the turn before anything is recorded or sent', async () => {
  for (const [code, message, guidance] of [
    ['model_unavailable', PILOT_MESSAGES.modelUnavailable],
    ['model_not_entitled', PILOT_MESSAGES.modelNotEntitled, 'upgrade'],
    ['quota_exceeded', PILOT_MESSAGES.quotaExceeded, 'top_up'],
    ['skills_unavailable', PILOT_MESSAGES.temporarilyUnavailable],
  ] as const) {
    const sessionFailure = setup({ ensureError: Object.assign(new Error('x'), { code }) });
    assert.deepEqual(
      await runPilotTurn(sessionFailure.turn, turnInput, sessionFailure.deps),
      { state: 'failed', error: message, ...(guidance && { pilotFailure: { code, canContinue: false, guidance } }) },
      code,
    );
    assert.equal(sessionFailure.pilot.sends.length, 0, code);
    assert.equal(sessionFailure.writes.length, 0, code);
  }

  const missingGame = setup({ session: { game: { gameId: 'gone' } } });
  assert.deepEqual(
    await runPilotTurn(missingGame.turn, turnInput, missingGame.deps),
    { state: 'failed', error: PILOT_MESSAGES.gameNotFound },
  );
  assert.equal(missingGame.pilot.sends.length, 0);
  assert.equal(missingGame.writes.length, 0);
});

test('pilot turn: an explicit rejection clears the send record; an ID conflict keeps it', async () => {
  const rejected = setup();
  rejected.pilot.steps = ['input_too_large'];
  assert.deepEqual(
    await runPilotTurn(rejected.turn, turnInput, rejected.deps),
    { state: 'failed', error: PILOT_MESSAGES.inputTooLarge },
  );
  assert.equal(rejected.pilot.sends.length, 1);
  assert.equal(rejected.record.remote?.activeInput, undefined);

  // Codes Pilot answers a send with; the SDK passes each of them through.
  for (const [code, message, guidance] of [
    ['unsupported_attachment', PILOT_MESSAGES.attachmentUnsupported],
    ['quota_exceeded', PILOT_MESSAGES.quotaExceeded, 'top_up'],
    ['workspace_forbidden', PILOT_MESSAGES.noWorkspaceAccess],
    ['authorization_unavailable', PILOT_MESSAGES.unavailable],
    ['unknown_model', PILOT_MESSAGES.modelUnavailable],
    ['model_not_entitled', PILOT_MESSAGES.modelNotEntitled, 'upgrade'],
  ] as const) {
    const refused = setup();
    refused.pilot.steps = [code];
    assert.deepEqual(await runPilotTurn(refused.turn, turnInput, refused.deps), {
      state: 'failed', error: message, ...(guidance && { pilotFailure: { code, canContinue: false, guidance } }),
    }, code);
    assert.equal(refused.record.remote?.activeInput, undefined, code);
  }

  const conflict = setup();
  conflict.pilot.steps = ['request_conflict'];
  assert.deepEqual(
    await runPilotTurn(conflict.turn, turnInput, conflict.deps),
    { state: 'failed', error: PILOT_MESSAGES.rejected },
  );
  assert.equal(conflict.record.remote?.activeInput?.requestId, sendId);
});

test('pilot turn: attachments are handed over to the game\'s project before the send, with the images to show', async () => {
  const bound = setup({ session: { game: { gameId: 'g-1', shelfProjectId: 'game-project-1' } } });
  const targets: unknown[] = [];
  const image: AttachmentRef = { kind: 'image', uri: 'shelf://projects/g-1/.openmotion/attachments/u-1/hero.png', mimeType: 'image/png', name: 'hero.png' };
  bound.deps.attachments = {
    hasFiles: true,
    conversationProject: async () => { throw new Error('not used for a game'); },
    async handOver(target) {
      targets.push(target);
      return { text: '<opendesign_turn_attachments>\n[]\n</opendesign_turn_attachments>', attachments: [image] };
    },
  };
  assert.equal((await runPilotTurn(bound.turn, turnInput, bound.deps)).state, 'idle');
  assert.deepEqual(targets, [{ shelfProjectId: 'game-project-1', mountDir: '/workspace/projects/g-1/' }]);
  assert.ok(!bound.calls.some(call => call.startsWith('mount-attachments')));
  assert.deepEqual(bound.pilot.sends[0].attachments, [image]);
  assert.match(bound.pilot.sends[0].text, /<opendesign_turn_attachments>/);

  // A game the person may only read is mounted read-only as it was when mounted, so files copied into it would not
  // show: its turns use the conversation's attachments project instead.
  const viewer = setup({ session: {
    game: { gameId: 'g-1', shelfProjectId: 'game-project-1' },
    projects: [{ studio: 'game', projectId: 'g-1', shelfProjectId: 'game-project-1', access: 'ro', addedAt: 1 }],
  } });
  const viewerTargets: unknown[] = [];
  viewer.deps.attachments = {
    hasFiles: true,
    conversationProject: async () => 'chat-project-1',
    handOver: async target => { viewerTargets.push(target); return { text: '', attachments: [] }; },
  };
  assert.equal((await runPilotTurn(viewer.turn, turnInput, viewer.deps)).state, 'idle');
  assert.deepEqual(viewerTargets, [{ shelfProjectId: 'chat-project-1', mountDir: '/workspace/refs/_attachments/' }]);
  assert.ok(viewer.calls.includes('mount-attachments:s-1:chat-project-1'));

  // Without images to show, the input carries no attachment option.
  const plain = setup();
  plain.deps.attachments = { hasFiles: false, conversationProject: async () => 'unused', handOver: async () => ({ text: '', attachments: [] }) };
  assert.equal((await runPilotTurn(plain.turn, turnInput, plain.deps)).state, 'idle');
  assert.equal(plain.pilot.sends[0].attachments, undefined);

  // Attachments that cannot be copied fail the turn before anything is recorded or sent.
  const failing = setup();
  failing.deps.attachments = { hasFiles: true, conversationProject: async () => 'unused', handOver: async () => { throw new Error('Shelf is down'); } };
  assert.deepEqual(await runPilotTurn(failing.turn, turnInput, failing.deps), { state: 'failed', error: ATTACHMENT_MESSAGES.unavailable });
  assert.equal(failing.pilot.sends.length, 0);
  assert.equal(failing.record.remote?.activeInput, undefined);
});

test('pilot turn: without a game, the files go to the conversation\'s attachments project, mounted read-only after they are copied (OPEND-6562)', async () => {
  const unbound = setup({ session: { game: undefined } });
  const order = unbound.calls;
  const image: AttachmentRef = { kind: 'image', uri: 'shelf://refs/_attachments/.openmotion/attachments/u-1/a.png', mimeType: 'image/png', name: 'a.png' };
  unbound.deps.attachments = {
    hasFiles: true,
    conversationProject: async () => { order.push('project'); return 'chat-project-1'; },
    async handOver(target) {
      order.push('copy');
      assert.deepEqual(target, { shelfProjectId: 'chat-project-1', mountDir: '/workspace/refs/_attachments/' });
      return { text: '', attachments: [image] };
    },
  };
  assert.equal((await runPilotTurn(unbound.turn, turnInput, unbound.deps)).state, 'idle');
  assert.deepEqual(order.filter(call => ['project', 'copy'].includes(call) || call.startsWith('mount-attachments')),
    ['project', 'copy', 'mount-attachments:s-1:chat-project-1'], 'mounted after the files are in the project');
  assert.deepEqual(unbound.pilot.sends[0].attachments, [image]);

  // Pilot no longer has the session the files were to be mounted into: the turn starts a new one, as a send would.
  const lost = setup({ session: { game: undefined } });
  const base = lost.deps.sessions;
  let refused = false;
  lost.deps.sessions = {
    ...base,
    async mountAttachments(turn, session, shelfProjectId) {
      if (!refused) {
        refused = true;
        throw new PilotSessionError('session_missing', 'The cloud Agent no longer has this session.');
      }
      return base.mountAttachments(turn, session, shelfProjectId);
    },
  };
  lost.deps.attachments = { hasFiles: true, conversationProject: async () => 'chat-project-1', handOver: async () => ({ text: '', attachments: [image] }) };
  assert.equal((await runPilotTurn(lost.turn, turnInput, lost.deps)).state, 'idle');
  assert.ok(lost.calls.includes('rebuild'));
  assert.ok(lost.calls.includes('mount-attachments:s-2:chat-project-1'));
  assert.equal(lost.pilot.sends.length, 1);
  assert.equal(lost.pilot.sends[0].sessionId, 's-2', 'sent to the new session');
  assert.equal(lost.pilot.sends[0].persisted?.activeInput?.sessionId, 's-2', 'recorded against the new session');
  assert.deepEqual(lost.pilot.sends[0].attachments, [image]);

  // A mount Pilot refuses names the cloud Agent, not the uploads.
  const refusing = setup({ session: { game: undefined } });
  refusing.deps.sessions = {
    ...refusing.deps.sessions,
    mountAttachments: async () => { throw new PilotSessionError('pilot_unavailable', 'The cloud Agent is unavailable.'); },
  };
  refusing.deps.attachments = { hasFiles: true, conversationProject: async () => 'chat-project-1', handOver: async () => ({ text: '', attachments: [] }) };
  assert.deepEqual(await runPilotTurn(refusing.turn, turnInput, refusing.deps), { state: 'failed', error: PILOT_MESSAGES.unavailable });
  assert.equal(refusing.pilot.sends.length, 0);

  // A turn without files creates and mounts nothing.
  const empty = setup({ session: { game: undefined } });
  const emptyTargets: unknown[] = [];
  empty.deps.attachments = {
    hasFiles: false,
    conversationProject: async () => { throw new Error('not created'); },
    handOver: async target => { emptyTargets.push(target); return { text: '', attachments: [] }; },
  };
  assert.equal((await runPilotTurn(empty.turn, turnInput, empty.deps)).state, 'idle');
  assert.deepEqual(emptyTargets, [undefined]);
  assert.ok(!empty.calls.some(call => call.startsWith('mount-attachments')));
});

test('Pilot shows the same quota message for both balance failure codes', () => {
  for (const code of ['insufficient_balance', 'quota_exceeded']) {
    assert.equal(pilotFailureMessage(code, false), PILOT_MESSAGES.quotaExceeded);
  }
});

test('pilot turn: a failed or cancelled input fails the turn and clears the send record', async () => {
  const failed = setup();
  failed.pilot.final = { requestId: '', state: 'failed', finalCursor: null, reason: 'provider_error' };
  assert.deepEqual(await runPilotTurn(failed.turn, turnInput, failed.deps), { state: 'failed', error: PILOT_MESSAGES.turnFailedRetry });
  assert.equal(failed.record.remote?.activeInput, undefined);

  const quota = setup();
  quota.pilot.final = {
    requestId: '', state: 'failed', finalCursor: null, reason: 'quota_exceeded',
    error: { code: 'quota_exceeded', message: '余额或订阅额度不足，请充值后重试。', retryable: false },
  };
  assert.deepEqual(await runPilotTurn(quota.turn, turnInput, quota.deps), {
    state: 'failed',
    error: PILOT_MESSAGES.quotaExceeded,
    pilotFailure: { code: 'quota_exceeded', canContinue: false, guidance: 'top_up' },
  });

  const notRetryable = setup();
  notRetryable.pilot.final = {
    requestId: '', state: 'failed', finalCursor: null, reason: 'new_reason',
    error: { code: 'new_reason', message: '新的失败原因。', retryable: false },
  };
  assert.deepEqual(await runPilotTurn(notRetryable.turn, turnInput, notRetryable.deps), { state: 'failed', error: PILOT_MESSAGES.turnFailed });

  const cancelled = setup();
  cancelled.pilot.final = { requestId: '', state: 'cancelled', finalCursor: null, reason: 'cancelled' };
  assert.deepEqual(await runPilotTurn(cancelled.turn, turnInput, cancelled.deps), { state: 'failed', error: PILOT_MESSAGES.turnCancelled });
});

test('pilot turn: NUL characters are removed from what Pilot receives; a NUL-only message is refused', async () => {
  const { pilot, turn, deps } = setup();
  await runPilotTurn(turn, { requestId: 'req-1', text: 'Fast\0er' }, deps);
  assert.ok(pilot.sends[0].text.startsWith('Faster\n\n'));

  const empty = setup();
  assert.deepEqual(await runPilotTurn(empty.turn, { requestId: 'req-1', text: '\0' }, empty.deps), { state: 'failed', error: PILOT_MESSAGES.emptyMessage });
  assert.equal(empty.pilot.sends.length, 0);
});

test('pilot turn: explicit game attachment outranks visible activeArtifactId in turnContext and publish guard honors visible dual-game target (OPEND-6599)', async () => {
  const { pilot, turn, deps } = setup({
    session: {
      game: { gameId: 'g1', shelfProjectId: 'shelf-g1' },
      projects: [
        { studio: 'game', projectId: 'g1', shelfProjectId: 'shelf-g1', access: 'rw', addedAt: 1 },
        { studio: 'game', projectId: 'g2', shelfProjectId: 'shelf-g2', access: 'rw', addedAt: 2 },
      ],
    },
  });
  turn.chat.artifacts.push(
    { id: 'game:g1@4', kind: 'game-project', projectId: 'g1', title: 'Game One', createdAt: 1, updatedAt: 1 },
    { id: 'game:g2@2', kind: 'game-project', projectId: 'g2', title: 'Game Two', createdAt: 2, updatedAt: 2 },
  );
  turn.chat.activeArtifactId = 'game:g2@2';
  turn.chat.messages.push({
    id: turn.turnUserMessageId,
    role: 'user',
    text: 'Update cover for Game One',
    createdAt: 1,
    attachments: [{ id: 'g1', kind: 'game-project', title: 'Game One' }],
  });
  deps.readGame = async gameId => ({ ...game, title: gameId === 'g1' ? 'Game One' : 'Game Two' });

  const result = await runPilotTurn(turn, { requestId: 'req-attach-g1', text: 'Update cover for Game One' }, deps);
  assert.equal(result.state, 'idle');
  const sent = pilot.sends[0].text;
  const activeBlock = /<active_project[\s\S]*?<\/active_project>/.exec(sent)?.[0] ?? '';
  assert.match(activeBlock, /\bg1\b/);
  assert.doesNotMatch(activeBlock, /\bg2\b/);

  // Publish selection for visible g1 succeeds even if stale session.gameId still points to g2.
  const publishOk = setup({
    session: {
      game: { gameId: 'g1', shelfProjectId: 'shelf-g1' },
      projects: [
        { studio: 'game', projectId: 'g1', shelfProjectId: 'shelf-g1', access: 'rw', addedAt: 1 },
        { studio: 'game', projectId: 'g2', shelfProjectId: 'shelf-g2', access: 'rw', addedAt: 2 },
      ],
    },
  });
  publishOk.turn.chat.artifacts.push(
    { id: 'game:g1@4', kind: 'game-project', projectId: 'g1', title: 'Game One', createdAt: 1, updatedAt: 1 },
    { id: 'game:g2@2', kind: 'game-project', projectId: 'g2', title: 'Game Two', createdAt: 2, updatedAt: 2 },
  );
  publishOk.turn.chat.remote = { session: { seq: 1, gameId: 'g2', modelProvider: 'vela', modelId: 'm', instructionsVersion: 1, mounts: [] } };
  publishOk.turn.chat.activeArtifactId = 'game:g1@4';
  publishOk.turn.chat.messages.push({
    id: publishOk.turn.turnUserMessageId,
    role: 'user',
    text: 'Publish Game One',
    createdAt: 2,
    attachments: [{ id: 'g1', kind: 'game-project', title: 'Game One', publishTarget: 'taptap' }],
  });
  publishOk.deps.appOrigin = 'https://app.opengame.test';
  publishOk.deps.readGame = async gameId => ({ ...game, title: gameId === 'g1' ? 'Game One' : 'Game Two' });
  assert.equal((await runPilotTurn(publishOk.turn, { requestId: 'req-pub-g1', text: 'Publish Game One' }, publishOk.deps)).state, 'idle');

  // Publishing an unrelated game outside the conversation is still rejected.
  const publishForeign = setup();
  publishForeign.turn.chat.remote = { session: { seq: 1, gameId: 'g2', modelProvider: 'vela', modelId: 'm', instructionsVersion: 1, mounts: [] } };
  publishForeign.turn.chat.messages.push({
    id: publishForeign.turn.turnUserMessageId,
    role: 'user',
    text: 'Publish Foreign',
    createdAt: 3,
    attachments: [{ id: 'g-foreign', kind: 'game-project', title: 'Foreign', publishTarget: 'taptap' }],
  });
  assert.deepEqual(
    await runPilotTurn(publishForeign.turn, { requestId: 'req-pub-foreign', text: 'Publish Foreign' }, publishForeign.deps),
    { state: 'failed', error: 'The selected game differs from this conversation. Reopen Publish on the intended game.' },
  );
});

test('pilot turn: deliver includes model only when chat.model differs from session record and updates session after acceptance', async () => {
  const switched = setup({
    chat: chat({
      model: 'vela/claude-sonnet-5.5',
      threadId: 's-1',
      remote: {
        session: {
          seq: 1,
          modelProvider: 'vela',
          modelId: 'claude-haiku-5.5',
          instructionsVersion: 1,
        },
      },
    }),
  });
  assert.equal((await runPilotTurn(switched.turn, turnInput, switched.deps)).state, 'idle');
  assert.deepEqual(switched.pilot.sends[0].model, { provider: 'vela', id: 'claude-sonnet-5.5' });
  assert.equal(switched.record.remote?.session?.modelProvider, 'vela');
  assert.equal(switched.record.remote?.session?.modelId, 'claude-sonnet-5.5');

  // The following turn on the same model does not pass `model` again.
  assert.equal((await runPilotTurn(switched.turn, { requestId: 'req-2', text: 'Add levels' }, switched.deps)).state, 'idle');
  assert.equal(switched.pilot.sends[1].model, undefined);

  // If Pilot rejects a switched model with unknown_model or model_not_entitled, the session record stays on the previous model.
  for (const [code, message, guidance] of [
    ['unknown_model', PILOT_MESSAGES.modelUnavailable],
    ['model_not_entitled', PILOT_MESSAGES.modelNotEntitled, 'upgrade'],
  ] as const) {
    const rejected = setup({
      chat: chat({
        model: 'vela/claude-sonnet-5.5',
        threadId: 's-1',
        remote: {
          session: {
            seq: 1,
            modelProvider: 'vela',
            modelId: 'claude-haiku-5.5',
            instructionsVersion: 1,
          },
        },
      }),
    });
    rejected.pilot.steps = [code];
    assert.deepEqual(await runPilotTurn(rejected.turn, turnInput, rejected.deps), {
      state: 'failed', error: message, ...(guidance && { pilotFailure: { code, canContinue: false, guidance } }),
    }, code);
    assert.deepEqual(rejected.pilot.sends[0].model, { provider: 'vela', id: 'claude-sonnet-5.5' });
    assert.equal(rejected.record.remote?.session?.modelProvider, 'vela');
    assert.equal(rejected.record.remote?.session?.modelId, 'claude-haiku-5.5');
  }
});

test('pilot input: conversationEntryMode preserves fine-grained modes and design scenarios instead of flattening to super-agent (OPEND-6587)', () => {
  const intentToMode = [
    ['game', 'game'],
    ['video', 'motion'],
    ['design', 'design'],
    ['slides', 'slides'],
    ['document', 'document'],
    ['poster', 'poster'],
    ['website', 'website'],
    ['visualization', 'visualization'],
    ['coding', 'coding'],
    ['research', 'research'],
    ['image', 'image'],
    ['audio', 'audio'],
    ['brand', 'brand'],
    ['chat', 'super-agent'],
  ] as const;

  for (const [intent, expected] of intentToMode) {
    assert.equal(conversationEntryMode({ intent }), expected, `intent=${intent}`);
  }

  // CreationHome starters send mode="design" with a fine-grained designScenario on the mode contextTag.
  const scenarioToMode = [
    ['deck', 'slides'],
    ['document', 'document'],
    ['poster', 'poster'],
    ['prototype', 'website'],
    ['web-clone', 'website'],
    ['mobile-app', 'design'],
    ['live-artifact', 'design'],
    ['webgl', 'design'],
  ] as const;

  for (const [designScenario, expected] of scenarioToMode) {
    assert.equal(
      conversationEntryMode({
        intent: 'design',
        messages: [{ role: 'user', mode: 'design', contextTags: [{ kind: 'mode', designScenario }] }],
      }),
      expected,
      `designScenario=${designScenario}`,
    );
  }

  // Fine-grained message.mode works even before chat.intent is populated.
  assert.equal(conversationEntryMode({ messages: [{ role: 'user', mode: 'deck' }] }), 'slides');
  assert.equal(conversationEntryMode({ messages: [{ role: 'user', mode: 'document' }] }), 'document');
  assert.equal(conversationEntryMode({ messages: [{ role: 'user', mode: 'poster' }] }), 'poster');
  assert.equal(conversationEntryMode({ messages: [{ role: 'user', mode: 'visualization' }] }), 'visualization');
  assert.equal(conversationEntryMode({ messages: [{ role: 'user', mode: 'research' }] }), 'research');
  assert.equal(conversationEntryMode({ messages: [{ role: 'user', mode: 'coding' }] }), 'coding');
  assert.equal(conversationEntryMode({ messages: [{ role: 'user', mode: 'image' }] }), 'image');
  assert.equal(conversationEntryMode({ messages: [{ role: 'user', mode: 'audio' }] }), 'audio');

  // Coarse mode="design" without designScenario never downgrades a more specific chat.intent (e.g. image).
  assert.equal(
    conversationEntryMode({
      intent: 'image',
      messages: [{ role: 'user', mode: 'design', contextTags: [{ kind: 'mode' }] }],
    }),
    'image',
  );

  // Follow-up turns preserve fine-grained design submodes and reflect cross-mode project migrations.
  assert.equal(
    conversationEntryMode({
      projectKind: 'design',
      intent: 'document',
      messages: [{ role: 'user' }],
    }),
    'document',
  );
  assert.equal(
    conversationEntryMode({
      projectKind: 'design',
      intent: 'research',
      messages: [{ role: 'user' }],
    }),
    'research',
  );
  assert.equal(
    conversationEntryMode({
      projectKind: 'design',
      intent: 'design',
      messages: [
        { role: 'user', mode: 'design', contextTags: [{ kind: 'mode', designScenario: 'document' }] },
        { role: 'assistant' },
        { role: 'user' },
      ],
    }),
    'document',
  );
  // After an explicit cross-mode request delivers a Motion project, follow-up turns use motion (not Turn 1's document).
  assert.equal(
    conversationEntryMode({
      projectKind: 'motion',
      intent: 'video',
      messages: [
        { role: 'user', mode: 'design', contextTags: [{ kind: 'mode', designScenario: 'document' }] },
        { role: 'assistant' },
        { role: 'user' },
      ],
    }),
    'motion',
  );
  assert.equal(resolveDesignProjectCategory('document'), 'document');
  assert.equal(resolveDesignProjectCategory('doc'), 'document');
});

test('pilot turn: ambiguous prompt inherits fine-grained entry mode into <opendesign_turn_context> (OPEND-6587)', async () => {
  // Brief prompt in Document mode ("Q3 review") sends <entry_mode>document</entry_mode>.
  const docRun = setup({ session: { game: undefined } });
  docRun.turn.chat.intent = 'design';
  docRun.turn.chat.messages.push({
    id: 'u-doc-1',
    role: 'user',
    text: 'Q3 review',
    mode: 'design',
    createdAt: 1,
    contextTags: [
      { kind: 'mode', label: 'Design Studio', icon: 'palette-line', tone: 'image', designScenario: 'document' },
      { kind: 'param', label: 'Document' },
    ],
  });
  (docRun.turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-doc-1';
  await runPilotTurn(docRun.turn, { requestId: 'req-doc-1', text: 'Q3 review' }, docRun.deps);
  assert.equal(
    docRun.pilot.sends[0].text,
    'Q3 review\n\n<opendesign_turn_context><entry_mode>document</entry_mode><clarification>no_card</clarification><default_options><option key="mode">Design Studio</option><option>Document</option></default_options></opendesign_turn_context>',
  );

  // Brief prompt in Slides mode ("two pages A and B") sends <entry_mode>slides</entry_mode>.
  const slidesRun = setup({ session: { game: undefined } });
  slidesRun.turn.chat.intent = 'slides';
  slidesRun.turn.chat.messages.push({
    id: 'u-slides-1',
    role: 'user',
    text: 'two pages A and B',
    mode: 'deck',
    createdAt: 2,
    contextTags: [
      { kind: 'mode', label: 'Slides & Docs', icon: 'slideshow-line', tone: 'audio' },
      { kind: 'param', label: '16:9 Slides' },
    ],
  });
  (slidesRun.turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-slides-1';
  await runPilotTurn(slidesRun.turn, { requestId: 'req-slides-1', text: 'two pages A and B' }, slidesRun.deps);
  assert.equal(
    slidesRun.pilot.sends[0].text,
    'two pages A and B\n\n<opendesign_turn_context><entry_mode>slides</entry_mode><clarification>no_card</clarification><default_options><option key="mode">Slides &amp; Docs</option><option>16:9 Slides</option></default_options></opendesign_turn_context>',
  );

  // Active document design project renders category="document" instead of falling back to prototype.
  const docActiveRun = setup({
    session: {
      game: undefined,
      projects: [{ studio: 'design', projectId: 'd-doc-1', shelfProjectId: 'shelf-doc-1', access: 'rw', addedAt: 1 }],
    },
  });
  docActiveRun.turn.chat.projectKind = 'design';
  docActiveRun.turn.chat.intent = 'design';
  docActiveRun.turn.chat.activeArtifactId = 'design:d-doc-1';
  docActiveRun.turn.chat.artifacts.push({
    id: 'design:d-doc-1',
    kind: 'design-project',
    projectId: 'd-doc-1',
    title: 'Q3 Review',
    scenario: 'document',
    createdAt: 1,
    updatedAt: 1,
  });
  docActiveRun.turn.chat.messages.push({
    id: 'u-doc-follow',
    role: 'user',
    text: 'Add Q4 risks',
    mode: 'design',
    createdAt: 2,
    contextTags: [{ kind: 'mode', label: 'Design Studio', designScenario: 'document' }],
  });
  (docActiveRun.turn as { turnUserMessageId?: string }).turnUserMessageId = 'u-doc-follow';
  await runPilotTurn(docActiveRun.turn, { requestId: 'req-doc-follow', text: 'Add Q4 risks' }, docActiveRun.deps);
  assert.match(docActiveRun.pilot.sends[0].text, /<entry_mode>document<\/entry_mode>/);
  assert.match(docActiveRun.pilot.sends[0].text, /<active_project studio="design" category="document" id="d-doc-1">/);
});

test('pilot client: onGameBound hook runs when a bound game is loaded and forwards mediaPolicy', async () => {
  const { turn, deps, pilot } = setup();
  const boundGames: string[] = [];
  deps.onGameBound = (gameId, loaded) => {
    boundGames.push(`${gameId}:${loaded?.title ?? ''}`);
  };
  const result = await runPilotTurn(
    turn,
    { requestId: 'req-bound', text: 'Build a puzzle game', mediaPolicy: { version: 1, mode: 'forbid' } },
    deps,
  );
  assert.equal(result.state, 'idle');
  assert.deepEqual(boundGames, ['g-1:Star Runner']);
  assert.deepEqual(pilot.sends[0].mediaPolicy, { version: 1, mode: 'forbid' });
});

test('the turn context names the outputs folder of a conversation without a writable project (OPEND-6755)', () => {
  const block = formatTurnContext('super-agent', undefined, [], [], undefined, { path: '/workspace/projects/_outputs/', access: 'rw' });
  assert.match(block, /<outputs path="\/workspace\/projects\/_outputs\/">Save standalone images, audio, video and other loose files you make for the user in this folder/);
  assert.doesNotMatch(formatTurnContext('super-agent', undefined, []), /<outputs/);
  // Once the conversation has a project to write, the earlier files stay readable where the Agent is told.
  const earlier = formatTurnContext('super-agent', undefined, [], [], undefined, { path: '/workspace/refs/_outputs/', access: 'ro' });
  assert.match(earlier, /<outputs path="\/workspace\/refs\/_outputs\/" access="ro">Files you made for the user earlier in this conversation, read-only\.<\/outputs>/);
});

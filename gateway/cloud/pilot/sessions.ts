/**
 * Pilot session management for cloud conversations (OPEND-5965).
 *
 * Each conversation has at most one current Pilot session. Its ID is stored in `chat.threadId`, and
 * `chat.remote.session` records how it was created: the session number, the game it works on, the model,
 * the instructions version and the version of OpenGame's Skills package.
 *
 * - A session is created with the request ID `og-chat:<chat ID>:<session number>`. The ID and parameters are
 *   written to the conversation before Pilot is called. Pilot deduplicates by this ID, so a create whose
 *   result was lost is retried with the same ID on the next turn and returns the same session.
 * - A new session is started only when the conversation has none (first turn, or compaction cleared it),
 *   when the game or its Shelf project changes, when the instructions or Skills version changes (OPEND-6188),
 *   when a mounted project must be mounted with other access because the person's write access changed
 *   (OPEND-6489), or when Pilot no longer has a usable session.
 *   Shelf-backed sessions must attest their project before each turn. Timeouts and unavailability
 *   preserve the current session because a new session loses the conversation's context.
 * - A new session's first input carries a local summary of the earlier conversation (`sessionSummary`).
 * - A session gets OpenDesign's generalized System Prompt + 8-Skill package from Prism (`skills: [{ resourceId, version }]`)
 *   and OpenGame's cloud MCP endpoint, where the Agent calls the `opendesign_*` tools with the per-turn token `run.ts`
 *   sends (OPEND-6188). `createSession` passes `buildPilotInstructions()` as a safe fallback for unpinned environments,
 *   older skill-only Prism versions, and zero-downtime rolling deploys; Pilot overrides it whenever the pinned Prism
 *   version carries `instructions.content`.
 *
 * Sending the turn's input belongs to OPEND-5966, which calls these functions. Functions throw
 * `PilotSessionError` with a `code` the caller maps to a message.
 */
import { randomUUID } from 'node:crypto';
import type {
  PilotClient,
  PilotProjectMount,
  PilotProjectMountInput,
  SessionConfig,
  SessionMountSnapshot,
  SessionSkillPackageConfig,
} from '@powerformer-internal/pilot-sdk';
import { MCP_HTTP_PATH } from '../../../shared/mcp-http.ts';
import { runtimeEnv, type RuntimeEnv } from '../../../shared/runtime-env.ts';
import type { SuperAgentChat, SuperAgentPilotMount, SuperAgentPilotSession } from '../../../shared/super-agent.ts';
import { conversationDigest } from '../../conversation-digest.ts';
import { observePilotRequest } from '../../../src/observability/metrics.ts';
import { projectMountPath, type ProjectAccess } from '../../../shared/agent-projects.ts';
import type { ChatProjectRecord, ChatProjectStore } from '../../../src/contracts/agent-chat-projects.ts';
import { chatProjectStoreFor, pilotWriteAccessFor } from '../../chat-project-bindings.ts';
import { pilotClient } from './client.ts';
import { attachedGameId, attachedMotionProjectIds } from './attachments.ts';
import { designProjectsFor } from '../../../design-projects.ts';
import { buildPilotInstructions, PILOT_INSTRUCTIONS_VERSION } from './instructions.ts';
import { splitModelValue } from './models.ts';
import { OUTPUTS_MOUNT } from '../shelf/outputs.ts';

/** Creating or replacing a session, including one retry after a request conflict, gives up after this long. */
export const PILOT_SESSION_DEADLINE_MS = 30_000;

/** The chat line added when a session Pilot no longer has is replaced. */
export const PILOT_SESSION_RESTARTED_NOTICE = 'The cloud Agent session restarted. The earlier conversation was carried over as a summary.';

/** The parts of an active turn that session management reads. */
export interface PilotTurn {
  readonly chat: SuperAgentChat;
  /** The user message that started this turn; its game attachment decides the turn's game. */
  readonly turnUserMessageId?: string;
  readonly abortController?: AbortController;
}

export type PilotSessionGame = { gameId: string; shelfProjectId?: string };

/**
 * The sandbox name of a conversation's own attachments project, mounted read-only at `/workspace/refs/_attachments/`
 * when the conversation has no game to copy attachments into (OPEND-6562). Project IDs never start with `_`.
 */
export const ATTACHMENTS_MOUNT = '_attachments';

/** OpenDesign's generalized System Prompt + Skills package in Prism, pinned to one version per environment. */
export type PilotSkills = SessionSkillPackageConfig;

/** The Prism resource of OpenGame's Skills package, unless `APP_PILOT_SKILLS_RESOURCE_ID` names another. */
export const DEFAULT_PILOT_SKILLS_RESOURCE_ID = '01306d95-1eac-45cd-a2f4-35759cd20c0d';

/** Studios currently exposed to a cloud Pilot Agent turn (`src/mcp/pilot-game-kernel.ts` + `instructions.ts`). */
export const CLOUD_PILOT_ENABLED_STUDIOS = ['game', 'design', 'motion'] as const;

export const VALID_PILOT_SKILLS_VERSION = /^[A-Za-z0-9._+-]{1,128}$/;

/** True only when the deployment explicitly enables candidate Skills version overrides for strategy evaluations. */
export function isEvalSkillOverrideAllowed(env: RuntimeEnv = runtimeEnv): boolean {
  return env.bool('pilotAllowEvalSkillOverride', false);
}

/** True only when the deployment explicitly enables headless ZIP archive import in cloud mode. */
export function isGameArchiveImportEnabled(env: RuntimeEnv = runtimeEnv): boolean {
  return env.bool('gameArchiveImportEnabled', false);
}

/** The configured Skills package; none without a pinned `APP_PILOT_SKILLS_VERSION`. */
export function configuredPilotSkills(env: RuntimeEnv = runtimeEnv): PilotSkills | undefined {
  const version = env.get('pilotSkillsVersion');
  return version ? { resourceId: env.get('pilotSkillsResourceId') ?? DEFAULT_PILOT_SKILLS_RESOURCE_ID, version } : undefined;
}

/** Resolves the effective Skills package for a conversation, applying a per-chat candidate version only when allowed. */
export function effectivePilotSkills(
  base: PilotSkills | undefined,
  chat: Pick<SuperAgentChat, 'remote'>,
  env: RuntimeEnv = runtimeEnv,
): PilotSkills | undefined {
  const override = chat.remote?.evalSkillsVersion;
  if (override && VALID_PILOT_SKILLS_VERSION.test(override) && isEvalSkillOverrideAllowed(env)) {
    return {
      resourceId: base?.resourceId ?? env.get('pilotSkillsResourceId') ?? DEFAULT_PILOT_SKILLS_RESOURCE_ID,
      version: override,
    };
  }
  return base;
}

/** OpenGame's cloud MCP endpoint at the public origin; none without a valid public origin. */
export function pilotMcpUrl(env: RuntimeEnv = runtimeEnv): string | undefined {
  const origin = env.get('publicOrigin');
  if (!origin) return undefined;
  try {
    return `${new URL(origin).origin}${MCP_HTTP_PATH}`;
  } catch {
    return undefined;
  }
}

export type PilotSession = {
  sessionId: string;
  /**
   * How the conversation's outputs project is mounted in the session (OPEND-6755): writable while the conversation has
   * no project to write, read-only once it has one, so the Agent can still read what it made earlier.
   */
  outputs?: ProjectAccess;
  /** True when the session was just created, so it has none of the earlier conversation. */
  fresh: boolean;
  /** The game the conversation currently works on; absent when the conversation has none. */
  game?: PilotSessionGame;
  /** The conversation's projects, in the order they were recorded; those kept in Shelf are mounted (OPEND-6489). */
  projects: ChatProjectRecord[];
};

/** The Pilot SDK client calls used for a cloud turn. */
export type PilotSessionsClient = Pick<PilotClient, 'createSession' | 'getSession' | 'mountProject' | 'sendInput' | 'cancel' | 'updateSettings' | 'getInput' | 'waitForInput' | 'events' | 'readHistory'>;

/** Session management as used by the turn runner (OPEND-5966). */
export interface PilotSessions {
  ensureSession(turn: PilotTurn): Promise<PilotSession>;
  /** Replaces a session Pilot no longer has; the result is always fresh. */
  rebuildSession(turn: PilotTurn): Promise<PilotSession>;
  /** Summary of the earlier conversation for a fresh session; empty on the first turn. Never throws. */
  sessionSummary(turn: PilotTurn): Promise<string>;
  createPilotClient(turn: PilotTurn): PilotSessionsClient;
  /**
   * Mounts the conversation's attachments project read-only into its running session, or mounts it again when the
   * session has it, since a read-only mount shows the files the project had when it was mounted. Records the mount
   * so later sessions of the conversation mount it too (OPEND-6562).
   */
  mountAttachments(turn: PilotTurn, session: PilotSession, shelfProjectId: string): Promise<void>;
}

export type PilotSessionErrorCode =
  | 'game_not_found'
  | 'project_not_found'
  | 'model_unavailable'
  | 'model_not_entitled'
  | 'quota_exceeded'
  | 'rate_limited'
  | 'no_workspace_access'
  | 'pilot_unavailable'
  | 'skills_unavailable'
  | 'not_configured'
  | 'project_binding_unverified'
  /** Pilot no longer has the conversation's session; a new one must be started (OPEND-6562). */
  | 'session_missing';

export class PilotSessionError extends Error {
  readonly code: PilotSessionErrorCode;
  constructor(code: PilotSessionErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PilotSessionError';
    this.code = code;
  }
}

export type PilotSessionsDeps = {
  /** Workspace data directory; its game store decides which games belong to the caller. */
  workspaceDir: string;
  /** Writes the conversation record. A failed write is retried with the record's next write. */
  persist(turn: PilotTurn): Promise<unknown>;
  /**
   * Writes what must be stored before Pilot is asked to create a session, and throws when it could not be stored, so a
   * lost answer can still be retried with the same request ID. Defaults to `persist`.
   */
  record?(turn: PilotTurn): Promise<void>;
  /** The Pilot client, or null when Pilot is not configured. Defaults to the process-wide client. */
  client?: () => PilotSessionsClient | null;
  /** The conversation project table; the one bound to `workspaceDir` by default (OPEND-6489). */
  projects?: ChatProjectStore;
  /** Finds one of the workspace's own games; throws when it does not exist. Defaults to the game store. */
  locateGame?: (gameId: string) => Promise<PilotSessionGame>;
  /**
   * The Shelf project of one of the workspace's own design projects; throws when it does not exist. Defaults to the
   * design project service bound to `workspaceDir` (OPEND-6489).
   */
  locateDesign?: (projectId: string) => Promise<string | undefined>;
  /**
   * Whether the person may still change projects (an editor or above). When they may not, every project is mounted
   * read-only, so the Agent cannot change a game through its sandbox files. Defaults to the check bound to
   * `workspaceDir`; without one, projects are mounted as the project table records them.
   */
  canWrite?: () => Promise<boolean>;
  /** OpenDesign's Prism Skills package (L1+L2+L3) for new sessions; changing the version starts a new session. */
  skills?: PilotSkills;
  /** Runtime environment used to evaluate feature flags such as `pilotAllowEvalSkillOverride`; defaults to `runtimeEnv`. */
  env?: RuntimeEnv;
  /** OpenGame's cloud MCP endpoint for new sessions. */
  mcpUrl?: string;
  /**
   * Creates, or finds again, the conversation's outputs project (OPEND-6755). Without it a conversation with no
   * project the person may write mounts none, and the Agent has nowhere to save what it makes.
   */
  outputsProject?: (chatId: string) => Promise<string>;
  log?: (message: string, detail: Record<string, unknown>) => void;
  deadlineMs?: number;
};

type SessionReason = 'first' | 'retry' | 'restarted' | 'upgraded' | 'missing';

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

// Preserve explicit Pilot rejections on session creation, reuse and attachment mounts.
// The turn handler already distinguishes them from a transport outage.
function sessionRequestError(error: unknown): PilotSessionError {
  const code = errorCode(error);
  // Only the SDK can tell an all-429 retry sequence from a lost write receipt.
  // Use its hint for guidance only. Keep the original error and recovery state.
  const sdk = error as { uncertain?: unknown; rejectionCode?: unknown } | null;
  const throttled = code === 'result_uncertain' && sdk?.uncertain === true && sdk.rejectionCode === 'rate_limited';
  switch (throttled ? 'rate_limited' : code) {
    case 'model_not_entitled':
      return new PilotSessionError('model_not_entitled', "The account's plan does not include the selected cloud model.", { cause: error });
    case 'insufficient_balance':
    case 'quota_exceeded':
      return new PilotSessionError('quota_exceeded', 'The account has used up its cloud model balance or plan quota.', { cause: error });
    case 'rate_limited':
      return new PilotSessionError('rate_limited', 'The cloud Agent is receiving too many requests.', { cause: error });
    default:
      return new PilotSessionError('pilot_unavailable', 'The cloud Agent is unavailable.', { cause: error });
  }
}

/** The game store rejects a missing or malformed game ID with a `GameError`, which carries an HTTP status. */
function isGameStoreError(error: unknown): error is Error & { status: number } {
  return error instanceof Error && typeof (error as { status?: unknown }).status === 'number';
}

async function storeGame(workspaceDir: string, gameId: string): Promise<PilotSessionGame> {
  const { gameProjectsFor } = await import('../../../game-projects.ts');
  const games = gameProjectsFor(workspaceDir);
  const located = await games.locate(gameId, true);
  const project = await games.shelfProject(located.resolvedId);
  return { gameId: located.resolvedId, ...(project ? { shelfProjectId: project.projectId } : {}) };
}

function mountOf(project: ChatProjectRecord): SuperAgentPilotMount | undefined {
  return project.shelfProjectId ? { projectId: project.projectId, shelfProjectId: project.shelfProjectId, access: project.access } : undefined;
}

function sameMount(a: SuperAgentPilotMount, b: SuperAgentPilotMount): boolean {
  return a.projectId === b.projectId && a.shelfProjectId === b.shelfProjectId && a.access === b.access;
}

/** Whether a project the session mounted must now be mounted differently, which a running session cannot change. */
function remountNeeded(current: readonly SuperAgentPilotMount[], projects: readonly ChatProjectRecord[]): boolean {
  return projects.some(project => {
    const mount = mountOf(project);
    return mount !== undefined && current.some(item => item.projectId === mount.projectId && !sameMount(item, mount));
  });
}

function sameMounts(a: readonly SuperAgentPilotMount[] | undefined, b: readonly SuperAgentPilotMount[]): boolean {
  return a?.length === b.length && a.every(mount => b.some(other => sameMount(mount, other)));
}

/** Whether the session was created with the current instructions and Skills package. */
function currentSetup(record: SuperAgentPilotSession, skills: PilotSkills | undefined): boolean {
  return record.instructionsVersion === PILOT_INSTRUCTIONS_VERSION && record.skillsVersion === skills?.version;
}

/** Whether Pilot reports `mount` where the contract puts it. */
function reportsMount(reported: readonly SessionMountSnapshot[], mount: SuperAgentPilotMount): boolean {
  const path = projectMountPath(mount.projectId, mount.access);
  return reported.some(item => item.name === mount.projectId && item.shelfProjectId === mount.shelfProjectId
    && item.path === path && item.writable === (mount.access === 'rw'));
}

/**
 * Legacy single-project Pilot responses omit `status.mounts` and report only `status.project.shelfProjectId`
 * for a single writable project mount. Accept that fallback only when `status.mounts` is absent and the
 * sole expected mount is writable with the exact same `shelfProjectId`.
 */
function matchesLegacyProjectBinding(
  status: { readonly mounts?: readonly SessionMountSnapshot[]; readonly project?: { readonly shelfProjectId?: unknown } | null },
  expected: readonly SuperAgentPilotMount[],
): boolean {
  if (status.mounts !== undefined) return false;
  if (expected.length !== 1) return false;
  const [only] = expected;
  if (only.access !== 'rw') return false;
  const reportedShelfId = status.project?.shelfProjectId;
  return typeof reportedShelfId === 'string' && reportedShelfId === only.shelfProjectId;
}

/**
 * Checks that Pilot mounted each expected project where the contract says, and returns every mount Pilot reports.
 * Pilot is asked only when a project is expected or `always` is set.
 */
async function verifyMounts(
  client: PilotSessionsClient,
  sessionId: string,
  expected: readonly SuperAgentPilotMount[],
  signal: AbortSignal,
  always = false,
): Promise<SessionMountSnapshot[]> {
  if (!expected.length && !always) return [];
  const status = await observePilotRequest('get_session', () => client.getSession(sessionId, signal));
  if (status.sessionId !== sessionId) {
    throw new PilotSessionError('project_binding_unverified', 'The cloud Agent could not confirm the projects mounted for this conversation.');
  }
  const legacyStatus = status as typeof status & { readonly project?: { readonly shelfProjectId?: unknown } | null };
  if (Array.isArray(status.mounts)) {
    if (!expected.every(mount => reportsMount(status.mounts, mount))) {
      throw new PilotSessionError('project_binding_unverified', 'The cloud Agent could not confirm the projects mounted for this conversation.');
    }
    return status.mounts;
  }
  if (expected.length === 0 || matchesLegacyProjectBinding(legacyStatus, expected)) {
    return [];
  }
  throw new PilotSessionError('project_binding_unverified', 'The cloud Agent could not confirm the projects mounted for this conversation.');
}

/** Whether Pilot no longer has the session; false when it has it or cannot say. */
async function sessionGone(client: PilotSessionsClient, sessionId: string, signal: AbortSignal): Promise<boolean> {
  try {
    const status = await observePilotRequest('get_session', () => client.getSession(sessionId, signal));
    return status.sessionId !== sessionId;
  } catch (error) {
    return errorCode(error) === 'not_found';
  }
}

/**
 * What OpenGame asks Pilot to mount and how Pilot reports it. The directory is named after the project, never its
 * Shelf ID (OPEND-6489).
 */
export type { PilotProjectMount, PilotProjectMountInput };

/**
 * Mounts one of the conversation's projects into its running Pilot session and checks Pilot mounted it where the
 * contract says: `/workspace/projects/<id>/` writable or `/workspace/refs/<id>/` read-only.
 */
export async function mountSessionProject(
  client: Pick<PilotClient, 'mountProject'>,
  sessionId: string,
  project: Pick<ChatProjectRecord, 'projectId' | 'shelfProjectId' | 'access'>,
  signal?: AbortSignal,
  /** Mounts the project again over the session's mount of it, so a read-only mount shows the project's latest files. */
  remount = false,
): Promise<PilotProjectMount> {
  if (!project.shelfProjectId) {
    throw new PilotSessionError('project_binding_unverified', 'This project is not kept in Shelf, so it cannot be mounted.');
  }
  const input: PilotProjectMountInput = { shelfProjectId: project.shelfProjectId, name: project.projectId, access: project.access };
  const mount = await observePilotRequest('mount_project', () =>
    client.mountProject(sessionId, remount ? { ...input, remount } : input, signal));
  if (
    mount?.name !== input.name || mount.shelfProjectId !== input.shelfProjectId
    || mount.path !== projectMountPath(input.name, input.access) || mount.writable !== (input.access === 'rw')
  ) {
    throw new PilotSessionError('project_binding_unverified', 'The cloud Agent could not confirm where the project was mounted.');
  }
  return mount;
}

/** Pass every mountable project of the conversation so the Pilot sandbox mounts them. */
function sessionConfig(
  model: { provider: string; id: string },
  instructions: string,
  mounts: readonly SuperAgentPilotMount[],
  skills: PilotSkills | undefined,
  mcpUrl: string | undefined,
): SessionConfig {
  return {
    modelProvider: model.provider,
    modelId: model.id,
    instructions,
    ...(mounts.length
      ? { projects: mounts.map(mount => ({ shelfProjectId: mount.shelfProjectId, name: mount.projectId, access: mount.access })) }
      : {}),
    ...(skills ? { skills: [{ resourceId: skills.resourceId, version: skills.version }] } : {}),
    ...(mcpUrl ? { mcp: { url: mcpUrl } } : {}),
  };
}

/** The Pilot create request ID of a conversation's session number. */
export function pilotSessionRequestId(chatId: string, seq: number): string {
  return `og-chat:${chatId}:${seq}`;
}

export function createPilotSessions(deps: PilotSessionsDeps): PilotSessions {
  const getClient = deps.client ?? pilotClient;
  const locateGame = deps.locateGame ?? (gameId => storeGame(deps.workspaceDir, gameId));
  const locateDesign = deps.locateDesign ?? (projectId => designProjectsFor(deps.workspaceDir).shelfProject(projectId));
  const log = deps.log ?? ((message, detail) => console.info(`[pilot-sessions] ${message}`, detail));
  const deadlineMs = deps.deadlineMs ?? PILOT_SESSION_DEADLINE_MS;
  const projectStore = deps.projects ?? chatProjectStoreFor(deps.workspaceDir);
  const canWrite = deps.canWrite ?? pilotWriteAccessFor(deps.workspaceDir);
  const env = deps.env ?? runtimeEnv;

  function requireClient(): PilotSessionsClient {
    const client = getClient();
    if (!client) throw new PilotSessionError('not_configured', 'The cloud Agent is not configured.');
    return client;
  }

  function sessionModel(chat: SuperAgentChat): { provider: string; id: string } {
    const model = chat.model ? splitModelValue(chat.model) : null;
    if (!model) throw new PilotSessionError('model_unavailable', 'The conversation has no cloud model.');
    return model;
  }

  async function findGame(gameId: string, strict: boolean): Promise<PilotSessionGame | undefined> {
    try {
      return await locateGame(gameId);
    } catch (error) {
      if (!isGameStoreError(error)) throw error;
      if (error.status === 409) {
        throw new PilotSessionError('project_binding_unverified', 'Could not verify the Shelf project for this workspace game.', { cause: error });
      }
      if (!strict) return undefined;
      throw new PilotSessionError('game_not_found', "Could not find this conversation's game.", { cause: error });
    }
  }

  /**
   * The game this turn works on: the game attached to the turn's message (directly, or as the game of a preview
   * annotation or its errors), else the currently visible game artifact (`chat.activeArtifactId`), else the game
   * the session is bound to, else the latest game the conversation produced. Attached and bound games must exist
   * in this workspace.
   */
  async function turnGame(turn: PilotTurn): Promise<PilotSessionGame | undefined> {
    const { chat } = turn;
    const message = turn.turnUserMessageId ? chat.messages.find(item => item.id === turn.turnUserMessageId) : undefined;
    const attached = attachedGameId(message?.attachments);
    if (attached) return findGame(attached, true);
    const activeArtifact = chat.activeArtifactId
      ? chat.artifacts.find(item => item.id === chat.activeArtifactId)
      : undefined;
    if (activeArtifact?.kind === 'game-project' && activeArtifact.projectId) {
      const visibleGame = await findGame(activeArtifact.projectId, false);
      if (visibleGame) return visibleGame;
    }
    const bound = chat.remote?.session?.gameId;
    if (bound) return findGame(bound, true);
    const produced = chat.artifacts.findLast(item => item.kind === 'game-project' && item.projectId);
    return produced?.projectId ? findGame(produced.projectId, false) : undefined;
  }

  async function mayWrite(): Promise<boolean> {
    if (!canWrite) return true;
    try {
      return await canWrite();
    } catch (error) {
      throw new PilotSessionError('pilot_unavailable', 'Could not check access to this workspace.', { cause: error });
    }
  }

  /** The design projects attached to the turn's message, with their Shelf projects; each must exist in this workspace. */
  async function attachedDesigns(turn: PilotTurn): Promise<Array<{ projectId: string; shelfProjectId?: string }>> {
    const message = turn.turnUserMessageId ? turn.chat.messages.find(item => item.id === turn.turnUserMessageId) : undefined;
    const ids = [...new Set((message?.attachments ?? []).flatMap(item => item.kind === 'design-project' && item.id ? [item.id] : []))];
    return Promise.all(ids.map(async projectId => {
      let shelfProjectId: string | undefined;
      try {
        shelfProjectId = await locateDesign(projectId);
      } catch (error) {
        throw new PilotSessionError('project_not_found', 'An attached design project no longer exists. Remove it and send again.', { cause: error });
      }
      return { projectId, ...(shelfProjectId ? { shelfProjectId } : {}) };
    }));
  }

  /**
   * The conversation's projects, after recording the turn's game and attached design and Motion projects as ones
   * the conversation edits. For a person who can no longer write (a viewer, OPEND-6489) every project is mounted
   * read-only; the table keeps its access.
   */
  async function conversationProjects(turn: PilotTurn, game: PilotSessionGame | undefined): Promise<{ projects: ChatProjectRecord[]; writable: boolean }> {
    if (game) {
      await projectStore.add(turn.chat.id, {
        studio: 'game',
        projectId: game.gameId,
        ...(game.shelfProjectId ? { shelfProjectId: game.shelfProjectId } : {}),
        access: 'rw',
      });
    }
    for (const design of await attachedDesigns(turn)) {
      await projectStore.add(turn.chat.id, { studio: 'design', ...design, access: 'rw' });
    }
    // Attached Motion projects were checked when the turn started (OPEND-6673). They stay in the cloud workspace, so
    // they are recorded without a Shelf project and never mounted; the turn context lists them for the Motion tools.
    const message = turn.turnUserMessageId ? turn.chat.messages.find(item => item.id === turn.turnUserMessageId) : undefined;
    for (const projectId of attachedMotionProjectIds(message?.attachments)) {
      await projectStore.add(turn.chat.id, { studio: 'motion', projectId, access: 'rw' });
    }
    const projects = await projectStore.list(turn.chat.id);
    const writable = await mayWrite();
    return { projects: writable ? projects : projects.map(project => ({ ...project, access: 'ro' as const })), writable };
  }

  /**
   * The conversation's outputs mount (OPEND-6755). Writable when the person may write and no project of the
   * conversation is mounted writable, so the Agent has one place to save what it makes; the project is then created
   * on first need and its ID kept with the conversation. Otherwise a project made earlier is mounted read-only, so
   * the Agent can still read those files. When the project cannot be created by the turn's deadline the turn goes on
   * without it.
   */
  async function outputsMount(turn: PilotTurn, projects: readonly ChatProjectRecord[], writable: boolean): Promise<SuperAgentPilotMount | undefined> {
    const { chat } = turn;
    let shelfProjectId = chat.remote?.outputsShelfProjectId;
    if (!writable || !deps.outputsProject || projects.some(project => mountOf(project)?.access === 'rw')) {
      return shelfProjectId ? { projectId: OUTPUTS_MOUNT, shelfProjectId, access: 'ro' } : undefined;
    }
    if (!shelfProjectId) {
      const deadline = turnDeadline(turn);
      try {
        shelfProjectId = await Promise.race([
          deps.outputsProject(chat.id),
          new Promise<never>((_, reject) => {
            if (deadline.aborted) reject(deadline.reason);
            deadline.addEventListener('abort', () => reject(deadline.reason), { once: true });
          }),
        ]);
      } catch (error) {
        turn.abortController?.signal.throwIfAborted();
        log('Could not create the conversation outputs project', { chatId: chat.id, error: (error as Error)?.message ?? null });
        return undefined;
      }
      chat.remote = { ...chat.remote, outputsShelfProjectId: shelfProjectId };
      await deps.persist(turn);
    }
    return { projectId: OUTPUTS_MOUNT, shelfProjectId, access: 'rw' };
  }

  function turnDeadline(turn: PilotTurn): AbortSignal {
    const timeout = AbortSignal.timeout(deadlineMs);
    const signal = turn.abortController?.signal;
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  async function create(
    turn: PilotTurn,
    game: PilotSessionGame | undefined,
    projects: ChatProjectRecord[],
    outputs: SuperAgentPilotMount | undefined,
    reason: SessionReason,
  ): Promise<PilotSession> {
    const { chat } = turn;
    const client = requireClient();
    const model = sessionModel(chat);
    // Passed as fallback instructions when no Prism package is bound or an older version omits `instructions`;
    // Pilot replaces this with `pkg.instructions.content` whenever the pinned Prism version provides it.
    const instructions = buildPilotInstructions();
    const previous = chat.remote?.session;
    // The attachments project is not one of the conversation's projects; a new session keeps it mounted, so files
    // attached in earlier turns stay where the conversation says they are.
    const mounts = [
      ...projects.flatMap(project => mountOf(project) ?? []),
      ...(previous?.mounts ?? []).filter(mount => mount.projectId === ATTACHMENTS_MOUNT),
      ...(outputs ? [outputs] : []),
    ];
    const skills = effectivePilotSkills(deps.skills, chat, env);
    const resend = reason === 'retry'
      && previous?.pendingRequestId !== undefined
      && sameMounts(previous.mounts, mounts)
      && previous.modelProvider === model.provider
      && previous.modelId === model.id
      && currentSetup(previous, skills);
    let seq = resend ? previous.seq : (previous?.seq ?? 0) + 1;
    const signal = turn.abortController?.signal;
    const deadline = turnDeadline(turn);

    for (let attempt = 0; ; attempt += 1) {
      deadline.throwIfAborted();
      const requestId = pilotSessionRequestId(chat.id, seq);
      const record: SuperAgentPilotSession = {
        seq,
        ...(game ? { gameId: game.gameId } : {}),
        ...(game?.shelfProjectId ? { shelfProjectId: game.shelfProjectId } : {}),
        modelProvider: model.provider,
        modelId: model.id,
        instructionsVersion: PILOT_INSTRUCTIONS_VERSION,
        ...(skills ? { skillsVersion: skills.version } : {}),
        mounts,
        pendingRequestId: requestId,
      };
      // Record the request before calling Pilot, so a lost answer is retried with the same ID.
      chat.threadId = undefined;
      chat.remote = { ...chat.remote, session: record };
      await (deps.record ? deps.record(turn) : deps.persist(turn));
      let receivedSession = false;
      try {
        deadline.throwIfAborted();
        const { sessionId } = await observePilotRequest('create_session', () =>
          client
            .createSession(sessionConfig(model, instructions, mounts, skills, deps.mcpUrl), requestId)
            .execute(deadline),
        );
        receivedSession = true;
        await verifyMounts(client, sessionId, mounts, deadline);
        delete record.pendingRequestId;
        chat.threadId = sessionId;
        await deps.persist(turn);
        log('Pilot session created', {
          chatId: chat.id,
          seq,
          sessionId,
          reason,
          model: `${model.provider}/${model.id}`,
          gameId: game?.gameId ?? null,
          mounts: mounts.length,
          skillsVersion: skills?.version ?? null,
        });
        return { sessionId, fresh: true, ...(game ? { game } : {}), projects, ...(outputs ? { outputs: outputs.access } : {}) };
      } catch (error) {
        signal?.throwIfAborted();
        const code = errorCode(error);
        // The ID was used with other parameters (for example after an instructions change): take the next number once.
        if (code === 'request_conflict' && attempt === 0) {
          seq += 1;
          continue;
        }
        log('Pilot session not created', { chatId: chat.id, seq, reason, code: code ?? null });
        // A refusal during verification or replay cannot rule out an earlier successful create.
        const newRequest = !resend || attempt > 0;
        const rejectedCreate = newRequest && !receivedSession && (error as { uncertain?: unknown } | null)?.uncertain !== true
          && (code === 'unknown_model' || code === 'model_not_entitled' || code === 'quota_exceeded' || code === 'insufficient_balance');
        if (rejectedCreate || code === 'project_binding_unverified' || (mounts.length > 0 && code === 'not_found')) {
          // A deduplicated create would return the same unusable result after Pilot is upgraded or the plan changes.
          delete record.pendingRequestId;
          await deps.persist(turn);
        }
        if (error instanceof PilotSessionError) throw error;
        if (code === 'unknown_model') {
          throw new PilotSessionError('model_unavailable', 'The selected cloud model is unavailable.', { cause: error });
        }
        // Pilot could not fetch the pinned Skills package and has no cached copy; retrying later can succeed.
        if (code === 'skill_publication_unavailable') {
          throw new PilotSessionError('skills_unavailable', 'The cloud Agent could not load the Skills.', { cause: error });
        }
        if (code === 'workspace_forbidden') {
          throw new PilotSessionError('no_workspace_access', 'This account cannot use the cloud Agent in this workspace.', { cause: error });
        }
        if (code === 'invalid_address' || code === 'invalid_options') {
          throw new PilotSessionError('not_configured', 'The cloud Agent is not configured.', { cause: error });
        }
        throw sessionRequestError(error);
      }
    }
  }

  async function rebuildSession(turn: PilotTurn): Promise<PilotSession> {
    const game = await turnGame(turn);
    const { projects, writable } = await conversationProjects(turn, game);
    const session = await create(turn, game, projects, await outputsMount(turn, projects, writable), 'missing');
    turn.chat.messages.push({
      id: randomUUID(),
      role: 'assistant',
      text: PILOT_SESSION_RESTARTED_NOTICE,
      createdAt: Date.now(),
      status: 'completed',
    });
    await deps.persist(turn);
    return session;
  }

  return {
    async ensureSession(turn) {
      const client = requireClient();
      const { chat } = turn;
      const game = await turnGame(turn);
      const { projects, writable } = await conversationProjects(turn, game);
      const outputs = await outputsMount(turn, projects, writable);
      const skills = effectivePilotSkills(deps.skills, chat, env);
      const current = chat.remote?.session;
      // A project mounted with other access (the person lost or regained write access) needs a new session. So does
      // an outputs mount whose access changed: writable beside a writable project it would leave Pilot two places to
      // save media.
      const currentOutputs = current?.mounts?.find(mount => mount.projectId === OUTPUTS_MOUNT);
      if (
        chat.threadId && current && !current.pendingRequestId && current.mounts && currentSetup(current, skills)
        && !remountNeeded(current.mounts, projects)
        && (!currentOutputs || (outputs !== undefined && sameMount(currentOutputs, outputs)))
      ) {
        const sessionId = chat.threadId;
        const signal = turn.abortController?.signal;
        try {
          const deadline = turnDeadline(turn);
          const added = projects.flatMap(project => {
            const mount = mountOf(project);
            return mount && !current.mounts!.some(item => sameMount(item, mount)) ? [{ project: mount, mount }] : [];
          });
          if (outputs && !current.mounts.some(item => sameMount(item, outputs))) added.push({ project: outputs, mount: outputs });
          const reported = await verifyMounts(client, sessionId, current.mounts, deadline, added.length > 0);
          // Projects the conversation took on since the session started are mounted into the running session. A game
          // the Agent created during a turn was mounted then, by another process: record it instead of mounting it again.
          for (const { project, mount } of added) {
            if (!reportsMount(reported, mount)) await mountSessionProject(client, sessionId, project, deadline);
            current.mounts = [...current.mounts, mount];
            await deps.persist(turn);
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (errorCode(error) === 'not_found') return rebuildSession(turn);
          if (error instanceof PilotSessionError) {
            chat.threadId = undefined;
            await deps.persist(turn);
            throw error;
          }
          throw sessionRequestError(error);
        }
        if (current.gameId !== game?.gameId || current.shelfProjectId !== game?.shelfProjectId) {
          current.gameId = game?.gameId;
          current.shelfProjectId = game?.shelfProjectId;
          if (!current.gameId) delete current.gameId;
          if (!current.shelfProjectId) delete current.shelfProjectId;
          await deps.persist(turn);
        }
        return { sessionId, fresh: false, ...(game ? { game } : {}), projects, ...(outputs ? { outputs: outputs.access } : {}) };
      }
      const reason: SessionReason = !current
        ? 'first'
        : current.pendingRequestId
          ? 'retry'
          : !currentSetup(current, skills) || !current.mounts ? 'upgraded' : 'restarted';
      return create(turn, game, projects, outputs, reason);
    },

    rebuildSession,

    async mountAttachments(turn, session, shelfProjectId) {
      const current = turn.chat.remote?.session;
      const mount: SuperAgentPilotMount = { projectId: ATTACHMENTS_MOUNT, shelfProjectId, access: 'ro' };
      const mounted = current?.mounts?.some(item => item.projectId === ATTACHMENTS_MOUNT) ?? false;
      const client = requireClient();
      const signal = turn.abortController?.signal;
      const deadline = turnDeadline(turn);
      try {
        try {
          await mountSessionProject(client, session.sessionId, mount, deadline, mounted);
        } catch (error) {
          // Pilot has it mounted although the record lost it (a write that failed): mount it again over that one.
          if (mounted || errorCode(error) !== 'mount_conflict') throw error;
          await mountSessionProject(client, session.sessionId, mount, deadline, true);
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof PilotSessionError) throw error;
        // Pilot answers not_found for a session it no longer has and for a project it cannot find: ask which.
        if (errorCode(error) === 'not_found' && await sessionGone(client, session.sessionId, deadline)) {
          throw new PilotSessionError('session_missing', 'The cloud Agent no longer has this session.', { cause: error });
        }
        throw sessionRequestError(error);
      }
      if (current && !current.mounts?.some(item => sameMount(item, mount))) {
        current.mounts = [...(current.mounts ?? []).filter(item => item.projectId !== ATTACHMENTS_MOUNT), mount];
        await deps.persist(turn);
      }
    },

    async sessionSummary(turn) {
      try {
        const { chat } = turn;
        const messages = chat.messages.filter(item => item.id !== turn.turnUserMessageId
          && !(item.role === 'assistant' && item.text === PILOT_SESSION_RESTARTED_NOTICE));
        const hasHistory = Boolean(chat.compactedSummary?.trim())
          || messages.some(item => (item.role === 'user' || item.role === 'assistant') && item.text.trim());
        return hasHistory ? conversationDigest({ ...chat, messages }) : '';
      } catch {
        return '';
      }
    },

    createPilotClient() {
      return requireClient();
    },
  };
}

import { normalizeDesignScenario, type DesignScenarioId } from '../../shared/design-project.ts';
import { gamePropPalettes } from '../../shared/game-prop-palettes.ts';
import type { GameRuntimeKitId } from '../../shared/game-runtime-kit.ts';
import { gameTools } from '../../shared/game-tools.ts';
import {
  assertProjectWriteMetaFieldScope,
  getKernelTool,
  inferGameTuneSubAction,
  normalizeGameKernelArgs,
  type KernelToolDefinition,
} from '../../shared/opendesign-kernel-tools.ts';
import { normalizeToolInput, validateInput } from '../../shared/phase1-tools.ts';
import { ToolInputError } from '../../shared/tool-input-error.ts';
import { CloudError } from '../contracts/errors.ts';

type Args = Record<string, unknown>;

function buildScopedKernelTool(
  name: string,
  description: string,
  fields: readonly string[],
  selectors: Record<string, readonly string[]> = {},
  options: {
    studios?: readonly string[];
    includeProjectId?: boolean;
    projectIdRequired?: boolean;
    compactParams?: boolean;
    requiredExtra?: readonly string[];
  } = {},
): KernelToolDefinition {
  const tool = getKernelTool(name)!;
  const source = tool.inputSchema.properties as Args;
  const properties: Args = Object.fromEntries(fields.map(key => [key, source[key]]));
  if (options.compactParams) {
    properties.params = { type: 'object', additionalProperties: true };
  }
  if (options.studios) {
    properties.studio = { enum: [...options.studios] };
  }
  if (options.includeProjectId ?? true) {
    properties.projectId = source.projectId;
  }
  for (const [key, values] of Object.entries(selectors)) {
    properties[key] = { enum: [...values] };
  }
  const required = [
    ...(options.studios && !(options.requiredExtra && options.requiredExtra.includes('studio_optional')) ? ['studio'] : []),
    ...(options.projectIdRequired ? ['projectId'] : []),
    ...Object.keys(selectors),
    ...(options.requiredExtra?.filter(key => key !== 'studio_optional') ?? []),
  ];
  return {
    ...tool,
    description,
    inputSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
  };
}

/**
 * Strict game-only schemas used to validate `studio="game"` calls in `pilotGameCreation` and `pilotGameOperation`
 * so game-specific action/field constraints stay exact while `pilotTurnKernelTools` unifies Game + Motion + Catalog.
 */
const gameScopedTools = [
  buildScopedKernelTool(
    'opendesign_project_read',
    'Read the current game and its file inventory.',
    [],
    { action: ['get'] },
    { studios: ['game'], projectIdRequired: true },
  ),
  buildScopedKernelTool(
    'opendesign_verify',
    'Validate or audit the current game revision. Play the game and run its logic in your sandbox.',
    ['params'],
    { verifier: ['validate', 'compliance'] },
    { studios: ['game'], projectIdRequired: true },
  ),
  buildScopedKernelTool(
    'opendesign_project_write',
    'Create a game, duplicate a mounted game, or update a game metadata or status.',
    ['status', 'title', 'genre', 'style', 'setting', 'orientation', 'playableAd', 'runtimeKits', 'params', 'prompt', 'requestId'],
    { action: ['create', 'duplicate', 'update_meta', 'set_status'] },
    { studios: ['game'], projectIdRequired: false },
  ),
  buildScopedKernelTool(
    'opendesign_studio_action',
    'Run an in-workspace game action.',
    [],
    { action: ['capture_cover', 'tune', 'customize', 'search_game_props', 'import_game_prop', 'trailer'] },
    { studios: ['game'], projectIdRequired: true, compactParams: true },
  ),
  buildScopedKernelTool(
    'opendesign_publish',
    'Publish the current game to its workspace market when requested.',
    [],
    { target: ['local_market'], action: ['publish'] },
    { studios: ['game'], projectIdRequired: true },
  ),
];

const gameToolsByName = new Map(gameScopedTools.map(tool => [tool.name, tool]));

// Like game get, design get accepts no fields from other studios or actions.
export const pilotDesignReadSchema = buildScopedKernelTool(
  'opendesign_project_read',
  'Read the mount of a design project in this conversation.',
  [],
  { action: ['get'] },
  { studios: ['design'], projectIdRequired: true },
).inputSchema;

/**
 * The 4 multimodal generation/discovery/job tools owned by Pilot's built-in session runtime.
 * Session MCP MUST NEVER expose these tool names so Pilot's built-ins take the raw names with zero `mcp__app__*` collision.
 */
export const PILOT_RESERVED_MEDIA_TOOL_NAMES: ReadonlySet<string> = new Set([
  'opendesign_discover',
  'opendesign_capability_run',
  'opendesign_job_read',
  'opendesign_job_write',
]);

/**
 * Unified OpenDesign Kernel v2 tools exposed on every cloud Pilot turn.
 * Exposes all 11 cloud-safe workspace Kernel v2 tools (15 base tools minus the 4 Pilot-owned built-in media/job tools)
 * while strictly excluding Pilot-owned media/job tools, local-only automation, BYOK setup, host FS import, and sandbox-mounted file read/write.
 */
export const pilotTurnKernelTools: readonly KernelToolDefinition[] = [
  buildScopedKernelTool(
    'opendesign_catalog',
    'Search or read templates, skills/styles, design systems, scenarios, craft references, and free 2D/3D/texture/audio game asset catalogs across Game, Design, and Motion studios. Filter by studio, query, scenario, or category; action=get returns compact metadata/summaries by default (pass referencePath to inspect a specific file, or referencePath="original" for original-game evidence).',
    ['id', 'query', 'scenario', 'category', 'referencePath', 'limit', 'cursor'],
    {
      kind: ['templates', 'skills', 'design_systems', 'scenarios', 'craft', 'models_2d', 'models_3d', 'textures', 'audio'],
      action: ['list', 'search', 'get'],
    },
    {
      studios: ['game', 'design', 'motion'],
      includeProjectId: false,
      requiredExtra: ['studio_optional'],
    },
  ),
  buildScopedKernelTool(
    'opendesign_project_read',
    'Read workspace projects without mutating state. Game: action=list lists mounted conversation games, action=get reads a mounted game and file inventory, action=versions returns current Shelf revision info. Design: action=get only, with projectId, returns the conversation mount and access. Motion: action=list|get|versions lists projects, reads metadata/files/exportJobId/workId, or lists saved versions.',
    ['sessionId', 'trashed', 'cursor', 'limit', 'exportJobId', 'workId', 'expectedRevision'],
    { action: ['get', 'list', 'versions'] },
    { studios: ['game', 'design', 'motion'], projectIdRequired: false },
  ),
  buildScopedKernelTool(
    'opendesign_file_read',
    'Read UTF-8 source files or list file inventory inside a workspace Motion project. Omit path to list files, or pass relative path with optional offset/length. Game and HTML files live directly under /workspace/projects/ instead.',
    ['path', 'offset', 'length'],
    {},
    { studios: ['motion'], projectIdRequired: true },
  ),
  buildScopedKernelTool(
    'opendesign_asset_read',
    'Read workspace library assets, pinned asset versions, and read-only Brand Kit listings. action=list searches workspace assets (source=upload|generated|game|render); action=get reads metadata and versions; action=read returns native image/audio preview blocks (or video contact sheets) at assetId/versionId.',
    ['assetId', 'versionId', 'kitId', 'modality', 'source', 'query', 'timestamps', 'offset', 'limit'],
    { action: ['list', 'get', 'read', 'brand_kit_list', 'brand_kit_get'] },
    { includeProjectId: false },
  ),
  buildScopedKernelTool(
    'opendesign_verify',
    'Validate or inspect a project. Game: verifier=validate (optional params.selfTestReport) or verifier=compliance checks the mounted game revision; run browser playtests and window.__omGame.runSelfTests() in your sandbox Chromium, and logic.js in Node. Motion: verifier=info|lint inspects composition elements and tracks.',
    ['params'],
    { verifier: ['validate', 'compliance', 'lint', 'info'] },
    { studios: ['game', 'motion'], projectIdRequired: true },
  ),
  buildScopedKernelTool(
    'opendesign_project_write',
    'Create or update a Game, Design or Motion project. Game: create (requestId, prompt, title?, genre?, style?, orientation?, runtimeKits?; blank index.html by default), duplicate (requestId, projectId), update_meta (projectId, title?, description?, controls?, genre?, orientation?, params?: {cover, gameplayScreenshots, ads, i18n: {"zh-CN": {title, description, controls}}}), set_status (projectId, status). Design: create (requestId, title, scenario, templateId, designSystemId); edit files in the mounted directory. Motion: create (projectType, title, requirements, templateId, requestId), update_meta, duplicate, archive, restore, restore_version.',
    [
      'requestId',
      'expectedRevision',
      'expectedVersionId',
      'versionId',
      'status',
      'title',
      'description',
      'controls',
      'prompt',
      'genre',
      'style',
      'setting',
      'orientation',
      'playableAd',
      'runtimeKits',
      'projectType',
      'requirements',
      'namingLanguage',
      'sessionId',
      'templateId',
      'scenario',
      'designSystemId',
      'referenceVideoId',
      'referenceUrl',
      'params',
    ],
    { action: ['create', 'duplicate', 'update_meta', 'set_status', 'archive', 'restore', 'restore_version'] },
    { studios: ['game', 'design', 'motion'], projectIdRequired: false },
  ),
  buildScopedKernelTool(
    'opendesign_file_write',
    'Write UTF-8 source files into a workspace Motion project with requestId, expectedRevision, and expectedVersionId concurrency locks. Edit Game and HTML files directly in their mounted /workspace/projects/ directory instead.',
    ['requestId', 'expectedRevision', 'expectedVersionId', 'files', 'summary', 'params'],
    { action: ['write'] },
    {
      studios: ['motion'],
      projectIdRequired: true,
      requiredExtra: ['requestId', 'expectedRevision', 'expectedVersionId'],
    },
  ),
  buildScopedKernelTool(
    'opendesign_asset_write',
    'Mutate workspace library assets without paid generation. action=update renames, trashes/restores, or switches currentVersionId; action=import imports a library asset into a Motion project (assetId + optional params.versionId + params.projectId + requestId), registers mounted game assets (params.projectId + optional params.path/paths), or imports public HTTPS media (params.url + requestId); action=acquire_catalog installs game runtime kits (catalogId="game-kit:<id>" + params.projectId), opengame-kits 3D props (catalogId + params.projectId, optional params.palette), design systems (catalogId="design-system:<id>" + params.projectId), or CC0 catalog items.',
    ['requestId', 'assetId', 'kitId', 'operation', 'catalogId', 'dimension', 'name', 'params'],
    { action: ['import', 'update', 'acquire_catalog', 'brand_kit_write'] },
    { includeProjectId: false },
  ),
  buildScopedKernelTool(
    'opendesign_studio_action',
    'Run studio actions. Game: capture_cover; tune (params.subAction: get|apply_draft|propose_presets|commit|reset); customize (params.subAction: get|save—get returns ready-to-save customization; write <=4 MiB PNG/JPEG/WebP under assets/remix/, call get again for the new shelfRevision, then save with game-relative assets/remix/... paths); search_game_props; import_game_prop (params.catalogId, optional palette); trailer (params.subAction: start|status, optional params.mode; start runs in the background, poll status). Motion: export (MP4 request|record_review|cancel), canvas (ratio/fit), work_round (begin|complete_generation|record_display|record_review|open).',
    ['requestId'],
    {
      action: [
        'capture_cover',
        'tune',
        'customize',
        'search_game_props',
        'import_game_prop',
        'trailer',
        'export',
        'canvas',
        'work_round',
      ],
    },
    { studios: ['game', 'motion'], projectIdRequired: false, compactParams: true },
  ),
  buildScopedKernelTool(
    'opendesign_publish',
    'Publish or check publication status for a mounted game or design when explicitly requested. REDLINE: never auto-publish during drafting; validate first. target=local_market with action=publish publishes a game to its workspace market. target=cloud_web supports read-only action=status|deploy_status to inspect live HTTPS share status (creating, updating, or stopping public HTTPS links requires user confirmation in Studio\'s Publish/Share panel; WeChat Mini Game CLI is local-only and unavailable in cloud).',
    ['params'],
    { target: ['local_market', 'cloud_web'], action: ['publish', 'status', 'deploy_status'] },
    { studios: ['game', 'design'], projectIdRequired: true },
  ),
  buildScopedKernelTool(
    'opendesign_present',
    'Read-only host presentation adapter for Studio right-pane previews and workspace surfaces. target=artifact with studio+projectId (game, design, or motion) or assetId(+versionId) returns a live preview handoff and artifact payload; target=workspace_surface with surface=explore|templates|providers opens workspace discovery or sign-in/upgrade cards (pass entry with surface=providers).',
    ['sessionId', 'assetId', 'versionId', 'animation', 'surface', 'entry', 'presentation', 'embedded', 'expectedRevision', 'expectedVersionId'],
    { target: ['artifact', 'workspace_surface'] },
    {
      studios: ['game', 'design', 'motion'],
      includeProjectId: true,
      projectIdRequired: false,
      requiredExtra: ['studio_optional'],
    },
  ),
];

export const pilotTurnToolsByName = new Map(pilotTurnKernelTools.map(tool => [tool.name, tool]));

const retiredSandboxFileGuidance: Record<string, string> = {
  opendesign_file_read: 'Read the files directly in the project\'s mounted directory under /workspace/projects/.',
  opendesign_file_write: 'Edit the files directly in the project\'s mounted directory under /workspace/projects/.',
};

const retiredVerifiers: Record<string, string> = {
  playtest: 'Open index.html in the game\'s mounted directory in your sandbox browser and play it there.',
  simulate: 'Run logic.js in your sandbox with Node, or load it in the sandbox browser.',
};

const propOperations = ['search_game_props', 'import_game_prop'].map(action => {
  const read = action === 'search_game_props';
  return {
    name: 'openmotion_game_' + action,
    annotations: { readOnlyHint: read },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        ...(read
          ? { query: { type: 'string', maxLength: 200 } }
          : { catalogId: { type: 'string', maxLength: 256 }, palette: { enum: Object.keys(gamePropPalettes) } }),
      },
      required: read ? ['id'] : ['id', 'catalogId'],
      additionalProperties: false,
    },
  };
});
const gameOperations = new Map([...gameTools, ...propOperations].map(tool => [tool.name, tool]));

/** Throws a descriptive `ToolInputError` when an Agent attempts MCP file read/write on a sandbox-mounted studio. */
export function assertNotSandboxMountedFileTool(name: string, raw: Args): void {
  if (!Object.hasOwn(retiredSandboxFileGuidance, name)) return;
  if (raw.studio === 'game' || raw.studio === 'design') {
    throw new ToolInputError(
      `studio="${raw.studio}" is not available on ${name} in cloud. ${retiredSandboxFileGuidance[name]}`,
      'studio',
      'invalid_enum',
    );
  }
}

/** A game the Agent asks to create, or to copy from a game its conversation has mounted (OPEND-6489). */
export type PilotGameCreation = {
  action: 'create' | 'duplicate';
  requestId: string;
  sourceGameId?: string;
  fields?: {
    prompt?: string;
    title?: string;
    genre?: string;
    style?: string;
    setting?: string;
    orientation?: string;
    playableAd?: boolean;
    runtimeKits?: GameRuntimeKitId[];
  };
};

/** The create or duplicate request of a `studio="game"` `opendesign_project_write` call, or undefined for any other call. */
export function pilotGameCreation(name: string, raw: Args): PilotGameCreation | undefined {
  if (name !== 'opendesign_project_write' || raw.studio !== 'game' || (raw.action !== 'create' && raw.action !== 'duplicate')) {
    return undefined;
  }
  const input = normalizeGameKernelArgs(name, raw) as Args;
  assertProjectWriteMetaFieldScope(input);
  validateInput(gameToolsByName.get(name)!.inputSchema, input);
  const { studio: _studio, projectId, action, requestId, params, status, ...fields } = input;
  if (typeof requestId !== 'string') throw new ToolInputError(`requestId is required to ${action} a game.`, 'requestId', 'missing');
  if (params !== undefined || status !== undefined) {
    throw new ToolInputError(`Pass the ${action} fields at the top level; status and params are not used.`, 'params', 'invalid_combination');
  }
  if (action === 'duplicate') {
    if (typeof projectId !== 'string') throw new ToolInputError('Pass the game to copy as projectId.', 'projectId', 'missing');
    if (Object.keys(fields).length) throw new ToolInputError('duplicate copies the game as it is; update the copy afterwards.', 'action', 'invalid_combination');
    return { action, requestId, sourceGameId: projectId };
  }
  if (projectId !== undefined) throw new ToolInputError('create makes a new game; do not pass projectId.', 'projectId', 'invalid_combination');
  if (typeof fields.prompt !== 'string' && typeof fields.title !== 'string') {
    throw new ToolInputError('Describe the new game in prompt, or give it a title.', 'prompt', 'missing');
  }
  return { action: 'create', requestId, fields: fields as PilotGameCreation['fields'] };
}

/** A design project the Agent asks to create; it joins the conversation's projects and is mounted (OPEND-6489). */
export type PilotDesignCreation = {
  requestId: string;
  title?: string;
  scenario?: DesignScenarioId;
  templateId?: string;
  designSystemId?: string;
};

const DESIGN_CREATE_FIELDS = new Set(['studio', 'action', 'requestId', 'title', 'scenario', 'templateId', 'designSystemId']);

/**
 * The create request of a `studio="design"` `opendesign_project_write` call, or undefined for any other call. A cloud
 * design project is edited in its mounted directory, so creating it is the only design write.
 */
export function pilotDesignCreation(name: string, raw: Args): PilotDesignCreation | undefined {
  if (name !== 'opendesign_project_write' || raw.studio !== 'design') return undefined;
  if (raw.action !== 'create') {
    throw new ToolInputError('Design projects take only action="create"; edit the files in the mounted directory.', 'action', 'invalid_enum');
  }
  const extra = Object.keys(raw).find(key => !DESIGN_CREATE_FIELDS.has(key) && raw[key] !== undefined);
  if (extra) throw new ToolInputError(`${extra} is not used to create a design project.`, extra, 'invalid_combination');
  const normalizedScenario = normalizeDesignScenario(raw.scenario);
  const input = normalizedScenario !== undefined ? { ...raw, scenario: normalizedScenario } : raw;
  validateInput(pilotTurnToolsByName.get(name)!.inputSchema, input);
  const { requestId, title, scenario, templateId, designSystemId } = input;
  if (typeof requestId !== 'string') throw new ToolInputError('requestId is required to create a design project.', 'requestId', 'missing');
  return {
    requestId,
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof scenario === 'string' ? { scenario: scenario as DesignScenarioId } : {}),
    ...(typeof templateId === 'string' ? { templateId } : {}),
    ...(typeof designSystemId === 'string' ? { designSystemId } : {}),
  };
}

/**
 * Route a validated `studio="game"` Kernel operation to the existing revision-aware game bridge.
 * Whether the conversation may act on the named game is decided by the caller against mounted projects (OPEND-6489).
 */
export function pilotGameOperation(name: string, raw: Args) {
  assertNotSandboxMountedFileTool(name, raw);
  const tool = gameToolsByName.get(name);
  if (!tool) {
    throw new CloudError('NOT_FOUND', `MCP_TOOL_NOT_EXPOSED: ${name}`, { status: 404, applied: false });
  }
  const input = normalizeGameKernelArgs(name, raw) as Args;
  if (name === 'opendesign_project_write') {
    assertProjectWriteMetaFieldScope(input);
  }
  if (name === 'opendesign_verify' && typeof input.verifier === 'string' && Object.hasOwn(retiredVerifiers, input.verifier)) {
    throw new ToolInputError(`verifier="${input.verifier}" is not available in OpenGame cloud. ${retiredVerifiers[input.verifier]}`, 'verifier', 'invalid_enum');
  }
  validateInput(tool.inputSchema, input);
  const { studio, projectId, action, target: _target, verifier, params, ...fields } = input;
  if (studio !== 'game') {
    throw new ToolInputError(`${name} with target="${String(_target ?? '')}" is only supported for studio="game".`, 'studio', 'invalid_enum');
  }
  if (typeof projectId !== 'string') throw new ToolInputError('Pass the game as projectId.', 'projectId', 'missing');
  const gameId = projectId;
  const options = { ...(params as Args), ...fields };
  if (Object.hasOwn(options, 'id') || Object.hasOwn(options, 'projectId') || Object.hasOwn(options, 'studio')) {
    throw new ToolInputError('Pass the game identity as studio and projectId at the top level.', 'params', 'invalid_combination');
  }

  let operation: string;
  let result = (value: Args): Args => value;
  switch (name) {
    case 'opendesign_project_read':
      operation = 'get';
      result = value => ({ ...value, studio });
      break;
    case 'opendesign_verify':
      operation = verifier === 'compliance' ? 'compliance_audit' : String(verifier);
      break;
    case 'opendesign_project_write':
      operation = String(action);
      break;
    case 'opendesign_studio_action':
      operation = String(action);
      if (action === 'tune' || action === 'trailer') {
        const subAction = options.subAction ?? options.action ?? (action === 'tune' ? inferGameTuneSubAction(options) : undefined);
        if (options.action !== undefined && options.action !== subAction) {
          throw new ToolInputError(`Conflicting ${action} sub-actions.`, 'params', 'invalid_combination');
        }
        delete options.subAction;
        options.action = subAction;
      }
      break;
    case 'opendesign_publish':
      operation = 'publish';
      break;
    default:
      throw new Error('No Pilot game operation for ' + name);
  }
  const bridge = gameOperations.get('openmotion_game_' + operation)!;
  const args = normalizeToolInput(bridge.inputSchema, { ...options, id: gameId });
  validateInput(bridge.inputSchema, args);
  return { bridge, args, result, gameId };
}

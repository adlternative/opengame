import { publishApprovalMcpResult } from '../../shared/mcp-publish-approval.ts';
import type { PublishApprovals } from '../../shared/publish-approval.ts';
import { requireCloudPublishApproval } from '../services/publish-approval.ts';
import { PublishError } from '../../shared/wechat-publish.ts';
import { randomUUID } from 'node:crypto';
import { installMotionComponent, listMotionComponents, type MotionComponentFiles } from '../services/motion-component-registry.ts';
import { readFile } from 'node:fs/promises';
import { assetReadToolResult, type AssetReadResult } from '../../shared/asset-library.ts';
import { inlineVideoUri } from '../../shared/inline-video.ts';
import type { externalGameTools } from '../../shared/external-game-mcp.ts';
import { requireExternalGameAccess, type ExternalGameProjectTool } from '../services/external-game-projects.ts';
import { cloudPhase1Tools } from '../../shared/cloud-phase1-tools.ts';
import { queryHostedCommunityFeed } from '../services/game-community.ts';
import {
  assertNotSandboxMountedFileTool,
  pilotDesignCreation,
  pilotGameCreation,
  pilotGameOperation,
  pilotTurnToolsByName,
  type PilotDesignCreation,
  type PilotGameCreation,
} from './pilot-game-kernel.ts';
import {
  handlePilotAssetRead,
  handlePilotAssetWrite,
  handlePilotProjectReadExtra,
  handlePilotPresent,
  handlePilotPublishCloudWeb,
} from './pilot-kernel-extras.ts';
import {
  dispatchCloudCatalog,
  handleDesignCatalog,
  normalizeCloudCatalogArgs,
  normalizeMotionKernelArgs,
  preparePilotMotionOperation,
} from './pilot-motion-kernel.ts';
import { gameToolAnnotations } from '../../shared/game-tools.ts';
import {
  finalVideoTool,
  validateInput,
} from '../../shared/phase1-tools.ts';
import { cloudProjectArchiveImportInstructions } from '../../shared/project-archive.ts';
import { legacyToolName, publicToolName, publicToolResult } from '../../shared/public-names.mjs';
import { ToolInputError } from '../../shared/tool-input-error.ts';
import type { PilotShelfRevisions, PilotTurnClaims } from '../auth/pilot-turn-token.ts';
import type { CloudTrackingHandle } from '../cloud-tracking.ts';
import type { CloudTrackingBridgeActor } from '../../shared/cloud-tracking-bridge.ts';
import { identifyHost, type HostContext } from '../../tracking/host.ts';
import type { MediaGenerationEntrySurface } from '../../tracking/tool-fields.ts';
import type { MediaJobSubmissionContext } from '../routes/models.ts';
import { elapsedSecondsSince, recordMcpToolCall } from '../observability/metrics.ts';
import {
  canonicalV2TurnId,
  normalizeToolName,
  normalizeClientApp,
  sanitizeV2EntityId,
} from '../../tracking/v2/contract.ts';
import type {
  V2Caller,
  V2FailureCategory,
  V2Studio,
  V2ToolFailureCode,
  V2WorkType,
} from '../../tracking/v2/enums.ts';
import { mapGameChannelExportFormat } from '../routes/games/publication.ts';
import {
  assertWorkspaceWritable,
  hasMinRole,
  hasScope,
  isWriteScope,
  resolveAuthClientAppRaw,
  type AuthContext,
  type PatScope,
} from '../contracts/auth.ts';
import {
  CloudError,
  featureDeferredP2,
  isCloudError,
  type CloudErrorCode,
} from '../contracts/errors.ts';
import type { AppConfig } from '../infra/config.ts';
import {
  GatewayError,
  buildGatewayStatus,
  gatewayCallContextFromAuth,
  type PlatformModelGateway,
} from '../services/model-gateway.ts';
import type { CloudImportAssetsService } from './import-assets.ts';
import {
  TEMPLATE_PRESENTATION_TOOL_NAME,
  type McpTemplatePresentation,
} from './resources.ts';

// ---------------------------------------------------------------------------
// Injected Domain Service Ports (Wired to Wave 2B Services in Wave 2C)
// ---------------------------------------------------------------------------

export interface McpToolCallMeta {
  readonly clientName?: string;
}

export type CloudAssetIndexCall = { revisions: PilotShelfRevisions; checkJobId?: string } & (
  | { gameId: string; paths?: readonly string[]; outputPath?: never }
  | { outputPath: string; gameId?: never; paths?: never }
);

export interface McpDomainPorts {
  publishApprovals?: PublishApprovals;
  customizeGame?: (owner: { workspaceId: string; userId: string }, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  wechatPublish?: import('../services/wechat-cloud-publish.ts').WechatCloudPublishService;
  designPublication?: import('../services/design-web-publish.ts').DesignWebPublishService;
  motionPublication?: import('../services/motion-web-publish.ts').MotionWebPublishService;
  gamePublication?: import('../services/game-web-publish.ts').GameWebPublishService;
  componentFiles?: MotionComponentFiles;
  projects?: {
    getProject(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
    createProject(auth: AuthContext, args: Record<string, unknown>, meta?: McpToolCallMeta): Promise<Record<string, unknown>>;
    editProject(auth: AuthContext, args: Record<string, unknown>, meta?: McpToolCallMeta): Promise<Record<string, unknown>>;
    openPreview(auth: AuthContext, args: Record<string, unknown>, meta?: McpToolCallMeta): Promise<Record<string, unknown>>;
    manageProject(auth: AuthContext, args: Record<string, unknown>, meta?: McpToolCallMeta): Promise<Record<string, unknown>>;
  };
  versions?: {
    listVersions(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
    restoreVersion(auth: AuthContext, args: Record<string, unknown>, meta?: McpToolCallMeta): Promise<Record<string, unknown>>;
  };
  exports?: {
    exportRequest(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
    exportCancel(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  catalog?: {
    listTemplates(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
    getTemplate(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
    listSkills(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
    getSkill(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  assets?: {
    handleAssetsUse(
      auth: AuthContext,
      args: Record<string, unknown>,
      options: {
        compatAlias: boolean;
        entrySurface?: MediaGenerationEntrySurface;
        hostContext?: HostContext;
      },
    ): Promise<Record<string, unknown>>;
    importFromPublicUrl?(
      auth: AuthContext,
      input: {
        url: string;
        name: string;
        requestId: string;
        expectedModality?: 'image' | 'video' | 'audio';
        targetProjectId?: string;
        targetAssetId?: string;
        parentVersionId?: string;
      },
    ): Promise<Record<string, unknown>>;
  };
  archive?: {
    handleProjectArchive(auth: AuthContext, args: Record<string, unknown>, meta?: McpToolCallMeta): Promise<Record<string, unknown>>;
  };
  mediaJobs?: {
    handleMediaAction(
      auth: AuthContext,
      args: Record<string, unknown>,
      context?: MediaJobSubmissionContext,
    ): Promise<Record<string, unknown>>;
  };
  importGameProp?(auth: AuthContext, gameId: string, catalogId: unknown, palette?: unknown): Promise<Record<string, unknown>>;
  importAssets?: CloudImportAssetsService;
  gateway?: PlatformModelGateway;
  getWorkspaceDefaultModels?: (workspaceId: string) => Promise<Record<string, string | undefined>>;
  /**
   * Runs workspace game tools for the cloud Pilot Agent against the Shelf revision Pilot committed (OPEND-6188). The
   * conversation's project table decides which games the turn may read or write (OPEND-6489).
   */
  pilotGames?: {
    /** Throws an Error with numeric `status` (and optional string `code`) on failure. */
    callGameTool(
      claims: PilotTurnClaims,
      call: { gameId: string; name: string; args: Record<string, unknown>; write: boolean; revisions: PilotShelfRevisions },
      trackingActor?: CloudTrackingBridgeActor,
    ): Promise<unknown>;
    /** Creates or copies a game, records it for the conversation and mounts it into the Pilot session. */
    createGame(
      claims: PilotTurnClaims,
      call: PilotGameCreation,
      trackingActor?: CloudTrackingBridgeActor,
    ): Promise<unknown>;
    /** Creates a design project, records it for the conversation and mounts it into the Pilot session. */
    createDesign?(
      claims: PilotTurnClaims,
      call: PilotDesignCreation,
      trackingActor?: CloudTrackingBridgeActor,
    ): Promise<unknown>;
    /** Lists the games mounted in the current Pilot conversation. */
    listGames?(claims: PilotTurnClaims, options?: { limit?: number; cursor?: string }): Promise<Record<string, unknown>>;
    /** Returns current Shelf revision metadata for a mounted game. */
    getGameVersions?(
      claims: PilotTurnClaims,
      call: { gameId: string; revisions: PilotShelfRevisions },
    ): Promise<Record<string, unknown>>;
    /** Reads metadata for a design project mounted in the current Pilot conversation. */
    getDesign?(claims: PilotTurnClaims, projectId: string): Promise<Record<string, unknown>>;
    /** Applies a catalog design system directly into a mounted writable Design project in Shelf. */
    applyDesignSystem?(
      claims: PilotTurnClaims,
      call: {
        projectId: string;
        designSystemId: string;
        requestId?: string;
        expectedRevision?: string;
        revisions: PilotShelfRevisions;
      },
    ): Promise<Record<string, unknown>>;
    /** Indexes mounted game assets or a single conversation output in the workspace library. */
    indexGameAssets?(
      claims: PilotTurnClaims,
      call: CloudAssetIndexCall,
    ): Promise<Record<string, unknown>>;
  };
}

export interface McpDispatchContext {
  auth: AuthContext;
  boundSessionId?: string;
  boundProjectId?: string;
  clientInfo?: { name?: string; version?: string };
  supportsMcpAppsUi: boolean;
  skipMcpToolTracking?: boolean;
  clientName?: string;
  isInternalProbe?: boolean;
  traceId?: string;
  externalGame?: { definition: typeof externalGameTools[number]; call?: ExternalGameProjectTool };
  templatePresentation?: McpTemplatePresentation | null;
  renderTemplateRecommendations?: (
    presentation: McpTemplatePresentation,
    args: { templateIds: string[]; onboarding?: boolean; language?: string },
  ) => Record<string, unknown> & { recommendationId: string; onboarding?: boolean };
  onBindSelection?: (selection: { projectId: string; sessionId: string }) => Promise<void> | void;
  /** The Shelf revisions Pilot sent with this call; game tools of a Pilot turn read exactly these revisions. */
  shelfRevisions?: PilotShelfRevisions;
}

export interface McpToolCallResponse {
  [key: string]: unknown;
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; mimeType: string; data: string }
    | { type: 'audio'; mimeType: string; data: string }
  >;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

const DEFERRED_P2_DESIGN_TOOLS = new Set([
  'openmotion_design_project',
  'openmotion_design_edit',
  'openmotion_design_comments',
]);

function requireToolScopes(auth: AuthContext, scopes: readonly PatScope[]): void {
  if (scopes.some(isWriteScope)) {
    assertWorkspaceWritable(auth);
    if (!hasMinRole(auth, 'editor')) {
      throw new CloudError('FORBIDDEN', 'Workspace access is read-only for this role and does not permit write operations.', {
        status: 403,
        applied: false,
        details: { requiredRole: 'editor', actualRole: auth.role },
      });
    }
  }
  if (!hasScope(auth, 'mcp:tools')) {
    throw new CloudError('INSUFFICIENT_SCOPE', "Missing required scope 'mcp:tools'", {
      status: 403,
      applied: false,
      details: { requiredScope: 'mcp:tools' },
    });
  }
  for (const scope of scopes) {
    if (!hasScope(auth, scope)) {
      throw new CloudError('INSUFFICIENT_SCOPE', `Missing required scope '${scope}'`, {
        status: 403,
        applied: false,
        details: { requiredScope: scope },
      });
    }
  }
}

function cloudCodeForStatus(status: number): CloudErrorCode {
  switch (status) {
    case 401: return 'UNAUTHORIZED';
    case 403: return 'FORBIDDEN';
    case 404: return 'NOT_FOUND';
    case 409: return 'REVISION_CONFLICT';
    case 423: return 'GAME_LOCKED';
    case 429: return 'RATE_LIMITED';
    default: return status >= 500 ? 'SERVICE_UNAVAILABLE' : 'INVALID_ARGUMENT';
  }
}

/** Maps a game tool failure (an Error with numeric `status` and optional `code`) to a tool error. */
function pilotGameToolError(error: unknown): unknown {
  if (isCloudError(error) || error instanceof ToolInputError || !(error instanceof Error)) return error;
  const { status, code, applied } = error as Error & { status?: unknown; code?: unknown; applied?: unknown };
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) return error;
  // 503: the Shelf revision is not visible yet, or the game runtime is busy. Nothing ran; the call can be retried.
  const retryable = status === 503;
  return new CloudError(cloudCodeForStatus(status), error.message, {
    status,
    applied: typeof applied === 'boolean' ? applied : retryable || status < 500 ? false : 'unknown',
    details: {
      ...(typeof code === 'string' && code ? { legacyCode: code } : {}),
      ...(retryable ? { retryable: true } : {}),
    },
  });
}

export function formatErrorResult(error: unknown): McpToolCallResponse {
  if (error instanceof ToolInputError) {
    const payload = {
      error: {
        code: error.code,
        status: 400,
        message: error.message,
        invalid_field: error.invalid_field,
        validation_rule: error.validation_rule,
        applied: false,
      },
    };
    return {
      isError: true,
      content: [{ type: 'text', text: error.message }],
      structuredContent: payload,
    };
  }

  if (isCloudError(error)) {
    const legacyCode =
      typeof error.details?.legacyCode === 'string' ? error.details.legacyCode : undefined;
    const payload = {
      error: {
        code: legacyCode ?? error.code,
        status: error.status,
        message: error.message,
        applied: error.applied ?? false,
        ...(error.details ? { details: error.details } : {}),
      },
    };
    return {
      isError: true,
      content: [{ type: 'text', text: error.message }],
      structuredContent: payload,
    };
  }

  if (error instanceof GatewayError) {
    const payload = {
      error: {
        code: error.code,
        status: error.status ?? 502,
        message: error.message,
        retryable: error.retryable,
        outcomeUnknown: error.outcomeUnknown,
        applied: error.outcomeUnknown ? 'unknown' : false,
      },
    };
    return {
      isError: true,
      content: [{ type: 'text', text: error.message }],
      structuredContent: payload,
    };
  }

  const message = error instanceof Error ? error.message : 'Tool execution failed';
  const rawCode =
    (error as { code?: string })?.code ?? /^([A-Z][A-Z0-9_]+):?/.exec(message)?.[1] ?? 'TOOL_FAILED';
  const payload = {
    error: {
      code: rawCode,
      status: 500,
      message,
      applied: 'unknown',
    },
  };
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: payload,
  };
}

export class McpToolDispatcher {
  private readonly config: AppConfig;
  private readonly ports: McpDomainPorts;
  private readonly cloudTracking?: CloudTrackingHandle;
  private readonly phase1ByName: Map<string, ReturnType<typeof cloudPhase1Tools>[number]>;

  constructor(
    config: AppConfig,
    ports: McpDomainPorts,
    options?: { readonly cloudTracking?: CloudTrackingHandle },
  ) {
    this.config = config;
    this.ports = ports;
    this.cloudTracking = options?.cloudTracking;
    this.phase1ByName = new Map(cloudPhase1Tools(config.APP_PUBLIC_ORIGIN, Boolean(ports.wechatPublish), Boolean(ports.customizeGame)).map(tool => [tool.name, tool]));
  }

  get supportsGameCustomize() { return Boolean(this.ports.customizeGame); }
  get supportsWechatPublish() { return Boolean(this.ports.wechatPublish); }

  async dispatch(
    rawToolName: string,
    rawArgs: unknown,
    ctx: McpDispatchContext,
  ): Promise<McpToolCallResponse> {
    const startedAt = Date.now();
    const startNs = process.hrtime.bigint();
    const callId = randomUUID();
    const name = publicToolName(rawToolName);
    const argsObj =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? ({ ...(rawArgs as Record<string, unknown>) })
        : {};
    let accepted = false;

    const pilotTurn = ctx.auth.authMethod === 'pilot_turn' ? ctx.auth.pilotTurn : undefined;

    const classifyToolError = (
      error: unknown,
    ): { code: V2ToolFailureCode; category: V2FailureCategory } => {
      if (isCloudError(error)) {
        switch (error.code) {
          case 'INVALID_ARGUMENT':
          case 'INVALID_PATH':
            return { code: 'invalid_arguments', category: 'user' };
          case 'NOT_FOUND':
          case 'PROJECT_NOT_FOUND':
          case 'EXPORT_NOT_FOUND':
            return { code: 'not_found', category: 'user' };
          case 'UNAUTHORIZED':
            return { code: 'unauthorized', category: 'user' };
          case 'FORBIDDEN':
            return { code: 'forbidden', category: 'user' };
          case 'RATE_LIMITED':
            return { code: 'rate_limited', category: 'user' };
          case 'SERVICE_UNAVAILABLE':
          case 'STORAGE_ERROR':
            return { code: 'upstream_error', category: 'upstream' };
          default:
            return { code: 'execution_error', category: error.status >= 500 ? 'infra' : 'product' };
        }
      }
      if (error instanceof ToolInputError) {
        return { code: 'invalid_arguments', category: 'user' };
      }
      if (error instanceof GatewayError) {
        if (error.status === 402) return { code: 'insufficient_balance', category: 'user' };
        if (error.status === 429) return { code: 'rate_limited', category: 'user' };
        if (error.status === 403) return { code: 'policy_blocked', category: 'policy' };
        if (error.status === 408 || error.status === 504) return { code: 'timeout', category: 'upstream' };
        return { code: 'upstream_error', category: 'upstream' };
      }
      if (error instanceof PublishError) {
        return { code: 'execution_error', category: error.status >= 500 ? 'upstream' : 'user' };
      }
      return { code: 'internal_error', category: 'infra' };
    };

    // Kernel v2 calls name their studio; a cloud Pilot turn defaults game-scoped calls to the game studio (OPEND-6489).
    const isPilotGameCall = Boolean(
      pilotTurn
      && name !== 'opendesign_catalog'
      && name !== 'opendesign_asset_read'
      && name !== 'opendesign_asset_write'
      && !(name === 'opendesign_present' && argsObj.studio !== 'game')
      && (argsObj.studio ?? 'game') === 'game',
    );
    const traceId =
      ctx.traceId ??
      (typeof argsObj.requestId === 'string' ? sanitizeV2EntityId(argsObj.requestId) : undefined) ??
      callId;

    const emitToolFinished = (
      outcome: 'success' | 'failure',
      extra?: {
        replayed?: boolean;
        error?: unknown;
        failureCode?: V2ToolFailureCode;
        failureCategory?: V2FailureCategory;
        workId?: string;
        metricOutcome?: 'ok' | 'error';
      },
    ): void => {
      if (!ctx.skipMcpToolTracking) {
        recordMcpToolCall({
          tool: name,
          outcome: extra?.metricOutcome ?? (outcome === 'success' ? 'ok' : 'error'),
          durationSeconds: elapsedSecondsSince(startNs),
          knownTool: pilotTurnToolsByName.has(name),
        });
      }
      if (!this.cloudTracking || ctx.skipMcpToolTracking) return;
      const caller = pilotTurn ? ('own_agent' as const) : ('external_client' as const);
      const explicitClientName =
        typeof ctx.clientName === 'string' && ctx.clientName.trim()
          ? ctx.clientName.trim()
          : ctx.clientInfo?.name;
      const rawClient = resolveAuthClientAppRaw(ctx.auth, explicitClientName);
      const normalizedClient = caller === 'external_client' ? normalizeClientApp(rawClient) : undefined;
      const webPublishInput =
        (name === 'openmotion_assets_use' || name === 'openmotion_assets') &&
        argsObj.action === 'web_publish' &&
        argsObj.webPublish &&
        typeof argsObj.webPublish === 'object' &&
        !Array.isArray(argsObj.webPublish)
          ? (argsObj.webPublish as { targetKind?: unknown; targetId?: unknown })
          : undefined;
      const rawWorkId =
        extra?.workId ??
        (typeof argsObj.gameId === 'string' ? argsObj.gameId : undefined) ??
        (typeof argsObj.projectId === 'string' ? argsObj.projectId : undefined) ??
        (typeof webPublishInput?.targetId === 'string' ? webPublishInput.targetId : undefined) ??
        (typeof argsObj.templateId === 'string' ? argsObj.templateId : undefined) ??
        ((name === 'openmotion_game_get' ||
          (name === 'opendesign_catalog' &&
            (argsObj.kind === 'templates' || argsObj.kind === 'games'))) &&
        typeof argsObj.id === 'string'
          ? argsObj.id
          : undefined) ??
        ctx.boundProjectId;
      const workId = sanitizeV2EntityId(rawWorkId);
      const studioArg = typeof argsObj.studio === 'string' ? argsObj.studio : undefined;
      const isGameTool =
        isPilotGameCall ||
        Boolean(ctx.externalGame && ctx.externalGame.definition.name === name) ||
        name.startsWith('openmotion_game_') ||
        ((name === 'openmotion_assets_use' || name === 'openmotion_assets') &&
          (argsObj.action === 'search_game_props' ||
            argsObj.action === 'import_game_prop' ||
            webPublishInput?.targetKind === 'game'));
      const studio: V2Studio =
        studioArg === 'game' || studioArg === 'motion' || studioArg === 'design' || studioArg === 'super_agent'
          ? studioArg
          : isGameTool
            ? 'game'
            : name === 'openmotion_design_catalog' || webPublishInput?.targetKind === 'design'
              ? 'design'
              : 'motion';
      const workType: V2WorkType = workId
        ? studio === 'game'
          ? 'game'
          : studio === 'design'
            ? 'design'
            : 'motion'
        : 'none';
      const isProbe =
        Boolean(ctx.isInternalProbe) ||
        name === 'openmotion_health' ||
        name === 'opendesign_health' ||
        argsObj._probe === true;
      const errInfo =
        outcome === 'failure'
          ? extra?.failureCode && extra?.failureCategory
            ? { code: extra.failureCode, category: extra.failureCategory }
            : classifyToolError(extra?.error)
          : undefined;
      const canonicalToolName =
        name === 'opendesign_present' && argsObj.target === 'share'
          ? 'web_publish'
          : normalizeToolName(name || legacyToolName(name));

      this.cloudTracking.trackToolCallFinished(
        {
          accountId: ctx.auth.appUserId ?? ctx.auth.userId,
          workspaceId: ctx.auth.externalWorkspaceId ?? null,
          workspaceType: ctx.auth.workspaceType ?? 'personal',
          email: ctx.auth.email ?? null,
          studio,
          workType,
          surface: pilotTurn ? 'cloud_web' : 'external_mcp',
          traceId,
        },
        {
          tool_call_id: callId,
          ...(pilotTurn
            ? {
                ...(canonicalV2TurnId(pilotTurn.turnId) ? { turn_id: canonicalV2TurnId(pilotTurn.turnId) } : {}),
                chat_id: pilotTurn.chatId,
              }
            : {}),
          ...(workId ? { work_id: workId } : {}),
          tool_name: canonicalToolName,
          caller,
          ...(normalizedClient ? { client_app: normalizedClient.clientApp } : {}),
          ...(normalizedClient?.clientAppRaw ? { client_app_raw: normalizedClient.clientAppRaw } : {}),
          is_internal_probe: isProbe,
          outcome,
          ...(errInfo ? { failure_code: errInfo.code, failure_category: errInfo.category } : {}),
          duration_ms: Math.max(0, Date.now() - startedAt),
        },
      );
    };
    try {
      // Cloud Pilot turns run strictly against the unified OpenDesign Kernel v2 surface (`opendesign_*`):
      // Game operations run against the Shelf revision Pilot committed (OPEND-6188/OPEND-6489), Motion operations
      // run against workspace project/export services, and Catalog queries serve read-only Motion/Design/Game catalogs.
      if (pilotTurn) {
        const pilotToolDef = pilotTurnToolsByName.get(name);
        if (!pilotToolDef) {
          throw new CloudError('NOT_FOUND', `MCP_TOOL_NOT_EXPOSED: ${rawToolName}`, {
            status: 404,
            applied: false,
          });
        }

        if (name === 'opendesign_catalog') {
          const catalogInput = normalizeCloudCatalogArgs(argsObj) as Record<string, unknown>;
          validateInput(pilotToolDef.inputSchema, catalogInput);
          requireToolScopes(ctx.auth, ['projects:read']);
          accepted = true;
          const rawResult = await dispatchCloudCatalog(ctx.auth, this.ports, catalogInput);
          const result = publicToolResult(rawResult) as Record<string, unknown>;
          emitToolFinished('success');
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }

        const claims = { workspaceId: ctx.auth.workspaceId, userId: ctx.auth.userId, ...pilotTurn };

        if (name === 'opendesign_present') {
          accepted = true;
          const { result: rawResult, workId } = await handlePilotPresent(
            ctx,
            this.ports,
            this.config.APP_PUBLIC_ORIGIN,
            argsObj,
            claims,
            pilotGameToolError,
          );
          const result = publicToolResult(rawResult) as Record<string, unknown>;
          emitToolFinished('success', { ...(workId ? { workId } : {}) });
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }

        if (name === 'opendesign_asset_read') {
          accepted = true;
          const { result: rawResult, isMultimodalRead } = await handlePilotAssetRead(ctx, this.ports, argsObj);
          if (isMultimodalRead && Array.isArray(rawResult.content)) {
            emitToolFinished('success');
            return assetReadToolResult(rawResult as unknown as AssetReadResult) as McpToolCallResponse;
          }
          const result = publicToolResult(rawResult) as Record<string, unknown>;
          emitToolFinished('success');
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }

        if (name === 'opendesign_asset_write') {
          accepted = true;
          const { result: rawResult, workId } = await handlePilotAssetWrite(
            ctx,
            this.ports,
            argsObj,
            claims,
            pilotGameToolError,
          );
          const result = publicToolResult(rawResult) as Record<string, unknown>;
          emitToolFinished('success', {
            replayed: Boolean(result.replayed),
            ...(workId ? { workId } : {}),
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }

        if (
          name === 'opendesign_project_read'
          && (argsObj.studio === 'design'
            || (argsObj.studio === 'game' && (argsObj.action === 'list' || argsObj.action === 'versions')))
        ) {
          accepted = true;
          const { result: rawResult, workId } = await handlePilotProjectReadExtra(
            ctx,
            this.ports,
            argsObj,
            claims,
            pilotGameToolError,
          );
          const result = publicToolResult(rawResult) as Record<string, unknown>;
          emitToolFinished('success', { ...(workId ? { workId } : {}) });
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }

        if (name === 'opendesign_publish' && argsObj.target === 'cloud_web') {
          accepted = true;
          const { result: rawResult, workId } = await handlePilotPublishCloudWeb(
            ctx,
            this.ports,
            argsObj,
            claims,
            pilotGameToolError,
          );
          const result = publicToolResult(rawResult) as Record<string, unknown>;
          emitToolFinished('success', { ...(workId ? { workId } : {}) });
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }

        assertNotSandboxMountedFileTool(name, argsObj);
        if (name === 'opendesign_file_read' || name === 'opendesign_file_write') {
          validateInput(pilotToolDef.inputSchema, normalizeMotionKernelArgs(name, argsObj));
        }

        if (argsObj.studio === 'motion' && name !== 'opendesign_publish') {
          const motionInput = normalizeMotionKernelArgs(name, argsObj) as Record<string, unknown>;
          validateInput(pilotToolDef.inputSchema, motionInput);
          const prepared = preparePilotMotionOperation(name, motionInput);
          requireToolScopes(ctx.auth, prepared.scopes);
          if (
            prepared.write
            && (!hasMinRole(ctx.auth, 'editor') || (ctx.auth.effectiveWriteAccess !== undefined && ctx.auth.effectiveWriteAccess !== 'writable'))
          ) {
            throw new CloudError('FORBIDDEN', 'This workspace is read-only.', { status: 403, applied: false });
          }
          accepted = true;
          const rawResult = await prepared.execute(ctx.auth, this.ports, ctx.boundSessionId);
          if (
            typeof rawResult.projectId === 'string'
            && typeof rawResult.sessionId === 'string'
            && ctx.onBindSelection
          ) {
            await ctx.onBindSelection({
              projectId: rawResult.projectId,
              sessionId: rawResult.sessionId,
            });
          }
          const replayed = typeof rawResult.replayed === 'boolean' ? rawResult.replayed : undefined;
          const result = publicToolResult(rawResult) as Record<string, unknown>;
          emitToolFinished('success', {
            replayed,
            ...(typeof rawResult.projectId === 'string' ? { workId: rawResult.projectId } : {}),
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }

        const pilotTurnId = canonicalV2TurnId(claims.turnId);
        const pilotTrackingActor: CloudTrackingBridgeActor = {
          accountId: ctx.auth.appUserId ?? ctx.auth.userId,
          externalWorkspaceId: ctx.auth.externalWorkspaceId ?? null,
          workspaceType: ctx.auth.workspaceType ?? 'personal',
          email: ctx.auth.email ?? null,
          traceId: ctx.traceId ?? pilotTurnId ?? claims.chatId,
          caller: 'own_agent',
          chatId: claims.chatId,
          ...(pilotTurnId ? { turnId: pilotTurnId } : {}),
        };
        // The Agent creates design projects itself too; the new project joins the conversation's projects (OPEND-6489).
        const designCreation = pilotDesignCreation(name, argsObj);
        if (designCreation) {
          requireToolScopes(ctx.auth, ['projects:write']);
          if (!hasMinRole(ctx.auth, 'editor') || (ctx.auth.effectiveWriteAccess !== undefined && ctx.auth.effectiveWriteAccess !== 'writable')) {
            throw new CloudError('FORBIDDEN', 'This workspace is read-only.', { status: 403, applied: false });
          }
          const createDesign = this.ports.pilotGames?.createDesign;
          if (!createDesign) {
            throw new CloudError('SERVICE_UNAVAILABLE', 'Design storage is unavailable.', { status: 503, applied: false });
          }
          accepted = true;
          let value: unknown;
          try {
            value = await createDesign(claims, designCreation, pilotTrackingActor);
          } catch (error) {
            throw pilotGameToolError(error);
          }
          const result = publicToolResult(value) as Record<string, unknown>;
          emitToolFinished('success', {
            replayed: Boolean(result.replayed),
            ...(typeof result.projectId === 'string' ? { workId: result.projectId } : {}),
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }
        // The Agent creates or copies games itself; the new game joins the conversation's projects (OPEND-6489).
        const creation = pilotGameCreation(name, argsObj);
        const operation = creation ? undefined : pilotGameOperation(name, argsObj);
        // Discovery describes the most permissive action; authorization uses the actual one (`customize get` reads).
        const write = !operation
          || !(gameToolAnnotations(operation.bridge.name, operation.args) ?? operation.bridge.annotations).readOnlyHint;
        requireToolScopes(ctx.auth, [write ? 'projects:write' : 'projects:read']);
        // The Agent acts as the person: a viewer's turn, or a read-only workspace, cannot write.
        if (write && (!hasMinRole(ctx.auth, 'editor') || (ctx.auth.effectiveWriteAccess !== undefined && ctx.auth.effectiveWriteAccess !== 'writable'))) {
          throw new CloudError('FORBIDDEN', 'This workspace is read-only.', { status: 403, applied: false });
        }
        const pilotGames = this.ports.pilotGames;
        if (!pilotGames) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Game storage is unavailable.', { status: 503, applied: false });
        }
        accepted = true;
        let value: unknown;
        try {
          value = creation
            ? await pilotGames.createGame(claims, creation, pilotTrackingActor)
            : await pilotGames.callGameTool(claims, {
                gameId: operation!.gameId,
                name: operation!.bridge.name,
                args: operation!.args,
                write,
                revisions: ctx.shelfRevisions ?? {},
              }, pilotTrackingActor);
        } catch (error) {
          throw pilotGameToolError(error);
        }
        const result = (value && typeof value === 'object' && !Array.isArray(value)
          ? (operation?.result ?? (item => item))(publicToolResult(value) as Record<string, unknown>)
          : { result: value ?? null }) as Record<string, unknown>;
        emitToolFinished('success', { replayed: Boolean(result.replayed) });
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
        };
      }

      if (ctx.externalGame && ctx.externalGame.definition.name === name) {
        const { definition, call } = ctx.externalGame;
        requireToolScopes(ctx.auth, []);
        requireExternalGameAccess(ctx.auth, definition.name, argsObj);
        validateInput(definition.inputSchema, rawArgs);
        if (!call) throw new CloudError('SERVICE_UNAVAILABLE', 'Game storage is unavailable.', { applied: false });
        accepted = true;
        let expectedPublication: string | undefined;
        if (definition.name === 'opendesign_present' && argsObj.action !== 'status') {
          const project = String(argsObj.projectId);
          const publication = this.ports.gamePublication;
          const approval = await requireCloudPublishApproval(this.ports.publishApprovals, this.config.APP_PUBLIC_ORIGIN, ctx.auth,
            'game', project, argsObj.action as 'publish' | 'resume' | 'stop', argsObj.versionId as string | undefined, argsObj.approvalId,
            publication ? () => publication.approvalSelection(ctx.auth, project, argsObj.action as 'publish' | 'resume' | 'stop') : undefined);
          const pending = publishApprovalMcpResult(approval.required, undefined);
          if (pending && 'content' in pending) {
            emitToolFinished('failure', {
              failureCode: 'policy_blocked',
              failureCategory: 'policy',
              metricOutcome: 'ok',
            });
            return pending as McpToolCallResponse;
          }
          expectedPublication = approval.expectedPublication;
        }
        const explicitClientName =
          typeof ctx.clientName === 'string' && ctx.clientName.trim()
            ? ctx.clientName.trim()
            : ctx.clientInfo?.name;
        const result = await call(ctx.auth, definition.name, argsObj, expectedPublication, {
          clientName: resolveAuthClientAppRaw(ctx.auth, explicitClientName),
          traceId,
        });
        emitToolFinished('success', {
          replayed: result.replayed === true,
          workId: typeof result.projectId === 'string' ? result.projectId : undefined,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }

      // 1. Optional negotiated MCP Apps presentation tools.
      if (name === TEMPLATE_PRESENTATION_TOOL_NAME) {
        if (!ctx.supportsMcpAppsUi || !ctx.templatePresentation || !ctx.renderTemplateRecommendations) {
          throw new CloudError('NOT_FOUND', `MCP_TOOL_NOT_EXPOSED: ${rawToolName}`, {
            status: 404,
            applied: false,
          });
        }
        requireToolScopes(ctx.auth, ['projects:read']);
        validateInput(ctx.templatePresentation.tool.inputSchema, argsObj);
        accepted = true;
        const value = ctx.renderTemplateRecommendations(
          ctx.templatePresentation,
          argsObj as { templateIds: string[]; onboarding?: boolean; language?: string },
        );
        emitToolFinished('success');
        return {
          content: [
            {
              type: 'text',
              text: value.onboarding
                ? 'The native onboarding component includes the complete welcome and three template cards. Wait for the user before creating a project.'
                : 'Preview these templates, then choose a card or reply with its number. No project has been created.',
            },
          ],
          structuredContent: value as unknown as Record<string, unknown>,
          _meta: {
            ui: { resourceUri: ctx.templatePresentation.uri },
            'openai/widgetSessionId': value.recommendationId,
          },
        };
      }

      if (name === finalVideoTool.name) {
        if (!ctx.supportsMcpAppsUi) {
          throw new CloudError('NOT_FOUND', `MCP_TOOL_NOT_EXPOSED: ${rawToolName}`, {
            status: 404,
            applied: false,
          });
        }
        requireToolScopes(ctx.auth, ['projects:read']);
        validateInput(finalVideoTool.inputSchema, argsObj);
        accepted = true;
        if (!this.ports.projects) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', {
            status: 503,
            applied: false,
          });
        }
        const projectState = await this.ports.projects.getProject(ctx.auth, {
          projectId: argsObj.projectId,
          workId: argsObj.workId,
          includeVideo: true,
        });
        const inlineWork = projectState.inlineWork as Record<string, unknown> | undefined;
        if (!inlineWork?.playable || inlineWork.state !== 'completed') {
          throw new CloudError(
            'INVALID_ARGUMENT',
            'FINAL_VIDEO_NOT_READY: Display only after the MP4 export completes and passes verification',
            { status: 400, applied: false },
          );
        }
        const presentation = publicToolResult({
          ...projectState,
          inlineVideoTransport: 'presigned-url',
        }) as Record<string, unknown>;
        emitToolFinished('success');
        return {
          content: [{ type: 'text', text: JSON.stringify(presentation) }],
          structuredContent: presentation,
          _meta: { ui: { resourceUri: inlineVideoUri } },
        };
      }

      // 3. Domain tools.
      const definition = this.phase1ByName.get(name);
      if (!definition) {
        throw new CloudError('NOT_FOUND', `MCP_TOOL_NOT_EXPOSED: ${rawToolName}`, {
          status: 404,
          applied: false,
        });
      }

      // 4. Explicit P2 gating BEFORE legacy schema validation so callers receive deterministic
      //    FEATURE_DEFERRED_P2 (501) responses rather than legacy local-FS schema errors.
      if (DEFERRED_P2_DESIGN_TOOLS.has(name)) {
        requireToolScopes(ctx.auth, ['projects:read']);
        throw featureDeferredP2(name);
      }
      if (name === 'openmotion_manage_project' && argsObj.action === 'comments') {
        requireToolScopes(ctx.auth, ['projects:read']);
        throw featureDeferredP2('openmotion_manage_project.comments');
      }
      const isAssetsUseTool = name === 'openmotion_assets_use' || name === 'openmotion_assets';
      if (isAssetsUseTool && argsObj.action === 'brand_kit') {
        const brandKit = (argsObj.brandKit ?? {}) as Record<string, unknown>;
        const operation = String(brandKit.operation ?? brandKit.command ?? '');
        if (['create', 'rescan'].includes(operation)) {
          requireToolScopes(ctx.auth, ['assets:write']);
          throw featureDeferredP2('brand_kit_website_capture');
        }
      }
      if (isAssetsUseTool && argsObj.action === 'transcript') {
        const transcript = (argsObj.transcript ?? {}) as Record<string, unknown>;
        if (transcript.command === 'submit' && !this.config.OPENDESIGN_ASR_URL) {
          requireToolScopes(ctx.auth, ['media:generate']);
          throw featureDeferredP2('transcript.submit');
        }
      }

      // Legacy host sourcePath check for openmotion_import_assets BEFORE strict cloud schema validation
      // so callers get an explicit `LOCAL_PATH_UNSUPPORTED_IN_CLOUD` error with guidance.
      if (name === 'openmotion_import_assets' && this.ports.importAssets) {
        requireToolScopes(ctx.auth, ['assets:write', 'projects:write']);
        this.ports.importAssets.assertNoLegacySourcePath(argsObj);
      }

      // Preserve the legacy import error before the cloud export-only schema runs.
      if (name === 'openmotion_project_archive' && argsObj.action === 'import') {
        requireToolScopes(ctx.auth, ['projects:write']);
        const instructions = cloudProjectArchiveImportInstructions(this.config.APP_PUBLIC_ORIGIN);
        if (Object.hasOwn(argsObj, 'sourcePath')) {
          throw new CloudError('INVALID_ARGUMENT', `LOCAL_PATH_UNSUPPORTED_IN_CLOUD: ${instructions}`, {
            status: 400, applied: false, details: { legacyCode: 'LOCAL_PATH_UNSUPPORTED_IN_CLOUD' },
          });
        }
        throw new CloudError('INVALID_ARGUMENT', instructions, { status: 400, applied: false });
      }

      // Validate input against the cloud phase-one schema.
      validateInput(definition.inputSchema, argsObj);
      accepted = true;

      const result = await this.dispatchDomainTool(name, argsObj, ctx);
      const approval = publishApprovalMcpResult(result, undefined);
      if (approval && 'content' in approval) {
        emitToolFinished('failure', {
          failureCode: 'policy_blocked',
          failureCategory: 'policy',
          metricOutcome: 'ok',
        });
        return approval as McpToolCallResponse;
      }

      // Update Redis-backed session selection binding if projectId & sessionId were returned.
      if (
        typeof result.projectId === 'string' &&
        typeof result.sessionId === 'string' &&
        ctx.onBindSelection
      ) {
        await ctx.onBindSelection({
          projectId: result.projectId,
          sessionId: result.sessionId,
        });
      }

      const replayed = typeof result.replayed === 'boolean' ? result.replayed : undefined;
      if (isAssetsUseTool && argsObj.action === 'read' && Array.isArray(result.content)) {
        emitToolFinished('success', {
          replayed,
          workId: typeof result.projectId === 'string' ? result.projectId : undefined,
        });
        return assetReadToolResult(result as unknown as AssetReadResult) as McpToolCallResponse;
      }

      const normalized = publicToolResult(result) as Record<string, unknown>;
      emitToolFinished('success', {
        replayed,
        workId: typeof result.projectId === 'string' ? result.projectId : undefined,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(normalized) }],
        structuredContent: normalized,
      };
    } catch (error) {
      emitToolFinished('failure', { error });
      if (
        isCloudError(error) &&
        (error.code === 'PROJECT_NOT_FOUND' || error.code === 'SESSION_NOT_FOUND')
      ) {
        const serverOrigin = this.config.APP_PUBLIC_ORIGIN.replace(/\/+$/, '');
        return formatErrorResult(
          new CloudError(error.code, error.message, {
            status: error.status,
            applied: error.applied ?? false,
            details: {
              ...error.details,
              serverOrigin,
              authMode: ctx.auth.authMode,
              workspaceId: ctx.auth.workspaceId,
              installGuideUrl: `${serverOrigin}/install.md`,
              installGuideAudience: 'agent',
              connectPageUrl: `${serverOrigin}/mcp-setup`,
              hint: `Connected to ${serverOrigin} (workspace:${ctx.auth.workspaceId}). Verify that the MCP server origin and signed-in workspace match the target project URL. For user-facing setup help, open ${serverOrigin}/mcp-setup.`,
            },
          }),
        );
      }
      return formatErrorResult(error);
    }
  }

  private async dispatchDomainTool(
    name: string,
    args: Record<string, unknown>,
    ctx: McpDispatchContext,
  ): Promise<Record<string, unknown>> {
    const { auth } = ctx;

    switch (name) {
      case 'openmotion_game_customize': {
        const read = args.subAction === 'get';
        requireToolScopes(auth, [read ? 'projects:read' : 'projects:write']);
        if (!read && (!hasMinRole(auth, 'editor') || (auth.effectiveWriteAccess !== undefined && auth.effectiveWriteAccess !== 'writable'))) {
          throw new CloudError('FORBIDDEN', 'This workspace is read-only.', { status: 403, applied: false });
        }
        if (!this.ports.customizeGame) throw new CloudError('SERVICE_UNAVAILABLE', 'Game storage is unavailable.');
        try {
          return await this.ports.customizeGame({ workspaceId: auth.workspaceId, userId: auth.userId }, args);
        } catch (error) { throw pilotGameToolError(error); }
      }
      case 'openmotion_game_wechat': {
        requireToolScopes(auth, [args.action === 'status' ? 'projects:read' : 'projects:write']);
        if (!this.ports.wechatPublish) throw new CloudError('SERVICE_UNAVAILABLE', 'Game storage is unavailable.');
        try {
          return await this.ports.wechatPublish.action(auth, args);
        } catch (error) {
          if (error instanceof PublishError) {
            throw new CloudError('INVALID_ARGUMENT', error.message, { status: error.status, details: { legacyCode: error.code } });
          }
          throw new CloudError('SERVICE_UNAVAILABLE', 'WeChat publishing could not complete the request.');
        }
      }
      case 'openmotion_design_catalog': {
        requireToolScopes(auth, ['projects:read']);
        return handleDesignCatalog(args);
      }

      case 'openmotion_get_project': {
        requireToolScopes(auth, ['projects:read']);
        if (!this.ports.projects) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
        }
        return this.ports.projects.getProject(auth, args);
      }

      case 'openmotion_create_project': {
        requireToolScopes(auth, ['projects:write']);
        if (!this.ports.projects) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
        }
        return this.ports.projects.createProject(auth, args, {
          clientName: ctx.clientName ?? ctx.clientInfo?.name,
        });
      }

      case 'openmotion_edit_project': {
        requireToolScopes(auth, ['projects:write']);
        if (!this.ports.projects) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
        }
        return this.ports.projects.editProject(auth, args, {
          clientName: ctx.clientName ?? ctx.clientInfo?.name,
        });
      }

      case 'openmotion_open_preview': {
        requireToolScopes(auth, ['projects:read']);
        if (args.action === 'begin' || args.action === 'complete_generation' || args.action === 'record_display' || args.action === 'record_review') {
          requireToolScopes(auth, ['projects:write']);
        }
        if (!this.ports.projects) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
        }
        const effectiveArgs = { ...args };
        if (
          effectiveArgs.target !== 'templates' &&
          effectiveArgs.target !== 'providers' &&
          !effectiveArgs.projectId &&
          !effectiveArgs.sessionId &&
          effectiveArgs.action !== 'record_review' &&
          ctx.boundSessionId
        ) {
          effectiveArgs.sessionId = ctx.boundSessionId;
        }
        return this.ports.projects.openPreview(auth, effectiveArgs, {
          clientName: ctx.clientName ?? ctx.clientInfo?.name,
        });
      }

      case 'openmotion_import_assets': {
        requireToolScopes(auth, ['assets:write', 'projects:write']);
        if (!this.ports.importAssets) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Import assets service is not wired', { status: 503, applied: false });
        }
        const res = await this.ports.importAssets.execute(auth, args);
        return res as unknown as Record<string, unknown>;
      }

      case 'openmotion_list_versions': {
        requireToolScopes(auth, ['projects:read']);
        if (!this.ports.versions) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Version service is not wired', { status: 503, applied: false });
        }
        return this.ports.versions.listVersions(auth, args);
      }

      case 'openmotion_restore_version': {
        requireToolScopes(auth, ['projects:write']);
        if (!this.ports.versions) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Version service is not wired', { status: 503, applied: false });
        }
        return this.ports.versions.restoreVersion(auth, args, {
          clientName: ctx.clientName ?? ctx.clientInfo?.name,
        });
      }

      case 'openmotion_export_request': {
        requireToolScopes(auth, ['exports:write']);
        if (!this.ports.exports) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Export service is not wired', { status: 503, applied: false });
        }
        return this.ports.exports.exportRequest(auth, args);
      }

      case 'openmotion_export_cancel': {
        requireToolScopes(auth, ['exports:write']);
        if (!this.ports.exports) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Export service is not wired', { status: 503, applied: false });
        }
        return this.ports.exports.exportCancel(auth, args);
      }

      case 'openmotion_game_community':
        requireToolScopes(auth, ['projects:read']);
        return queryHostedCommunityFeed(args);

      case 'openmotion_list_templates': {
        requireToolScopes(auth, ['projects:read']);
        if (!this.ports.catalog) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Catalog service is not wired', { status: 503, applied: false });
        }
        return this.ports.catalog.listTemplates(auth, args);
      }

      case 'openmotion_get_template': {
        requireToolScopes(auth, ['projects:read']);
        if (!this.ports.catalog) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Catalog service is not wired', { status: 503, applied: false });
        }
        return this.ports.catalog.getTemplate(auth, args);
      }

      case 'openmotion_list_skills': {
        requireToolScopes(auth, ['projects:read']);
        if (!this.ports.catalog) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Catalog service is not wired', { status: 503, applied: false });
        }
        return this.ports.catalog.listSkills(auth, args);
      }

      case 'openmotion_get_skill': {
        requireToolScopes(auth, ['projects:read']);
        if (!this.ports.catalog) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Catalog service is not wired', { status: 503, applied: false });
        }
        return this.ports.catalog.getSkill(auth, args);
      }

      case 'openmotion_manage_project': {
        const action = String(args.action ?? '');
        if (action === 'comments') {
          requireToolScopes(auth, ['projects:read']);
          throw featureDeferredP2('openmotion_manage_project.comments');
        }
        if (action === 'reveal') {
          requireToolScopes(auth, ['projects:read']);
          throw new CloudError(
            'INVALID_ARGUMENT',
            'LOCAL_HOST_UNAVAILABLE: Server file manager is unavailable in cloud deployment.',
            {
              status: 400,
              applied: false,
              details: { legacyCode: 'LOCAL_HOST_UNAVAILABLE' },
            },
          );
        }
        if (action === 'info') {
          requireToolScopes(auth, ['projects:read']);
        } else if (action === 'delete') {
          requireToolScopes(auth, ['workspace:admin']);
          if (!hasMinRole(auth, 'admin')) {
            throw new CloudError(
              'FORBIDDEN',
              'Permanent project deletion requires admin or owner role',
              { status: 403, applied: false },
            );
          }
        } else {
          requireToolScopes(auth, ['projects:write']);
        }
        if (!this.ports.projects) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
        }
        const explicitClientName =
          typeof ctx.clientName === 'string' && ctx.clientName.trim()
            ? ctx.clientName.trim()
            : ctx.clientInfo?.name;
        return this.ports.projects.manageProject(auth, args, {
          clientName: resolveAuthClientAppRaw(auth, explicitClientName),
        });
      }

      case 'openmotion_project_archive': {
        requireToolScopes(auth, ['projects:read']);
        if (!this.ports.archive) {
          throw new CloudError('SERVICE_UNAVAILABLE', 'Project archive service is not wired', { status: 503, applied: false });
        }
        const explicitClientName =
          typeof ctx.clientName === 'string' && ctx.clientName.trim()
            ? ctx.clientName.trim()
            : ctx.clientInfo?.name;
        return this.ports.archive.handleProjectArchive(auth, args, {
          clientName: resolveAuthClientAppRaw(auth, explicitClientName),
        });
      }

      case 'openmotion_media_use': {
        return this.handleMediaUse(auth, args, ctx.clientInfo ? identifyHost(ctx.clientInfo) : undefined);
      }

      case 'openmotion_assets_use':
      case 'openmotion_assets': {
        const explicitClientName =
          typeof ctx.clientName === 'string' && ctx.clientName.trim()
            ? ctx.clientName.trim()
            : ctx.clientInfo?.name;
        return this.handleAssetsUse(
          auth,
          args,
          name === 'openmotion_assets',
          ctx.clientInfo ? identifyHost(ctx.clientInfo) : undefined,
          {
            clientName: resolveAuthClientAppRaw(auth, explicitClientName),
            traceId: ctx.traceId,
          },
        );
      }

      default:
        throw new CloudError('NOT_FOUND', `MCP_TOOL_NOT_EXPOSED: ${name}`, {
          status: 404,
          applied: false,
        });
    }
  }

  private async handleMediaUse(
    auth: AuthContext,
    args: Record<string, unknown>,
    hostContext?: HostContext,
  ): Promise<Record<string, unknown>> {
    const action = String(args.action ?? '');

    if (action === 'inspect') {
      requireToolScopes(auth, ['assets:read']);
      if (!this.ports.gateway) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Model gateway is not wired', { status: 503, applied: false });
      }
      const callCtx = gatewayCallContextFromAuth(auth);
      const [models, defaults, billing] = await Promise.all([
        this.ports.gateway.listMediaModels(callCtx),
        this.ports.getWorkspaceDefaultModels
          ? this.ports.getWorkspaceDefaultModels(auth.workspaceId)
          : Promise.resolve({}),
        this.ports.gateway.getBillingSummary
          ? this.ports.gateway.getBillingSummary(callCtx)
          : Promise.resolve(null),
      ]);
      // The status builder evaluates the scoped gift, but exposes only advisory eligibility, never its amount.
      const safeBilling = billing
        ? {
            plan: billing.plan,
            mediaEntitlement: billing.mediaEntitlement,
            ...(billing.hasBalance !== undefined ? { hasBalance: billing.hasBalance } : {}),
            ...(billing.unavailable ? { unavailable: true } : {}),
            ...(billing.signupGrant !== undefined ? { signupGrant: billing.signupGrant } : {}),
          }
        : null;
      return {
        ...buildGatewayStatus(models, defaults, safeBilling),
        references: { opendesign: 'openmotion://workflow/media/opendesign' },
      };
    }

    if (action === 'reference') {
      requireToolScopes(auth, ['assets:read']);
      const provider = typeof args.provider === 'string' ? args.provider : 'opendesign';
      if (provider !== 'opendesign') {
        throw new CloudError(
          'NOT_FOUND',
          `Provider '${provider}' is not enabled in cloud deployment. Use provider='opendesign'.`,
          { status: 404, applied: false },
        );
      }
      const guideUrl = new URL(
        '../../skills/openmotion-media/references/providers/opendesign.md',
        import.meta.url,
      );
      const content = await readFile(guideUrl, 'utf8');
      return {
        provider: 'opendesign',
        uri: 'openmotion://workflow/media/opendesign',
        content,
      };
    }

    if (action === 'models') {
      requireToolScopes(auth, ['assets:read']);
      if (!this.ports.gateway) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Model gateway is not wired', { status: 503, applied: false });
      }
      const models = await this.ports.gateway.listMediaModels(
        gatewayCallContextFromAuth(auth),
        { refresh: args.refresh === true },
      );
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const modality = typeof args.modality === 'string' ? args.modality : undefined;
      const mode = typeof args.mode === 'string' ? args.mode : undefined;
      const filtered = models.filter((m) => {
        if (modality && m.modality !== modality) return false;
        if (mode && m.mode !== mode) return false;
        if (query && !m.id.toLowerCase().includes(query) && !m.label.toLowerCase().includes(query)) {
          return false;
        }
        return true;
      });
      const offset = typeof args.offset === 'number' ? args.offset : 0;
      const limit = typeof args.limit === 'number' ? args.limit : 100;
      return {
        provider: 'opendesign',
        total: filtered.length,
        offset,
        limit,
        models: filtered.slice(offset, offset + limit),
      };
    }

    if (['generate', 'cancel', 'resume', 'retry_save'].includes(action)) {
      requireToolScopes(auth, ['media:generate']);
    } else {
      requireToolScopes(auth, ['assets:read']);
    }

    if (!this.ports.mediaJobs) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Media generation job service is not wired', {
        status: 503,
        applied: false,
      });
    }
    return this.ports.mediaJobs.handleMediaAction(auth, args, {
      entrySurface: auth.entry === 'mcp' ? 'mcp_media_use' : auth.entry === 'web' ? 'studio' : 'unknown',
      ...(hostContext ? { hostContext } : {}),
    });
  }

  private async handleAssetsUse(
    auth: AuthContext,
    args: Record<string, unknown>,
    compatAlias: boolean,
    hostContext?: HostContext,
    meta?: { clientName?: string; traceId?: string },
  ): Promise<Record<string, unknown>> {
    const action = String(args.action ?? '');

    if (action === 'web_publish') {
      requireToolScopes(auth, []);
      const input = args.webPublish as { targetKind: 'game' | 'motion' | 'design'; targetId: string; command: string; chinaStore?: boolean; format?: string; deployMode?: 'publish' | 'resume' | 'new_link'; revision?: string; approvalId?: string };
      const mode = input.command === 'unpublish' ? 'stop' : input.deployMode ?? 'publish';
      if (input.command === 'publish' || input.command === 'unpublish') {
        const publication = input.targetKind === 'motion'
          ? this.ports.motionPublication
          : input.targetKind === 'design'
            ? this.ports.designPublication
            : this.ports.gamePublication;
        if (!publication) throw new CloudError('SERVICE_UNAVAILABLE', 'Publication is unavailable.');
        const revision = input.command === 'publish' ? input.revision : undefined;
        const approval = await requireCloudPublishApproval(this.ports.publishApprovals, this.config.APP_PUBLIC_ORIGIN, auth,
          input.targetKind, input.targetId, mode, revision, input.approvalId,
          () => publication.approvalSelection(auth, input.targetId, mode));
        if (approval.required) return approval.required;
        return publication.change(auth, input.targetId, mode, approval.expectedRevision, approval.expectedPublication);
      }
      if (input.targetKind === 'motion') {
        const motion = this.ports.motionPublication;
        if (!motion) throw new CloudError('SERVICE_UNAVAILABLE', 'Motion publication is unavailable.');
        if (input.command === 'status') return motion.status(auth, input.targetId);
        throw new CloudError('INVALID_ARGUMENT', 'Unsupported Motion publication command.');
      }
      if (input.targetKind === 'design') {
        const design = this.ports.designPublication;
        if (!design) throw new CloudError('SERVICE_UNAVAILABLE', 'Design publication is unavailable.');
        if (input.command === 'status') return design.status(auth, input.targetId);
        throw new CloudError('INVALID_ARGUMENT', 'Unsupported Design publication command.');
      }
      const service = this.ports.gamePublication;
      if (!service) throw new CloudError('SERVICE_UNAVAILABLE', 'Workspace game storage is unavailable.');
      if (input.command === 'status') return service.status(auth, input.targetId);
      if (input.command === 'audit' || input.command === 'export') {
        const { resolveReleaseRevision, auditGameRevision, exportGameChannel, channelExportOptions } = await import('../services/game-release-tools.ts');
        const game = await service.project(auth, input.targetId);
        if (input.command === 'audit') {
          const revision = await resolveReleaseRevision(service.files, game, input.revision);
          return auditGameRevision(service.files, game, revision, input.chinaStore === true);
        }
        const startedMs = Date.now();
        const exportId = randomUUID();
        const v2Format = mapGameChannelExportFormat(input.format);
        const caller: V2Caller = auth.authMethod === 'pilot_turn' ? 'own_agent' : 'external_client';
        const clientApp =
          caller === 'external_client'
            ? normalizeClientApp(resolveAuthClientAppRaw(auth, meta?.clientName)).clientApp
            : undefined;
        const emitMcpGameExport = (
          outcome: 'success' | 'failure',
          failure?: {
            stage: 'validation' | 'package';
            code: 'invalid_project' | 'package_failed';
            category: 'user' | 'infra';
          },
        ) => {
          this.cloudTracking?.trackExportFinished(
            {
              accountId: auth.appUserId ?? auth.userId,
              workspaceId: auth.externalWorkspaceId ?? null,
              workspaceType: auth.workspaceType ?? 'personal',
              email: auth.email ?? null,
              studio: 'game',
              workType: 'game',
              surface: caller === 'own_agent' ? 'cloud_web' : 'external_mcp',
              traceId: sanitizeV2EntityId(meta?.traceId) ?? exportId,
            },
            {
              export_id: exportId,
              attempt_no: 1,
              work_id: game.id,
              format: v2Format,
              caller,
              ...(clientApp ? { client_app: clientApp } : {}),
              outcome,
              ...(outcome === 'failure'
                ? {
                    failure_stage: failure?.stage ?? 'package',
                    failure_code: failure?.code ?? 'package_failed',
                    failure_category: failure?.category ?? 'infra',
                  }
                : {}),
              duration_ms: Math.max(0, Date.now() - startedMs),
            },
          );
        };
        try {
          const url = new URL('/motion-api/games/' + encodeURIComponent(game.id) + '/export', this.config.APP_PUBLIC_ORIGIN);
          for (const key of ['format', 'orientation', 'network', 'ios', 'android', 'lang', 'mode', 'difficulty', 'ctaText', 'startLevel', 'rewardedUnitId', 'interstitialUnitId', 'bannerUnitId']) {
            const value = (input as Record<string, unknown>)[key];
            if (value !== undefined) url.searchParams.set(key, String(value));
          }
          const { data: _bytes, ...report } = await exportGameChannel(service.files, auth, game, input.revision, channelExportOptions(url.searchParams, game.title || game.id));
          emitMcpGameExport(report.passed ? 'success' : 'failure');
          url.searchParams.set('revision', report.revision);
          return { ...report, downloadUrl: url.href };
        } catch (error) {
          if (error instanceof CloudError && error.code === 'INVALID_ARGUMENT') {
            emitMcpGameExport('failure', { stage: 'validation', code: 'invalid_project', category: 'user' });
          } else {
            emitMcpGameExport('failure');
          }
          throw error;
        }
      }
      if (input.command === 'files') {
        const game = await service.project(auth, input.targetId);
        const url = new URL('/motion-api/games/' + encodeURIComponent(game.id) + '/export', this.config.APP_PUBLIC_ORIGIN);
        if (input.revision) url.searchParams.set('revision', input.revision);
        return { files: await service.files.list(game, input.revision), downloadUrl: url.href };
      }
      throw new CloudError('INVALID_ARGUMENT', 'Unsupported game publication command.');
    }

    if (action === 'search_game_props') {
      requireToolScopes(auth, ['assets:read']);
      const { searchGameProps } = await import('../../gateway/game-prop-catalog.ts');
      return searchGameProps(args.query);
    }
    if (action === 'import_game_prop') {
      requireToolScopes(auth, ['assets:write', 'projects:write']);
      if (!hasMinRole(auth, 'editor') || (auth.effectiveWriteAccess !== undefined && auth.effectiveWriteAccess !== 'writable')) {
        throw new CloudError('FORBIDDEN', 'This workspace is read-only.', { status: 403, applied: false });
      }
      if (!this.ports.importGameProp) throw new CloudError('SERVICE_UNAVAILABLE', 'Game storage is unavailable.', { status: 503 });
      try { return await this.ports.importGameProp(auth, String(args.gameId), args.catalogId, args.palette); }
      catch (error) { throw pilotGameToolError(error); }
    }
    if (action === 'list_components') {
      requireToolScopes(auth, ['projects:read']);
      return listMotionComponents(args.query as string | undefined, args.offset as number | undefined, args.limit as number | undefined);
    }
    if (action === 'install_component') {
      requireToolScopes(auth, ['projects:write']);
      if (!hasMinRole(auth, 'editor')) throw new CloudError('FORBIDDEN', 'Editor access is required to install components', { status: 403 });
      if (!this.ports.componentFiles) throw new CloudError('SERVICE_UNAVAILABLE', 'Project file service is not wired', { status: 503 });
      return installMotionComponent(auth, this.ports.componentFiles, String(args.projectId), String(args.name), { requestId: String(args.requestId), hostFile: args.hostFile });
    }

    // P2 explicit gating for headless Brand Kit website capture.
    if (action === 'brand_kit') {
      const brandKit = (args.brandKit ?? {}) as Record<string, unknown>;
      const operation = String(brandKit.operation ?? brandKit.command ?? '');
      if (['create', 'rescan'].includes(operation)) {
        requireToolScopes(auth, ['assets:write']);
        throw featureDeferredP2('brand_kit_website_capture');
      }
      requireToolScopes(auth, ['assets:read']);
      if (operation === 'catalog' || operation === 'list') {
        return {
          items: [],
          total: 0,
          cloudMode: 'p1_readonly',
        };
      }
    }

    if (action === 'scenario') {
      const scenario = (args.scenario ?? {}) as Record<string, unknown>;
      const command = String(scenario.command ?? '');
      if (['catalog', 'list', 'get'].includes(command)) {
        requireToolScopes(auth, ['assets:read']);
      } else if (command === 'sync') {
        requireToolScopes(auth, ['assets:read', 'assets:write']);
      } else if (['generate', 'cancel'].includes(command)) {
        requireToolScopes(auth, ['assets:write', 'media:generate']);
      } else if (['link_design', 'link_motion'].includes(command)) {
        requireToolScopes(auth, ['assets:write', 'projects:read']);
      } else if (command === 'add_pool') {
        requireToolScopes(auth, ['assets:read', 'assets:write', 'projects:read']);
      } else if (['create_page', 'embed_image', 'create_motion'].includes(command)) {
        requireToolScopes(auth, ['assets:read', 'assets:write', 'projects:write']);
      } else if (command === 'export') {
        requireToolScopes(auth, ['assets:read', 'assets:write', 'projects:read']);
      } else {
        requireToolScopes(auth, ['assets:write']);
      }
    } else if (action === 'transcript') {
      const transcript = (args.transcript ?? {}) as Record<string, unknown>;
      const command = String(transcript.command ?? '');
      if (command === 'submit' && !this.config.OPENDESIGN_ASR_URL) {
        requireToolScopes(auth, ['media:generate']);
        throw featureDeferredP2('transcript.submit');
      }
      requireToolScopes(
        auth,
        ['caption_tracks', 'caption_export', 'get', 'list'].includes(command)
          ? ['projects:read']
          : ['projects:write'],
      );
    } else if (['list', 'get', 'jobs', 'status', 'read'].includes(action)) {
      requireToolScopes(auth, ['assets:read']);
    } else if (['generate', 'cancel', 'resume', 'retry_save'].includes(action)) {
      requireToolScopes(auth, ['media:generate']);
    } else if (action === 'import_to_project') {
      requireToolScopes(auth, ['assets:read', 'projects:write']);
      if (this.ports.importAssets && typeof args.projectId === 'string' && typeof args.assetId === 'string' && typeof args.versionId === 'string') {
        const res = await this.ports.importAssets.importItems(auth, {
          projectId: args.projectId,
          requestId: String(args.requestId ?? ''),
          items: [
            {
              itemId: `library-${args.assetId}-${args.versionId}`,
              source: {
                kind: 'library_asset',
                assetId: args.assetId,
                versionId: args.versionId,
              },
              ...(typeof args.name === 'string' ? { name: args.name } : {}),
            },
          ],
        });
        return res as unknown as Record<string, unknown>;
      }
    } else {
      requireToolScopes(auth, ['assets:write']);
    }

    if (!this.ports.assets) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Asset library service is not wired', {
        status: 503,
        applied: false,
      });
    }
    return this.ports.assets.handleAssetsUse(auth, args, {
      compatAlias,
      entrySurface: auth.entry === 'mcp' ? 'mcp_assets_use' : auth.entry === 'web' ? 'studio' : 'unknown',
      ...(hostContext ? { hostContext } : {}),
    });
  }
}

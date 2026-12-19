import { assetMediaUrl } from '../../shared/asset-library.ts';
import { isDesignCatalogId } from '../../shared/design-catalog.ts';
import { designRoutes } from '../../shared/design-project.ts';
import { resolveAcquireGameKitRequest } from '../../shared/game-runtime-kit.ts';
import { normalizeGameKernelArgs } from '../../shared/opendesign-kernel-tools.ts';
import { validateInput } from '../../shared/phase1-tools.ts';
import { ToolInputError } from '../../shared/tool-input-error.ts';
import {
  explorePreview,
  providerSettingsPreview,
  resolveProviderSetupEntry,
  templateLibraryPreview,
} from '../../shared/workspace-url.ts';
import type { PilotTurnClaims } from '../auth/pilot-turn-token.ts';
import {
  assertWorkspaceWritable,
  hasMinRole,
  hasScope,
  isWriteScope,
  type AuthContext,
  type PatScope,
} from '../contracts/auth.ts';
import { CloudError, featureDeferredP2 } from '../contracts/errors.ts';
import { pilotDesignReadSchema, pilotTurnToolsByName } from './pilot-game-kernel.ts';
import type { CloudAssetIndexCall, McpDispatchContext, McpDomainPorts } from './tool-dispatcher.ts';

type Args = Record<string, unknown>;

const BUILTIN_PROP_KIT_RE = /^opengame-kits:[a-z0-9_-]+\/[a-z0-9_-]+$/;
const DESIGN_SYSTEM_CATALOG_PREFIX = 'design-system:';
const SAFE_GAME_ASSET_PATH_RE = /^assets\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/;
const WORKSPACE_SURFACE_FORBIDDEN_FIELDS = [
  'projectId',
  'sessionId',
  'assetId',
  'versionId',
  'animation',
  'expectedRevision',
  'expectedVersionId',
] as const;

function isPlainRecord(value: unknown): value is Args {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function requireScopes(auth: AuthContext, scopes: readonly PatScope[]): void {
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

function assertPilotWritable(auth: AuthContext): void {
  if (!hasMinRole(auth, 'editor') || (auth.effectiveWriteAccess !== undefined && auth.effectiveWriteAccess !== 'writable')) {
    throw new CloudError('FORBIDDEN', 'This workspace is read-only.', { status: 403, applied: false });
  }
}

function resolveCoverPreviewUrl(gameId: string, cover: unknown): string | undefined {
  if (typeof cover !== 'string') return undefined;
  const trimmed = cover.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('/')) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return undefined;
  const clean = trimmed.startsWith('./') ? trimmed.slice(2) : trimmed;
  if (clean.split('/').some(part => !part || part === '.' || part === '..')) return undefined;
  return `/motion-api/games/${encodeURIComponent(gameId)}/play/${clean.split('/').map(encodeURIComponent).join('/')}`;
}

function normalizeGameAssetPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new ToolInputError('Pass a game-relative asset path under assets/ (e.g. "assets/hero.png").', 'params', 'invalid_format');
  }
  const trimmed = rawPath.trim().replace(/\\/g, '/');
  const clean = trimmed.startsWith('./') ? trimmed.slice(2) : trimmed;
  if (
    clean.startsWith('/')
    || clean.split('/').some(part => !part || part === '.' || part === '..')
    || !SAFE_GAME_ASSET_PATH_RE.test(clean)
  ) {
    throw new ToolInputError(
      `Invalid game asset path "${rawPath}". Use a relative path under assets/ without "..".`,
      'params',
      'invalid_format',
    );
  }
  return clean;
}

export async function handlePilotPresent(
  ctx: McpDispatchContext,
  ports: McpDomainPorts,
  publicOrigin: string,
  rawArgs: Args,
  claims: PilotTurnClaims,
  mapGameError: (error: unknown) => unknown,
): Promise<{ result: Args; workId?: string }> {
  const def = pilotTurnToolsByName.get('opendesign_present')!;
  const input = normalizeGameKernelArgs('opendesign_present', rawArgs) as Args;
  validateInput(def.inputSchema, input);

  const origin = publicOrigin.replace(/\/+$/, '');
  const target = String(input.target);

  if (target === 'workspace_surface') {
    const surface = typeof input.surface === 'string' ? input.surface : undefined;
    if (!surface) {
      throw new ToolInputError('surface ("explore"|"templates"|"providers") is required for target="workspace_surface".', 'surface', 'missing');
    }
    if (input.entry !== undefined && surface !== 'providers') {
      throw new ToolInputError('entry is only supported when surface="providers".', 'entry', 'invalid_combination');
    }
    for (const forbidden of WORKSPACE_SURFACE_FORBIDDEN_FIELDS) {
      if (input[forbidden] !== undefined) {
        throw new ToolInputError(`${forbidden} is not supported for target="workspace_surface".`, forbidden, 'invalid_combination');
      }
    }
    requireScopes(ctx.auth, ['projects:read']);
    const embedded = typeof input.embedded === 'boolean' ? input.embedded : undefined;
    const presentation = typeof input.presentation === 'string' ? input.presentation : undefined;
    if (surface === 'providers') {
      const entry = resolveProviderSetupEntry(typeof input.entry === 'string' ? input.entry : undefined);
      const preview = providerSettingsPreview(origin, {
        embedded,
        presentation,
        entry,
        modelProvidersEnabled: false,
      });
      return { result: { ...preview, surface: 'providers', entry } };
    }
    if (surface === 'explore') {
      return { result: { ...explorePreview(origin, { embedded, presentation }), surface: 'explore' } };
    }
    return { result: { ...templateLibraryPreview(origin, { embedded, presentation }), surface: 'templates' } };
  }

  // target === 'artifact'
  if (input.surface !== undefined || input.entry !== undefined) {
    throw new ToolInputError('surface and entry are only supported for target="workspace_surface".', input.surface !== undefined ? 'surface' : 'entry', 'invalid_combination');
  }

  const now = Date.now();
  if (typeof input.assetId === 'string' && input.assetId.trim()) {
    requireScopes(ctx.auth, ['assets:read']);
    if (!ports.assets) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Asset library service is not wired', { status: 503, applied: false });
    }
    const assetId = input.assetId.trim();
    const requestedVersionId = typeof input.versionId === 'string' && input.versionId.trim() ? input.versionId.trim() : undefined;
    const animation = typeof input.animation === 'string' && input.animation.trim() ? input.animation.trim() : undefined;
    const detail = await ports.assets.handleAssetsUse(
      ctx.auth,
      { action: 'get', assetId, ...(requestedVersionId ? { versionId: requestedVersionId } : {}) },
      { compatAlias: false, entrySurface: 'studio' },
    );
    const asset = isPlainRecord(detail.asset) ? detail.asset : undefined;
    const resolvedVersionId =
      requestedVersionId
      ?? (typeof asset?.currentVersionId === 'string' && asset.currentVersionId.trim() ? asset.currentVersionId.trim() : undefined);
    if (!asset || !resolvedVersionId) {
      throw new CloudError('NOT_FOUND', `Asset '${assetId}' has no presentable version.`, { status: 404, applied: false });
    }
    const versions = Array.isArray(asset.versions) ? asset.versions : [];
    const matchedVersion =
      (isPlainRecord(detail.version) ? detail.version : undefined)
      ?? versions.find(item => isPlainRecord(item) && item.id === resolvedVersionId) as Args | undefined;
    const modality = typeof asset.modality === 'string' && asset.modality.trim() ? asset.modality.trim() : 'image';
    const mimeType = typeof matchedVersion?.mimeType === 'string' ? matchedVersion.mimeType : undefined;
    const model = typeof matchedVersion?.model === 'string' && matchedVersion.model.trim() ? matchedVersion.model.trim() : undefined;
    const title = typeof asset.name === 'string' && asset.name.trim() ? asset.name.trim() : assetId;
    const url = assetMediaUrl(assetId, resolvedVersionId);
    const artifact: Args = {
      id: animation ? `asset-clip:${assetId}:${resolvedVersionId}:${animation}` : `asset:${assetId}:${resolvedVersionId}`,
      kind: `asset-${modality}`,
      title,
      subtitle: model || modality,
      assetId,
      versionId: resolvedVersionId,
      ...(animation ? { animation } : {}),
      ...(mimeType ? { mimeType } : {}),
      url,
      downloadUrl: `${url}?download=1`,
      createdAt: now,
      updatedAt: now,
    };
    return {
      result: {
        presented: true,
        target: 'artifact',
        assetId,
        versionId: resolvedVersionId,
        asset,
        previewUrl: url,
        artifact,
      },
    };
  }

  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : undefined;
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
  if (!projectId && !sessionId) {
    throw new ToolInputError('projectId, sessionId, or assetId is required for target="artifact".', 'projectId', 'missing');
  }

  const studio = typeof input.studio === 'string' ? input.studio : sessionId && !projectId ? 'motion' : undefined;
  if (!studio) {
    throw new ToolInputError('Explicit studio ("game" | "design" | "motion") is required with projectId.', 'studio', 'missing');
  }
  requireScopes(ctx.auth, ['projects:read']);

  if (studio === 'game') {
    if (!projectId) {
      throw new ToolInputError('projectId is required for opendesign_present(target="artifact", studio="game").', 'projectId', 'missing');
    }
    if (!ports.pilotGames) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Game storage is unavailable.', { status: 503, applied: false });
    }
    let rawGame: unknown;
    try {
      rawGame = await ports.pilotGames.callGameTool(claims, {
        gameId: projectId,
        name: 'openmotion_game_get',
        args: { id: projectId },
        write: false,
        revisions: ctx.shelfRevisions ?? {},
      });
    } catch (error) {
      throw mapGameError(error);
    }
    const game = isPlainRecord(rawGame) ? rawGame : {};
    const revision = typeof game.revision === 'string' && game.revision.trim() ? game.revision.trim() : undefined;
    const basePlayUrl = `/motion-api/games/${encodeURIComponent(projectId)}/play/index.html`;
    const playUrl = revision ? `${basePlayUrl}?revision=${encodeURIComponent(revision)}` : basePlayUrl;
    const coverPreviewUrl = resolveCoverPreviewUrl(projectId, game.cover);
    const status = typeof game.status === 'string' ? game.status : undefined;
    const buildPhase =
      status === 'ready' || status === 'published'
        ? 'ready'
        : status === 'building'
          ? 'building'
          : 'playable_preview';
    const genre = typeof game.genre === 'string' && game.genre.trim() ? game.genre.trim() : 'casual';
    const playableAd = game.playableAd === true;
    const updatedAtText = typeof game.updatedAt === 'string' && game.updatedAt.trim() ? game.updatedAt.trim() : undefined;
    const artifact: Args = {
      id: revision ? `game:${projectId}@${revision}` : `game:${projectId}`,
      kind: 'game-project',
      title: typeof game.title === 'string' && game.title.trim() ? game.title.trim() : projectId,
      subtitle: `${genre} · ${playableAd ? 'Playable ad' : 'Game Studio'}`,
      playableAd,
      projectId,
      scenario: game.orientation === 'portrait' ? 'portrait' : 'landscape',
      revision: updatedAtText ?? revision ?? String(now),
      buildPhase,
      playableRevision: revision ?? updatedAtText ?? String(now),
      url: playUrl,
      ...(coverPreviewUrl ? { previewUrl: coverPreviewUrl } : {}),
      createdAt: now,
      updatedAt: now,
    };
    return {
      workId: projectId,
      result: {
        presented: true,
        target: 'artifact',
        studio: 'game',
        projectId,
        game,
        previewUrl: `${origin}/studios/game?game=${encodeURIComponent(projectId)}`,
        artifact,
      },
    };
  }

  if (studio === 'design') {
    if (!projectId) {
      throw new ToolInputError('projectId is required for opendesign_present(target="artifact", studio="design").', 'projectId', 'missing');
    }
    const getDesign = ports.pilotGames?.getDesign;
    if (!getDesign) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Design storage is unavailable.', { status: 503, applied: false });
    }
    let rawDesign: unknown;
    try {
      rawDesign = await getDesign(claims, projectId);
    } catch (error) {
      throw mapGameError(error);
    }
    const design = isPlainRecord(rawDesign) ? rawDesign : {};
    const entry = typeof design.entry === 'string' && design.entry.trim() ? design.entry.trim() : 'index.html';
    const revision = typeof design.revision === 'string' ? design.revision : '';
    const previewBase = typeof design.previewBase === 'string' && design.previewBase.trim() ? design.previewBase.trim() : undefined;
    const baseRawUrl = previewBase ? `${previewBase}${entry}` : designRoutes.raw(projectId, entry);
    const rawUrl = revision ? `${baseRawUrl}${baseRawUrl.includes('?') ? '&' : '?'}rev=${encodeURIComponent(revision)}` : baseRawUrl;
    const scenario = typeof design.scenario === 'string' && design.scenario.trim() ? design.scenario.trim() : undefined;
    const artifact: Args = {
      id: `design:${projectId}`,
      kind: 'design-project',
      title: typeof design.title === 'string' && design.title.trim() ? design.title.trim() : 'Design Project',
      ...(scenario ? { subtitle: scenario, scenario } : {}),
      projectId,
      entry,
      revision,
      url: rawUrl,
      createdAt: now,
      updatedAt: now,
    };
    return {
      workId: projectId,
      result: {
        presented: true,
        target: 'artifact',
        studio: 'design',
        projectId,
        previewUrl: rawUrl,
        artifact,
      },
    };
  }

  // studio === 'motion'
  if (!ports.projects) {
    throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
  }
  const openArgs: Args = {
    action: 'open',
    ...(projectId ? { projectId } : {}),
    ...(sessionId ? { sessionId } : !projectId && ctx.boundSessionId ? { sessionId: ctx.boundSessionId } : {}),
    ...(typeof input.embedded === 'boolean' ? { embedded: input.embedded } : {}),
    ...(typeof input.presentation === 'string' ? { presentation: input.presentation } : {}),
    ...(typeof input.expectedRevision === 'string' ? { expectedRevision: input.expectedRevision } : {}),
    ...(typeof input.expectedVersionId === 'string' ? { expectedVersionId: input.expectedVersionId } : {}),
  };
  const opened = await ports.projects.openPreview(ctx.auth, openArgs);
  const resolvedProjectId =
    (typeof opened.projectId === 'string' && opened.projectId.trim() ? opened.projectId.trim() : undefined)
    ?? projectId;
  const resolvedSessionId =
    (typeof opened.sessionId === 'string' && opened.sessionId.trim() ? opened.sessionId.trim() : undefined)
    ?? sessionId;
  const projectRecord = isPlainRecord(opened.project) ? opened.project : undefined;
  const title =
    (typeof projectRecord?.title === 'string' && projectRecord.title.trim() ? projectRecord.title.trim() : undefined)
    ?? (typeof opened.title === 'string' && opened.title.trim() ? opened.title.trim() : undefined)
    ?? 'Motion Project';
  const revision = typeof opened.revision === 'string' ? opened.revision : undefined;
  const artifact = resolvedProjectId
    ? {
        id: `motion:${resolvedProjectId}`,
        kind: 'motion-project',
        title,
        subtitle: 'Motion Studio',
        projectId: resolvedProjectId,
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(revision ? { revision } : {}),
        createdAt: now,
        updatedAt: now,
      }
    : undefined;
  return {
    workId: resolvedProjectId,
    result: {
      ...opened,
      presented: true,
      target: 'artifact',
      studio: 'motion',
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...(artifact ? { artifact } : {}),
    },
  };
}

export async function handlePilotAssetRead(
  ctx: McpDispatchContext,
  ports: McpDomainPorts,
  rawArgs: Args,
): Promise<{ result: Args; isMultimodalRead?: boolean }> {
  const def = pilotTurnToolsByName.get('opendesign_asset_read')!;
  validateInput(def.inputSchema, rawArgs);
  requireScopes(ctx.auth, ['assets:read']);

  const action = String(rawArgs.action);
  if (action === 'brand_kit_list') {
    return {
      result: {
        items: [],
        total: 0,
        cloudMode: 'p1_readonly',
      },
    };
  }
  if (action === 'brand_kit_get') {
    const kitId = typeof rawArgs.kitId === 'string' && rawArgs.kitId.trim() ? rawArgs.kitId.trim() : undefined;
    if (!kitId) {
      throw new ToolInputError('kitId is required for action="brand_kit_get".', 'kitId', 'missing');
    }
    throw new CloudError('NOT_FOUND', `Brand kit '${kitId}' not found (Brand Kits are unavailable in cloud).`, {
      status: 404,
      applied: false,
    });
  }

  if (!ports.assets) {
    throw new CloudError('SERVICE_UNAVAILABLE', 'Asset library service is not wired', { status: 503, applied: false });
  }

  if (action === 'list') {
    // Cloud workspace assets table currently indexes image, video, and audio; return an empty list cleanly for 3d.
    if (rawArgs.modality === '3d') {
      return { result: { assets: [], total: 0, nextOffset: null } };
    }
    const result = await ports.assets.handleAssetsUse(
      ctx.auth,
      {
        action: 'list',
        ...(typeof rawArgs.modality === 'string' ? { modality: rawArgs.modality } : {}),
        ...(typeof rawArgs.source === 'string' ? { source: rawArgs.source } : {}),
        ...(typeof rawArgs.query === 'string' ? { query: rawArgs.query } : {}),
        ...(typeof rawArgs.offset === 'number' ? { offset: rawArgs.offset } : {}),
        ...(typeof rawArgs.limit === 'number' ? { limit: rawArgs.limit } : {}),
      },
      { compatAlias: false, entrySurface: 'studio' },
    );
    return { result };
  }

  const assetId = typeof rawArgs.assetId === 'string' && rawArgs.assetId.trim() ? rawArgs.assetId.trim() : undefined;
  if (!assetId) {
    throw new ToolInputError(`assetId is required for action="${action}".`, 'assetId', 'missing');
  }
  const versionId = typeof rawArgs.versionId === 'string' && rawArgs.versionId.trim() ? rawArgs.versionId.trim() : undefined;

  if (action === 'get') {
    const result = await ports.assets.handleAssetsUse(
      ctx.auth,
      { action: 'get', assetId, ...(versionId ? { versionId } : {}) },
      { compatAlias: false, entrySurface: 'studio' },
    );
    return { result };
  }

  // action === 'read'
  let resolvedVersionId = versionId;
  if (!resolvedVersionId) {
    const detail = await ports.assets.handleAssetsUse(
      ctx.auth,
      { action: 'get', assetId },
      { compatAlias: false, entrySurface: 'studio' },
    );
    const asset = isPlainRecord(detail.asset) ? detail.asset : undefined;
    resolvedVersionId = typeof asset?.currentVersionId === 'string' && asset.currentVersionId.trim()
      ? asset.currentVersionId.trim()
      : undefined;
    if (!resolvedVersionId) {
      throw new CloudError('NOT_FOUND', `Asset '${assetId}' has no readable version.`, { status: 404, applied: false });
    }
  }

  const readResult = await ports.assets.handleAssetsUse(
    ctx.auth,
    {
      action: 'read',
      assetId,
      versionId: resolvedVersionId,
      ...(Array.isArray(rawArgs.timestamps) ? { timestamps: rawArgs.timestamps } : {}),
    },
    { compatAlias: false, entrySurface: 'studio' },
  );
  return { result: readResult, isMultimodalRead: Array.isArray(readResult.content) };
}

export async function handlePilotAssetWrite(
  ctx: McpDispatchContext,
  ports: McpDomainPorts,
  rawArgs: Args,
  claims: PilotTurnClaims,
  mapGameError: (error: unknown) => unknown,
): Promise<{ result: Args; workId?: string }> {
  // Reject host filesystem paths explicitly before schema validation so agents get clear cloud guidance.
  const rawParams = isPlainRecord(rawArgs.params) ? rawArgs.params : undefined;
  if (rawArgs.sourcePath !== undefined || rawParams?.sourcePath !== undefined) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      'LOCAL_PATH_UNSUPPORTED_IN_CLOUD: Local host filesystem import is unavailable in cloud. Register mounted game assets via params.projectId + params.path (under assets/), or pass params.url with requestId for public HTTPS media.',
      { status: 400, applied: false, details: { legacyCode: 'LOCAL_PATH_UNSUPPORTED_IN_CLOUD' } },
    );
  }

  const def = pilotTurnToolsByName.get('opendesign_asset_write')!;
  validateInput(def.inputSchema, rawArgs);

  const action = String(rawArgs.action);
  const params = isPlainRecord(rawArgs.params) ? rawArgs.params : {};

  if (action === 'brand_kit_write') {
    requireScopes(ctx.auth, ['assets:write']);
    assertPilotWritable(ctx.auth);
    throw featureDeferredP2('brand_kit_website_capture');
  }

  if (action === 'update') {
    requireScopes(ctx.auth, ['assets:write']);
    assertPilotWritable(ctx.auth);
    const assetId = typeof rawArgs.assetId === 'string' && rawArgs.assetId.trim() ? rawArgs.assetId.trim() : undefined;
    if (!assetId) {
      throw new ToolInputError('assetId is required for action="update".', 'assetId', 'missing');
    }
    const name = typeof rawArgs.name === 'string' ? rawArgs.name : typeof params.name === 'string' ? params.name : undefined;
    const trashed = typeof params.trashed === 'boolean' ? params.trashed : undefined;
    const currentVersionId = typeof params.currentVersionId === 'string' ? params.currentVersionId : undefined;
    if (name === undefined && trashed === undefined && currentVersionId === undefined) {
      throw new ToolInputError('Provide name, params.trashed, or params.currentVersionId to update an asset.', 'params', 'missing');
    }
    if (!ports.assets) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Asset library service is not wired', { status: 503, applied: false });
    }
    const result = await ports.assets.handleAssetsUse(
      ctx.auth,
      {
        action: 'update',
        assetId,
        changes: {
          ...(name !== undefined ? { name } : {}),
          ...(trashed !== undefined ? { trashed } : {}),
          ...(currentVersionId !== undefined ? { currentVersionId } : {}),
        },
      },
      { compatAlias: false, entrySurface: 'studio' },
    );
    return { result };
  }

  if (action === 'import') {
    const assetId =
      typeof rawArgs.assetId === 'string' && rawArgs.assetId.trim()
        ? rawArgs.assetId.trim()
        : typeof params.assetId === 'string' && params.assetId.trim()
          ? params.assetId.trim()
          : undefined;
    const projectId =
      typeof params.projectId === 'string' && params.projectId.trim()
        ? params.projectId.trim()
        : typeof params.gameId === 'string' && params.gameId.trim()
          ? params.gameId.trim()
          : undefined;
    const publicUrl =
      typeof params.url === 'string' && params.url.trim()
        ? params.url.trim()
        : typeof params.sourceUrl === 'string' && params.sourceUrl.trim()
          ? params.sourceUrl.trim()
          : undefined;

    if (typeof params.gameId === 'string' && params.gameId.trim() && params.gameId.trim() !== projectId) {
      throw new ToolInputError('Conflicting projectId and gameId.', 'params', 'invalid_format');
    }
    const outputs = params.source === 'conversation_outputs';
    const checkJobId = params.checkJobId;
    if (checkJobId !== undefined && (
      typeof checkJobId !== 'string' || !/^shelfidx__[a-f0-9]{64}$/.test(checkJobId)
      || (!outputs && !projectId) || publicUrl || assetId || !params.path || params.paths !== undefined
    )) {
      throw new ToolInputError('Receipt checks require one mounted asset path and a Shelf index job ID.', 'params', 'invalid_format');
    }
    if (outputs && (projectId || assetId || publicUrl || !params.path || params.paths !== undefined)) {
      throw new ToolInputError('Conversation outputs require a single params.path without a project ID.', 'params', 'invalid_format');
    }
    // Import an existing workspace library asset (e.g. a saved rendered video) into a Motion project.
    if (assetId && projectId) {
      requireScopes(ctx.auth, ['assets:read', 'projects:write']);
      assertPilotWritable(ctx.auth);
      const requestId = typeof rawArgs.requestId === 'string' && rawArgs.requestId.trim() ? rawArgs.requestId.trim() : undefined;
      if (!requestId) {
        throw new ToolInputError('requestId is required when importing a library asset into a Motion project.', 'requestId', 'missing');
      }
      if (!ports.importAssets || !ports.assets) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Motion project asset import is unavailable.', { status: 503, applied: false });
      }
      let versionId =
        typeof params.versionId === 'string' && params.versionId.trim() ? params.versionId.trim() : undefined;
      const detail = await ports.assets.handleAssetsUse(
        ctx.auth,
        { action: 'get', assetId, ...(versionId ? { versionId } : {}) },
        { compatAlias: false, entrySurface: 'studio' },
      );
      const asset = isPlainRecord(detail.asset) ? detail.asset : undefined;
      if (!asset || asset.trashed === true || typeof asset.trashedAt === 'number') {
        throw new CloudError('NOT_FOUND', `Asset '${assetId}' is not available for import.`, { status: 404, applied: false });
      }
      if (!versionId) {
        versionId =
          typeof asset.currentVersionId === 'string' && asset.currentVersionId.trim()
            ? asset.currentVersionId.trim()
            : undefined;
      }
      if (!versionId) {
        throw new CloudError('NOT_FOUND', `Asset '${assetId}' has no importable version.`, { status: 404, applied: false });
      }
      const name =
        typeof rawArgs.name === 'string' && rawArgs.name.trim()
          ? rawArgs.name.trim()
          : typeof params.name === 'string' && params.name.trim()
            ? params.name.trim()
            : undefined;
      const imported = await ports.importAssets.importItems(ctx.auth, {
        projectId,
        requestId,
        items: [
          {
            itemId: `library-${assetId}-${versionId}`,
            source: { kind: 'library_asset', assetId, versionId },
            ...(name ? { name } : {}),
          },
        ],
      });
      return { result: imported as unknown as Args, workId: projectId };
    }

    if (outputs || projectId) {
      requireScopes(ctx.auth, ['assets:read', 'assets:write', 'projects:read']);
      assertPilotWritable(ctx.auth);
      const revisions = ctx.shelfRevisions ?? {};
      let call: CloudAssetIndexCall;
      if (!projectId) {
        const outputPath = normalizeGameAssetPath(params.path);
        if (outputPath.split('/').some(part => part.startsWith('.'))) {
          throw new ToolInputError('Conversation outputs must use a visible assets/ path.', 'params', 'invalid_format');
        }
        call = { outputPath, revisions };
      } else {
        if (projectId === '_outputs') {
          throw new ToolInputError('Use source="conversation_outputs" with an assets/ path and no project ID.', 'params', 'invalid_format');
        }
        let paths: string[] | undefined;
        if (params.paths !== undefined) {
          if (!Array.isArray(params.paths) || params.paths.length === 0 || params.paths.length > 100) {
            throw new ToolInputError('params.paths must be a non-empty array of 1–100 game-relative assets/ paths.', 'params', 'invalid_format');
          }
          paths = params.paths.map(normalizeGameAssetPath);
        } else if (params.path !== undefined) {
          paths = [normalizeGameAssetPath(params.path)];
        }
        call = { gameId: projectId, ...(paths ? { paths } : {}), revisions };
      }
      if (typeof checkJobId === 'string') call.checkJobId = checkJobId;
      const indexGameAssets = ports.pilotGames?.indexGameAssets;
      if (!indexGameAssets) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Workspace asset indexing is unavailable.', { status: 503, applied: false });
      }
      try {
        const result = await indexGameAssets(claims, call);
        return { result, ...(projectId ? { workId: projectId } : {}) };
      } catch (error) {
        throw mapGameError(error);
      }
    }

    if (publicUrl) {
      requireScopes(ctx.auth, ['assets:write']);
      assertPilotWritable(ctx.auth);
      const requestId = typeof rawArgs.requestId === 'string' && rawArgs.requestId.trim() ? rawArgs.requestId.trim() : undefined;
      if (!requestId) {
        throw new ToolInputError('requestId is required when importing from a public HTTPS URL.', 'requestId', 'missing');
      }
      const fallbackName = (() => {
        try {
          const base = new URL(publicUrl).pathname.split('/').filter(Boolean).pop();
          return base && base.length <= 200 ? base : 'imported-asset';
        } catch {
          return 'imported-asset';
        }
      })();
      const name =
        typeof rawArgs.name === 'string' && rawArgs.name.trim()
          ? rawArgs.name.trim()
          : typeof params.name === 'string' && params.name.trim()
            ? params.name.trim()
            : fallbackName;
      const importFromPublicUrl = ports.assets?.importFromPublicUrl;
      if (!importFromPublicUrl) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Public URL asset import is unavailable.', { status: 503, applied: false });
      }
      const expectedModality =
        params.expectedModality === 'image' || params.expectedModality === 'video' || params.expectedModality === 'audio'
          ? params.expectedModality
          : undefined;
      const result = await importFromPublicUrl(ctx.auth, {
        url: publicUrl,
        name,
        requestId,
        ...(expectedModality ? { expectedModality } : {}),
        ...(typeof params.targetProjectId === 'string' ? { targetProjectId: params.targetProjectId } : {}),
        ...(typeof rawArgs.assetId === 'string' ? { targetAssetId: rawArgs.assetId } : {}),
        ...(typeof params.parentVersionId === 'string' ? { parentVersionId: params.parentVersionId } : {}),
      });
      return { result };
    }

    throw new ToolInputError(
      'Cloud asset import requires assetId + params.projectId + requestId (import a library asset into a Motion project), params.projectId (with optional params.path/paths under assets/ to register mounted game assets), or params.url (public HTTPS URL + requestId).',
      'params',
      'missing',
    );
  }

  // action === 'acquire_catalog'
  const catalogId =
    typeof rawArgs.catalogId === 'string' && rawArgs.catalogId.trim()
      ? rawArgs.catalogId.trim()
      : typeof params.catalogId === 'string' && params.catalogId.trim()
        ? params.catalogId.trim()
        : undefined;

  const gameKitRequest = resolveAcquireGameKitRequest(catalogId, params);
  if (gameKitRequest) {
    requireScopes(ctx.auth, ['assets:write', 'projects:write']);
    assertPilotWritable(ctx.auth);
    const gameId =
      typeof params.projectId === 'string' && params.projectId.trim()
        ? params.projectId.trim()
        : typeof params.gameId === 'string' && params.gameId.trim()
          ? params.gameId.trim()
          : undefined;
    if (!gameId) {
      throw new ToolInputError(
        'Pass the target mounted game as params.projectId to install a built-in game-kit runtime kit.',
        'params',
        'missing',
      );
    }
    if (!ports.pilotGames) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Game storage is unavailable.', { status: 503, applied: false });
    }
    const expectedRevision =
      typeof params.expectedRevision === 'string' && params.expectedRevision.trim()
        ? params.expectedRevision.trim()
        : typeof params.revision === 'string' && params.revision.trim()
          ? params.revision.trim()
          : undefined;
    let installed: unknown;
    try {
      installed = await ports.pilotGames.callGameTool(claims, {
        gameId,
        name: 'openmotion_game_install_runtime_kit',
        args: {
          id: gameId,
          kitIds: gameKitRequest.kitIds,
          ...(expectedRevision ? { expectedRevision } : {}),
        },
        write: true,
        revisions: ctx.shelfRevisions ?? {},
      });
    } catch (error) {
      throw mapGameError(error);
    }
    const record = isPlainRecord(installed) ? installed : { result: installed ?? null };
    return { result: { catalogId: gameKitRequest.catalogId, projectId: gameId, ...record }, workId: gameId };
  }

  if (!catalogId) {
    throw new ToolInputError('catalogId is required for action="acquire_catalog".', 'catalogId', 'missing');
  }

  if (BUILTIN_PROP_KIT_RE.test(catalogId)) {
    requireScopes(ctx.auth, ['assets:write', 'projects:write']);
    assertPilotWritable(ctx.auth);
    const gameId =
      typeof params.projectId === 'string' && params.projectId.trim()
        ? params.projectId.trim()
        : typeof params.gameId === 'string' && params.gameId.trim()
          ? params.gameId.trim()
          : undefined;
    if (!gameId) {
      throw new ToolInputError(
        'Pass the target mounted game as params.projectId to import a built-in opengame-kits 3D prop.',
        'params',
        'missing',
      );
    }
    if (!ports.pilotGames) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Game storage is unavailable.', { status: 503, applied: false });
    }
    const palette = typeof params.palette === 'string' && params.palette.trim() ? params.palette.trim() : undefined;
    let imported: unknown;
    try {
      imported = await ports.pilotGames.callGameTool(claims, {
        gameId,
        name: 'openmotion_game_import_game_prop',
        args: { id: gameId, catalogId, ...(palette ? { palette } : {}) },
        write: true,
        revisions: ctx.shelfRevisions ?? {},
      });
    } catch (error) {
      throw mapGameError(error);
    }
    const record = isPlainRecord(imported) ? imported : { result: imported ?? null };
    return { result: { catalogId, projectId: gameId, ...record }, workId: gameId };
  }

  if (catalogId.startsWith(DESIGN_SYSTEM_CATALOG_PREFIX)) {
    const designSystemId = catalogId.slice(DESIGN_SYSTEM_CATALOG_PREFIX.length).trim();
    if (!isDesignCatalogId(designSystemId)) {
      throw new ToolInputError(
        `Invalid design system catalogId "${catalogId}". Use "design-system:<id>".`,
        'catalogId',
        'invalid_format',
      );
    }
    requireScopes(ctx.auth, ['projects:write']);
    assertPilotWritable(ctx.auth);
    const projectId =
      typeof params.projectId === 'string' && params.projectId.trim()
        ? params.projectId.trim()
        : undefined;
    if (!projectId) {
      throw new ToolInputError(
        'Pass the target mounted Design project as params.projectId to apply a design system.',
        'params',
        'missing',
      );
    }
    const applyDesignSystem = ports.pilotGames?.applyDesignSystem;
    if (!applyDesignSystem) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Design storage is unavailable.', { status: 503, applied: false });
    }
    const requestId =
      typeof rawArgs.requestId === 'string' && rawArgs.requestId.trim()
        ? rawArgs.requestId.trim()
        : undefined;
    if (
      params.expectedRevision !== undefined
      && (typeof params.expectedRevision !== 'string' || !params.expectedRevision.trim())
    ) {
      throw new ToolInputError(
        'params.expectedRevision must be a non-empty string when provided.',
        'params',
        'invalid_format',
      );
    }
    const expectedRevision =
      typeof params.expectedRevision === 'string' && params.expectedRevision.trim()
        ? params.expectedRevision.trim()
        : undefined;
    let applied: Record<string, unknown>;
    try {
      applied = await applyDesignSystem(claims, {
        projectId,
        designSystemId,
        ...(requestId ? { requestId } : {}),
        ...(expectedRevision ? { expectedRevision } : {}),
        revisions: ctx.shelfRevisions ?? {},
      });
    } catch (error) {
      throw mapGameError(error);
    }
    const files = Array.isArray(applied.files) ? applied.files : [];
    const revision =
      typeof applied.revision === 'string' && applied.revision.trim()
        ? applied.revision.trim()
        : undefined;
    const linkedEntry =
      typeof applied.linkedEntry === 'string' || applied.linkedEntry === null
        ? applied.linkedEntry
        : undefined;
    return {
      result: {
        catalogId: `${DESIGN_SYSTEM_CATALOG_PREFIX}${designSystemId}`,
        projectId,
        designSystemId,
        files,
        ...(linkedEntry !== undefined ? { linkedEntry } : {}),
        ...(revision ? { revision } : {}),
      },
      workId: projectId,
    };
  }

  throw new ToolInputError(
    `Catalog item "${catalogId}" cannot be acquired directly in cloud. Use game-kit:<id>, opengame-kits:<category>/<name>, or design-system:<id> with params.projectId, or action="import" with params.url for downloadable public HTTPS assets.`,
    'catalogId',
    'invalid_enum',
  );
}

export async function handlePilotProjectReadExtra(
  ctx: McpDispatchContext,
  ports: McpDomainPorts,
  rawArgs: Args,
  claims: PilotTurnClaims,
  mapGameError: (error: unknown) => unknown,
): Promise<{ result: Args; workId?: string }> {
  const def = pilotTurnToolsByName.get('opendesign_project_read')!;
  const design = rawArgs.studio === 'design';
  const input = design ? rawArgs : normalizeGameKernelArgs('opendesign_project_read', rawArgs) as Args;
  validateInput(design ? pilotDesignReadSchema : def.inputSchema, input);
  requireScopes(ctx.auth, ['projects:read']);

  if (design) {
    const id = String(input.projectId).trim();
    if (!id) throw new ToolInputError('A mounted design projectId is required.', 'projectId', 'missing');
    const getDesign = ports.pilotGames?.getDesign;
    if (!getDesign) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Design storage is unavailable.', { status: 503, applied: false });
    }
    try {
      const { studio, projectId, access, mount } = await getDesign(claims, id);
      return { result: { studio, projectId, access, mount }, workId: id };
    } catch (error) {
      throw mapGameError(error);
    }
  }

  const action = String(input.action);
  if (action === 'list') {
    if (input.projectId !== undefined) {
      throw new ToolInputError('Omit projectId when listing games.', 'projectId', 'invalid_combination');
    }
    const listGames = ports.pilotGames?.listGames;
    if (!listGames) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Game listing is unavailable.', { status: 503, applied: false });
    }
    try {
      const result = await listGames(claims, {
        ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
        ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
      });
      return { result };
    } catch (error) {
      throw mapGameError(error);
    }
  }

  // action === 'versions'
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : undefined;
  if (!projectId) {
    throw new ToolInputError('projectId is required for opendesign_project_read(studio="game", action="versions").', 'projectId', 'missing');
  }
  const getGameVersions = ports.pilotGames?.getGameVersions;
  if (!getGameVersions) {
    throw new CloudError('SERVICE_UNAVAILABLE', 'Game version inspection is unavailable.', { status: 503, applied: false });
  }
  try {
    const result = await getGameVersions(claims, {
      gameId: projectId,
      revisions: ctx.shelfRevisions ?? {},
    });
    return { result, workId: projectId };
  } catch (error) {
    throw mapGameError(error);
  }
}

export async function handlePilotPublishCloudWeb(
  ctx: McpDispatchContext,
  ports: McpDomainPorts,
  rawArgs: Args,
  claims: PilotTurnClaims,
  mapGameError: (error: unknown) => unknown,
): Promise<{ result: Args; workId?: string }> {
  const input = normalizeGameKernelArgs('opendesign_publish', rawArgs) as Args;
  const rawAction = typeof input.action === 'string' ? input.action : undefined;
  if (rawAction === 'publish' || rawAction === 'deploy' || rawAction === 'unpublish') {
    throw new CloudError(
      'FORBIDDEN',
      'Creating, updating, or stopping public HTTPS links requires user confirmation in Studio\'s Publish/Share panel and cannot be invoked directly from a Pilot turn.',
      { status: 403, applied: false, details: { legacyCode: 'CLOUD_PUBLISH_REQUIRES_STUDIO_APPROVAL' } },
    );
  }

  const def = pilotTurnToolsByName.get('opendesign_publish')!;
  validateInput(def.inputSchema, input);

  const action = String(input.action);
  const studio = typeof input.studio === 'string' ? input.studio : 'game';
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : undefined;
  if (!projectId) {
    throw new ToolInputError(`Pass the ${studio === 'design' ? 'design project' : 'game'} as projectId.`, 'projectId', 'missing');
  }

  if (action !== 'status' && action !== 'deploy_status') {
    throw new ToolInputError(
      `Unsupported cloud_web action "${action}". Use "status" or "deploy_status" to inspect live link status.`,
      'action',
      'invalid_enum',
    );
  }

  requireScopes(ctx.auth, ['projects:read']);
  if (studio === 'design') {
    if (!ports.designPublication) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Design publication service is unavailable.', { status: 503, applied: false });
    }
    const getDesign = ports.pilotGames?.getDesign;
    if (!getDesign) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Design storage is unavailable.', { status: 503, applied: false });
    }
    try {
      await getDesign(claims, projectId);
    } catch (error) {
      throw mapGameError(error);
    }
    const status = await ports.designPublication.status(ctx.auth, projectId, undefined, { allowPilotTurn: true });
    return {
      workId: projectId,
      result: {
        studio: 'design',
        target: 'cloud_web',
        ...(status as unknown as Args),
      },
    };
  }
  if (!ports.gamePublication) {
    throw new CloudError('SERVICE_UNAVAILABLE', 'Game publication service is unavailable.', { status: 503, applied: false });
  }
  // Scope cloud_web status reads to games mounted in the current Pilot conversation when listing is wired.
  if (ports.pilotGames?.listGames) {
    let listed: Args;
    try {
      listed = await ports.pilotGames.listGames(claims, { limit: 200 });
    } catch (error) {
      throw mapGameError(error);
    }
    const mountedGames = Array.isArray(listed.games) ? listed.games : [];
    const isMounted = mountedGames.some(
      entry => isPlainRecord(entry) && (entry.projectId === projectId || entry.id === projectId),
    );
    if (!isMounted) {
      const hint = projectId === '_outputs'
        ? 'It refers to the conversation outputs folder (_outputs), not a game project. Call opendesign_project_write(action="create", studio="game", requestId=..., prompt=...) first.'
        : mountedGames.length === 0
          ? '0 game projects are currently mounted. Call opendesign_project_write(action="create", studio="game", requestId=..., prompt=...) first.'
          : 'Call opendesign_project_read(action="list", studio="game") to see mounted game project IDs.';
      throw new CloudError('FORBIDDEN', `Game ${projectId} is not mounted in this conversation. ${hint}`, {
        status: 403,
        applied: false,
        details: { legacyCode: 'project_not_mounted' },
      });
    }
  }

  const status = await ports.gamePublication.status(ctx.auth, projectId);
  return {
    workId: projectId,
    result: {
      studio: 'game',
      target: 'cloud_web',
      ...(status as unknown as Args),
    },
  };
}

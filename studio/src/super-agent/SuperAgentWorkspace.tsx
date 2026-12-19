import { useStudioPortalContainer } from '../components/ui/PortalContainer';
import { getPrivateAccountLeaveEpoch, getPrivateStorageEpoch, isCurrentPrivateStorageEpoch } from '../motion/swrCache';
import { Dialog } from '@base-ui/react/dialog';
import { gameFetch } from '../gameHostBoundary/api';
import { downloadGameFile } from './gameDownload';
import { currentGameUrl, gameArtifactPath, replaceGameUrl } from '../gameHostBoundary/chrome';
import { readStorage, writeStorage } from '../gameHostBoundary/storage';
import { flushSync } from 'react-dom';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Suspense, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { LOCAL_DIRECT_RUNTIME_ID, PILOT_AGENT_ID, PILOT_RUNTIME_ID, type AgentRuntimeInfo } from '../../../shared/agent-runtimes';
import { hostAppLabel, pickDefaultAgent } from '../../../shared/host-default-agent';
import { defaultEngineForRuntime, effectiveEngineForRuntime, preferredCloudModel } from './runtimeDefaultEngine';
import type { AgentChoice, LocalAgent } from '../../../shared/local-agents';
import { assetMediaUrl, parseLibraryAssetRef, type LibraryAsset } from '../../../shared/asset-library';
import { assetRequest } from '../motion/assetClient';
import { ensureActiveLocaleNamespaces } from '../i18n/messages';
import { motionApi } from '../motion/useWorkspace';
import { detectGameAssetPreview } from '../../../shared/game-asset-preview';
import { selectedGameRevision } from '../../../shared/taptap-publish';
import { assetKindForModality, collapseSupersededProjectArtifacts, isMediaArtifact, mediaArtifactAttachment, presentedAssetIds } from './assetPresentation';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { designRoutes } from '../../../shared/design-project';
import type { GameCard } from '../../../shared/game-contract';
import type { ProviderSetupEntry } from '../../../shared/workspace-url';
import {
  NEW_VIEWER_TAB_ID, SUPER_AGENT_API,
  safeBrowserTabId,
  summarizeSuperAgentChat,
  type SuperAgentActionCard,
  type SuperAgentArtifact,
  type SuperAgentChat,
  type SuperAgentChoiceCardResponse,
  type SuperAgentDesignModuleId,
  type SuperAgentEngine,
  type SuperAgentChatSummary,
  type SuperAgentContextTag,
  type SuperAgentFileOperation,
  type SuperAgentFollowUpMode,
  type SuperAgentIntent,
  type SuperAgentInteractionTrack,
  type SuperAgentPermissionMode,
  type SuperAgentPromptSegment,
  type SuperAgentResourceAttachment,
  type SuperAgentResourceCatalog,
  type SuperAgentTurnInput,
} from '../../../shared/super-agent';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useToast } from '../hooks/useToast';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { RouteSurfaceFallback } from '../motion/RouteSurfaceFallback';
import { consumeSuperAgentHandoff, holdSuperAgentHandoff, queueSuperAgentHandoff, subscribeSuperAgentHandoff } from '../motion/superAgentHandoff';
import { readSuperAgentPromptLink, withoutSuperAgentPromptLink } from './superAgentPromptLink';
import { bundledGames, communityGames, gameApi, gameRemixIntent, gameTrialPath, mergeGameInteraction, prefetchPublicTrialFrame, recordsGamePlay, rememberInstruction } from '../motion/game/gameCatalog';
import { openEntitlementModal } from '../motion/entitlementModalBus';
import { handleMonetizationGateError } from '../motion/monetization/monetizationGateBus';
import { getCachedCloudDisklessMode, isKnownCloudGuest, useCloudAccountEpoch, useCloudDisklessMode, useIsKnownCloudGuest } from '../utils/cloudRuntime';
import { useExternalAgentSetupAvailable } from '../utils/cloudFeatures';
import {
  fetchExternalPlayableCatalog,
  getExternalPlayableGameById,
  isExternalEmbedRemixBlocked,
} from '../motion/game/externalPlayableGames';
import { isTrialGameArtifact } from './gamePublish/gamePublishEntry';
import { useGameFeedController } from '../motion/game/gameFeedEngine';
import { isMultiplayerGameArtifact, localizedGameTitle, toGameArtifact, toGameResourceAttachment } from '../motion/game/gameSuperAgent';
import { ORIGINAL_SKIN_ID, buildRemixCustomization, claimAgentEdit, clearAgentEdit, flushPendingRemixSaves, getRemixState, hydrateGameCopyFromServer, readRemixSpec, recordGameCopy, startAgentEdit } from '../motion/game/gameSkins';
import type { GameRemixOverrides } from './GameRemixHost';
import { reportGameAction, reportGameClick, reportGameCreate, type LeaderboardOrigin } from '../motion/game/gameTracking';
import { GameBuildWaitBanner, notifyBuildFinishedInBackground } from './GameBuildWait';
import { buildWaitTitleFrom, findBuildWaitArtifact, finishedBuildPhase, readBuildWait, updateBuildWait, useBuildWait, writeBuildWait } from './buildWaitStore';
import { gatewayRequest } from '../motion/gatewayClient';
import { openAgentRuntimesSettings, useAgentRuntimes } from '../motion/useAgentRuntimes';
import { notifyAgentsChanged, useLocalAgents } from '../motion/useLocalAgents';
import { resolveFableAgentSelection, type FableAgentSelectionMatch } from '../motion/model-hubs/fableCollection';
import { preloadableLazyWithChunkReload } from '../utils/chunkReload';
import { loadLastCloudModel, saveLastCloudModel, savedPermissionMode, savePermissionMode, useFollowUpBehavior } from '../utils/superAgentPreferences';
import {
  upsertChatSummary,
  useBackgroundTasksPolling,
  useOptionalAgentTasks,
} from './AgentTasksContext';
import { ConversationSidebar } from './ConversationSidebar';
import {
  bindGamePublishChatIfUnbound,
  closeGamePublishIfActive,
  unbindGamePublishChatIfActive,
} from './gamePublish/gamePublishLifecycle';
import { useReadTaskResults } from './useReadTaskResults';
import { useLaunchHostAgent } from './launchHost';
import type { ComposerCommandId } from './ComposerMentionMenu';
import { ConversationStream, type AgentSelection, type DraftStudio } from './ConversationStream';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';
import { resourceKey } from './ResourcePickerDialog';

const LazySupportingAssetLightbox = preloadableLazyWithChunkReload(() =>
  Promise.all([
    import('./SupportingAssetsSection'),
    ensureActiveLocaleNamespaces(['assets']).catch(() => {}),
  ]).then(([module]) => ({ default: module.SupportingAssetLightbox })),
);
import {
  approveSuperAgentAction,
  closeSuperAgentBrowserTab,
  compactSuperAgentChat,
  createSuperAgentChat,
  deleteSuperAgentChat,
  deleteSuperAgentQueuedMessage,
  dismissExternalSuperAgentTask,
  enqueueSuperAgentMessage,
  fetchWorkspaceResources,
  getSuperAgentChat,
  isStaleSuperAgentSnapshot,
  listSuperAgentChats,
  peekCachedSuperAgentChat,
  peekCachedSuperAgentChatList,
  peekCachedSuperAgentExternalTasks,
  peekCachedWorkspaceResources,
  prefetchSuperAgentChat,
  seedCachedSuperAgentChat,
  subscribeSuperAgentCacheOwner,
  superAgentCacheOwner,
  sendSuperAgentQueuedMessageNow,
  startSuperAgentTurn,
  stopSuperAgentChat,
  submitSuperAgentFeedback,
  subscribeSuperAgentChat,
  superAgentSessionExportUrl,
  switchSuperAgentChatModel,
  updateSuperAgentChat,
  updateSuperAgentQueuedMessage,
} from './superAgentClient';
import './superAgent.css';

type InternalArtifactRoute =
  | { kind: 'artifact'; artifactId: string }
  | { kind: 'library-asset'; assetId: string; versionId: string; canonicalUrl: string }
  | { kind: 'workspace-file'; path: string; rootKey?: string };

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function isSameAppOrigin(parsed: URL, currentOrigin?: string): boolean {
  if (!currentOrigin) return false;
  try {
    const current = new URL(currentOrigin);
    if (parsed.origin === current.origin) return true;
    return parsed.protocol === current.protocol
      && parsed.port === current.port
      && isLoopbackHost(parsed.hostname)
      && isLoopbackHost(current.hostname);
  } catch {
    return false;
  }
}

function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseLibraryAssetPath(pathname: string): { assetId: string; versionId: string } | null {
  const match = pathname.match(/^\/(?:motion-api|api)\/assets\/([^/?#]+)\/versions\/([^/?#]+)\/(?:file|media)\/?$/i);
  if (!match) return null;
  const assetId = decodePathSegment(match[1]);
  const versionId = decodePathSegment(match[2]);
  return assetId && versionId ? { assetId, versionId } : null;
}

function normalizeInternalPathForMatch(rawUrl: string, currentOrigin?: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    return gameArtifactPath(trimmed.split(/[?#]/)[0]).replace(/^\/api\//i, '/motion-api/');
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!isSameAppOrigin(parsed, currentOrigin)) return null;
      return gameArtifactPath(parsed.pathname).replace(/^\/api\//i, '/motion-api/');
    } catch {
      return null;
    }
  }
  return null;
}

function matchLibraryAssetRoute(
  assetRef: { assetId: string; versionId: string },
  artifacts: readonly SuperAgentArtifact[],
  currentOrigin?: string,
): InternalArtifactRoute {
  const existing =
    artifacts.find(
      item => !item.animation && item.assetId === assetRef.assetId && (!item.versionId || item.versionId === assetRef.versionId),
    )
    ?? artifacts.find(item => item.id === `asset:${assetRef.assetId}:${assetRef.versionId}`)
    ?? artifacts.find(item => {
      if (!item.url) return false;
      const itemPath = normalizeInternalPathForMatch(item.url, currentOrigin);
      const itemRef = itemPath ? parseLibraryAssetPath(itemPath) : null;
      return Boolean(itemRef && itemRef.assetId === assetRef.assetId && itemRef.versionId === assetRef.versionId);
    });
  if (existing) return { kind: 'artifact', artifactId: existing.id };
  return {
    kind: 'library-asset',
    assetId: assetRef.assetId,
    versionId: assetRef.versionId,
    canonicalUrl: assetMediaUrl(assetRef.assetId, assetRef.versionId),
  };
}

export function resolveInternalArtifactRoute(
  rawTarget: string,
  artifacts: readonly SuperAgentArtifact[],
  currentOrigin?: string,
): InternalArtifactRoute | null {
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;

  // Resolve local disk paths under `<dataDir>/asset-library/files/<assetId>/<versionId>/<file>`
  // (e.g. from tool-output filePath links in assistant Markdown) into native library assets.
  const directLibraryRef = parseLibraryAssetRef(trimmed, currentOrigin);
  if (directLibraryRef) {
    return matchLibraryAssetRoute(directLibraryRef, artifacts, currentOrigin);
  }

  let parsed: URL;
  if (trimmed.startsWith('/')) {
    try {
      parsed = new URL(trimmed, currentOrigin || 'http://localhost');
    } catch {
      return null;
    }
  } else if (/^https?:\/\//i.test(trimmed)) {
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (!isSameAppOrigin(parsed, currentOrigin)) return null;
  } else {
    return null;
  }

  const pathname = gameArtifactPath(parsed.pathname);

  const assetRef = parseLibraryAssetPath(pathname);
  if (assetRef) {
    return matchLibraryAssetRoute(assetRef, artifacts, currentOrigin);
  }

  const fileContentMatch = pathname.match(/^\/(?:motion-api|api)\/super-agent\/file-content\/?$/i);
  if (fileContentMatch) {
    const filePath = parsed.searchParams.get('path')?.trim();
    if (filePath) {
      const nestedLibraryRef = parseLibraryAssetRef(filePath, currentOrigin);
      if (nestedLibraryRef) {
        return matchLibraryAssetRoute(nestedLibraryRef, artifacts, currentOrigin);
      }
      const rootKey = parsed.searchParams.get('rootKey')?.trim() || undefined;
      return { kind: 'workspace-file', path: filePath, rootKey };
    }
  }

  const requestedGameRevision = parsed.searchParams.get('revision')?.trim() || parsed.searchParams.get('rev')?.trim() || '';
  const findMatchingGameArtifact = (gameId: string) => {
    const matches = artifacts.filter(
      item => item.kind === 'game-project'
        && (item.projectId === gameId || item.id === `game:${gameId}` || item.id.startsWith(`game:${gameId}@`)),
    );
    if (!matches.length) return undefined;
    if (requestedGameRevision) {
      const exact = matches.find(
        item => item.id === `game:${gameId}@${requestedGameRevision}`
          || selectedGameRevision(gameId, item.url) === requestedGameRevision,
      );
      if (exact) return exact;
    }
    return matches[matches.length - 1];
  };

  const gamePlayMatch = pathname.match(/^\/(?:motion-api|api)\/games\/([^/?#]+)\/play(?:\/(.+))?$/i);
  if (gamePlayMatch) {
    const gameId = decodePathSegment(gamePlayMatch[1]);
    const rawSubpath = gamePlayMatch[2]
      ? gamePlayMatch[2].split('/').map(decodePathSegment).join('/').replace(/^\/+/, '')
      : '';
    if (rawSubpath && detectGameAssetPreview(rawSubpath) !== null) {
      return { kind: 'workspace-file', path: rawSubpath, rootKey: `game:${gameId}` };
    }
    const existing = findMatchingGameArtifact(gameId);
    if (existing) return { kind: 'artifact', artifactId: existing.id };
  }

  const gameMatch = pathname.match(/^\/(?:motion-api|api)\/games\/([^/?#]+)\//i);
  if (gameMatch) {
    const gameId = decodePathSegment(gameMatch[1]);
    const existing = findMatchingGameArtifact(gameId);
    if (existing) return { kind: 'artifact', artifactId: existing.id };
  }

  const designMatch = pathname.match(/^\/(?:motion-api|api)\/design\/raw\/([^/?#]+)\//i);
  if (designMatch) {
    const designId = decodePathSegment(designMatch[1]);
    const existing = artifacts.find(
      item => item.kind === 'design-project' && (item.projectId === designId || item.id === `design:${designId}`),
    );
    if (existing) return { kind: 'artifact', artifactId: existing.id };
  }

  const normalizedTargetPath = pathname.replace(/^\/api\//i, '/motion-api/');
  const directMatch = artifacts.find(item => {
    if (!item.url) return false;
    const itemPath = normalizeInternalPathForMatch(item.url, currentOrigin);
    return Boolean(itemPath && itemPath === normalizedTargetPath);
  });
  return directMatch ? { kind: 'artifact', artifactId: directMatch.id } : null;
}

function artifactKindFromContentType(contentType: string | null): 'asset-3d' | 'asset-audio' | 'asset-video' | 'asset-image' | null {
  if (!contentType) return null;
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime === 'model/gltf-binary' || mime === 'model/gltf+json') return 'asset-3d';
  if (mime.startsWith('audio/')) return 'asset-audio';
  if (mime.startsWith('video/')) return 'asset-video';
  if (mime.startsWith('image/')) return 'asset-image';
  return null;
}

function modeChatIntent(mode?: SuperAgentCreationModeId | null): SuperAgentIntent | undefined {
  if (mode === 'game') return 'game';
  if (mode === 'design') return 'design';
  if (mode === 'research') return 'research';
  if (mode === 'visualization') return 'visualization';
  if (mode === 'motion' || mode === 'media') return 'video';
  return undefined;
}

function isCloudGameChat(chat: SuperAgentChat) {
  return chat.runtimeId === PILOT_RUNTIME_ID || getCachedCloudDisklessMode();
}

function isPendingCloudGame(chat: SuperAgentChat, artifact: SuperAgentArtifact | undefined) {
  // Older building cards could carry a Shelf revision for the starter files.
  return artifact?.kind === 'game-project' && artifact.buildPhase === 'building' && isCloudGameChat(chat);
}

function hasAutoPreviewContent(chat: SuperAgentChat) {
  const selected = chat.artifacts.find(item => item.id === chat.activeArtifactId) ?? chat.artifacts.at(-1);
  return !isPendingCloudGame(chat, selected)
    && chat.artifacts.some(item => item.kind !== 'asset-image' && item.kind !== 'workspace-file');
}

function viewerChoiceKey(owner: string, chatId: string) {
  return `motion.super-agent.viewer-choice.${owner}.${chatId}`;
}

function presentChatArtifacts(artifacts: SuperAgentArtifact[]) {
  const { artifacts: withoutSupersededProjects, replaced } = collapseSupersededProjectArtifacts(artifacts);
  const motionExports = withoutSupersededProjects.filter((item): item is SuperAgentArtifact & { projectId: string } =>
    item.kind === 'motion-export' && Boolean(item.projectId && item.downloadUrl));
  const latestByProject = new Map<string, SuperAgentArtifact>();
  for (const item of motionExports) {
    const latest = latestByProject.get(item.projectId);
    if (!latest || (item.exportRequestedAt ?? item.createdAt) >= (latest.exportRequestedAt ?? latest.createdAt)) {
      latestByProject.set(item.projectId, item);
    }
  }
  for (const item of motionExports) {
    const latest = latestByProject.get(item.projectId);
    if (latest && latest.id !== item.id) replaced.set(item.id, latest.id);
  }
  return {
    artifacts: replaced.size ? artifacts.filter(item => !replaced.has(item.id)) : artifacts,
    replaced,
  };
}

const ArtifactBrowserPane = preloadableLazyWithChunkReload(() =>
  Promise.all([
    import('./ArtifactBrowserPane'),
    ensureActiveLocaleNamespaces(['design', 'editor']).catch(() => {}),
  ]).then(([m]) => ({ default: m.ArtifactBrowserPane })),
);

export const preloadArtifactBrowserPane = ArtifactBrowserPane.preload;

const MIN_CENTER_WIDTH = 300;
const MIN_VIEWER_WIDTH = 320;
const RESIZER_SIZE = 1;
const COMPACT_THREE_PANE_WIDTH = 1180;
const COMPACT_STAGE_THREE_PANE_WIDTH = 1440;
const MIN_STACKED_CHAT_HEIGHT = 220;
const MIN_STACKED_VIEWER_HEIGHT = 160;
const STACKED_MOTION_EDITOR_HEIGHT = 480;

export function clampSuperAgentViewerWidth(
  desiredWidth: number,
  totalWidth: number,
  sidebarWidth: number,
): number {
  const desired = Math.round(desiredWidth);
  if (totalWidth <= 0) {
    return Math.max(MIN_VIEWER_WIDTH, Math.min(960, desired));
  }
  const available = Math.max(0, Math.floor(totalWidth - sidebarWidth - RESIZER_SIZE));
  if (available <= MIN_CENTER_WIDTH + MIN_VIEWER_WIDTH) {
    return Math.max(240, Math.floor(available * 0.55));
  }
  const maxViewer = Math.max(
    MIN_VIEWER_WIDTH,
    Math.min(Math.floor(available * 0.72), available - MIN_CENTER_WIDTH),
  );
  return Math.max(MIN_VIEWER_WIDTH, Math.min(maxViewer, desired));
}

export function stackedArtifactViewerHeight(totalHeight: number, preferredHeight: number | null, motionEditor = false) {
  const available = Math.max(0, totalHeight - RESIZER_SIZE);
  // On short screens, let both panes share the available height.
  const min = Math.min(MIN_STACKED_VIEWER_HEIGHT, Math.floor(available * 0.35));
  const max = available - Math.min(MIN_STACKED_CHAT_HEIGHT, Math.floor(available * 0.58));
  const defaultHeight = Math.max(available * 0.52, motionEditor ? STACKED_MOTION_EDITOR_HEIGHT : 0);
  const value = Math.max(min, Math.min(max, Math.round(preferredHeight ?? defaultHeight)));
  return { min, max, value };
}

function resourceToArtifactPatch(
  item: SuperAgentResourceAttachment,
): Partial<SuperAgentArtifact> | null {
  if (item.kind === 'design-project') {
    return {
      id: `design:${item.id}`,
      kind: 'design-project',
      title: item.title,
      subtitle: item.subtitle,
      projectId: item.id,
      scenario: item.scenario,
      entry: 'index.html',
      url: item.previewUrl || designRoutes.raw(item.id, 'index.html'),
    };
  }
  if (item.kind === 'motion-project') {
    return {
      id: `motion:${item.id}`,
      kind: 'motion-project',
      title: item.title,
      subtitle: item.subtitle || 'Motion Studio',
      projectId: item.id,
    };
  }
  if (item.kind === 'asset' && item.versionId) {
    const kind = assetKindForModality[item.modality ?? 'image'];
    const url = assetMediaUrl(item.id, item.versionId);
    return {
      id: `asset:${item.id}:${item.versionId}`,
      kind,
      title: item.title,
      subtitle: item.subtitle,
      assetId: item.id,
      versionId: item.versionId,
      url,
      downloadUrl: `${url}?download=1`,
    };
  }
  if (item.kind === 'brand-kit') {
    return {
      id: `brand:${item.id}`,
      kind: 'brand-kit',
      title: item.title,
      subtitle: item.subtitle,
      kitId: item.id,
    };
  }
  if (item.kind === 'game-project') {
    const isCommunityExternal = item.id.startsWith('community-') || Boolean(item.tags?.includes('community'));
    if (isCommunityExternal) {
      let safeExternalUrl: string | null = null;
      if (item.previewUrl) {
        try {
          const parsed = new URL(item.previewUrl);
          if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            safeExternalUrl = parsed.href;
          }
        } catch {
          safeExternalUrl = null;
        }
      }
      if (!safeExternalUrl) return null;
      return {
        id: `game:${item.id}`,
        kind: 'game-project',
        title: item.title,
        subtitle: item.subtitle || 'Game Studio',
        playableAd: item.playableAd,
        url: safeExternalUrl,
      };
    }

    // Regular game attachments may carry a cover thumbnail in `previewUrl`; only extract a
    // verified `templatePublicationId` when `previewUrl` is an exact play entry URL for `item.id`.
    let pinnedPublicationId: string | undefined;
    if (item.previewUrl && item.previewUrl.startsWith('/')) {
      try {
        const parsed = new URL(item.previewUrl, 'https://studio.invalid');
        const expectedSuffix = `/games/${encodeURIComponent(item.id)}/play/index.html`;
        const path = gameArtifactPath(parsed.pathname);
        if (
          (path === parsed.pathname ? path : normalizeInternalPathForMatch(path)) === `/motion-api${expectedSuffix}`
          || parsed.pathname === `/cloud-api${expectedSuffix}`
        ) {
          const pub = parsed.searchParams.get('templatePublicationId') ?? '';
          if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(pub)) {
            pinnedPublicationId = pub;
          }
        }
      } catch {
        pinnedPublicationId = undefined;
      }
    }
    return {
      id: `game:${item.id}`,
      kind: 'game-project',
      title: item.title,
      subtitle: item.subtitle || 'Game Studio',
      playableAd: item.playableAd,
      projectId: item.id,
      url: gameTrialPath(item.id, pinnedPublicationId),
    };
  }
  if (item.kind === 'file' && (item.filePath || item.rootKey === 'upload')) {
    const uploadId = item.rootKey === 'upload' ? item.id : undefined;
    const url = uploadId ? `${SUPER_AGENT_API}/uploads/${encodeURIComponent(uploadId)}` : item.previewUrl;
    return {
      id: `file:${item.id}`,
      kind: 'workspace-file',
      title: item.title,
      subtitle: item.filePath || item.subtitle,
      ...(uploadId ? { projectId: uploadId } : {}),
      ...(item.filePath ? { filePath: item.filePath } : {}),
      ...(item.rootKey ? { rootKey: item.rootKey } : {}),
      ...(typeof item.sizeBytes === 'number' ? { sizeBytes: item.sizeBytes } : {}),
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      ...(url ? { url, downloadUrl: `${url}${url.includes('?') ? '&' : '?'}download=1` } : {}),
    };
  }
  return null;
}

function artifactToResourceAttachment(artifact: SuperAgentArtifact): SuperAgentResourceAttachment | null {
  if (artifact.kind === 'workspace-file') {
    return {
      id: artifact.id.startsWith('file:') ? artifact.id.slice('file:'.length) : artifact.id,
      kind: 'file',
      title: artifact.title,
      subtitle: artifact.subtitle || artifact.filePath,
      filePath: artifact.filePath,
      rootKey: artifact.rootKey,
      artifactId: artifact.id,
      sizeBytes: artifact.sizeBytes,
      mimeType: artifact.mimeType,
      previewUrl: artifact.url,
    };
  }
  if (isMediaArtifact(artifact.kind)) return mediaArtifactAttachment(artifact);
  if (artifact.kind === 'brand-kit' && artifact.kitId) {
    return {
      id: artifact.kitId,
      kind: 'brand-kit',
      title: artifact.title,
      subtitle: artifact.subtitle,
    };
  }
  if (artifact.kind === 'design-project' && artifact.projectId) {
    return {
      id: artifact.projectId,
      kind: 'design-project',
      title: artifact.title,
      subtitle: artifact.subtitle,
      scenario: artifact.scenario,
      previewUrl: artifact.url,
    };
  }
  if (artifact.kind === 'motion-project' && artifact.projectId) {
    return {
      id: artifact.projectId,
      kind: 'motion-project',
      title: artifact.title,
      subtitle: artifact.subtitle,
    };
  }
  if (artifact.kind === 'game-project' && artifact.projectId) {
    return {
      id: artifact.projectId,
      kind: 'game-project',
      title: artifact.title,
      subtitle: artifact.subtitle,
      playableAd: artifact.playableAd,
    };
  }
  return null;
}

export function SuperAgentWorkspace({
  active,
  chatId,
  homeVisit,
  requestedMode = null,
  requestedModeExplicit = false,
  requestedDesignModule = null,
  requestedGameId = null,
  requestedGamePublicationId,
  onRequestedGameIdChange,
  onActiveGameChange,
  browseGameTemplates = false,
  browseGameNews = false,
  isGameStudioRoute,
  onBack,
  onChangeRequestedMode,
  onChatIdChange,
  onOpenDesignProject,
  onOpenMotionProject,
  onOpenMotionEditor,
  motionEditorDisabled = false,
  onOpenGameStudio,
  onOpenModelHub,
  homeTemplates,
  onOpenAsset,
  onOpenBrandKit,
  onOpenAgentSettings,
  onOpenModelSettings,
  onOpenProviderSettings,
  onOpenAccountSettings,
  onOpenMcp,
  externalGameRemixSeed = null,
  externalSelectionSeed = null,
}: {
  active: boolean;
  chatId: string | null;
  homeVisit?: number;
  requestedMode?: SuperAgentCreationModeId | null;
  requestedModeExplicit?: boolean;
  requestedDesignModule?: SuperAgentDesignModuleId | null;
  requestedGameId?: string | null;
  requestedGamePublicationId?: string;
  onActiveGameChange?: (id: string | null) => void;
  onRequestedGameIdChange?: (gameId: string | null) => void;
  browseGameTemplates?: boolean;
  browseGameNews?: boolean;
  isGameStudioRoute?: boolean;
  onBack?: () => void;
  onChangeRequestedMode?: (mode: SuperAgentCreationModeId | null, designModule?: SuperAgentDesignModuleId | null) => void;
  onChatIdChange: (id: string | null, replace?: boolean, mode?: SuperAgentCreationModeId | null) => void;
  onOpenDesignProject: (projectId: string) => void;
  onOpenMotionProject: (projectId: string) => void;
  onOpenMotionEditor?: (projectId: string) => void;
  motionEditorDisabled?: boolean;
  onOpenGameStudio?: (gameId?: string) => void;
  onOpenModelHub?: (id: string) => void;
  homeTemplates?: ReactNode;
  /** Opens a community game on the game templates page (used by "play while you wait"). */
  onOpenAsset: (assetId: string, versionId?: string) => void;
  onOpenBrandKit: (kitId?: string) => void;
  onOpenAgentSettings: () => void;
  onOpenModelSettings?: () => void;
  onOpenProviderSettings?: (provider?: string, entryFrom?: ProviderSetupEntry) => void;
  onOpenAccountSettings?: () => void;
  onOpenMcp: () => void;
  externalGameRemixSeed?: { id: number; game: GameCard } | null;
  externalSelectionSeed?: {
    id: number;
    preferredSelection?: FableAgentSelectionMatch | null;
    targetLabel?: string;
  } | null;
}) {
  const { t, locale } = useI18n();
  const portalContainer = useStudioPortalContainer();
  const onRequestedGameIdChangeRef = useRef(onRequestedGameIdChange);
  onRequestedGameIdChangeRef.current = onRequestedGameIdChange;
  const syncsRequestedGameUrlRef = useRef(Boolean(isGameStudioRoute || requestedGameId));
  syncsRequestedGameUrlRef.current = Boolean(isGameStudioRoute || requestedGameId);
  const handledRequestedGameRef = useRef<{ id: string; pin?: string } | null>(null);
  const cloud = useCloudDisklessMode();
  const externalAgentSetup = useExternalAgentSetupAvailable();
  const cloudGuest = useIsKnownCloudGuest();
  const cloudAccountEpoch = useCloudAccountEpoch();
  const chatOwner = useSyncExternalStore(subscribeSuperAgentCacheOwner, superAgentCacheOwner, () => 'local');
  const previousChatOwner = useRef(chatOwner);
  const { toasts, showToast, dismissToast } = useToast();
  const { data: agentDir, refresh: refreshAgents } = useLocalAgents();
  const { data: runtimesDir, error: runtimesError, loading: runtimesLoading, refresh: refreshRuntimes } = useAgentRuntimes();
  const isCloudOnly = cloud || !externalAgentSetup || runtimesDir?.deploymentMode === 'cloud';
  const launchHostAgent = useLaunchHostAgent();
  const agents = agentDir?.agents ?? [];

  const availableRuntimes = useMemo<AgentRuntimeInfo[]>(() => {
    if (runtimesDir?.runtimes) {
      return runtimesDir.runtimes.map(rt =>
        rt.kind === 'local-direct' && agents.length > 0
          ? {
              ...rt,
              agents,
              runnableAgentIds: agents.filter(a => a.installed && a.auth !== 'signed-out').map(a => a.id),
            }
          : rt,
      );
    }
    if (isCloudOnly && agents.length === 0) {
      return [
        {
          id: PILOT_RUNTIME_ID,
          kind: 'remote-service',
          name: 'Cloud',
          status: 'offline',
          agents: [
            {
              id: PILOT_AGENT_ID,
              label: 'Cloud',
              bin: PILOT_AGENT_ID,
              icon: 'cloud',
              website: '',
              installed: true,
              auth: 'signed-in',
              models: [],
            },
          ],
          runnableAgentIds: [],
        },
      ];
    }
    return [
      {
        id: LOCAL_DIRECT_RUNTIME_ID,
        kind: 'local-direct',
        name: 'This computer',
        status: 'online',
        agents,
        runnableAgentIds: agents.filter(a => a.installed && a.auth !== 'signed-out').map(a => a.id),
      },
    ];
  }, [runtimesDir, agents, isCloudOnly]);

  const agentTasks = useOptionalAgentTasks();
  const usesGlobalSidebar = Boolean(agentTasks);
  const initialCachedConversations = peekCachedSuperAgentChatList();
  const initialCachedExternalTasks = peekCachedSuperAgentExternalTasks();
  const initialCachedChat = chatId ? peekCachedSuperAgentChat(chatId) ?? null : null;
  const [localConversations, setLocalConversations] = useState<SuperAgentChatSummary[]>(() => initialCachedConversations ?? []);
  const [localExternalTasks, setLocalExternalTasks] = useState(() => initialCachedExternalTasks ?? []);
  const [localLoadingList, setLocalLoadingList] = useState(() => Boolean(active) && !initialCachedConversations);
  const conversations = agentTasks ? agentTasks.conversations : localConversations;
  const externalTasks = agentTasks ? agentTasks.externalTasks : localExternalTasks;
  const setConversations = agentTasks ? agentTasks.updateConversations : setLocalConversations;
  const loadingList = agentTasks ? agentTasks.loading : localLoadingList;
  const [requestedMineGame, setRequestedMineGame] = useState<GameCard | null>(null);
  const [takingOverExternalGame, setTakingOverExternalGame] = useState(false);
  const hasLoadedListRef = useRef(Boolean(initialCachedConversations));
  const lastActivationRefreshRef = useRef(0);
  const lastHookRefreshRef = useRef<number | null>(null);
  const prevActivationCloudGuestRef = useRef(cloudGuest);
  const [activeChat, setActiveChat] = useState<SuperAgentChat | null>(initialCachedChat);
  const routedChatIdRef = useRef(chatId);
  const catalogComposerRef = useRef<((conversationId: string, prompt: string) => void) | null>(null);
  routedChatIdRef.current = chatId;
  // Tracks a single chat materialized in-place from the current blank draft so its immediate
  // `null -> id` route update keeps the same composer upload/draft scope while any real task
  // switch or blank-task reset (`homeVisit` / New task) bumps the scope key and clears it.
  const [blankResetSeq, setBlankResetSeq] = useState(0);
  const pendingMaterializedRef = useRef<{ chatId: string; fromScopeKey: number } | null>(null);
  const markMaterializedInPlace = (nextChatId: string) => {
    if (!routedChatIdRef.current) {
      pendingMaterializedRef.current = { chatId: nextChatId, fromScopeKey: composerScopeRef.current.key };
    }
  };
  // Only landing pages own studio drafts. A conversation, even one with no messages yet,
  // must never be filed under the studio that happened to open it.
  const studio: DraftStudio | null = !active || chatId ? null
    : requestedMode === 'game' || requestedMode === 'motion' || requestedMode === 'design' ? requestedMode
    : requestedMode ? null : 'create';
  // Account refreshes and guest-to-signed-in hydration keep live and parked studio drafts.
  // Retire drafts only when leaving a verified account/workspace (sign-out or workspace switch).
  const draftOwner = chatOwner === 'local' ? 'local' : `cloud:${getPrivateAccountLeaveEpoch()}`;
  const composerScopeRef = useRef({ chatId, homeVisit, blankResetSeq, studio, active, draftOwner, key: 0 });
  const prev = composerScopeRef.current;
  // A mode-picker switch or Clear mode within feature modes keeps the current editor.
  // Leaving Create or a vertical studio parks its draft and invalidates uploads.
  const modeSwitch = active && prev.active && prev.studio === null && (studio === null || studio === 'create');
  const reset = prev.homeVisit !== homeVisit || prev.blankResetSeq !== blankResetSeq || prev.draftOwner !== draftOwner;
  const scopeChanged = reset || prev.chatId !== chatId || (!modeSwitch && prev.studio !== studio);
  const pending = pendingMaterializedRef.current;
  const materializedInPlace = !reset && prev.chatId === null && chatId !== null
    && pending?.chatId === chatId && pending.fromScopeKey === prev.key;
  const composerScopeKey = scopeChanged && !materializedInPlace ? prev.key + 1 : prev.key;
  // A lazy route can suspend and be abandoned. Publish the scope only after commit,
  // or a retry of the still-visible route would clear its draft before we can save it.
  useLayoutEffect(() => {
    if (scopeChanged) pendingMaterializedRef.current = null;
    composerScopeRef.current = { chatId, homeVisit, blankResetSeq, studio, active, draftOwner, key: composerScopeKey };
  }, [chatId, homeVisit, blankResetSeq, studio, active, draftOwner, composerScopeKey, scopeChanged]);
  const [loadingChat, setLoadingChat] = useState(() => Boolean(active && chatId && !initialCachedChat));
  const [loadFailed, setLoadFailed] = useState(false);
  const [chatRetry, setChatRetry] = useState(0);
  const [sending, setSending] = useState(false);
  const [stoppingChatIds, setStoppingChatIds] = useState<Set<string>>(() => new Set());
  const stoppingChatMapRef = useRef<Map<string, {
    token: number;
    baseUpdatedAt: number;
    baseLastUserMessageId: string | null;
  }>>(new Map());
  const stopSeqRef = useRef(0);

  const [resourcesCatalog, setResourcesCatalog] = useState<SuperAgentResourceCatalog | null>(() =>
    peekCachedWorkspaceResources({ limit: 48 }) ?? null,
  );
  const [attachments, setAttachments] = useState<SuperAgentResourceAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [draftSeed, setDraftSeed] = useState<{
    id: number;
    text: string;
    requestId?: string;
    gameBriefRequestId?: string;
    remix?: boolean;
    hiddenInstructions?: string;
    contextTags?: SuperAgentContextTag[];
    mode?: SuperAgentCreationModeId;
    designModule?: SuperAgentDesignModuleId;
    motionOptions?: SuperAgentHandoffPayload['motionOptions'];
  } | null>(null);
  const [gameTemplateSeed, setGameTemplateSeed] = useState<{ id: number; game: GameCard } | null>(null);
  // The copy the remix panel's "make it mine" just made, so the next prompt edits it in place.
  const [latestRemixedGame, setLatestRemixedGame] = useState<GameCard | null>(null);
  const playedGamesRef = useRef<Map<string, GameCard>>(new Map());
  const trialRemix = useRef<ReturnType<typeof gameRemixIntent> | null>(null);
  const remixingTrial = useRef(false);
  const handoffSeqRef = useRef(0);
  const appliedExternalRemixIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!externalGameRemixSeed || appliedExternalRemixIdRef.current === externalGameRemixSeed.id) return;
    appliedExternalRemixIdRef.current = externalGameRemixSeed.id;
    setGameTemplateSeed({
      id: ++handoffSeqRef.current,
      game: externalGameRemixSeed.game,
    });
  }, [externalGameRemixSeed]);
  const [pendingAutoSends, setPendingAutoSends] = useState<{ id: number; payload: SuperAgentHandoffPayload }[]>([]);
  const pendingAutoSend = pendingAutoSends[0];
  const dispatchedHandoffIdsRef = useRef<Set<number>>(new Set());

  const [selection, setSelection] = useState<AgentSelection>(() =>
    isCloudOnly
      ? { runtimeId: PILOT_RUNTIME_ID, engine: PILOT_AGENT_ID, model: 'default', reasoning: 'default' }
      : { engine: 'antigravity', model: 'default', reasoning: 'default' },
  );
  const userPickedEngineRef = useRef(false);
  const [switchingModelChatId, setSwitchingModelChatId] = useState<string | null>(null);
  const switchingModelRef = useRef(false);
  const modelSwitchSeqRef = useRef(0);
  // The cloud model the user last picked: undefined while loading, null when there is none (OPEND-6233).
  const [lastCloudModel, setLastCloudModel] = useState<string | null | undefined>(undefined);
  const lastCloudModelRequestedRef = useRef(false);
  const appliedExternalSelectionIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!externalSelectionSeed || appliedExternalSelectionIdRef.current === externalSelectionSeed.id) return;
    const resolved = externalSelectionSeed.preferredSelection ?? resolveFableAgentSelection(agents);
    if (!resolved) {
      if (!agentDir) return;
      appliedExternalSelectionIdRef.current = externalSelectionSeed.id;
      const target = externalSelectionSeed.targetLabel ?? 'Claude Fable 5.2';
      showToast(t('Choose or configure {target} in the model picker below.', { target }), 'info', 'feedback');
      return;
    }
    appliedExternalSelectionIdRef.current = externalSelectionSeed.id;
    userPickedEngineRef.current = true;
    setSelection(prev => ({
      ...prev,
      engine: resolved.engine,
      model: resolved.model,
      reasoning: 'default',
    }));
    const target = externalSelectionSeed.targetLabel ?? 'Claude Fable 5.2';
    showToast(
      resolved.exactFable
        ? t('Switched model to {model}', { model: resolved.label })
        : t('Switched to {agent} for {target}', { agent: resolved.label, target }),
      'info',
      'feedback',
    );
  }, [externalSelectionSeed, agentDir, agents, showToast, t]);
  const preflightCheckedRef = useRef(false);
  const [permissionMode, setPermissionMode] = useState<SuperAgentPermissionMode>(() => savedPermissionMode());
  const [followUpBehavior] = useFollowUpBehavior();
  const isCloudMode = useCloudDisklessMode();

  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 900px)').matches
      : false,
  );
  const [{ width: containerWidth, height: containerHeight }, setContainerSize] = useState({ width: 0, height: 0 });
  const [sidebarOpen, setSidebarOpen] = useState(!narrow);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewerExpanded, setViewerExpanded] = useState(false);
  const viewerChoices = useRef(new Map<string, boolean>());
  const rememberViewerChoice = (open: boolean) => {
    if (!chatId) return;
    const key = viewerChoiceKey(chatOwner, chatId);
    viewerChoices.current.set(key, open);
    try { writeStorage('session', key, String(open)); } catch { /* The current workspace still remembers the choice. */ }
  };
  const previousHomeVisit = useRef(homeVisit);
  useEffect(() => {
    if (previousHomeVisit.current === homeVisit) return;
    previousHomeVisit.current = homeVisit;
    setDraftSeed(null);
    setViewerOpen(false);
    setViewerExpanded(false);
    handledRequestedGameRef.current = null;
  }, [homeVisit]);
  // Clear a one-shot mode seed once the route owns that mode so later Browser Back to `/agent` resets to CreationHome.
  useEffect(() => {
    if (draftSeed?.mode && requestedMode === draftSeed.mode) {
      setDraftSeed(null);
    }
  }, [draftSeed, requestedMode]);
  const viewerPaneId = useId();
  const [viewerWidth, setViewerWidth] = useState<number | null>(null);
  const [viewerHeight, setViewerHeight] = useState<number | null>(null);
  const [openTabIds, setOpenTabIds] = useState<string[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>(NEW_VIEWER_TAB_ID);
  const [automaticallyOpenedMotionId, setAutomaticallyOpenedMotionId] = useState<string | null>(null);
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const [previewArtifacts, setPreviewArtifacts] = useState<SuperAgentArtifact[]>([]);
  const previewArtifactsRef = useRef<SuperAgentArtifact[]>([]);
  previewArtifactsRef.current = previewArtifacts;
  // A public trial is already on screen when its chat write or subscription echo arrives.
  const pendingPublicTrials = useRef(new Map<string, SuperAgentArtifact>());
  const latestSnapshot = useRef<SuperAgentChat | null>(initialCachedChat);
  const previewArtifactIdsRef = useRef<Set<string>>(new Set());
  const localPreviewArtifactIds = useMemo(
    () => new Set(previewArtifacts.filter(item => item.kind !== 'game-project' || !activeChat?.artifacts.some(artifact => artifact.id === item.id)).map(item => item.id)),
    [previewArtifacts, activeChat?.artifacts],
  );
  const activeChatRunning = activeChat?.state === 'running' || activeChat?.state === 'waiting';
  const previewBrowserSessionIdRef = useRef(
    `preview-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, ''),
  );
  const releasePreviewWebTabs = useCallback((items: readonly SuperAgentArtifact[]) => {
    for (const item of items) {
      if (item.kind === 'web') {
        void closeSuperAgentBrowserTab(null, safeBrowserTabId(item.id), previewBrowserSessionIdRef.current);
      }
      if (item.kind === 'game-project') {
        closeGamePublishIfActive(item.id);
      }
    }
  }, []);
  useEffect(() => () => {
    releasePreviewWebTabs(previewArtifactsRef.current);
  }, [releasePreviewWebTabs]);
  /** Clears the viewer when no chat is on screen any more: releases preview tabs, closes publish sessions, resets tabs. */
  const resetViewerState = useCallback((publishArtifactIds: readonly string[]) => {
    releasePreviewWebTabs(previewArtifactsRef.current);
    for (const id of publishArtifactIds) closeGamePublishIfActive(id);
    previewArtifactIdsRef.current.clear();
    pendingPublicTrials.current.clear();
    latestSnapshot.current = null;
    setPreviewArtifacts([]);
    setOpenTabIds([]);
    setActiveTabId(NEW_VIEWER_TAB_ID);
    setAutomaticallyOpenedMotionId(null);
    setViewerOpen(false);
    setViewerExpanded(false);
    handledRequestedGameRef.current = null;
    lastArtifactStateRef.current = { chatId: null, sig: '', artifactIds: [], presentedById: {}, buildPhaseById: {} };
  }, [releasePreviewWebTabs]);
  const chatArtifacts = useMemo(() => {
    const result = presentChatArtifacts(activeChat?.artifacts ?? []);
    if (result.artifacts.some(item => item.kind === 'model-catalog')) {
      result.artifacts = result.artifacts.map(item => item.kind === 'model-catalog' && ['3D model catalog', 'Game asset catalog', 'Free 3D models'].includes(item.title)
        ? { ...item, title: t('Game asset catalog') } : item);
    }
    return result;
  }, [activeChat?.artifacts, t]);
  const presentedChat = useMemo(() => activeChat && chatArtifacts.artifacts !== activeChat.artifacts
    ? { ...activeChat, artifacts: chatArtifacts.artifacts }
    : activeChat, [activeChat, chatArtifacts]);
  // A publish run started from a standalone preview hands off to a new conversation created with the game in it. Once
  // that conversation really holds the game (not merely shows it as a preview), keep the run there so later Agent
  // handoffs reuse it instead of creating another conversation.
  useEffect(() => {
    const id = activeChat?.id;
    if (!id) return;
    for (const artifact of chatArtifacts.artifacts) {
      if (artifact.kind !== 'game-project') continue;
      bindGamePublishChatIfUnbound(artifact.id, id);
    }
  }, [activeChat?.id, chatArtifacts.artifacts]);
  const viewerArtifacts = useMemo(() => {
    if (!previewArtifacts.length) return chatArtifacts.artifacts;
    const existingIds = new Set(chatArtifacts.artifacts.map(item => item.id));
    const extras = previewArtifacts.filter(item => !existingIds.has(item.id));
    return extras.length ? [...chatArtifacts.artifacts, ...extras] : chatArtifacts.artifacts;
  }, [chatArtifacts.artifacts, previewArtifacts]);
  const viewerArtifactsRef = useRef<SuperAgentArtifact[]>(viewerArtifacts);
  viewerArtifactsRef.current = viewerArtifacts;
  const [inlineLightbox, setInlineLightbox] = useState<{
    artifactId: string;
    siblings: SuperAgentArtifact[];
  } | null>(null);
  useEffect(() => {
    setInlineLightbox(null);
  }, [chatId, active]);
  const [pendingDeployArtifactId, setPendingDeployArtifactId] = useState<string | null>(null);
  const [pendingCodeFile, setPendingCodeFile] = useState<{ artifactId: string; filePath: string; seq: number } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const sidebarDockedRef = useRef(true);
  const dragStartRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const heightDragRef = useRef<{ pointerId: number; startY: number; startHeight: number } | null>(null);
  const lastArtifactStateRef = useRef<{
    chatId: string | null;
    activeId?: string;
    sig: string;
    artifactIds: string[];
    presentedById: Record<string, number>;
    buildPhaseById: Record<string, string>;
  }>({
    chatId: null,
    sig: '',
    artifactIds: [],
    presentedById: {},
    buildPhaseById: {},
  });
  const prevBusyRef = useRef(false);
  const viewedPresentations = useRef(new Map<string, string>());

  useEffect(() => {
    if (!active || !activeChat || activeChat.id !== chatId) return;
    const explicitIds = presentedAssetIds(activeChat);
    const latest = activeChat.artifacts.find(artifact => artifact.id === activeChat.activeArtifactId);
    if (!latest?.assetPresentationAt || !explicitIds.has(latest.id) || !hasAutoPreviewContent(activeChat)) return;
    const key = `motion.super-agent.viewed-presentation.${activeChat.id}`;
    const receipt = `${latest.id}:${latest.assetPresentationAt}`;
    let seen = viewedPresentations.current.get(key);
    try { seen ??= readStorage('session', key) ?? undefined; } catch { /* In-memory tracking remains available. */ }
    if (seen === receipt) return;
    viewedPresentations.current.set(key, receipt);
    try { writeStorage('session', key, receipt); } catch { /* Storage can be disabled. */ }
    setOpenTabIds(current => current.includes(latest.id) ? current : [...current, latest.id]);
    setActiveTabId(latest.id);
    setViewerOpen(true);
  }, [active, activeChat, chatId]);

  const currentViewerArtifact = useMemo(
    () => (activeTabId !== NEW_VIEWER_TAB_ID ? viewerArtifacts.find(item => item.id === activeTabId) ?? null : null),
    [activeTabId, viewerArtifacts],
  );
  const hasOpenGameTab = useMemo(
    () => openTabIds.some(id => viewerArtifacts.find(item => item.id === id)?.kind === 'game-project'),
    [openTabIds, viewerArtifacts],
  );
  const viewerStudioMode: 'default' | 'game' =
    requestedMode === 'game'
    || activeChat?.intent === 'game'
    || currentViewerArtifact?.kind === 'game-project'
    || hasOpenGameTab
      ? 'game'
      : 'default';
  // The opening tab sets the split and sidebar breakpoint for this viewer session.
  // Keep the layout responsive without letting subsequent tabs move the divider.
  const prefersStage = viewerStudioMode === 'game'
    || currentViewerArtifact?.kind === 'design-project'
    || currentViewerArtifact?.kind === 'motion-project'
    || currentViewerArtifact?.kind === 'motion-export'
    || currentViewerArtifact?.kind === 'asset-video'
    || currentViewerArtifact?.kind === 'asset-3d';
  const viewerChatId = activeChat?.id ?? null;
  const [viewerLayout, setViewerLayout] = useState<{ chatId: string | null; stage: boolean } | null>(null);
  const isStageViewerActive = viewerOpen && (
    viewerLayout?.chatId === viewerChatId ? viewerLayout.stage : prefersStage
  );
  useEffect(() => {
    if (!viewerOpen) {
      setViewerLayout(null);
    } else if (viewerLayout?.chatId !== viewerChatId) {
      setViewerLayout({ chatId: viewerChatId, stage: prefersStage });
    }
  }, [viewerOpen, viewerChatId, viewerLayout, prefersStage]);

  const sidebarAsDrawer = narrow || (
    viewerOpen
    && !viewerExpanded
    && containerWidth > 0
    && containerWidth < (isStageViewerActive ? COMPACT_STAGE_THREE_PANE_WIDTH : COMPACT_THREE_PANE_WIDTH)
  );
  const sidebarDocked = !usesGlobalSidebar && !sidebarAsDrawer && sidebarOpen;
  sidebarDockedRef.current = sidebarDocked;

  const prevSidebarAsDrawerRef = useRef(sidebarAsDrawer);
  useEffect(() => {
    if (sidebarAsDrawer && !prevSidebarAsDrawerRef.current) {
      setSidebarOpen(false);
    }
    prevSidebarAsDrawerRef.current = sidebarAsDrawer;
  }, [sidebarAsDrawer]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 900px)');
    const sync = () => {
      setNarrow(mq.matches);
      if (mq.matches) setSidebarOpen(false);
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let frame: number | null = null;
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width > 0) {
        setContainerSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
      }
    };
    const scheduleMeasure = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleMeasure) : null;
    observer?.observe(el);
    window.addEventListener('resize', scheduleMeasure);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [active]);

  // Proactively run pre-flight connection check for installed Local Agents when Super Agent activates.
  useEffect(() => {
    if (!active || !agentDir || preflightCheckedRef.current) return;
    const hasUncheckedInstalled = agents.some(item => item.installed && !item.checkedAt && !item.connectedAt);
    if (!hasUncheckedInstalled) return;
    preflightCheckedRef.current = true;
    void gatewayRequest('settings/agents/check', 'POST', {})
      .then(() => notifyAgentsChanged())
      .catch(() => { /* keep initial directory if pre-flight check is unavailable */ });
  }, [active, agentDir, agents]);

  // Sync engine/model selection with Settings → Local Agents default (both on initial load and after user changes it)
  const engineInitialized = useRef(false);
  const lastDefaultKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!agentDir || !agents.length) return;
    const def = agentDir.default;
    const nextKey = def ? `${def.agent}:${def.model || 'default'}:${def.reasoning || 'default'}` : '__none__';
    const prevKey = lastDefaultKeyRef.current;
    const defaultChangedByUser = prevKey !== null && nextKey !== prevKey;
    lastDefaultKeyRef.current = nextKey;

    if (def && agents.some(item => item.id === def.agent && item.installed && item.auth !== 'signed-out')) {
      const canAdopt = defaultChangedByUser
        || (!userPickedEngineRef.current && (prevKey === null || !activeChat || activeChat.messages.length === 0));
      const busy = activeChat?.state === 'running' || activeChat?.state === 'waiting';
      if (canAdopt && !busy) {
        engineInitialized.current = true;
        setSelection({
          engine: def.agent,
          model: def.model?.trim() ? def.model : 'default',
          reasoning: def.reasoning?.trim() ? def.reasoning : 'default',
        });
        return;
      }
    }
    if (userPickedEngineRef.current || activeChat) return;
    // Pick right away so a manual send never uses the initial engine; re-pick once the launching app is known.
    const preferred = pickDefaultAgent(agents, null, launchHostAgent ?? null)?.agent;
    if (preferred) {
      engineInitialized.current = true;
      setSelection(prev => (
        prev.engine === preferred.id && prev.model === 'default' && prev.reasoning === 'default'
          ? prev
          : {
              engine: preferred.id,
              model: 'default',
              reasoning: 'default',
            }
      ));
    }
  }, [agentDir, agents, activeChat, launchHostAgent]);

  const refreshResources = useCallback(() => {
    if (isKnownCloudGuest()) {
      setResourcesCatalog(null);
      return;
    }
    void fetchWorkspaceResources({ limit: 48 })
      .then(setResourcesCatalog)
      .catch(() => { /* keep previous counts */ });
  }, []);

  const refreshGlobalConversations = agentTasks?.refresh;
  const setGlobalViewedChat = agentTasks?.setViewedChat;

  const refreshConversations = useCallback(() => {
    if (refreshGlobalConversations) {
      refreshGlobalConversations();
      return;
    }
    if (isKnownCloudGuest()) {
      hasLoadedListRef.current = false;
      setLocalConversations([]);
      setLocalLoadingList(false);
      return;
    }
    if (!hasLoadedListRef.current) setLocalLoadingList(true);
    void listSuperAgentChats()
      .then(result => {
        hasLoadedListRef.current = true;
        setLocalConversations(Array.isArray(result?.conversations) ? result.conversations : []);
        setLocalExternalTasks(Array.isArray(result?.externalTasks) ? result.externalTasks : []);
      })
      .catch(() => { /* non-blocking sidebar refresh */ })
      .finally(() => setLocalLoadingList(false));
  }, [refreshGlobalConversations]);

  useBackgroundTasksPolling(conversations, chatId, setConversations, !usesGlobalSidebar && active);

  // Never leave a local engine (such as antigravity) selected in cloud-only mode while no runtime is ready.
  const hasOnlineRunnableRuntime = availableRuntimes.some(
    item => item.status === 'online' && item.runnableAgentIds.length > 0,
  );
  useEffect(() => {
    if (!isCloudOnly || activeChat?.threadId || hasOnlineRunnableRuntime) return;
    if (selection.runtimeId === PILOT_RUNTIME_ID && selection.engine === PILOT_AGENT_ID) return;
    setSelection(previous => ({
      ...previous,
      runtimeId: PILOT_RUNTIME_ID,
      engine: PILOT_AGENT_ID,
      model: previous.runtimeId === PILOT_RUNTIME_ID ? previous.model : 'default',
      reasoning: 'default',
    }));
  }, [isCloudOnly, activeChat?.threadId, hasOnlineRunnableRuntime, selection.runtimeId, selection.engine]);

  // Reset saved cloud model preference whenever the hosted account changes in place (A -> out -> B).
  const lastCloudModelEpochRef = useRef(cloudAccountEpoch);
  useEffect(() => {
    if (lastCloudModelEpochRef.current === cloudAccountEpoch) return;
    lastCloudModelEpochRef.current = cloudAccountEpoch;
    lastCloudModelRequestedRef.current = false;
    userPickedEngineRef.current = false;
    setLastCloudModel(undefined);
  }, [cloudAccountEpoch]);

  // Read the user's last cloud pick once the cloud runtime is available, whatever conversation is open (OPEND-6233).
  const pilotOnline = availableRuntimes.some(item => item.id === PILOT_RUNTIME_ID && item.status === 'online');
  useEffect(() => {
    if (!pilotOnline) return;
    if (cloudGuest) {
      // Cloud guests have no workspace preferences; unblock Pilot's default model immediately.
      setLastCloudModel(current => (current === undefined ? null : current));
      return;
    }
    if (lastCloudModelRequestedRef.current) return;
    lastCloudModelRequestedRef.current = true;
    let active = true;
    let settled = false;
    // A pick made while this loads wins over the stored value; an empty draft picks up a late value.
    void loadLastCloudModel().then(value => {
      settled = true;
      if (!active) return;
      setLastCloudModel(current => (current === undefined || current === null ? value : current));
    });
    return () => {
      active = false;
      if (!settled) lastCloudModelRequestedRef.current = false;
    };
  }, [pilotOnline, cloudGuest, cloudAccountEpoch]);

  useEffect(() => {
    if (!runtimesDir) return;
    // Use the merged view so the local machine's runnable Agents match the Agent directory.
    const online = availableRuntimes.filter(item => item.status === 'online');
    if (!online.length) return;
    const busy = activeChat?.state === 'running' || activeChat?.state === 'waiting';
    if (busy) return;

    // A manual pick stays; otherwise the saved default, then the launching app's Agent.
    const engineFor = (runtime: AgentRuntimeInfo) => effectiveEngineForRuntime(
      runtime, selection.engine, agents, agentDir?.default ?? null, launchHostAgent ?? null, userPickedEngineRef.current,
    );

    const current = selection.runtimeId ? online.find(item => item.id === selection.runtimeId) : undefined;
    if (current?.id === PILOT_RUNTIME_ID && !activeChat?.threadId && !userPickedEngineRef.current && lastCloudModel !== undefined) {
      // A draft shows the user's last pick, else follows the latest Pilot default until the user picks a model (OPEND-6233).
      const draftModel = preferredCloudModel(current, selection.engine, lastCloudModel);
      if (draftModel && selection.model !== draftModel) {
        setSelection(previous => ({ ...previous, model: draftModel }));
        return;
      }
    }
    if (current) {
      // A Bridge or hosted runtime chosen before the launching app was known still follows it for a new conversation.
      if (current.kind === 'local-direct' || activeChat || launchHostAgent === undefined) return;
      // The Agent-directory pick may be a local Agent this runtime cannot run; fall back to one it can.
      const corrected = engineFor(current);
      if (corrected && corrected !== selection.engine) {
        setSelection({ runtimeId: current.id, engine: corrected, model: 'default', reasoning: 'default' });
      }
      return;
    }

    const preferred =
      (runtimesDir.defaultRuntimeId && online.find(item => item.id === runtimesDir.defaultRuntimeId))
      ?? (!runtimesDir.localDirectAvailable ? online.find(item => item.runnableAgentIds.length > 0) ?? online[0] : undefined);
    if (!preferred) return;

    // Wait for the user's last pick so the picker does not show Pilot's default first (OPEND-6233).
    if (preferred.id === PILOT_RUNTIME_ID && lastCloudModel === undefined) return;
    const firstEngine = engineFor(preferred) ?? selection.engine;
    const cloudDefault = preferred.id === PILOT_RUNTIME_ID
      ? preferredCloudModel(preferred, firstEngine, lastCloudModel)
      : undefined;
    setSelection({
      runtimeId: preferred.id,
      engine: firstEngine,
      model: cloudDefault ?? 'default',
      reasoning: 'default',
    });
  }, [runtimesDir, availableRuntimes, activeChat, selection.runtimeId, selection.engine, selection.model, launchHostAgent, agentDir, agents, lastCloudModel]);

  useEffect(() => {
    const now = Date.now();
    const guestChanged = prevActivationCloudGuestRef.current !== cloudGuest;
    prevActivationCloudGuestRef.current = cloudGuest;
    // `useLocalAgents` and `useAgentRuntimes` run their own fetch effect on mount and on
    // `cloudGuest` transitions. Record that timestamp so initial activation or sign-in does not
    // immediately force-refresh and duplicate their in-flight requests.
    if (lastHookRefreshRef.current === null || guestChanged) {
      lastHookRefreshRef.current = now;
    }
    if (!active) {
      for (const item of toasts) {
        if (!item.action) dismissToast(item.id);
      }
      return;
    }
    if (cloudGuest) {
      lastActivationRefreshRef.current = 0;
      setResourcesCatalog(null);
      return;
    }
    const stale = lastActivationRefreshRef.current === 0 || now - lastActivationRefreshRef.current > 15_000;
    refreshConversations();
    if (stale) {
      lastActivationRefreshRef.current = now;
      refreshResources();
    }
    if (now - lastHookRefreshRef.current > 15_000) {
      lastHookRefreshRef.current = now;
      refreshAgents();
      refreshRuntimes({ force: false });
    }
  }, [active, cloudGuest, refreshConversations, refreshResources, refreshAgents, refreshRuntimes]);

  // Apply chat snapshot and sync tabs / agent choices
  const upsertGlobalConversation = agentTasks?.upsertConversation;

  const applyChatSnapshot = useCallback((next: SuperAgentChat, isInitialLoad = false) => {
    if (!isInitialLoad) {
      if (routedChatIdRef.current && next.id !== routedChatIdRef.current) return;
      if (!routedChatIdRef.current && latestSnapshot.current?.id !== next.id) return;
    }
    if (isStaleSuperAgentSnapshot(latestSnapshot.current, next)) return;
    // Unlock Stop only once the stopped turn actually leaves the active state via SSE,
    // or a genuinely new turn (distinct latest user message) starts running. Same-turn
    // streaming progress ticks (and cloud stopRequested persistence) keep Stop locked.
    const pendingStop = stoppingChatMapRef.current.get(next.id);
    if (pendingStop) {
      const nextLastUserId = [...next.messages].reverse().find(msg => msg.role === 'user')?.id ?? null;
      const stoppedViaStream = next.state !== 'running' && next.state !== 'waiting' && next.updatedAt >= pendingStop.baseUpdatedAt;
      const advancedToNewTurn = next.state === 'running' && nextLastUserId !== pendingStop.baseLastUserMessageId;
      if (stoppedViaStream || advancedToNewTurn) {
        stoppingChatMapRef.current.delete(next.id);
        setStoppingChatIds(prev => {
          if (!prev.has(next.id)) return prev;
          const copy = new Set(prev);
          copy.delete(next.id);
          return copy;
        });
      }
    }
    const prevChat = latestSnapshot.current;
    latestSnapshot.current = next;
    seedCachedSuperAgentChat(next);
    setActiveChat(next);
    if (upsertGlobalConversation) {
      upsertGlobalConversation(next);
    } else {
      setConversations(prev => upsertChatSummary(prev, next));
    }
    setPermissionMode(next.permissionMode);

    if (isInitialLoad && next.messages.length > 0) {
      setSelection({
        ...(next.runtimeId ? { runtimeId: next.runtimeId } : {}),
        engine: next.engine,
        model: next.model || 'default',
        reasoning: next.reasoning || 'default',
      });
    } else if (next.runtimeId === PILOT_RUNTIME_ID && next.model && !switchingModelRef.current) {
      const serverModelChanged = prevChat?.id === next.id && Boolean(prevChat.model) && prevChat.model !== next.model;
      if (serverModelChanged || (next.threadId && !userPickedEngineRef.current)) {
        // Follow confirmed model changes (first turn default resolution or another tab switching models).
        const model = next.model;
        setSelection(previous => previous.model === model ? previous : { ...previous, model });
      }
    }

    const { artifacts, replaced } = presentChatArtifacts(next.artifacts);
    const activeId = next.activeArtifactId
      ? replaced.get(next.activeArtifactId) ?? next.activeArtifactId
      : undefined;
    const allIds = artifacts.map(item => item.id);
    const presentedById: Record<string, number> = {};
    const buildPhaseById: Record<string, string> = {};
    for (const item of artifacts) {
      if (typeof item.presentedAt === 'number') {
        presentedById[item.id] = item.presentedAt;
      }
      if (item.buildPhase) {
        buildPhaseById[item.id] = item.buildPhase;
      }
    }
    const sig = artifacts
      .map(item => `${item.id}:${item.revision ?? ''}:${item.buildPhase ?? ''}:${item.presentedAt ?? item.updatedAt}`)
      .join('|');
    const prev = lastArtifactStateRef.current;
    const chatSwitched = prev.chatId !== next.id;
    const switchedBetweenChats = prev.chatId !== null && prev.chatId !== next.id;

    if (switchedBetweenChats) {
      pendingPublicTrials.current.clear();
      releasePreviewWebTabs(previewArtifactsRef.current);
      for (const prevId of prev.artifactIds) {
        closeGamePublishIfActive(prevId);
      }
      previewArtifactIdsRef.current.clear();
      setPreviewArtifacts([]);
    }

    if (chatSwitched) {
      setAutomaticallyOpenedMotionId(null);
      lastArtifactStateRef.current = {
        chatId: next.id,
        activeId,
        sig,
        artifactIds: allIds,
        presentedById,
        buildPhaseById,
      };
      const localIds = switchedBetweenChats
        ? []
        : [...previewArtifactIdsRef.current].filter(id => !allIds.includes(id));
      const mergedOpenIds = [...allIds, ...localIds];
      setOpenTabIds(mergedOpenIds);
      const initialActive = activeId && allIds.includes(activeId)
        ? activeId
        : allIds.at(-1) ?? localIds.at(-1) ?? NEW_VIEWER_TAB_ID;
      setActiveTabId(current => (!switchedBetweenChats && previewArtifactIdsRef.current.has(current) ? current : initialActive));
      const initialArtifact = artifacts.find(item => item.id === initialActive);
      const key = viewerChoiceKey(superAgentCacheOwner(), next.id);
      let open = viewerChoices.current.get(key);
      if (open === undefined) {
        try {
          const saved = readStorage('session', key);
          if (saved !== null) open = saved === 'true';
        } catch { /* Use the default when storage is unavailable. */ }
      }
      const newMotion = next.messages.length === 0 && initialArtifact?.kind === 'motion-project' && initialArtifact.projectId;
      const openRunningGame = (next.state === 'running' || next.state === 'waiting')
        && initialArtifact?.kind === 'game-project'
        && (isCloudGameChat(next)
          ? initialArtifact.buildPhase === 'playable_preview' || initialArtifact.buildPhase === 'ready'
          : initialArtifact.buildPhase === 'building');
      if (newMotion && open !== false) setAutomaticallyOpenedMotionId(initialArtifact.id);
      if (open !== undefined || switchedBetweenChats || newMotion || openRunningGame) {
        setViewerOpen(open ?? Boolean(newMotion || openRunningGame));
      }
      if (switchedBetweenChats) setViewerExpanded(false);
    } else if (sig !== prev.sig || activeId !== prev.activeId) {
      const newIds = allIds.filter(id => !prev.artifactIds.includes(id) && !pendingPublicTrials.current.has(id));
      const activePresentedAt = activeId ? presentedById[activeId] : undefined;
      const prevActivePresentedAt = activeId ? (prev.presentedById[activeId] ?? 0) : 0;
      const activeRePresented = activePresentedAt !== undefined && activePresentedAt > prevActivePresentedAt;
      const activeChanged = Boolean(activeId && activeId !== prev.activeId);
      const activeArtifact = artifacts.find(item => item.id === activeId);
      const prevBuildPhase = activeId ? prev.buildPhaseById[activeId] : undefined;
      const activeBecamePlayable = Boolean(
        activeArtifact?.kind === 'game-project'
        && prevBuildPhase === 'building'
        && (activeArtifact.buildPhase === 'playable_preview' || activeArtifact.buildPhase === 'ready')
        && !previewArtifactIdsRef.current.has(activeTabIdRef.current),
      );
      const followedBuild = readBuildWait();
      const playingWhileWaiting = followedBuild?.chatId === next.id
        && followedBuild.playedWhileWaiting
        && (followedBuild.artifactId ? activeId === followedBuild.artifactId : activeArtifact?.kind === 'game-project')
        && previewArtifactIdsRef.current.has(activeTabIdRef.current);
      const shouldPresent = !playingWhileWaiting && activeArtifact && !isPendingCloudGame(next, activeArtifact)
        && !pendingPublicTrials.current.has(activeArtifact.id) && !isMediaArtifact(activeArtifact.kind) && activeArtifact.kind !== 'workspace-file' && (
        activeRePresented
        || activeChanged
        || activeBecamePlayable
        || (activeId ? newIds.includes(activeId) : false)
      );
      lastArtifactStateRef.current = {
        chatId: next.id,
        activeId,
        sig,
        artifactIds: allIds,
        presentedById,
        buildPhaseById,
      };
      setOpenTabIds(current => {
        const merged = [...new Set(current.map(id => replaced.get(id) ?? id))]
          .filter(id => allIds.includes(id) || previewArtifactIdsRef.current.has(id));
        for (const id of newIds) {
          if (!merged.includes(id)) merged.push(id);
        }
        if (shouldPresent && activeId && allIds.includes(activeId) && !merged.includes(activeId)) {
          merged.push(activeId);
        }
        return merged;
      });
      if (shouldPresent && activeId) {
        setAutomaticallyOpenedMotionId(
          activeArtifact.kind === 'motion-project' && (activeRePresented || newIds.includes(activeId)) ? activeId : null,
        );
        setActiveTabId(activeId);
        setViewerOpen(true);
      } else if (replaced.size) {
        setActiveTabId(current => replaced.get(current) ?? current);
      }
    }

    const busy = next.state === 'running' || next.state === 'waiting';
    if (prevBusyRef.current && !busy) {
      refreshResources();
    }
    prevBusyRef.current = busy;
  }, [refreshResources, setConversations, upsertGlobalConversation]);

  const backgroundActiveChatId = !active && activeChat && (activeChat.state === 'running' || activeChat.state === 'waiting')
    ? activeChat.id
    : null;
  const subscribedChatId = active ? chatId : backgroundActiveChatId;
  const pendingViewerRestore = useRef<{ owner: string; chatId: string; tabId: string; expanded: boolean } | null>(null);
  const cancelPendingViewerRestore = useCallback(() => {
    if (!pendingViewerRestore.current) return;
    pendingViewerRestore.current = null;
    setViewerOpen(false);
    setViewerExpanded(false);
  }, []);
  const hasPrivatePreview = useEffectEvent(() => previewArtifactsRef.current.some(artifact =>
    !isTrialGameArtifact(artifact, artifact.projectId ? playedGamesRef.current.get(artifact.projectId)?.source : undefined)));
  const resetForOwnerChange = useEffectEvent((previousOwner: string, nextOwner: string) => {
    // On cold identity bootstrap, preserve only the layout choice, not the previous
    // snapshot or artifact content. Restore its selected tab after the new scoped read.
    const canRestoreViewer = previousOwner.startsWith('cloud:|') && nextOwner.startsWith('cloud:') && !nextOwner.startsWith('cloud:|')
      && !cloudGuest && active && chatId && latestSnapshot.current?.id === chatId && viewerOpen;
    cancelPendingViewerRestore();
    pendingViewerRestore.current = canRestoreViewer
      ? { owner: nextOwner, chatId, tabId: activeTabId, expanded: viewerExpanded }
      : null;
    latestSnapshot.current = null;
    setActiveChat(null);
    setLoadingChat(false);
    setLoadFailed(false);
    previewNavigationSeqRef.current++;
    setInlineLightbox(null);
    if (lastArtifactStateRef.current.chatId !== null || hasPrivatePreview()) {
      resetViewerState(lastArtifactStateRef.current.artifactIds);
    }
    for (const [id, game] of playedGamesRef.current) {
      if (game.source === 'mine') playedGamesRef.current.delete(id);
    }
    if (pendingViewerRestore.current) {
      setViewerOpen(true);
      setViewerExpanded(pendingViewerRestore.current.expanded);
    }
  });

  // Load selected chat & keep SSE alive while active or while a task is running in the background
  useEffect(() => {
    // The first account summary after an authenticated cold navigation can establish
    // the cache owner while the chat GET is in flight. Restart under the new owner
    // rather than letting the rejected, old-scope request leave this route in error.
    if (previousChatOwner.current !== chatOwner) {
      resetForOwnerChange(previousChatOwner.current, chatOwner);
      previousChatOwner.current = chatOwner;
      if (!active) return;
    }
    if (pendingViewerRestore.current?.chatId !== chatId || cloudGuest || !active) cancelPendingViewerRestore();
    // A confirmed guest has no access to any conversation: close the SSE subscription, drop the
    // previous account's chat and viewer tabs, and never fetch or resync (which would 401-loop
    // on an in-place sign-out while `/agent/<chatId>` stays mounted).
    if (cloudGuest) {
      latestSnapshot.current = null;
      setActiveChat(null);
      setLoadingChat(false);
      setLoadFailed(false);
      if (lastArtifactStateRef.current.chatId !== null || hasPrivatePreview()) {
        resetViewerState(lastArtifactStateRef.current.artifactIds);
      }
      return;
    }
    if (!active && !subscribedChatId) return;
    if (active && !subscribedChatId) {
      latestSnapshot.current = null;
      setActiveChat(null);
      setLoadingChat(false);
      setLoadFailed(false);
      if (lastArtifactStateRef.current.chatId !== null) {
        resetViewerState(lastArtifactStateRef.current.artifactIds);
      }
      return;
    }
    if (!subscribedChatId) return;

    let cancelled = false;
    const targetId = subscribedChatId;
    let lastSnapshotAt = 0;
    let lastSnapshotRef: SuperAgentChat | null = null;
    let lastSnapshotJson: string | null = null;
    let receivedSnapshot = false;
    const isExactDuplicateSnapshot = (prev: SuperAgentChat, next: SuperAgentChat): boolean => {
      if (prev === next) return true;
      if (
        prev.id !== next.id
        || prev.updatedAt !== next.updatedAt
        || prev.state !== next.state
        || prev.title !== next.title
        || prev.activeArtifactId !== next.activeArtifactId
        || prev.error !== next.error
        || prev.messages.length !== next.messages.length
        || prev.artifacts.length !== next.artifacts.length
        || (prev.queuedMessages?.length ?? 0) !== (next.queuedMessages?.length ?? 0)
        || (prev.approvals?.length ?? 0) !== (next.approvals?.length ?? 0)
      ) {
        return false;
      }
      if (lastSnapshotJson === null) lastSnapshotJson = JSON.stringify(prev);
      const nextJson = JSON.stringify(next);
      return nextJson === lastSnapshotJson;
    };
    const isCurrent = () => !cancelled && chatOwner === superAgentCacheOwner();
    const acceptSnapshot = (snapshot: SuperAgentChat, initial = false) => {
      if (!isCurrent() || snapshot.id !== targetId || snapshot.updatedAt < lastSnapshotAt) return;
      // Avoid redundant full-tree React reconciliation when SSE initial snapshot is byte-identical
      // to the just-applied HTTP snapshot on cold open or hot SPA switch (OPEND-6708).
      if (receivedSnapshot && lastSnapshotRef && !pendingViewerRestore.current && isExactDuplicateSnapshot(lastSnapshotRef, snapshot)) {
        setLoadFailed(false);
        setLoadingChat(false);
        return;
      }
      lastSnapshotAt = snapshot.updatedAt;
      lastSnapshotRef = snapshot;
      lastSnapshotJson = null;
      applyChatSnapshot(snapshot, initial || (active && !receivedSnapshot));
      const restore = pendingViewerRestore.current;
      if (restore?.owner === chatOwner && restore.chatId === targetId) {
        pendingViewerRestore.current = null;
        const { artifacts, replaced } = presentChatArtifacts(snapshot.artifacts);
        const tabId = replaced.get(restore.tabId) ?? restore.tabId;
        if (tabId === NEW_VIEWER_TAB_ID || artifacts.some(artifact => artifact.id === tabId)) {
          setActiveTabId(tabId);
          setViewerOpen(true);
          setViewerExpanded(restore.expanded);
        } else {
          setViewerOpen(false);
          setViewerExpanded(false);
        }
      }
      receivedSnapshot = true;
      // A stream or resync can succeed even if the initial HTTP read failed.
      setLoadFailed(false);
      setLoadingChat(false);
    };
    if (active) {
      const cached = chatRetry === 0 ? peekCachedSuperAgentChat(targetId) : undefined;
      if (cached) {
        acceptSnapshot(cached, true);
        setLoadingChat(false);
      } else {
        if (lastArtifactStateRef.current.chatId && lastArtifactStateRef.current.chatId !== targetId) {
          setViewerOpen(false);
          setViewerExpanded(false);
        }
        setLoadingChat(true);
      }
      setLoadFailed(false);
      void getSuperAgentChat(targetId, { fresh: true })
        .then(result => {
          if (result.conversation !== cached) acceptSnapshot(result.conversation, true);
        })
        .catch(() => {
          if (isCurrent() && !receivedSnapshot) {
            setLoadFailed(true);
            cancelPendingViewerRestore();
          }
        })
        .finally(() => {
          if (isCurrent()) setLoadingChat(false);
        });
    }

    let resyncTimer: number | null = null;
    const resyncChat = () => {
      if (!isCurrent()) return;
      void getSuperAgentChat(targetId, { fresh: true })
        .then(result => {
          acceptSnapshot(result.conversation);
        })
        .catch(() => { /* keep last known state while offline */ });
    };
    const scheduleResync = () => {
      if (!isCurrent() || resyncTimer !== null) return;
      resyncTimer = window.setTimeout(() => {
        resyncTimer = null;
        resyncChat();
      }, 1500);
    };
    const onVisibilityChange = () => {
      if (!document.hidden) {
        resyncChat();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const unsubscribe = subscribeSuperAgentChat(
      targetId,
      next => {
        if (resyncTimer !== null) {
          window.clearTimeout(resyncTimer);
          resyncTimer = null;
        }
        acceptSnapshot(next);
      },
      scheduleResync,
    );

    return () => {
      cancelled = true;
      if (resyncTimer !== null) window.clearTimeout(resyncTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribe();
    };
  }, [active, subscribedChatId, chatRetry, applyChatSnapshot, resetViewerState, cloudGuest, chatOwner, cancelPendingViewerRestore]);

  useEffect(() => {
    if (viewerOpen || (activeChat?.artifacts.length ?? 0) > 0) {
      void ArtifactBrowserPane.preload().catch(() => {});
    }
  }, [viewerOpen, activeChat?.artifacts.length]);

  /**
   * Creates a conversation from the current selection and opens it. With `turn`, its first message starts in the
   * same request, and a message that cannot start leaves no conversation behind (OPEND-6641). If the user moved to
   * another conversation or reset the blank task while the request ran, the new one only joins the list and the
   * newer task keeps the composer (OPEND-6676).
   */
  const createChat = useCallback(async (init?: {
    intent?: SuperAgentIntent;
    title?: string;
    initialArtifact?: Partial<SuperAgentArtifact>;
    interactionTrack?: SuperAgentInteractionTrack;
    supportsChoiceCard?: boolean;
    /** Creating again with the same ID returns the same conversation. */
    requestId?: string;
    turn?: SuperAgentTurnInput;
  }): Promise<SuperAgentChat> => {
    const routeAtRequest = routedChatIdRef.current;
    // The composer belongs to the conversation on screen and to its blank-draft generation, so a creation that
    // finishes after a task switch or a blank-task reset (`homeVisit` / New task) is not applied here.
    const scopeKeyAtRequest = composerScopeRef.current.key;
    const { conversation } = await createSuperAgentChat({
      ...(selection.runtimeId ? { runtimeId: selection.runtimeId } : {}),
      engine: selection.engine,
      model: selection.model !== 'default' ? selection.model : undefined,
      permissionMode,
      ...(init?.intent ? { intent: init.intent } : {}),
      ...(init?.title ? { title: init.title } : {}),
      ...(init?.initialArtifact ? { initialArtifact: init.initialArtifact } : {}),
      ...(init?.interactionTrack ? { interactionTrack: init.interactionTrack } : {}),
      ...(init?.supportsChoiceCard !== undefined ? { supportsChoiceCard: init.supportsChoiceCard } : {}),
      ...(init?.requestId ? { requestId: init.requestId } : {}),
      ...(init?.turn ? { turn: init.turn } : {}),
    });
    if (routedChatIdRef.current !== routeAtRequest || composerScopeRef.current.key !== scopeKeyAtRequest) {
      if (upsertGlobalConversation) upsertGlobalConversation(conversation);
      else setConversations(prev => upsertChatSummary(prev, conversation));
      return conversation;
    }
    applyChatSnapshot(conversation, true);
    if (hasAutoPreviewContent(conversation)) setViewerOpen(true);
    markMaterializedInPlace(conversation.id);
    onChatIdChange(conversation.id, true);
    return conversation;
  }, [selection.runtimeId, selection.engine, selection.model, permissionMode, applyChatSnapshot, onChatIdChange, upsertGlobalConversation, setConversations]);

  const applyPendingHandoff = useCallback(() => {
    if (!active) return;
    const payload = consumeSuperAgentHandoff();
    if (!payload) return;
    const seq = ++handoffSeqRef.current;
    if (payload.existingChatId) {
      // A publish panel opened outside its conversation (a standalone preview): go there first.
      if (payload.existingChatId !== chatId) {
        if (payload.openExistingChat) {
          holdSuperAgentHandoff(payload);
          onChatIdChange(payload.existingChatId);
        }
        return;
      }
      if (payload.autoSend) setPendingAutoSends(current => [...current, { id: seq, payload }]);
      return;
    }
    const mergedAttachments = (() => {
      const next: SuperAgentResourceAttachment[] = payload.newChat === false ? [...attachments] : [];
      for (const att of payload.attachments ?? []) {
        if (!next.some(existing => resourceKey(existing) === resourceKey(att))) {
          next.push(att);
        }
      }
      return next.slice(0, 30);
    })();

    setAttachments(mergedAttachments);

    if (payload.autoSend && !payload.gameBriefRequestId) {
      setPendingAutoSends(current => [
        ...current.filter(entry => entry.payload.existingChatId),
        { id: seq, payload: { ...payload, attachments: mergedAttachments } },
      ]);
      return;
    }

    if (payload.newChat !== false && !payload.initialArtifact) {
      latestSnapshot.current = null;
      setActiveChat(null);
      setViewerOpen(false);
      handledRequestedGameRef.current = null;
    }

    setDraftSeed({
      id: seq,
      text: payload.prompt,
      ...(payload.requestId ? { requestId: payload.requestId } : {}),
      gameBriefRequestId: payload.gameBriefRequestId,
      ...(payload.hiddenInstructions ? { hiddenInstructions: payload.hiddenInstructions } : {}),
      ...(payload.contextTags?.length ? { contextTags: payload.contextTags } : {}),
      mode: payload.mode,
      ...(payload.designModule ? { designModule: payload.designModule } : {}),
      ...(payload.motionOptions ? { motionOptions: payload.motionOptions } : {}),
    });

    if (payload.initialArtifact) {
      const intent = modeChatIntent(payload.mode);
      void createChat({
        ...(intent ? { intent } : {}),
        ...(payload.title ? { title: payload.title } : {}),
        initialArtifact: payload.initialArtifact,
      }).catch(() => { /* composer still holds draft + attachments */ });
    }

    if (!payload.gameBriefRequestId && (payload.prompt.trim() || payload.mode || mergedAttachments.length > 0 || payload.initialArtifact)) {
      showToast(t('Loaded into Super Agent'), 'info', 'feedback');
    }
  }, [active, chatId, attachments, selection.runtimeId, selection.engine, selection.model, permissionMode, applyChatSnapshot, createChat, onChatIdChange, showToast, t]);

  // `/agent?prompt=…` (from an external Agent or a share page): queue it as a
  // new-chat handoff, prefilled but not sent, and drop it from the address bar.
  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const url = currentGameUrl();
    const link = readSuperAgentPromptLink(url.search);
    if (!link) return;
    replaceGameUrl(withoutSuperAgentPromptLink(url.href));
    // A prompt link always starts a new chat: leave any routed conversation first
    // so its in-flight load is cancelled and cannot reclaim the composer.
    if (chatId) onChatIdChange(null, true, link.mode ?? null);
    queueSuperAgentHandoff(link);
  }, [active, chatId, onChatIdChange]);
  useEffect(() => {
    applyPendingHandoff();
    return subscribeSuperAgentHandoff(applyPendingHandoff);
  }, [applyPendingHandoff]);

  const ensureChatCreated = useCallback(async (init?: {
    intent?: SuperAgentIntent;
    initialArtifact?: Partial<SuperAgentArtifact>;
  }): Promise<SuperAgentChat> => {
    const createScopeKey = composerScopeRef.current.key;
    if (activeChat) {
      if (init?.initialArtifact && !activeChat.artifacts.some(a => a.id === init.initialArtifact!.id)) {
        try {
          const res = await updateSuperAgentChat(activeChat.id, { addArtifact: init.initialArtifact });
          applyChatSnapshot(res.conversation, false);
          if (composerScopeRef.current.key === createScopeKey) setViewerOpen(true);
          return res.conversation;
        } catch { /* fall through and return activeChat */ }
      }
      return activeChat;
    }
    return createChat(init);
  }, [activeChat, createChat]);

  const handleCreateConversation = () => {
    pendingMaterializedRef.current = null;
    setBlankResetSeq(seq => seq + 1);
    resetViewerState((activeChat?.artifacts ?? []).filter(item => item.kind === 'game-project').map(item => item.id));
    setActiveChat(null);
    setPermissionMode(savedPermissionMode());
    // A new cloud conversation starts on the user's last pick, not the model of the conversation just viewed.
    const pilot = selection.runtimeId === PILOT_RUNTIME_ID ? availableRuntimes.find(item => item.id === PILOT_RUNTIME_ID) : undefined;
    const cloudModel = pilot ? preferredCloudModel(pilot, selection.engine, lastCloudModel) : undefined;
    if (cloudModel) setSelection(prev => ({ ...prev, model: cloudModel, reasoning: 'default' }));
    setLoadingChat(false);
    setLoadFailed(false);
    setAttachments([]);
    const resetMode: SuperAgentCreationModeId | null = isGameStudioRoute ? 'game' : null;
    setDraftSeed({ id: ++handoffSeqRef.current, text: '', ...(resetMode ? { mode: resetMode } : {}) });
    if (chatId !== null || requestedMode !== resetMode) {
      onChatIdChange(null, false, resetMode);
    }
    if (sidebarAsDrawer) setSidebarOpen(false);
  };

  const handleTogglePin = async (id: string, pinned: boolean) => {
    try {
      const updated = await updateSuperAgentChat(id, { pinned });
      setConversations(prev => upsertChatSummary(prev, updated.conversation));
      if (routedChatIdRef.current === id && !isStaleSuperAgentSnapshot(latestSnapshot.current, updated.conversation)) {
        latestSnapshot.current = updated.conversation;
        setActiveChat(updated.conversation);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not update conversation'));
    }
  };

  const handleRename = async (id: string, title: string) => {
    try {
      const updated = await updateSuperAgentChat(id, { title });
      setConversations(prev => upsertChatSummary(prev, updated.conversation));
      if (routedChatIdRef.current === id && !isStaleSuperAgentSnapshot(latestSnapshot.current, updated.conversation)) {
        latestSnapshot.current = updated.conversation;
        setActiveChat(updated.conversation);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not rename conversation'));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      if (activeChat?.id === id) {
        releasePreviewWebTabs(previewArtifactsRef.current);
        for (const item of activeChat.artifacts) {
          if (item.kind === 'web') {
            void closeSuperAgentBrowserTab(id, safeBrowserTabId(item.id));
          }
          if (item.kind === 'game-project') {
            closeGamePublishIfActive(item.id);
          }
        }
      }
      await deleteSuperAgentChat(id);
      unbindGamePublishChatIfActive(id);
      setConversations(prev => prev.filter(item => item.id !== id));
      if (chatId === id) {
        const resetMode: SuperAgentCreationModeId | null = isGameStudioRoute ? 'game' : null;
        setDraftSeed({ id: ++handoffSeqRef.current, text: '', ...(resetMode ? { mode: resetMode } : {}) });
        onChatIdChange(null, true, resetMode);
      }
      showToast(t('Conversation deleted'), 'info', 'feedback');
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not delete conversation'));
    }
  };

  const handleChangePermissionMode = async (nextMode: SuperAgentPermissionMode) => {
    setPermissionMode(nextMode);
    savePermissionMode(nextMode);
    if (!activeChat) return;
    const targetId = activeChat.id;
    try {
      const updated = await updateSuperAgentChat(targetId, { permissionMode: nextMode });
      if (routedChatIdRef.current === targetId && !isStaleSuperAgentSnapshot(latestSnapshot.current, updated.conversation)) {
        latestSnapshot.current = updated.conversation;
        setActiveChat(updated.conversation);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not update approval mode'));
    }
  };

  const handleChangeSelection = (next: AgentSelection) => {
    const cloudPick = (next.runtimeId ?? selection.runtimeId) === PILOT_RUNTIME_ID && next.model !== 'default';
    if (!cloudPick || !activeChat) {
      userPickedEngineRef.current = true;
      if (cloudPick && next.model !== lastCloudModel) {
        setLastCloudModel(next.model);
        saveLastCloudModel(next.model);
      }
      setSelection(next);
      return;
    }

    const currentModel = activeChat.model ?? selection.model;
    if (next.model === currentModel && next.model === selection.model) {
      userPickedEngineRef.current = true;
      return;
    }

    const targetChatId = activeChat.id;
    const previousSelection = selection;
    const previousUserPicked = userPickedEngineRef.current;
    const switchToken = ++modelSwitchSeqRef.current;
    const isCurrentChat = () =>
      modelSwitchSeqRef.current === switchToken
      && (routedChatIdRef.current
        ? routedChatIdRef.current === targetChatId
        : latestSnapshot.current?.id === targetChatId);

    userPickedEngineRef.current = true;
    setSelection(next);
    switchingModelRef.current = true;
    setSwitchingModelChatId(targetChatId);

    void (async () => {
      try {
        const result = await switchSuperAgentChatModel(targetChatId, next.model);
        if (next.model !== lastCloudModel) {
          setLastCloudModel(next.model);
          saveLastCloudModel(next.model);
        }
        if (isCurrentChat()) {
          if (!isStaleSuperAgentSnapshot(latestSnapshot.current, result.conversation)) {
            applyChatSnapshot(result.conversation, false);
          }
          const confirmedModel = result.conversation.model || next.model;
          setSelection(previous => (previous.model === confirmedModel ? previous : { ...previous, model: confirmedModel }));
        } else if (upsertGlobalConversation) {
          upsertGlobalConversation(result.conversation);
        } else {
          setConversations(prev => upsertChatSummary(prev, result.conversation));
        }
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'MODEL_UNAVAILABLE') {
          refreshRuntimes();
        }
        if (isCurrentChat()) {
          userPickedEngineRef.current = previousUserPicked;
          const fallbackModel = latestSnapshot.current?.id === targetChatId && latestSnapshot.current.model
            ? latestSnapshot.current.model
            : previousSelection.model;
          setSelection({ ...previousSelection, model: fallbackModel });
        }
        showToast(error instanceof Error ? t(error.message) : t('Could not switch the cloud model. Try again.'));
      } finally {
        if (modelSwitchSeqRef.current === switchToken) {
          switchingModelRef.current = false;
          setSwitchingModelChatId(prev => (prev === targetChatId ? null : prev));
        }
      }
    })();
  };

  const sendingCountRef = useRef(0);
  const beginSending = useCallback(() => {
    sendingCountRef.current += 1;
    setSending(true);
  }, []);
  const endSending = useCallback(() => {
    sendingCountRef.current = Math.max(0, sendingCountRef.current - 1);
    if (sendingCountRef.current === 0) setSending(false);
  }, []);

  // Pilot resolves automatic selections when the request arrives and keeps established sessions pinned.
  // The user's remembered pick is not automatic, so it is sent as chosen (OPEND-6233).
  const turnModel = selection.runtimeId === PILOT_RUNTIME_ID && !userPickedEngineRef.current && selection.model !== lastCloudModel
    ? 'default'
    : selection.model;
  const resumeRequestIds = useRef(new Map<string, string>());
  const handleSend = async (
    text: string,
    meta?: {
      segments?: SuperAgentPromptSegment[];
      hiddenInstructions?: string;
      contextTags?: SuperAgentContextTag[];
      mode?: SuperAgentCreationModeId;
      workingDir?: string;
      overrideAttachments?: SuperAgentResourceAttachment[];
      initialArtifact?: Partial<SuperAgentArtifact>;
      followUpBehavior?: SuperAgentFollowUpMode;
      /** Reuse a caller-owned requestId so retries of the same logical send are deduplicated by the gateway. */
      requestId?: string;
      /** Told which conversation the message went to (the running one, or the one created for it). */
      onTargetChat?: (chatId: string) => void;
      /** Leave the composer's draft attachments untouched (system-initiated sends such as account resume). */
      keepDraftAttachments?: boolean;
      /** Run this turn on another Agent (recovery after a sign-in failure); the selection follows it. */
      engine?: SuperAgentEngine;
      interactionTrack?: SuperAgentInteractionTrack;
      supportsChoiceCard?: boolean;
      choiceCardResponse?: SuperAgentChoiceCardResponse;
    },
  ): Promise<boolean> => {
    // The composer's draft and attachments belong to the conversation on screen and to its blank-draft generation.
    // Once the user has opened another conversation or reset the blank task, a finished or failed send leaves that
    // composer alone, while a first send that materializes this draft into its own chat keeps the same scope and
    // still clears the attachments it sent (OPEND-6641, OPEND-6676).
    const sendScopeKey = composerScopeRef.current.key;
    const scopeStillOwned = () => composerScopeRef.current.key === sendScopeKey;
    beginSending();
    try {
      const requestId = meta?.requestId ?? (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      const outgoingAttachments = meta?.overrideAttachments ?? attachmentsRef.current;
      const turnPayload: SuperAgentTurnInput = {
        requestId,
        text,
        ...(meta?.segments?.length ? { segments: meta.segments } : {}),
        ...(meta?.hiddenInstructions?.trim() ? { hiddenInstructions: meta.hiddenInstructions.trim() } : {}),
        ...(meta?.contextTags?.length ? { contextTags: meta.contextTags } : {}),
        ...(meta?.mode ? { mode: meta.mode } : {}),
        ...(meta?.workingDir ? { workingDir: meta.workingDir } : {}),
        ...(viewerOpen && activeTabId ? { activeArtifactId: activeTabId } : {}),
        ...(selection.runtimeId ? { runtimeId: selection.runtimeId } : {}),
        engine: meta?.engine ?? selection.engine,
        model: meta?.engine && meta.engine !== selection.engine ? 'default' : turnModel,
        reasoning: meta?.engine && meta.engine !== selection.engine ? 'default' : selection.reasoning,
        permissionMode,
        attachments: outgoingAttachments,
        ...(meta?.interactionTrack ? { interactionTrack: meta.interactionTrack } : {}),
        ...(meta?.supportsChoiceCard !== undefined ? { supportsChoiceCard: meta.supportsChoiceCard } : {}),
        ...(meta?.choiceCardResponse ? { choiceCardResponse: meta.choiceCardResponse } : {}),
      };
      if (meta?.engine && meta.engine !== selection.engine) {
        userPickedEngineRef.current = true;
        setSelection(prev => ({ ...prev, engine: meta.engine!, model: 'default', reasoning: 'default' }));
      }
      if (activeChat?.state === 'running' && !(activeChat.approvals?.length)) {
        meta?.onTargetChat?.(activeChat.id);
        const effectiveBehavior = meta?.followUpBehavior ?? followUpBehavior;
        if (effectiveBehavior === 'queue') {
          const { model: _queuedModel, ...cloudQueuePayload } = turnPayload;
          const result = await enqueueSuperAgentMessage(
            activeChat.id,
            selection.runtimeId === PILOT_RUNTIME_ID ? cloudQueuePayload : turnPayload,
          );
          applyChatSnapshot(result.conversation, false);
          if (!meta?.keepDraftAttachments && scopeStillOwned()) setAttachments([]);
          if (result.conversation.queuedMessages?.some(item => item.requestId === turnPayload.requestId)) {
            showToast(t('Queued for next turn'), 'info', 'feedback');
          }
          return true;
        }
        const result = await startSuperAgentTurn(activeChat.id, {
          ...turnPayload,
          followUpBehavior: 'steer',
        });
        applyChatSnapshot(result.conversation, false);
        if (!meta?.keepDraftAttachments && scopeStillOwned()) setAttachments([]);
        return true;
      }
      const targetIntent = modeChatIntent(meta?.mode);
      const init = {
        ...(targetIntent ? { intent: targetIntent } : {}),
        ...(meta?.initialArtifact ? { initialArtifact: meta.initialArtifact } : {}),
        ...(meta?.interactionTrack ? { interactionTrack: meta.interactionTrack } : {}),
        ...(meta?.supportsChoiceCard !== undefined ? { supportsChoiceCard: meta.supportsChoiceCard } : {}),
      };
      if (activeChat) {
        const target = await ensureChatCreated(init);
        meta?.onTargetChat?.(target.id);
        const result = await startSuperAgentTurn(target.id, turnPayload);
        applyChatSnapshot(result.conversation, false);
      } else {
        // A new conversation and its first message go in one request, so a failed send leaves no empty one.
        const created = await createChat({ ...init, ...(meta?.requestId ? { requestId: meta.requestId } : {}), turn: turnPayload });
        meta?.onTargetChat?.(created.id);
      }
      if (!meta?.keepDraftAttachments && scopeStillOwned()) setAttachments([]);
      return true;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'MODEL_UNAVAILABLE') refreshRuntimes();
      const activeRunning = conversations.filter(item => item.state === 'running').length;
      const gateHandled = handleMonetizationGateError(error, {
        provider: selection.runtimeId === PILOT_RUNTIME_ID ? 'opendesign' : undefined,
        pageName: activeChat ? 'creative_studio' : 'explore',
        ...(activeRunning > 0 ? { activeCount: activeRunning } : {}),
      });
      if (!gateHandled) {
        // The server refuses a send with one of a fixed set of sentences, which are translated here.
        showToast(error instanceof Error ? t(error.message) : t('Could not start Super Agent'));
      }
      // `false` asks the composer to restore the draft, which must not land in another conversation's composer.
      return !scopeStillOwned();
    } finally {
      endSending();
    }
  };

  const handleStop = async () => {
    if (!activeChat) return;
    const targetId = activeChat.id;
    if (stoppingChatMapRef.current.has(targetId)) return;
    const currentSnapshot = latestSnapshot.current?.id === targetId ? latestSnapshot.current : activeChat;
    const baseLastUserMessageId = [...currentSnapshot.messages].reverse().find(msg => msg.role === 'user')?.id ?? null;
    const stopEntry = { token: ++stopSeqRef.current, baseUpdatedAt: currentSnapshot.updatedAt, baseLastUserMessageId };
    stoppingChatMapRef.current.set(targetId, stopEntry);
    setStoppingChatIds(prev => {
      if (prev.has(targetId)) return prev;
      const copy = new Set(prev);
      copy.add(targetId);
      return copy;
    });
    try {
      const result = await stopSuperAgentChat(targetId);
      applyChatSnapshot(result.conversation, false);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not stop Agent'));
    } finally {
      if (stoppingChatMapRef.current.get(targetId) === stopEntry) {
        stoppingChatMapRef.current.delete(targetId);
        setStoppingChatIds(prev => {
          if (!prev.has(targetId)) return prev;
          const copy = new Set(prev);
          copy.delete(targetId);
          return copy;
        });
      }
    }
  };

  const handleApprove = async (approvalId: string, accepted: boolean, alwaysAllow = false) => {
    if (!activeChat) return;
    beginSending();
    try {
      const result = await approveSuperAgentAction(activeChat.id, approvalId, accepted, alwaysAllow);
      if (accepted && alwaysAllow) {
        setPermissionMode('auto');
      }
      applyChatSnapshot(result.conversation, false);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Approval failed'));
    } finally {
      endSending();
    }
  };

  const handleUpdateQueued = async (
    queueId: string,
    patch: {
      text: string;
      segments?: SuperAgentPromptSegment[];
      attachments: SuperAgentResourceAttachment[];
      contextTags?: SuperAgentContextTag[];
      hiddenInstructions?: string;
      mode?: SuperAgentCreationModeId | null;
      workingDir?: string;
    },
  ): Promise<boolean> => {
    if (!activeChat) return false;
    beginSending();
    try {
      const res = await updateSuperAgentQueuedMessage(activeChat.id, queueId, {
        text: patch.text,
        ...(patch.segments !== undefined ? { segments: patch.segments } : {}),
        attachments: patch.attachments,
        contextTags: patch.contextTags ?? [],
        hiddenInstructions: patch.hiddenInstructions ?? '',
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(patch.workingDir !== undefined ? { workingDir: patch.workingDir } : {}),
        ...(selection.runtimeId ? { runtimeId: selection.runtimeId } : {}),
        engine: selection.engine,
        ...(selection.runtimeId === PILOT_RUNTIME_ID ? {} : { model: selection.model }),
        reasoning: selection.reasoning,
        permissionMode,
      });
      applyChatSnapshot(res.conversation, false);
      showToast(t('Queued message updated'), 'info', 'feedback');
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not update queued message'));
      return false;
    } finally {
      endSending();
    }
  };

  const handleDeleteQueued = async (queueId: string) => {
    if (!activeChat) return;
    beginSending();
    try {
      const res = await deleteSuperAgentQueuedMessage(activeChat.id, queueId);
      applyChatSnapshot(res.conversation, false);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not delete queued message'));
    } finally {
      endSending();
    }
  };

  const handleSendQueuedNow = async (queueId: string) => {
    if (!activeChat) return;
    beginSending();
    try {
      const res = await sendSuperAgentQueuedMessageNow(activeChat.id, queueId);
      applyChatSnapshot(res.conversation, false);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not send queued message'));
    } finally {
      endSending();
    }
  };

  const handleOpenArtifactId = async (requestedId: string) => {
    previewNavigationSeqRef.current += 1;
    const artifactId = chatArtifacts.replaced.get(requestedId) ?? requestedId;
    rememberViewerChoice(true);
    setAutomaticallyOpenedMotionId(null);
    setOpenTabIds(prev => (prev.includes(artifactId) ? prev : [...prev, artifactId]));
    setActiveTabId(artifactId);
    setViewerOpen(true);
    if (activeChat && activeChat.activeArtifactId !== artifactId && !previewArtifactIdsRef.current.has(artifactId)) {
      void updateSuperAgentChat(activeChat.id, { activeArtifactId: artifactId })
        .then(res => {
          if (res?.conversation && routedChatIdRef.current === res.conversation.id && !isStaleSuperAgentSnapshot(latestSnapshot.current, res.conversation)) {
            latestSnapshot.current = res.conversation;
            setActiveChat(res.conversation);
          }
        })
        .catch(() => { /* local tab already focused */ });
    }
  };

  const openModelCatalogItem = async (action: { query?: string } | { id: string }) => {
    const promptSignIn = () => openEntitlementModal({ mode: 'guest', hookId: 'assets_empty', preferPopup: true });
    if (isKnownCloudGuest()) {
      promptSignIn();
      return;
    }
    let conversation: SuperAgentChat;
    let artifact: SuperAgentArtifact;
    try {
      conversation = await ensureChatCreated();
      const endpoint = 'id' in action ? 'acquire' : 'open';
      const result = await motionApi<{ artifact: SuperAgentArtifact }>(`/model-catalog/${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: conversation.id, ...action }),
        suppressAuthRecovery: true,
      });
      artifact = result.artifact;
    } catch (error) {
      if (getCachedCloudDisklessMode() && error instanceof Error && 'status' in error && error.status === 401) {
        promptSignIn();
        return;
      }
      throw error;
    }
    if (routedChatIdRef.current !== conversation.id) return;
    setActiveChat(current => current?.id === conversation.id ? {
      ...current, activeArtifactId: artifact.id,
      artifacts: [...current.artifacts.filter(item => item.id !== artifact.id), artifact],
    } : current);
    setOpenTabIds(ids => ids.includes(artifact.id) ? ids : [...ids, artifact.id]);
    setActiveTabId(artifact.id);
    setViewerOpen(true);
    return artifact;
  };

  const previewNavigationSeqRef = useRef(0);

  const registerLocalPreviewArtifact = useCallback((artifact: SuperAgentArtifact) => {
    previewArtifactIdsRef.current.add(artifact.id);
    setPreviewArtifacts(prev => {
      const next = prev.filter(entry => entry.id !== artifact.id);
      next.push(artifact);
      return next;
    });
  }, []);

  const openMediaArtifactInLightbox = useCallback((artifact: SuperAgentArtifact, pool?: readonly SuperAgentArtifact[]) => {
    const source = pool ?? viewerArtifactsRef.current;
    const isAudio = artifact.kind === 'asset-audio';
    const seen = new Set<string>();
    const siblings: SuperAgentArtifact[] = [];
    for (const item of source) {
      if (seen.has(item.id)) continue;
      const sameGroup = isAudio
        ? item.kind === 'asset-audio'
        : (item.kind === 'asset-image' || item.kind === 'asset-3d' || item.kind === 'asset-video');
      if (!sameGroup) continue;
      seen.add(item.id);
      siblings.push(item);
    }
    if (!seen.has(artifact.id)) {
      siblings.unshift(artifact);
    }
    setInlineLightbox({ artifactId: artifact.id, siblings });
  }, []);

  const openLocalPreviewArtifact = useCallback((artifact: SuperAgentArtifact) => {
    previewNavigationSeqRef.current += 1;
    registerLocalPreviewArtifact(artifact);
    setOpenTabIds(prev => (prev.includes(artifact.id) ? prev : [...prev, artifact.id]));
    setActiveTabId(artifact.id);
    setViewerOpen(true);
  }, [registerLocalPreviewArtifact]);

  const openLibraryAssetByRef = useCallback(async (assetId: string, versionId: string, canonicalUrl: string) => {
    const seq = ++previewNavigationSeqRef.current;
    const now = Date.now();
    const presentResolved = (resolved: SuperAgentArtifact) => {
      registerLocalPreviewArtifact(resolved);
      openMediaArtifactInLightbox(resolved, [...viewerArtifactsRef.current, resolved]);
    };
    try {
      const response = await assetRequest<{ asset?: LibraryAsset }>({ action: 'get', assetId });
      if (previewNavigationSeqRef.current !== seq) return;
      const asset = response?.asset;
      if (asset?.modality) {
        const version = asset.versions?.find(entry => entry.id === versionId)
          ?? asset.versions?.find(entry => entry.id === asset.currentVersionId);
        presentResolved({
          id: `asset:${assetId}:${versionId}`,
          kind: assetKindForModality[asset.modality],
          title: asset.name || asset.modality,
          subtitle: version?.model || version?.source || asset.modality,
          assetId,
          versionId,
          url: canonicalUrl,
          downloadUrl: `${canonicalUrl}?download=1`,
          ...(version?.mimeType ? { mimeType: version.mimeType } : {}),
          createdAt: now,
          updatedAt: now,
          presentedAt: now,
        });
        return;
      }
    } catch {
      if (previewNavigationSeqRef.current !== seq) return;
      // Fall back to lightweight HEAD MIME probing below when asset metadata lookup fails.
    }

    const catalogMatch = resourcesCatalog?.items.find(item => item.kind === 'asset' && item.id === assetId);
    if (catalogMatch?.modality) {
      if (previewNavigationSeqRef.current !== seq) return;
      presentResolved({
        id: `asset:${assetId}:${versionId}`,
        kind: assetKindForModality[catalogMatch.modality],
        title: catalogMatch.title,
        subtitle: catalogMatch.subtitle || catalogMatch.modality,
        assetId,
        versionId,
        url: canonicalUrl,
        downloadUrl: `${canonicalUrl}?download=1`,
        createdAt: now,
        updatedAt: now,
        presentedAt: now,
      });
      return;
    }

    try {
      const head = await gameFetch(canonicalUrl, { method: 'HEAD' });
      if (previewNavigationSeqRef.current !== seq) return;
      const contentType = head.ok ? head.headers.get('content-type') : null;
      const inferredKind = artifactKindFromContentType(contentType);
      if (inferredKind) {
        presentResolved({
          id: `asset:${assetId}:${versionId}`,
          kind: inferredKind,
          title: inferredKind === 'asset-3d' ? t('3D') : inferredKind === 'asset-audio' ? t('Audio') : inferredKind === 'asset-video' ? t('Video') : t('Image'),
          assetId,
          versionId,
          url: canonicalUrl,
          downloadUrl: `${canonicalUrl}?download=1`,
          ...(contentType ? { mimeType: contentType.split(';')[0]?.trim() } : {}),
          createdAt: now,
          updatedAt: now,
          presentedAt: now,
        });
        return;
      }
    } catch {
      // Fall through to toast below instead of opening a raw binary stream inside WebBrowser.
    }

    if (previewNavigationSeqRef.current !== seq) return;
    showToast(t('Could not preview resource'), 'error', 'feedback');
  }, [openMediaArtifactInLightbox, registerLocalPreviewArtifact, resourcesCatalog?.items, showToast, t]);

  const handleOpenFilePath = useCallback((rawPath: string, label?: string, rootKey?: string) => {
    const trimmed = rawPath.trim().replace(/^file:\/\//i, '');
    const hashIdx = trimmed.indexOf('#');
    const cleanPath = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
    if (!cleanPath) return;

    const currentOrigin = typeof window !== 'undefined' ? window.location.origin : undefined;
    const routed = resolveInternalArtifactRoute(cleanPath, viewerArtifacts, currentOrigin);
    if (routed?.kind === 'artifact') {
      const resolvedId = chatArtifacts.replaced.get(routed.artifactId) ?? routed.artifactId;
      const target = viewerArtifacts.find(item => item.id === resolvedId);
      if (target && isMediaArtifact(target.kind)) {
        openMediaArtifactInLightbox(target, viewerArtifacts);
        return;
      }
      void handleOpenArtifactId(routed.artifactId);
      return;
    }
    if (routed?.kind === 'library-asset') {
      void openLibraryAssetByRef(routed.assetId, routed.versionId, routed.canonicalUrl);
      return;
    }
    if (routed?.kind === 'workspace-file') {
      rawPath = routed.path;
      rootKey = routed.rootKey ?? rootKey;
    }
    const targetPath = routed?.kind === 'workspace-file' ? routed.path : cleanPath;

    const id = rootKey ? `file:ref:${rootKey}:${targetPath}` : `file:ref:${targetPath}`;
    const existing = viewerArtifacts.find(item =>
      item.kind === 'workspace-file' && !item.animation && (!rootKey || rootKey === item.rootKey) && (item.filePath === targetPath || item.id === id),
    );
    if (existing) {
      void handleOpenArtifactId(existing.id);
      return;
    }

    const baseName = targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath;
    const displayTitle = label?.trim() || baseName;
    const isMarkdown = /\.(?:md|markdown|mdx)$/i.test(targetPath);
    const now = Date.now();
    openLocalPreviewArtifact({
      id,
      kind: 'workspace-file',
      title: displayTitle,
      subtitle: targetPath,
      filePath: targetPath,
      rootKey,
      ...(isMarkdown ? { mimeType: 'text/markdown' } : {}),
      createdAt: now,
      updatedAt: now,
      presentedAt: now,
    });
  }, [chatArtifacts.replaced, viewerArtifacts, openLocalPreviewArtifact, openLibraryAssetByRef, openMediaArtifactInLightbox]);

  const handleOpenChangedFile = (file: SuperAgentFileOperation) => {
    if (detectGameAssetPreview(file.path)) {
      handleOpenFilePath(file.path, undefined, file.artifactId);
      return;
    }
    const isInspectable = (a: SuperAgentArtifact) =>
      a.kind === 'game-project' || a.kind === 'design-project' || a.kind === 'motion-project';
    const chatInspectable = activeChat?.artifacts.filter(isInspectable) ?? [];
    const inspectable = chatInspectable.length > 0 ? chatInspectable : viewerArtifacts.filter(isInspectable);
    const targetId =
      (file.artifactId && inspectable.some(a => a.id === file.artifactId) ? file.artifactId : undefined)
      ?? inspectable.find(a => a.id === activeChat?.activeArtifactId)?.id
      ?? inspectable.at(-1)?.id;
    if (!targetId) {
      handleOpenFilePath(file.path);
      return;
    }
    setPendingCodeFile({ artifactId: targetId, filePath: file.path, seq: Date.now() });
    void handleOpenArtifactId(targetId);
  };

  const handleOpenWebUrl = async (url: string) => {
    const currentOrigin = typeof window !== 'undefined' ? window.location.origin : undefined;
    const routed = resolveInternalArtifactRoute(url, viewerArtifacts, currentOrigin);
    if (routed?.kind === 'artifact') {
      const resolvedId = chatArtifacts.replaced.get(routed.artifactId) ?? routed.artifactId;
      const target = viewerArtifacts.find(item => item.id === resolvedId);
      if (target && isMediaArtifact(target.kind)) {
        openMediaArtifactInLightbox(target, viewerArtifacts);
        return;
      }
      void handleOpenArtifactId(routed.artifactId);
      return;
    }
    if (routed?.kind === 'workspace-file') {
      handleOpenFilePath(routed.path, undefined, routed.rootKey);
      return;
    }
    if (routed?.kind === 'library-asset') {
      await openLibraryAssetByRef(routed.assetId, routed.versionId, routed.canonicalUrl);
      return;
    }
    const trimmed = url.trim();
    const resolvedUrl = trimmed.startsWith('/') && typeof window !== 'undefined'
      ? `${window.location.origin}${trimmed}`
      : trimmed;
    let parsed: URL;
    try {
      parsed = new URL(resolvedUrl);
    } catch {
      showToast(t('Could not open web page'));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      showToast(t('Could not open web page'));
      return;
    }
    const normalizedUrl = parsed.href;
    const existing = viewerArtifacts.find(item => item.kind === 'web' && item.url === normalizedUrl);
    if (existing) {
      void handleOpenArtifactId(existing.id);
      return;
    }
    const now = Date.now();
    const searchTitle = parsed.pathname === '/search' ? parsed.searchParams.get('q')?.trim() : '';
    openLocalPreviewArtifact({
      id: `web:${now}-${Math.random().toString(36).slice(2, 7)}`,
      kind: 'web',
      title: searchTitle || parsed.hostname || normalizedUrl,
      subtitle: normalizedUrl,
      url: normalizedUrl,
      createdAt: now,
      updatedAt: now,
      presentedAt: now,
    });
  };

  const handleOpenResource = async (item: SuperAgentResourceAttachment) => {
    if (item.kind === 'chat') {
      const targetChatId = item.chatId || item.id;
      if (targetChatId) {
        onChatIdChange(targetChatId);
        if (sidebarAsDrawer) setSidebarOpen(false);
      }
      return;
    }
    if (item.kind === 'browser-annotation') {
      if (item.annotation?.artifactId && viewerArtifacts.some(a => a.id === item.annotation!.artifactId)) {
        void handleOpenArtifactId(item.annotation.artifactId);
        return;
      }
      if (item.annotation?.projectId) {
        const matched = viewerArtifacts.find(a =>
          a.projectId === item.annotation!.projectId
          && (!item.annotation!.revision || a.playableRevision === item.annotation!.revision || a.revision === item.annotation!.revision),
        ) ?? viewerArtifacts.find(a => a.projectId === item.annotation!.projectId);
        if (matched) {
          void handleOpenArtifactId(matched.id);
          return;
        }
      }
      if (item.annotation?.pageUrl && /^https?:\/\//i.test(item.annotation.pageUrl)) {
        void handleOpenWebUrl(item.annotation.pageUrl);
        return;
      }
    }
    if (item.kind === 'file' && item.artifactId && item.filePath) {
      if (detectGameAssetPreview(item.filePath) && item.rootKey !== 'upload') {
        handleOpenFilePath(item.filePath, item.title, item.rootKey);
        return;
      }
      const projectArtifact = viewerArtifacts.find(a => a.id === item.artifactId);
      if (
        projectArtifact
        && (projectArtifact.kind === 'design-project' || projectArtifact.kind === 'game-project' || projectArtifact.kind === 'motion-project')
      ) {
        setPendingCodeFile({ artifactId: projectArtifact.id, filePath: item.filePath, seq: Date.now() });
        void handleOpenArtifactId(projectArtifact.id);
        return;
      }
    }
    if (item.kind === 'folder') {
      if (item.artifactId && viewerArtifacts.some(a => a.id === item.artifactId)) {
        void handleOpenArtifactId(item.artifactId);
        return;
      }
      if (!attachments.some(existing => resourceKey(existing) === resourceKey(item))) {
        setAttachments(prev => [...prev, item].slice(0, 30));
        showToast(t('Attached "{title}" to prompt', { title: item.filePath || item.title }), 'info', 'feedback');
      } else {
        showToast(`${t('Folder')}: ${item.filePath || item.title}`, 'info', 'feedback');
      }
      return;
    }
    const patch = resourceToArtifactPatch(item);
    if (!patch) {
      if (attachments.some(existing => resourceKey(existing) === resourceKey(item))) {
        showToast(item.subtitle ? `${item.title} · ${item.subtitle}` : item.title, 'info', 'feedback');
      } else {
        setAttachments(prev => [...prev, item].slice(0, 30));
        showToast(t('Attached "{title}" to prompt', { title: item.title }), 'info', 'feedback');
      }
      return;
    }

    const patchId = patch.id || `${patch.kind}:${Date.now()}`;
    const buildLocalArtifact = (): SuperAgentArtifact => {
      const now = Date.now();
      return {
        id: patchId,
        kind: patch.kind!,
        title: patch.title || item.title,
        ...(patch.subtitle ? { subtitle: patch.subtitle } : {}),
        ...(patch.projectId ? { projectId: patch.projectId } : {}),
        ...(patch.scenario ? { scenario: patch.scenario } : {}),
        ...(patch.entry ? { entry: patch.entry } : {}),
        ...(patch.assetId ? { assetId: patch.assetId } : {}),
        ...(patch.versionId ? { versionId: patch.versionId } : {}),
        ...(patch.kitId ? { kitId: patch.kitId } : {}),
        ...(patch.url ? { url: patch.url } : {}),
        ...(patch.downloadUrl ? { downloadUrl: patch.downloadUrl } : {}),
        ...(patch.filePath ? { filePath: patch.filePath } : {}),
        ...(patch.rootKey ? { rootKey: patch.rootKey } : {}),
        ...(typeof patch.sizeBytes === 'number' ? { sizeBytes: patch.sizeBytes } : {}),
        ...(patch.mimeType ? { mimeType: patch.mimeType } : {}),
        createdAt: now,
        updatedAt: now,
        presentedAt: now,
      };
    };

    if (viewerArtifacts.some(a => a.id === patchId)) {
      void handleOpenArtifactId(patchId);
      return;
    }

    openLocalPreviewArtifact(buildLocalArtifact());
  };

  const handleAttachArtifact = (artifact: SuperAgentArtifact) => {
    const att = artifactToResourceAttachment(artifact);
    if (!att) return;
    setAttachments(prev =>
      prev.some(existing => resourceKey(existing) === resourceKey(att))
        ? prev
        : [...prev, att].slice(0, 30),
    );
    showToast(t('Attached "{title}" to prompt', { title: att.title }), 'info', 'feedback');
  };

  const handleAttachBrowserAnnotation = (
    attachment: SuperAgentResourceAttachment,
    sendImmediately = false,
    sourceChatId?: string | null,
  ) => {
    if (sourceChatId !== undefined && sourceChatId !== (routedChatIdRef.current ?? null)) {
      return;
    }
    const currentAttachments = attachmentsRef.current;
    const nextAttachments = currentAttachments.some(existing => resourceKey(existing) === resourceKey(attachment))
      ? currentAttachments
      : [...currentAttachments, attachment].slice(0, 30);
    attachmentsRef.current = nextAttachments;
    setAttachments(nextAttachments);
    const waitingApproval = activeChat?.state === 'waiting' || Boolean(activeChat?.approvals?.length);
    if (sendImmediately && !waitingApproval && !sending) {
      const fallbackPrompt =
        attachment.annotation?.artifactKind === 'motion-project' || attachment.annotation?.mode === 'motion-selection'
          ? t('Update the Motion project based on the attached editor selection.')
          : attachment.annotation?.mode === 'code-selection'
            ? t('Update the selected code in the editor.')
            : t('Update the page based on the attached browser preview annotation.');
      const promptText = attachment.annotation?.comment?.trim() || fallbackPrompt;
      void handleSend(promptText, { overrideAttachments: nextAttachments });
      return;
    }
    showToast(t('Attached "{title}" to prompt', { title: attachment.title }), 'info', 'feedback');
  };

  const playingGameId = useMemo(() => {
    if (!viewerOpen || activeTabId === NEW_VIEWER_TAB_ID) return null;
    const current = viewerArtifacts.find(item => item.id === activeTabId);
    if (!current || current.kind !== 'game-project') return null;
    if (current.projectId) return current.projectId;
    return current.id.startsWith('game:') ? current.id.slice('game:'.length).split('@')[0] : null;
  }, [viewerOpen, activeTabId, viewerArtifacts]);

  useEffect(() => { onActiveGameChange?.(active ? playingGameId : null); }, [active, playingGameId, onActiveGameChange]);
  useEffect(() => () => onActiveGameChange?.(null), [onActiveGameChange]);

  const openedGame = cloud && !cloudGuest && isGameStudioRoute && !chatId && playingGameId
    && playingGameId === requestedGameId && localPreviewArtifactIds.has(activeTabId)
    ? playedGamesRef.current.get(playingGameId) : undefined;

  const [gameLibraryCount, setGameLibraryCount] = useState<number>();
  const gameFeed = useGameFeedController({
    enabled: active && viewerStudioMode === 'game',
    currentGameId: playingGameId,
  });
  const {
    syncExternalGame,
    updateGameRecord,
    pickSurpriseGame,
    goNext: goNextFeedGame,
    goPrevious: goPreviousFeedGame,
  } = gameFeed;

  const [activeLeaderboardOrigin, setActiveLeaderboardOrigin] = useState<{
    gameId: string;
    id: LeaderboardOrigin['id'];
    data: LeaderboardOrigin['data'];
  } | null>(null);

  const handlePlayGame = useCallback(async (game: GameCard, options?: { skipFeedSync?: boolean; leaderboardOrigin?: LeaderboardOrigin; requestedPin?: string }) => {
    void ArtifactBrowserPane.preload().catch(() => {});
    prefetchPublicTrialFrame(game);
    playedGamesRef.current.set(game.id, game);
    if (!activeChat) {
      setRequestedMineGame(game.source === 'mine' ? game : null);
    }
    if (options?.leaderboardOrigin) {
      setActiveLeaderboardOrigin({ gameId: game.id, ...options.leaderboardOrigin });
    } else if (!options?.skipFeedSync) {
      setActiveLeaderboardOrigin(null);
    }
    if (!options?.skipFeedSync) {
      syncExternalGame(game);
    }
    const displayTitle = localizedGameTitle(game, locale);
    const patch = toGameArtifact(game, displayTitle);
    const artifactId = patch.id || `game:${game.id}`;
    // Only bind the artifact to `activeChat` when the current route is still on that chat;
    // navigating from `/agent/<chatId>` to `/agent?mode=game&game=<id>` clears `routedChatIdRef`
    // synchronously before the chat-reset effect flushes `activeChat` to null.
    const liveActiveChat = activeChat && routedChatIdRef.current === activeChat.id ? activeChat : null;
    const leavingStaleChat = Boolean(activeChat && !liveActiveChat);
    if (!leavingStaleChat && game.external?.embeddable && viewerOpen && activeTabId === artifactId
      && (liveActiveChat?.artifacts ?? previewArtifacts).some(item => item.id === artifactId && item.url === patch.url)) {
      return artifactId;
    }
    const now = Date.now();
    const fullArtifact: SuperAgentArtifact = {
      id: artifactId,
      kind: 'game-project',
      title: patch.title || displayTitle,
      subtitle: patch.subtitle,
      playableAd: patch.playableAd,
      ...(patch.projectId ? { projectId: patch.projectId } : {}),
      scenario: patch.scenario,
      revision: patch.revision,
      url: patch.url,
      createdAt: now,
      updatedAt: now,
      presentedAt: now,
    };

    const persisted = liveActiveChat?.artifacts.find(item => item.id === artifactId);
    // Replacing a saved publication changes the artifact behind an existing tab.
    if (liveActiveChat && (game.source === 'mine' || (persisted && persisted.url !== patch.url))) {
      try {
        const res = await updateSuperAgentChat(liveActiveChat.id, { addArtifact: patch });
        applyChatSnapshot(res.conversation, false);
        setViewerOpen(true);
        return artifactId;
      } catch (error) {
        reportGameAction('play', 'failure', game);
        showToast(error instanceof Error ? error.message : t('Could not preview resource'));
        return null;
      }
    }

    if (liveActiveChat) pendingPublicTrials.current.set(artifactId, fullArtifact);
    if (!persisted) {
      previewArtifactIdsRef.current.add(artifactId);
      setPreviewArtifacts(prev => [...prev.filter(item => item.id !== artifactId), fullArtifact]);
    }
    setOpenTabIds(prev => (prev.includes(fullArtifact.id) ? prev : [...prev, fullArtifact.id]));
    setActiveTabId(fullArtifact.id);
    setViewerOpen(true);
    if (!liveActiveChat && syncsRequestedGameUrlRef.current) {
      handledRequestedGameRef.current = { id: game.id, pin: options?.requestedPin };
      onRequestedGameIdChangeRef.current?.(game.id);
    }
    if (narrow) setViewerExpanded(true);
    if (liveActiveChat) {
      try {
        const { conversation } = await updateSuperAgentChat(liveActiveChat.id, { addArtifact: patch });
        if (routedChatIdRef.current !== liveActiveChat.id || pendingPublicTrials.current.get(artifactId) !== fullArtifact) return artifactId;
        const latest = latestSnapshot.current;
        if (!latest || latest.id !== conversation.id || latest.updatedAt <= conversation.updatedAt) {
          applyChatSnapshot(conversation, false);
        }
      } catch (error) {
        if (pendingPublicTrials.current.get(artifactId) !== fullArtifact || routedChatIdRef.current !== liveActiveChat.id) return null;
        if (!latestSnapshot.current?.artifacts.some(item => item.id === artifactId)) {
          setOpenTabIds(prev => prev.filter(id => id !== artifactId));
          if (activeTabIdRef.current === artifactId) {
            setActiveTabId(activeTabId);
            if (!viewerOpen) setViewerOpen(false);
          }
        }
        reportGameAction('play', 'failure', game);
        showToast(error instanceof Error ? error.message : t('Could not preview resource'));
        return null;
      } finally {
        if (pendingPublicTrials.current.get(artifactId) === fullArtifact) {
          pendingPublicTrials.current.delete(artifactId);
          previewArtifactIdsRef.current.delete(artifactId);
          setPreviewArtifacts(prev => prev.filter(item => item !== fullArtifact));
        }
      }
    }
    return fullArtifact.id;
  }, [activeChat, activeTabId, applyChatSnapshot, locale, narrow, previewArtifacts, showToast, syncExternalGame, t, viewerOpen]);

  const handleSwitchFeedGame = useCallback(async (game: GameCard) => {
    setActiveLeaderboardOrigin(null);
    setRequestedMineGame(game.source === 'mine' ? game : null);
    playedGamesRef.current.set(game.id, game);
    // Cloud mode records community plays as well; the local service keeps its own games only.
    if (recordsGamePlay(game, isCloudMode)) {
      void gameApi
        .play(game.id, game.source)
        .then(next => updateGameRecord(mergeGameInteraction(game, next)))
        .catch(() => {});
    }
    const displayTitle = localizedGameTitle(game, locale);
    const patch = toGameArtifact(game, displayTitle);
    const artifactId = patch.id || `game:${game.id}`;
    const now = Date.now();
    const fullArtifact: SuperAgentArtifact = {
      id: artifactId,
      kind: 'game-project',
      title: patch.title || displayTitle,
      subtitle: patch.subtitle,
      playableAd: patch.playableAd,
      ...(patch.projectId ? { projectId: patch.projectId } : {}),
      scenario: patch.scenario,
      revision: patch.revision,
      url: patch.url,
      createdAt: now,
      updatedAt: now,
    };

    const replacingTabId =
      activeTabId.startsWith('game:') && previewArtifacts.some(item => item.id === activeTabId)
        ? activeTabId
        : null;
    // Switching back to a game takes ownership of its tab from any earlier Play request.
    pendingPublicTrials.current.delete(fullArtifact.id);
    if (replacingTabId) previewArtifactIdsRef.current.delete(replacingTabId);
    previewArtifactIdsRef.current.add(fullArtifact.id);
    setPreviewArtifacts(prev => [
      ...prev.filter(item => item.id !== replacingTabId && item.id !== fullArtifact.id),
      fullArtifact,
    ]);
    setOpenTabIds(prev => {
      if (replacingTabId) {
        const mapped = prev
          .filter(id => id === replacingTabId || id !== fullArtifact.id)
          .map(id => (id === replacingTabId ? fullArtifact.id : id));
        return mapped.includes(fullArtifact.id) ? mapped : [...mapped, fullArtifact.id];
      }
      return prev.includes(fullArtifact.id) ? prev : [...prev, fullArtifact.id];
    });
    setActiveTabId(fullArtifact.id);
    setViewerOpen(true);
    if (!activeChat && syncsRequestedGameUrlRef.current) {
      handledRequestedGameRef.current = { id: game.id };
      onRequestedGameIdChangeRef.current?.(game.id);
    }
    if (narrow) setViewerExpanded(true);
  }, [activeChat, activeTabId, isCloudMode, locale, narrow, previewArtifacts, updateGameRecord]);

  const pickingTrial = useRef(false);
  const handleSurpriseMe = useCallback(async () => {
    if (pickingTrial.current) return;
    pickingTrial.current = true;
    try {
      ArtifactBrowserPane.preload?.();
      const next = await pickSurpriseGame(playingGameId);
      if (!next) {
        showToast(t('No community games to play right now'), 'info', 'feedback');
        return;
      }
      reportGameClick('game_market', 'surprise_me', next);
      await handleSwitchFeedGame(next);
    } finally {
      pickingTrial.current = false;
    }
  }, [handleSwitchFeedGame, pickSurpriseGame, playingGameId, showToast, t]);

  // Play while you wait: the build keeps running on the server while the player tries community games.
  const runStartedAtRef = useRef(new Map<string, number>());
  const [buildStartedAt, setBuildStartedAt] = useState<number | null>(null);
  useEffect(() => {
    const chatKey = activeChat?.id;
    if (!chatKey) {
      setBuildStartedAt(null);
      return;
    }
    const started = runStartedAtRef.current;
    if (activeChatRunning) {
      // Count from when this turn began on the server (as the chat's own timer does), so a reload
      // or a late arrival does not restart the wait from zero.
      const turnStart = activeChat?.turnActivity?.startedAt
        ?? activeChat?.messages.findLast(message => message.role === 'user')?.createdAt;
      if (!started.has(chatKey)) started.set(chatKey, turnStart ?? Date.now());
      else if (turnStart && turnStart < started.get(chatKey)!) started.set(chatKey, turnStart);
      setBuildStartedAt(started.get(chatKey) ?? null);
    } else {
      started.delete(chatKey);
      setBuildStartedAt(null);
    }
  }, [activeChat?.id, activeChatRunning, activeChat?.turnActivity?.startedAt, activeChat?.messages]);

  // The build the player left is shared with the app-level notice (buildWaitStore), so it survives
  // route changes and reloads. Inside its own chat this workspace renders the same app-wide bar, so it can
  // hide it while the built game itself is on screen.
  const buildWait = useBuildWait();
  const resolvedBuildWaitArtifactId = buildWait?.artifactId && activeChat?.id === buildWait.chatId
    ? (chatArtifacts.replaced.get(buildWait.artifactId) ?? buildWait.artifactId)
    : null;

  const handlePlayWhileBuilding = useCallback(async (artifact: SuperAgentArtifact | null, intent: 'play' | 'follow' = 'play') => {
    if (!activeChat) return;
    const storageEpoch = getPrivateStorageEpoch();
    if (!isCurrentPrivateStorageEpoch(storageEpoch)) return;
    const artifactId = artifact ? (chatArtifacts.replaced.get(artifact.id) ?? artifact.id) : null;
    if (intent === 'follow') {
      // Notifications were turned on: keep tracking this build so its end is announced even if the player leaves.
      if (buildWait?.chatId === activeChat.id && (buildWait.artifactId === artifactId || (artifactId && resolvedBuildWaitArtifactId === artifactId))) return;
      writeBuildWait({
        chatId: activeChat.id,
        artifactId,
        title: buildWaitTitleFrom(artifact) ?? t('Your game'),
        startedAt: buildStartedAt,
        phase: 'building',
        updatedAt: Date.now(),
      });
      return;
    }
    const ownId = artifact?.projectId ?? null;
    const current = gameFeed.currentGame;
    const next = current && current.id !== ownId && current.source !== 'mine'
      ? current
      : await pickSurpriseGame(ownId);
    if (!isCurrentPrivateStorageEpoch(storageEpoch) || latestSnapshot.current?.id !== activeChat.id || (routedChatIdRef.current && routedChatIdRef.current !== activeChat.id)) return;
    if (!next || next.id === ownId) {
      showToast(t('No community games to play right now'), 'info', 'feedback');
      return;
    }
    writeBuildWait({
      chatId: activeChat.id,
      artifactId,
      title: buildWaitTitleFrom(artifact) ?? t('Your game'),
      startedAt: buildStartedAt,
      phase: 'building',
      playedWhileWaiting: true,
      updatedAt: Date.now(),
    });
    showToast(t('Your game keeps building. Swipe up or down to switch games — we’ll call you back when it’s ready.'), 'info', 'feedback');
    void handleSwitchFeedGame(next);
  }, [activeChat, buildStartedAt, buildWait, chatArtifacts.replaced, gameFeed.currentGame, handleSwitchFeedGame, pickSurpriseGame, resolvedBuildWaitArtifactId, showToast, t]);

  const findBuildWaitArtifact = useCallback((artifacts: readonly SuperAgentArtifact[], targetId: string | null) => {
    if (!targetId) return undefined;
    const exact = artifacts.find(item => item.id === targetId);
    if (exact) return exact;
    if (targetId.startsWith('game:') && !targetId.includes('@')) {
      const prefix = `${targetId}@`;
      const projectId = targetId.slice(5);
      return [...artifacts].reverse().find(
        item => item.kind === 'game-project' && (item.id.startsWith(prefix) || item.projectId === projectId),
      );
    }
    return undefined;
  }, []);

  const returnToBuiltGame = useCallback((element: 'back_to_build' | 'play_built_game') => {
    if (!buildWait) return;
    reportGameClick('game_build_wait', element);
    const targetId = resolvedBuildWaitArtifactId ?? buildWait.artifactId;
    const resolved = activeChat ? findBuildWaitArtifact(chatArtifacts.artifacts, targetId) : undefined;
    const builtId = resolved?.id ?? targetId;
    if (builtId) {
      setOpenTabIds(prev => (prev.includes(builtId) ? prev : [...prev, builtId]));
      setActiveTabId(builtId);
    }
    setViewerOpen(Boolean(builtId));
    if (!builtId) setViewerExpanded(false);
    // Still building: keep tracking it, so leaving again brings the strip back and its end is announced.
    if (buildWait.phase !== 'building') {
      writeBuildWait(null);
    } else if (builtId && builtId !== buildWait.artifactId) {
      updateBuildWait({ artifactId: builtId });
    }
  }, [activeChat, buildWait, chatArtifacts.artifacts, findBuildWaitArtifact, resolvedBuildWaitArtifactId]);

  // The agent names the game while it builds (its first title is the prompt): keep the followed name and id current.
  const followedBuildArtifact = buildWait && activeChat?.id === buildWait.chatId
    ? findBuildWaitArtifact(chatArtifacts.artifacts, resolvedBuildWaitArtifactId ?? buildWait.artifactId)
    : null;
  const buildWaitArtifactTitle = buildWaitTitleFrom(followedBuildArtifact);
  useEffect(() => {
    if (!buildWait || buildWait.phase !== 'building' || !followedBuildArtifact) return;
    if (buildWait.artifactId !== followedBuildArtifact.id || (buildWaitArtifactTitle && buildWaitArtifactTitle !== buildWait.title)) {
      updateBuildWait({ artifactId: followedBuildArtifact.id, ...(buildWaitArtifactTitle ? { title: buildWaitArtifactTitle } : {}) });
    }
  }, [buildWait, buildWaitArtifactTitle, followedBuildArtifact]);

  // This chat's run ended: mark the build finished at once (the app-level notice also polls).
  useEffect(() => {
    if (!buildWait || buildWait.phase !== 'building') return;
    if (activeChat?.id !== buildWait.chatId || activeChatRunning) return;
    const builtId = followedBuildArtifact?.id ?? resolvedBuildWaitArtifactId ?? buildWait.artifactId;
    const phase = builtId ? finishedBuildPhase(activeChat.state, followedBuildArtifact ?? undefined) : 'stopped';
    if (active && viewerOpen && (activeTabId === buildWait.artifactId || (builtId && activeTabId === builtId))) {
      // The build finished on screen. Only a hidden page (another browser tab) still needs the system notification.
      if (!buildWait.notified) {
        notifyBuildFinishedInBackground(phase === 'stopped' ? t('Your game stopped building') : t('Your game is ready'), buildWaitArtifactTitle ?? buildWait.title);
      }
      writeBuildWait(null);
      return;
    }
    // Phase and final name land together, so the app-level notification already uses the final name.
    updateBuildWait({ phase, artifactId: builtId, ...(buildWaitArtifactTitle ? { title: buildWaitArtifactTitle } : {}) });
  }, [active, activeChat, activeChatRunning, activeTabId, buildWait, buildWaitArtifactTitle, followedBuildArtifact, resolvedBuildWaitArtifactId, t, viewerOpen]);

  // Arriving from the app-level notice: open the built game once its chat is on screen.
  useEffect(() => {
    if (!buildWait?.focusRequested || activeChat?.id !== buildWait.chatId) return;
    const targetId = resolvedBuildWaitArtifactId ?? buildWait.artifactId;
    const resolved = findBuildWaitArtifact(chatArtifacts.artifacts, targetId);
    const builtId = resolved?.id ?? targetId;
    if (builtId) {
      if (!chatArtifacts.artifacts.some(item => item.id === builtId)) return;
      setOpenTabIds(prev => (prev.includes(builtId) ? prev : [...prev, builtId]));
      setActiveTabId(builtId);
      setViewerOpen(true);
    }
    if (buildWait.phase === 'building') {
      updateBuildWait({
        focusRequested: false,
        ...(builtId && builtId !== buildWait.artifactId ? { artifactId: builtId } : {}),
      });
    } else {
      writeBuildWait(null);
    }
  }, [activeChat?.id, buildWait, chatArtifacts.artifacts, findBuildWaitArtifact, resolvedBuildWaitArtifactId]);

  // Hidden only while the built game itself is on screen.
  // Only the on-screen workspace owns the strip; a kept-alive one in the background leaves it to the app-level notice.
  const followedBuildTabId = followedBuildArtifact?.id ?? resolvedBuildWaitArtifactId ?? buildWait?.artifactId ?? null;
  const showBuildWaitBanner = Boolean(
    active
    && buildWait
    && activeChat?.id === buildWait.chatId
    && (followedBuildTabId || viewerOpen || buildWait.phase !== 'building')
    && !(viewerOpen && followedBuildTabId && activeTabId === followedBuildTabId),
  );

  const remixInFlightRef = useRef(false);
  const remixedCopyIdRef = useRef<string | null>(null);

  const handleRemixGame = useCallback(async (game: GameCard, overrides?: GameRemixOverrides): Promise<GameCard | null> => {
    if (game.multiplayer || isExternalEmbedRemixBlocked(game.id) || remixInFlightRef.current) return null;
    remixInFlightRef.current = true;
    try {
      if (trialRemix.current?.game.id !== game.id || trialRemix.current.game.templatePublicationId !== game.templatePublicationId) {
        trialRemix.current = gameRemixIntent(game);
      }
      const selection = getRemixState().selections[game.id];
      const template = readRemixSpec(game);
      const customization = overrides ?? (selection && template ? buildRemixCustomization(template, selection) : undefined);
      const created = await trialRemix.current.copy({ ready: true, ...(customization ? { customization } : {}) });
      trialRemix.current = null;
      if (!getCachedCloudDisklessMode()) {
        if (created.game.remixState) hydrateGameCopyFromServer(created.game);
        else recordGameCopy(created.game.id, {
          templateId: game.id, skinId: customization?.themeId ?? customization?.skinId ?? ORIGINAL_SKIN_ID,
          params: customization?.params ?? {}, ...(customization?.hero ? { hero: customization.hero } : {}),
        });
      }
      reportGameCreate('remix', { game: created.game, handoff: 'super_agent' }, { source: game });
      const previousCopyId = remixedCopyIdRef.current;
      remixedCopyIdRef.current = created.game.id;
      setLatestRemixedGame(created.game);
      updateGameRecord(created.game);
      // Attach the playable copy so the next prompt edits it in place instead of starting a new game.
      const copyAttachment = toGameResourceAttachment(created.game, localizedGameTitle(created.game, locale));
      // Reserve a slot so the copy is never trimmed by the 30-attachment cap.
      setAttachments(prev => [
        ...prev.filter(att => !(att.kind === 'game-project' && (att.id === previousCopyId || att.id === created.game.id))).slice(0, 29),
        copyAttachment,
      ]);
      showToast(t('Remixed into your games: {title}', { title: localizedGameTitle(created.game, locale) }), 'info', 'feedback');
      await handlePlayGame(created.game);
      return created.game;
    } catch (error) {
      reportGameCreate('remix', { error: error instanceof TypeError ? 'service_unavailable' : 'rejected' }, { source: game });
      showToast(t('Could not remix template'), 'error');
      return null;
    } finally {
      remixInFlightRef.current = false;
    }
  }, [handlePlayGame, locale, showToast, t, updateGameRecord]);

  // A ready-made edit request about one game: that game is attached whatever the draft currently holds.
  const handleSendGamePrompt = async (artifact: SuperAgentArtifact, prompt: string) => {
    const id = artifact.projectId || artifact.id.replace(/^game:/, '').split('@')[0];
    const game = playedGamesRef.current.get(id) ?? null;
    const att = game ? toGameResourceAttachment(game, localizedGameTitle(game, locale)) : artifactToResourceAttachment(artifact);
    // A hand-off of this copy belongs to the conversation the request goes to; if it is never sent, it is cleared.
    const handOff = getRemixState().agentEdits[id];
    const ownsHandOff = Boolean(handOff && !handOff.finishedAt && !handOff.chatId);
    if (ownsHandOff) {
      const sourceChat = routedChatIdRef.current;
      try {
        await flushPendingRemixSaves(id);
        if (getRemixState().agentEdits[id] !== handOff || routedChatIdRef.current !== sourceChat) return false;
      } catch (error) {
        if (getRemixState().agentEdits[id] !== handOff) return false;
        clearAgentEdit(id);
        showToast(error instanceof Error && error.message ? error.message : t('Could not save. Try again.'), 'error', 'feedback');
        return false;
      }
    }
    return handleSend(prompt, {
      ...(att ? { overrideAttachments: [att], keepDraftAttachments: true } : {}),
      followUpBehavior: 'queue',
      interactionTrack: 'direct',
      supportsChoiceCard: false,
      ...(ownsHandOff ? { onTargetChat: (chatId: string) => claimAgentEdit(id, chatId) } : {}),
    }).then(sent => {
      if (ownsHandOff && !sent) clearAgentEdit(id);
      return sent;
    });
  };

  const handleDeployGame = useCallback(async (game: GameCard) => {
    const openedArtifactId = await handlePlayGame(game);
    if (openedArtifactId) {
      setPendingDeployArtifactId(openedArtifactId);
    }
  }, [handlePlayGame]);

  const handleResumeAfterAccount = async (card: SuperAgentActionCard, { plan, key }: { plan?: string; key: string }) => {
    // One stable requestId per card instance: a retry after a lost response replays instead of enqueueing twice.
    let requestId = resumeRequestIds.current.get(key);
    if (!requestId) {
      requestId = `sa-resume-${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Date.now().toString(36)}`;
      resumeRequestIds.current.set(key, requestId);
    }
    const publish = card.kind === 'web_publish_sign_in';
    const topUp = card.kind === 'top_up';
    const concurrency = card.kind === 'concurrency_limit';
    const tierUpgrade = card.kind === 'upgrade_tier';
    const billing = card.kind === 'billing_attention';
    const target = publish
      ? [card.targetKind, card.targetId].filter(Boolean).join(' ')
      : '';
    const continued = await handleSend(
      t(publish
        ? 'Signed in — please publish again.'
        : topUp
          ? 'Balance topped up — please continue.'
          : concurrency || tierUpgrade
            ? 'Plan upgraded — please continue.'
            : billing
              ? 'Billing updated — please continue.'
              : 'Signed in — please continue.'),
      {
        requestId,
        hiddenInstructions: publish
          ? 'The user just signed in to OpenDesign. Retry the web publish that failed with sign-in required in the previous turn'
            + (target ? ` (target: ${target})` : '')
            + ', calling the same publish tool with the same target and arguments. Do not regenerate, rebuild or edit the content first; publish it as it is now and share the resulting link. Do not ask the user to reply again.'
          : topUp
            ? 'The user just topped up their OpenDesign balance or upgraded their plan. Re-check account status if needed and retry the media generation that was blocked by low balance in the previous turn, with the same brief and settings. Do not ask the user to reply again.'
            : concurrency
              ? 'The user just upgraded their OpenDesign plan for higher concurrency. Re-check account status if needed and retry the media generation or build task that was blocked by concurrency limit in the previous turn, with the same brief and settings. Do not ask the user to reply again.'
              : tierUpgrade
                ? 'The user just upgraded their OpenDesign plan to unlock the requested model or capability. Re-check account status if needed and retry the generation that was blocked by plan tier limits in the previous turn, with the same brief and settings. Do not ask the user to reply again.'
                : billing
                  ? 'The user just resolved their OpenDesign billing issue. Re-check account status if needed and retry the task that was paused by billing attention in the previous turn, with the same brief and settings. Do not ask the user to reply again.'
                  : 'The user just signed in to OpenDesign' + (plan ? ` (plan: ${plan})` : '')
                    + '. Retry the media generation that was blocked by sign-in or plan in the previous turn, with the same brief and settings. Do not ask the user to reply again.',
        followUpBehavior: 'queue',
        overrideAttachments: [],
        keepDraftAttachments: true,
      },
    );
    if (!continued) throw new Error(t('Could not continue the conversation. Try again.'));
  };

  const handleOpenActionCardSettings = (card: SuperAgentActionCard, target: 'account' | 'api_key') => {
    if (target === 'api_key') {
      // The account detail has no key form; open the provider list where a media provider key can be added.
      if (onOpenProviderSettings) onOpenProviderSettings(undefined, card.entry);
      else onOpenModelSettings?.();
      return;
    }
    if (onOpenProviderSettings) onOpenProviderSettings('account', card.entry);
    else onOpenAccountSettings?.();
  };

  const handleTriggerActionCard = useCallback(async (card: SuperAgentActionCard) => {
    // Account cards (including publish sign-in) complete inside the card and resume via handleResumeAfterAccount.
    if (card.kind === 'sign_in' || card.kind === 'upgrade_free' || card.kind === 'upgrade_go' || card.kind === 'web_publish_sign_in') return;
    if (card.kind === 'configure_key') {
      if (onOpenProviderSettings) {
        onOpenProviderSettings(card.provider, card.entry);
      } else {
        onOpenModelSettings?.();
      }
      return;
    }

    if (onOpenProviderSettings) {
      onOpenProviderSettings(card.provider ?? 'account', card.entry);
    } else if (onOpenAccountSettings) {
      onOpenAccountSettings();
    } else {
      onOpenModelSettings?.();
    }
  }, [onOpenAccountSettings, onOpenModelSettings, onOpenProviderSettings]);

  const handleUseGameInAgent = useCallback(async (artifact: SuperAgentArtifact, publicationId?: string, overrides?: GameRemixOverrides, firstPrompt?: string, previewGame?: GameCard) => {
    if (isMultiplayerGameArtifact(artifact) || remixingTrial.current) return;
    const gameId = artifact.projectId || (artifact.id.startsWith('game:') ? artifact.id.slice('game:'.length).split('@')[0] : '');
    if (gameId && isExternalEmbedRemixBlocked(gameId)) return;
    let game: GameCard | null =
      previewGame
      ?? (gameId ? playedGamesRef.current.get(gameId) ?? null : null)
      ?? (gameId ? getExternalPlayableGameById(gameId) : null)
      ?? communityGames.find(item => item.id === gameId)
      ?? (!publicationId && !getCachedCloudDisklessMode() ? bundledGames.find(item => item.id === gameId) : null) ?? null;

    if (!publicationId && !game && gameId) {
      try {
        game = (await gameApi.lookup(gameId)) ?? null;
        if (game) playedGamesRef.current.set(game.id, game);
      } catch {
        /* ignore offline catalog lookup */
      }
    }

    if (!publicationId && game?.multiplayer) return;
    const pin = publicationId ?? game?.templatePublicationId;
    if (pin && gameId) {
      if (remixingTrial.current) return;
      remixingTrial.current = true;
      const sourceChatId = routedChatIdRef.current;
      const stillViewing = () => activeTabIdRef.current === artifact.id && routedChatIdRef.current === sourceChatId;
      try {
        if (trialRemix.current?.game.id !== gameId || trialRemix.current.game.templatePublicationId !== pin) {
          trialRemix.current = gameRemixIntent({ id: gameId, templatePublicationId: pin });
        }
        const created = await trialRemix.current.copy(overrides ? { ready: true, customization: overrides } : {});
        const copy = created.game;
        const title = localizedGameTitle(copy, locale);
        rememberInstruction(copy.id, created.agentInstruction);
        if (!stillViewing()) return;
        const { conversation } = await createSuperAgentChat({
          engine: selection.engine, model: selection.model !== 'default' ? selection.model : undefined,
          runtimeId: selection.runtimeId, permissionMode, title, intent: 'game', initialArtifact: toGameArtifact(copy, title),
          interactionTrack: 'direct', supportsChoiceCard: false,
          requestId: trialRemix.current.requestId,
        });
        trialRemix.current = null;
        if (!stillViewing()) return;
        playedGamesRef.current.set(copy.id, copy);
        applyChatSnapshot(conversation, true);
        setActiveTabId(`game:${copy.id}`);
        setViewerOpen(true);
        const copyAttachment = toGameResourceAttachment(copy, title);
        setAttachments([copyAttachment]);
        if (!overrides) setViewerExpanded(false);
        setDraftSeed({ id: ++handoffSeqRef.current, text: '', mode: 'game', remix: !overrides });
        markMaterializedInPlace(conversation.id);
        if (firstPrompt) {
          // AI drawing asked from the trial: the new copy's conversation sends it as its first turn once it is
          // routed (held without announcing, so it is not applied against the conversation being left).
          startAgentEdit(copy.id, { prompt: firstPrompt, kind: 'draw' });
          claimAgentEdit(copy.id, conversation.id);
          holdSuperAgentHandoff({
            prompt: firstPrompt, attachments: [copyAttachment], mode: 'game',
            existingChatId: conversation.id, openExistingChat: true, autoSend: true,
          });
        }
        onChatIdChange(conversation.id, true);
        if (!overrides) showToast(t('Remix - edit in the left input box'), 'info', 'feedback');
        return copy;
      } catch (error) {
        showToast(error instanceof Error ? error.message : t('Could not remix template'), 'error', 'feedback');
        return null;
      } finally {
        remixingTrial.current = false;
      }
      return;
    }
    if (game && game.source !== 'mine') {
      // The remix panel's "make it mine" passes the theme and numbers: that copies the template at once.
      // A plain 做同款 (no overrides) stages the template in the composer, like every other entry.
      if (!game.external && overrides) {
        return handleRemixGame(game, overrides);
      }
      setViewerExpanded(false);
      setGameTemplateSeed({ id: ++handoffSeqRef.current, game });
      showToast(t('Remix - edit in the left input box'), 'info', 'feedback');
      return;
    }

    if (!game) {
      showToast(t('Could not remix template'), 'error', 'feedback');
      return;
    }
    const att = toGameResourceAttachment(game, localizedGameTitle(game, locale));
    setAttachments(prev =>
      prev.some(existing => resourceKey(existing) === resourceKey(att))
        ? prev
        : [...prev, att].slice(0, 30),
    );
    showToast(t('Attached "{title}" to prompt', { title: att.title }), 'info', 'feedback');
  }, [handleRemixGame, applyChatSnapshot, locale, onChatIdChange, permissionMode, selection.engine, selection.model, selection.runtimeId, showToast, t]);

  const externalMirrorGame = useMemo(() => {
    if (cloud || chatId || !requestedMineGame || requestedMineGame.source !== 'mine') return null;
    const isListedMirror = externalTasks.some(item => item.studio === 'game' && item.projectId === requestedMineGame.id);
    return isListedMirror || Boolean(requestedMineGame.mcpOrigin) ? requestedMineGame : null;
  }, [cloud, chatId, externalTasks, requestedMineGame]);

  const handleDismissExternalTaskLocal = useCallback(async (studio: 'game', projectId: string) => {
    try {
      if (agentTasks) {
        await agentTasks.dismissExternalTask(studio, projectId);
      } else {
        await dismissExternalSuperAgentTask(studio, projectId);
        setLocalExternalTasks(prev => prev.filter(item => !(item.studio === studio && item.projectId === projectId)));
      }
      if (requestedMineGame?.id === projectId) setRequestedMineGame(null);
      showToast(t('Hidden from Tasks. Still available in Library.'), 'info', 'feedback');
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not hide external game'), 'error', 'feedback');
    }
  }, [agentTasks, requestedMineGame?.id, showToast, t]);

  const handleTakeOverExternalGame = useCallback(async (game: GameCard) => {
    if (cloud || takingOverExternalGame) return;
    setTakingOverExternalGame(true);
    try {
      // Reuse an existing linked conversation if another tab or earlier click already took over this game.
      const existing = await listSuperAgentChats(game.id).catch(() => ({ conversations: [], externalTasks: [] }));
      if (existing.conversations.length > 0) {
        setRequestedMineGame(null);
        onChatIdChange(existing.conversations[0].id);
        return;
      }

      const displayTitle = localizedGameTitle(game, locale);
      const artifactPatch = toGameArtifact(game, displayTitle);
      const res = await createSuperAgentChat({
        title: displayTitle,
        intent: 'game',
        initialArtifact: artifactPatch,
        externalHandoff: {
          studio: 'game',
          projectId: game.id,
          title: displayTitle,
          ...(game.mcpOrigin ? { origin: game.mcpOrigin } : {}),
          handedOffAt: Date.now(),
        },
        runtimeId: selection.runtimeId,
        engine: selection.engine,
        model: selection.model === 'default' ? undefined : selection.model,
        permissionMode,
      });
      const created = res.conversation;
      setRequestedMineGame(null);
      if (!agentTasks) {
        setLocalExternalTasks(prev => prev.filter(item => !(item.studio === 'game' && item.projectId === game.id)));
      }
      applyChatSnapshot(created, true);
      const gameAttachment = toGameResourceAttachment(game, displayTitle);
      setAttachments([gameAttachment]);
      setViewerOpen(true);
      markMaterializedInPlace(created.id);
      onChatIdChange(created.id);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('Could not start local thread'), 'error', 'feedback');
    } finally {
      setTakingOverExternalGame(false);
    }
  }, [
    agentTasks,
    applyChatSnapshot,
    locale,
    onChatIdChange,
    permissionMode,
    selection.engine,
    selection.model,
    selection.runtimeId,
    showToast,
    t,
    cloud,
    takingOverExternalGame,
  ]);

  useEffect(() => {
    if (chatId || homeVisit) {
      setRequestedMineGame(null);
    }
  }, [chatId, homeVisit]);

  const playRequestedGame = useEffectEvent((game: GameCard | undefined, id: string, pin?: string) => {
    handledRequestedGameRef.current = { id, pin };
    if (!game || (pin && (game.id !== id || game.templatePublicationId !== pin))) {
      showToast(t('Could not load games'), 'error', 'feedback');
      return;
    }
    void handlePlayGame(game, { requestedPin: pin });
  });
  useEffect(() => {
    if (!active || !requestedGameId) {
      if (!requestedGameId) {
        handledRequestedGameRef.current = null;
        setRequestedMineGame(null);
      }
      return;
    }
    const pin = requestedGamePublicationId;
    const handled = handledRequestedGameRef.current;
    if (handled?.id === requestedGameId && handled.pin === pin) return;
    let cancelled = false;
    const open = (game: GameCard | undefined) => {
      if (!cancelled) playRequestedGame(game, requestedGameId, pin);
    };
    const local = !pin && (getExternalPlayableGameById(requestedGameId) ?? communityGames.find(item => item.id === requestedGameId));
    if (local) open(local);
    else if (!pin && requestedGameId.startsWith('ext-')) {
      void fetchExternalPlayableCatalog().then(() => open(getExternalPlayableGameById(requestedGameId)), () => open(undefined));
    } else {
      const fallback = () => !pin && !getCachedCloudDisklessMode() ? bundledGames.find(item => item.id === requestedGameId) : undefined;
      void gameApi.lookup(requestedGameId, pin, Boolean(pin)).then(
        found => { if (!cancelled) open(found ?? fallback()); },
        () => { if (!cancelled) open(fallback()); },
      );
    }
    return () => { cancelled = true; };
  }, [active, requestedGameId, requestedGamePublicationId]);

  const closeViewer = useCallback(() => {
    pendingViewerRestore.current = null;
    setPendingDeployArtifactId(null);
    setViewerExpanded(false);
    setViewerOpen(false);
    setAutomaticallyOpenedMotionId(null);
    handledRequestedGameRef.current = null;
    onRequestedGameIdChangeRef.current?.(null);
  }, []);

  useEffect(() => {
    if (active && (browseGameTemplates || browseGameNews) && !requestedGameId) closeViewer();
  }, [active, browseGameTemplates, browseGameNews, closeViewer, requestedGameId]);

  const handleCloseTab = (tabId: string) => {
    if (automaticallyOpenedMotionId === tabId) setAutomaticallyOpenedMotionId(null);
    const target = viewerArtifacts.find(item => item.id === tabId);
    const isLocalPreview = previewArtifactIdsRef.current.has(tabId);
    if (target?.kind === 'web') {
      void closeSuperAgentBrowserTab(
        isLocalPreview ? null : (activeChat?.id ?? null),
        safeBrowserTabId(tabId),
        previewBrowserSessionIdRef.current,
      );
    }
    closeGamePublishIfActive(tabId);
    previewArtifactIdsRef.current.delete(tabId);
    setPreviewArtifacts(prev => prev.filter(item => item.id !== tabId));
    const nextTabs = openTabIds.filter(id => id !== tabId);
    const closingActive = activeTabId === tabId;
    const shouldCloseViewer = nextTabs.length === 0 && closingActive && (target?.kind === 'game-project' || !activeChat);
    setOpenTabIds(prev => prev.filter(id => id !== tabId));
    if (closingActive) {
      setActiveTabId(nextTabs.at(-1) ?? NEW_VIEWER_TAB_ID);
    }
    if (shouldCloseViewer) {
      rememberViewerChoice(false);
      setViewerOpen(false);
      handledRequestedGameRef.current = null;
      onRequestedGameIdChangeRef.current?.(null);
    }
  };

  const handleCopyText = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      showToast(t('Copied to clipboard'), 'info', 'feedback');
    } catch {
      showToast(t('Could not copy to clipboard'));
    }
  };

  const agentsLoaded = agentDir !== null || runtimesDir !== null;
  const openRuntimes = useCallback(() => {
    openAgentRuntimesSettings();
    onOpenAgentSettings();
  }, [onOpenAgentSettings]);

  const agentStatus = useMemo(() => {
    if (isCloudOnly) {
      if (runtimesLoading && !runtimesDir) {
        return { label: t('Cloud models'), detail: t('Loading cloud models…'), ready: false, count: 0, loading: true };
      }
      const pilotRuntime = availableRuntimes.find(rt => rt.id === PILOT_RUNTIME_ID);
      const readyAgents = pilotRuntime && pilotRuntime.status === 'online'
        ? pilotRuntime.agents.filter(item => item.installed && item.auth !== 'signed-out')
        : [];
      const modelCount = readyAgents.reduce((total, agent) => total + agent.models.length, 0);
      return modelCount > 0
        ? { label: t('Cloud models'), detail: t('{count} models available', { count: modelCount }), ready: true, count: readyAgents.length, loading: false }
        : { label: t('Cloud models'), detail: t('Cloud models are temporarily unavailable.'), ready: false, count: 0, loading: false };
    }
    if (!agentsLoaded) {
      return { label: t('Local Agents'), detail: t('Checking Agent runtimes…'), ready: false, count: 0, loading: true };
    }
    const readyOnlineRuntimes = availableRuntimes.filter(rt => rt.status === 'online' && rt.runnableAgentIds.length > 0);
    const selectedRuntime = availableRuntimes.find(rt => rt.id === selection.runtimeId && rt.status === 'online');
    const targetRuntime = selectedRuntime ?? readyOnlineRuntimes[0] ?? availableRuntimes.find(rt => rt.status === 'online');
    const readyAgents = targetRuntime
      ? targetRuntime.agents.filter(item => item.installed && item.auth !== 'signed-out')
      : [];

    if (targetRuntime?.id === PILOT_RUNTIME_ID || runtimesDir?.deploymentMode === 'cloud') {
      // The cloud has one runtime (Pilot); report its models rather than Agents and machines (OPEND-5964).
      const modelCount = readyAgents.reduce((total, agent) => total + agent.models.length, 0);
      return modelCount > 0
        ? { label: t('Cloud models'), detail: t('{count} models available', { count: modelCount }), ready: true, count: readyAgents.length, loading: false }
        : { label: t('Cloud models'), detail: t('Cloud models are temporarily unavailable.'), ready: false, count: 0, loading: false };
    }
    if (readyOnlineRuntimes.length > 0 && readyAgents.length > 0) {
      const activeFirst = [
        ...readyAgents.filter(item => item.id === selection.engine),
        ...readyAgents.filter(item => item.id !== selection.engine),
      ];
      const label = activeFirst.length <= 2
        ? activeFirst.map(a => a.label).join(' · ')
        : `${activeFirst[0].label} · +${activeFirst.length - 1}`;
      const detail =
        readyOnlineRuntimes.length > 1
          ? t('{count} runtimes connected', { count: readyOnlineRuntimes.length })
          : targetRuntime?.kind === 'local-bridge'
            ? t('Bridge · {name}', { name: targetRuntime.name })
            : targetRuntime?.kind === 'remote-service'
              ? t('Hosted · {name}', { name: targetRuntime.name })
              : t('Local Agent connected');
      return {
        label,
        detail,
        ready: true,
        count: readyAgents.length,
        loading: false,
      };
    }

    return {
      label: t('No Agent connected'),
      detail: runtimesDir && !runtimesDir.localDirectAvailable
        ? t('Connect local machine or service')
        : t('Configure Local Agent'),
      ready: false,
      count: 0,
      loading: false,
    };
  }, [availableRuntimes, agentsLoaded, selection.runtimeId, selection.engine, runtimesDir, t]);

  useEffect(() => {
    if (!active || !pendingAutoSend || sending) return;
    const { payload } = pendingAutoSend;
    const existingChatId = payload.existingChatId;
    const publishArtifactId = payload.attachments?.some(item => item.kind === 'game-project' && item.publishTarget && item.id === payload.initialArtifact?.projectId)
      ? payload.initialArtifact?.id : undefined;
    const needsCloudRuntime = !existingChatId && getCachedCloudDisklessMode() && !runtimesDir && !runtimesError;
    if (!existingChatId && ((!agentsLoaded && !runtimesError) || needsCloudRuntime)) return;
    // The default-Agent and runtime effects may have just queued a new engine in this same commit
    // (including the fallback for a Bridge or hosted runtime that cannot run the pick); send once it lands.
    const targetRuntime = availableRuntimes.find(item => item.id === (selection.runtimeId ?? LOCAL_DIRECT_RUNTIME_ID));
    const desiredEngine = !activeChat && launchHostAgent !== undefined && targetRuntime
      ? targetRuntime.kind === 'local-direct'
        ? userPickedEngineRef.current ? undefined
          : defaultEngineForRuntime(targetRuntime, agents, agentDir?.default ?? null, launchHostAgent)
        : targetRuntime.status === 'online'
          ? effectiveEngineForRuntime(targetRuntime, selection.engine, agents, agentDir?.default ?? null, launchHostAgent, userPickedEngineRef.current)
          : undefined
      : undefined;
    const awaitingDefaultEngine = Boolean(desiredEngine && desiredEngine !== selection.engine);
    const needsAgentSync = !existingChatId && agentStatus.ready && Boolean(
      (!lastDefaultKeyRef.current
        && !userPickedEngineRef.current
        && agentDir
        && ((agentDir.default && agents.some(item => item.id === agentDir.default!.agent))
          || (!activeChat && agents.some(item => item.installed && item.auth !== 'signed-out'))))
      || (launchHostAgent === undefined && !userPickedEngineRef.current && !activeChat)
      || awaitingDefaultEngine,
    );
    const needsRuntimeSync = !existingChatId && agentStatus.ready && Boolean(
      runtimesDir
      && !selection.runtimeId
      && (runtimesDir.defaultRuntimeId || !runtimesDir.localDirectAvailable)
      && runtimesDir.runtimes.some(item => item.status === 'online'),
    );
    if (needsAgentSync || needsRuntimeSync) return;
    // The routed conversation is still loading: wait for it instead of dropping the task.
    if (existingChatId && chatId === existingChatId && activeChat?.id !== existingChatId) return;
    if (dispatchedHandoffIdsRef.current.has(pendingAutoSend.id)) return;
    dispatchedHandoffIdsRef.current.add(pendingAutoSend.id);
    setPendingAutoSends(current => current.filter(entry => entry.id !== pendingAutoSend.id));

    if (existingChatId && (chatId !== existingChatId || activeChat?.id !== existingChatId)) return;
    const handoffAttachments = payload.attachments ?? [];

    if (!existingChatId && !agentStatus.ready) {
      setDraftSeed({
        id: pendingAutoSend.id,
        text: payload.prompt,
        ...(payload.requestId ? { requestId: payload.requestId } : {}),
        ...(payload.hiddenInstructions ? { hiddenInstructions: payload.hiddenInstructions } : {}),
        ...(payload.contextTags?.length ? { contextTags: payload.contextTags } : {}),
        ...(payload.motionOptions ? { motionOptions: payload.motionOptions } : {}),
        mode: payload.mode,
        ...(payload.designModule ? { designModule: payload.designModule } : {}),
      });
      if (payload.initialArtifact) {
        const intent = modeChatIntent(payload.mode);
        void createChat({
          ...(intent ? { intent } : {}),
          ...(payload.title ? { title: payload.title } : {}),
          initialArtifact: payload.initialArtifact,
        })
          .then(conversation => {
            if (publishArtifactId) bindGamePublishChatIfUnbound(publishArtifactId, conversation.id);
          })
          .catch(() => { /* keep draft seed only */ });
      }
      if (payload.prompt.trim() || handoffAttachments.length > 0 || payload.initialArtifact) {
        showToast(t('Loaded into Super Agent'), 'info', 'feedback');
      }
      return;
    }

    void (async () => {
      beginSending();
      // Capture the composer scope before awaiting chat creation. `applyChatSnapshot`/`onChatIdChange` skip the
      // routed-chat check on an initial load, so a user who opens another conversation or starts a new task while
      // creation is pending must not be dragged into the newly created chat, and a failed turn must not restore
      // the handoff draft into that newer conversation.
      const handoffScopeKey = composerScopeRef.current.key;
      const scopeStillOwned = () => composerScopeRef.current.key === handoffScopeKey;
      try {
        const intent = modeChatIntent(payload.mode);
        const reuse = activeChat && (existingChatId || (payload.newChat === false && !payload.initialArtifact))
          ? activeChat
          : null;
        const handoffTrack: SuperAgentInteractionTrack =
          reuse || existingChatId || payload.initialArtifact || handoffAttachments.length > 0 || payload.hiddenInstructions?.trim()
            ? 'direct'
            : (payload.interactionTrack ?? 'direct');
        const handoffSupportsChoiceCard =
          handoffTrack === 'creative-align' && payload.supportsChoiceCard === true;
        const requestId = payload.requestId ?? (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `sa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        const turn: SuperAgentTurnInput = {
          requestId,
          text: payload.prompt,
          ...(payload.hiddenInstructions?.trim() ? { hiddenInstructions: payload.hiddenInstructions.trim() } : {}),
          ...(payload.contextTags?.length ? { contextTags: payload.contextTags } : {}),
          ...(payload.mode ? { mode: payload.mode } : {}),
          ...(existingChatId ? {
            followUpBehavior: 'queue' as const,
            ...(reuse?.runtimeId === PILOT_RUNTIME_ID && !reuse.threadId
              ? { model: selection.runtimeId === PILOT_RUNTIME_ID ? turnModel : 'default' }
              : {}),
          } : {
            ...(selection.runtimeId ? { runtimeId: selection.runtimeId } : {}),
            engine: selection.engine,
            model: turnModel,
            reasoning: selection.reasoning,
            permissionMode,
          }),
          attachments: handoffAttachments,
          interactionTrack: handoffTrack,
          supportsChoiceCard: handoffSupportsChoiceCard,
        };

        if (!existingChatId) {
          if (scopeStillOwned()) {
            setAttachments([]);
            setDraftSeed({ id: ++handoffSeqRef.current, text: '' });
          }
        }
        if (reuse) {
          const result = await startSuperAgentTurn(reuse.id, turn);
          if (scopeStillOwned() && (!existingChatId || routedChatIdRef.current === reuse.id)) {
            applyChatSnapshot(result.conversation, false);
          }
        } else {
          // A new conversation and its first message go in one request, so a failed send leaves no empty one.
          const conversation = await createChat({
            ...(intent ? { intent } : {}),
            ...(payload.title ? { title: payload.title } : {}),
            ...(payload.initialArtifact ? { initialArtifact: payload.initialArtifact } : {}),
            interactionTrack: handoffTrack,
            supportsChoiceCard: handoffSupportsChoiceCard,
            ...(payload.requestId ? { requestId } : {}),
            turn,
          });
          if (publishArtifactId) bindGamePublishChatIfUnbound(publishArtifactId, conversation.id);
        }
      } catch (error) {
        // A stale failure must not inject the old handoff prompt/attachments into a newer conversation.
        if (!scopeStillOwned()) return;
        if (existingChatId) {
          showToast(error instanceof Error ? t(error.message) : t('Could not start Super Agent'));
          return;
        }
        setAttachments(handoffAttachments);
        setDraftSeed({
          id: ++handoffSeqRef.current,
          text: payload.prompt,
          ...(payload.requestId ? { requestId: payload.requestId } : {}),
          ...(payload.hiddenInstructions ? { hiddenInstructions: payload.hiddenInstructions } : {}),
          ...(payload.contextTags?.length ? { contextTags: payload.contextTags } : {}),
          ...(payload.motionOptions ? { motionOptions: payload.motionOptions } : {}),
          mode: payload.mode,
          ...(payload.designModule ? { designModule: payload.designModule } : {}),
        });
        showToast(error instanceof Error ? t(error.message) : t('Could not start Super Agent'));
      } finally {
        endSending();
      }
    })();
  }, [
    active,
    chatId,
    pendingAutoSend,
    sending,
    agentsLoaded,
    agentDir,
    agents,
    runtimesDir,
    runtimesError,
    agentStatus.ready,
    activeChat,
    launchHostAgent,
    availableRuntimes,
    selection.runtimeId,
    selection.engine,
    selection.model,
    selection.reasoning,
    turnModel,
    permissionMode,
    applyChatSnapshot,
    createChat,
    onChatIdChange,
    showToast,
    t,
  ]);

  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackRating, setFeedbackRating] = useState<'positive' | 'negative' | 'note'>('note');
  const [feedbackNote, setFeedbackNote] = useState('');
  const [feedbackIncludeLogs, setFeedbackIncludeLogs] = useState(true);
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);

  const handleExportSessionLogs = useCallback(() => {
    if (!activeChat) {
      showToast(t('Start a conversation first to export its session log.'), 'info', 'feedback');
      return;
    }
    downloadGameFile(superAgentSessionExportUrl(activeChat.id), `openmotion-session-${activeChat.id.slice(0, 12)}.zip`);
    showToast(t('Downloading session log ZIP…'), 'info', 'feedback');
  }, [activeChat, showToast, t]);

  const handleCompactSession = useCallback(async () => {
    if (!activeChat) {
      showToast(t('Start a conversation first to compact history.'), 'info', 'feedback');
      return;
    }
    if (activeChat.state === 'running') {
      showToast(t('Wait for the current run to finish before compacting.'), 'info', 'feedback');
      return;
    }
    try {
      const result = await compactSuperAgentChat(activeChat.id);
      if (result.conversation) {
        applyChatSnapshot(result.conversation);
      }
      showToast(
        t('Compacted {count} messages into a concise summary.', { count: result.compactedCount }),
        'info',
        'feedback',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      const reason = message === 'Cannot compact while the Agent is running'
        ? t('Wait for the current run to finish before compacting.')
        : message === 'No conversation history to compact yet'
          ? t('No conversation history to compact yet')
          : t('Failed to compact conversation');
      showToast(reason, 'error', 'feedback');
    }
  }, [activeChat, applyChatSnapshot, showToast, t]);

  const handleComposerCommand = useCallback(
    (command: ComposerCommandId) => {
      if (command === 'compact') {
        void handleCompactSession();
        return;
      }
      if (command === 'export-logs') {
        handleExportSessionLogs();
        return;
      }
      if (command === 'feedback') {
        setFeedbackRating('note');
        setFeedbackNote('');
        setFeedbackIncludeLogs(Boolean(activeChat));
        setFeedbackOpen(true);
      }
    },
    [activeChat, handleCompactSession, handleExportSessionLogs],
  );

  const turnFeedbackSeqRef = useRef<Record<string, number>>({});

  const handleRateTurn = useCallback(async (input: import('./ExecutionTimeline').SuperAgentTurnFeedbackSubmit) => {
    const chatId = activeChat?.id;
    const seqKey = `${chatId ?? 'draft'}:${input.turnId}`;
    const seq = (turnFeedbackSeqRef.current[seqKey] ?? 0) + 1;
    turnFeedbackSeqRef.current[seqKey] = seq;
    const prevEntry = activeChat?.turnFeedback?.[input.turnId];
    if (chatId) {
      setActiveChat(prev => {
        if (!prev || prev.id !== chatId) return prev;
        const nextMap = { ...(prev.turnFeedback ?? {}) };
        if (input.rating === 'clear') {
          delete nextMap[input.turnId];
        } else {
          nextMap[input.turnId] = {
            rating: input.rating,
            ...(input.reasons?.length ? { reasons: input.reasons } : {}),
            ...(input.note ? { note: input.note } : {}),
            scene: input.scene,
            updatedAt: Date.now(),
          };
        }
        return {
          ...prev,
          turnFeedback: Object.keys(nextMap).length > 0 ? nextMap : undefined,
        };
      });
    }
    try {
      const res = await submitSuperAgentFeedback({
        chatId: chatId ?? null,
        turnId: input.turnId,
        rating: input.rating,
        reasons: input.reasons,
        note: input.note,
        scene: input.scene,
        artifactKind: input.artifactKind,
        action: input.action,
        includeLogs: input.action === 'update_reason' && input.rating === 'negative',
      });
      if (chatId && turnFeedbackSeqRef.current[seqKey] === seq && res.turnFeedback !== undefined) {
        const savedFeedback = res.turnFeedback;
        setActiveChat(prev => {
          if (!prev || prev.id !== chatId) return prev;
          const nextMap = { ...(prev.turnFeedback ?? {}) };
          if (savedFeedback === null) delete nextMap[input.turnId];
          else nextMap[input.turnId] = savedFeedback;
          return {
            ...prev,
            turnFeedback: Object.keys(nextMap).length > 0 ? nextMap : undefined,
          };
        });
      }
    } catch (err) {
      if (chatId && turnFeedbackSeqRef.current[seqKey] === seq) {
        setActiveChat(prev => {
          if (!prev || prev.id !== chatId) return prev;
          const nextMap = { ...(prev.turnFeedback ?? {}) };
          if (prevEntry) nextMap[input.turnId] = prevEntry;
          else delete nextMap[input.turnId];
          return {
            ...prev,
            turnFeedback: Object.keys(nextMap).length > 0 ? nextMap : undefined,
          };
        });
      }
      showToast(err instanceof Error ? err.message : t('Failed to submit feedback'), 'error', 'feedback');
      throw err;
    }
  }, [activeChat, showToast, t]);

  const handleSubmitFeedback = useCallback(async () => {
    const trimmed = feedbackNote.trim();
    if (!trimmed || feedbackSubmitting) return;
    setFeedbackSubmitting(true);
    try {
      await submitSuperAgentFeedback({
        chatId: activeChat?.id ?? null,
        rating: feedbackRating,
        note: trimmed,
        includeLogs: Boolean(activeChat) && feedbackIncludeLogs,
      });
      setFeedbackOpen(false);
      setFeedbackNote('');
      showToast(
        activeChat && feedbackIncludeLogs ? t('Feedback saved with session diagnostics.') : t('Feedback saved.'),
        'info',
        'feedback',
      );
    } catch (err) {
      const reason = err instanceof Error && err.message === 'Feedback note is too long'
        ? t('Feedback must be at most 8,000 characters.')
        : t('Failed to submit feedback');
      showToast(reason, 'error', 'feedback');
    } finally {
      setFeedbackSubmitting(false);
    }
  }, [activeChat, feedbackIncludeLogs, feedbackNote, feedbackRating, feedbackSubmitting, showToast, t]);

  const getDockedSidebarWidth = useCallback(() => {
    if (!sidebarDockedRef.current) return 0;
    const sidebarEl = rootRef.current?.querySelector<HTMLElement>('.om-sa-sidebar-slot');
    const measured = sidebarEl ? Math.round(sidebarEl.getBoundingClientRect().width) : 0;
    return measured > 0 ? measured : 240;
  }, []);

  const effectiveViewerWidth =
    viewerExpanded || narrow || viewerWidth === null
      ? null
      : clampSuperAgentViewerWidth(viewerWidth, containerWidth, getDockedSidebarWidth());

  const maxViewerWidth = clampSuperAgentViewerWidth(10_000, containerWidth, getDockedSidebarWidth());
  const activeViewerArtifact = viewerArtifacts.find(item => item.id === activeTabId);
  const motionEditor = activeViewerArtifact?.kind === 'motion-project' && Boolean(activeViewerArtifact.projectId);
  const stackedViewer = stackedArtifactViewerHeight(containerHeight, viewerHeight, motionEditor);
  const viewerSizeStyle = narrow && !viewerExpanded && containerHeight > 0
    ? { flexBasis: stackedViewer.value }
    : effectiveViewerWidth === null
      ? undefined
      : { width: effectiveViewerWidth, flexBasis: effectiveViewerWidth, flexGrow: 0, flexShrink: 1, maxWidth: '100%' };

  const startResize = (clientX: number) => {
    const currentWidth = effectiveViewerWidth
      ?? Math.round(rootRef.current?.querySelector<HTMLElement>('.om-sa-viewer-slot')?.getBoundingClientRect().width || clampSuperAgentViewerWidth(560, containerWidth, getDockedSidebarWidth()));
    dragStartRef.current = { startX: clientX, startWidth: currentWidth };
  };

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragStartRef.current;
      if (!drag) return;
      const totalWidth = rootRef.current?.clientWidth ?? 0;
      const dockedSidebar = getDockedSidebarWidth();
      const delta = drag.startX - event.clientX;
      setViewerWidth(clampSuperAgentViewerWidth(drag.startWidth + delta, totalWidth, dockedSidebar));
    };
    const onUp = () => {
      dragStartRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [getDockedSidebarWidth]);

  const handlePrefetchChat = useCallback((id: string) => {
    prefetchSuperAgentChat(id);
    const summary = conversations.find(item => item.id === id);
    if ((summary?.artifactCount ?? 0) > 0) {
      void ArtifactBrowserPane.preload().catch(() => {});
    }
  }, [conversations]);

  const viewedChatForRead = active && !loadingChat && !loadFailed && activeChat?.id === chatId
    ? activeChat
    : null;
  const localTaskResultRead = useReadTaskResults(usesGlobalSidebar ? null : viewedChatForRead);
  const taskResultRead = agentTasks ? agentTasks.taskResultRead : localTaskResultRead;

  useEffect(() => {
    if (!setGlobalViewedChat) return;
    setGlobalViewedChat(viewedChatForRead);
    return () => setGlobalViewedChat(null);
  }, [setGlobalViewedChat, viewedChatForRead]);

  const sidebarNode = usesGlobalSidebar ? null : (
    <ConversationSidebar
      conversations={conversations}
      externalTasks={externalTasks}
      taskResultRead={taskResultRead}
      activeId={chatId}
      activeExternalGameId={externalMirrorGame?.id ?? null}
      loading={loadingList}
      agentStatus={agentStatus}
      onSelect={id => {
        setRequestedMineGame(null);
        onChatIdChange(id);
        if (sidebarAsDrawer) setSidebarOpen(false);
      }}
      onSelectExternalGame={projectId => {
        if (onOpenGameStudio) {
          onOpenGameStudio(projectId);
        } else {
          void gameApi.catalog().then(res => {
            const found = res.games?.find(item => item.id === projectId);
            if (found) void handlePlayGame(found);
          }).catch(() => {});
        }
        if (sidebarAsDrawer) setSidebarOpen(false);
      }}
      onDismissExternalTask={handleDismissExternalTaskLocal}
      onPrefetch={handlePrefetchChat}
      onCreate={handleCreateConversation}
      onTogglePin={(id, pinned) => void handleTogglePin(id, pinned)}
      onRename={(id, title) => handleRename(id, title)}
      onDelete={id => void handleDelete(id)}
      onCollapse={() => setSidebarOpen(false)}
      onOpenAgentSettings={() => {
        if (!agentStatus.ready && runtimesDir && !runtimesDir.localDirectAvailable) {
          openRuntimes();
        } else {
          onOpenAgentSettings();
        }
      }}
    />
  );

  return (
    <div
      ref={rootRef}
      className="om-super-agent"
      data-viewer-open={viewerOpen || undefined}
      data-viewer-expanded={viewerExpanded || undefined}
      data-stage-viewer={isStageViewerActive || undefined}
    >
      <StudioToastViewport toasts={toasts} dismissToast={dismissToast} />

      {!usesGlobalSidebar && !sidebarAsDrawer && sidebarOpen && (
        <div className="om-sa-sidebar-slot">
          {sidebarNode}
        </div>
      )}

      {/* Release the modal focus and pointer handling as soon as the drawer closes. */}
      {!usesGlobalSidebar && sidebarAsDrawer && sidebarOpen && (
        <Dialog.Root open onOpenChange={setSidebarOpen}>
          <Dialog.Portal container={portalContainer}>
            <Dialog.Backdrop className="om-sa-dialog-backdrop" />
            <Dialog.Popup className="om-sa-sidebar-drawer" aria-label={t('Conversations')} onKeyDown={e => e.stopPropagation()}>
              {sidebarNode}
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      )}

        <div className="om-sa-center-slot" style={viewerOpen && viewerExpanded ? { display: 'none' } : undefined}>
          <ConversationStream
            catalogComposerRef={catalogComposerRef}
            active={active}
            chat={presentedChat}
            routedChatId={chatId}
            composerScopeKey={composerScopeKey}
            draftStudio={studio}
            draftOwner={draftOwner}
            homeVisit={homeVisit}
            conversations={conversations}
            activeArtifacts={viewerArtifacts}
            requestedMode={requestedMode}
            requestedModeExplicit={requestedModeExplicit}
            requestedDesignModule={requestedDesignModule}
            browseGameTemplates={browseGameTemplates}
            browseGameNews={browseGameNews}
            isGameStudioRoute={isGameStudioRoute}
            playingGameId={playingGameId}
            externalMirrorGame={externalMirrorGame}
            takingOverExternalGame={takingOverExternalGame}
            onTakeOverExternalGame={game => void handleTakeOverExternalGame(game)}
            onOpenExternalMirrorPreview={() => {
              if (externalMirrorGame) void handlePlayGame(externalMirrorGame);
            }}
            loading={loadingChat}
            loadFailed={loadFailed}
            sending={sending}
            stopping={Boolean(activeChat && stoppingChatIds.has(activeChat.id))}
            modelSwitching={Boolean(activeChat && switchingModelChatId === activeChat.id)}
            sidebarOpen={usesGlobalSidebar ? true : (!sidebarAsDrawer && sidebarOpen)}
            viewerOpen={viewerOpen}
            activeViewerArtifactId={viewerOpen ? (activeViewerArtifact?.id ?? null) : null}
            counts={resourcesCatalog?.counts ?? null}
            attachments={attachments}
            draftSeed={draftSeed}
            gameTemplateSeed={gameTemplateSeed}
            agents={agents}
            agentsLoaded={agentsLoaded}
            runtimes={availableRuntimes}
            runtimesLoading={runtimesLoading}
            onRefreshRuntimes={refreshRuntimes}
            localDirectAvailable={isCloudOnly ? false : (runtimesDir?.localDirectAvailable ?? true)}
            launchHostAgent={launchHostAgent ?? null}
            onHostPromptCopied={copied => showToast(
              t(copied ? 'Prompt copied. Paste it into {host} to continue.' : 'Could not copy the prompt', { host: hostAppLabel(launchHostAgent) ?? '' }),
              copied ? 'info' : 'error',
              'feedback',
            )}
            selection={selection}
            permissionMode={permissionMode}
            followUpBehavior={followUpBehavior}
            onBack={onBack}
            onChangeRequestedMode={onChangeRequestedMode && ((mode, designModule) => {
              setDraftSeed(null);
              if (designModule !== undefined) onChangeRequestedMode(mode, designModule);
              else onChangeRequestedMode(mode);
            })}
            onPlayGame={(game, leaderboardOrigin) => void handlePlayGame(game, leaderboardOrigin ? { leaderboardOrigin } : undefined)}
            onDeployGame={cloud ? undefined : game => void handleDeployGame(game)}
            onRemixGame={handleRemixGame}
            onSendGamePrompt={handleSendGamePrompt}
            latestRemixedGame={latestRemixedGame}
            onSurpriseMe={handleSurpriseMe}
            onGameLibraryCount={setGameLibraryCount}
            onPreloadGameFeed={() => { ArtifactBrowserPane.preload?.(); void gameFeed.preparePool(); }}
            onRetryLoad={() => setChatRetry(value => value + 1)}
            onOpenSidebar={() => setSidebarOpen(true)}
            onToggleViewer={() => {
              setAutomaticallyOpenedMotionId(null);
              rememberViewerChoice(!viewerOpen);
              if (viewerOpen) {
                closeViewer();
              } else {
                setViewerOpen(true);
              }
            }}
            onRenameChat={title => (activeChat ? handleRename(activeChat.id, title) : undefined)}
            onChangeSelection={handleChangeSelection}
            onChangePermissionMode={mode => void handleChangePermissionMode(mode)}
            onSend={handleSend}
            onUpdateQueued={handleUpdateQueued}
            onDeleteQueued={queueId => void handleDeleteQueued(queueId)}
            onSendQueuedNow={queueId => void handleSendQueuedNow(queueId)}
            onStop={() => void handleStop()}
            onApprove={(approvalId, accepted, alwaysAllow) => void handleApprove(approvalId, accepted, alwaysAllow)}
            onResourcesUploaded={refreshResources}
            onAttachmentsChange={setAttachments}
            onOpenArtifactId={artifactId => void handleOpenArtifactId(artifactId)}
            onOpenChangedFile={handleOpenChangedFile}
            onPreviewAttachment={att => void handleOpenResource(att)}
            onOpenFilePath={handleOpenFilePath}
            onOpenWebUrl={url => void handleOpenWebUrl(url)}
            onCopyText={code => void handleCopyText(code)}
            onNotify={(msg, tone) => showToast(msg, tone === 'error' ? 'error' : 'info', 'feedback')}
            onRateTurn={handleRateTurn}
            onRunCommand={handleComposerCommand}
            onOpenAccountSettings={onOpenAccountSettings}
            onTriggerActionCard={card => void handleTriggerActionCard(card)}
            onResumeAfterAccount={handleResumeAfterAccount}
            onOpenActionCardSettings={handleOpenActionCardSettings}
            onOpenInDesignStudio={onOpenDesignProject}
            onOpenInMotionStudio={onOpenMotionProject}
            onOpenMotionEditor={onOpenMotionEditor}
            motionEditorDisabled={motionEditorDisabled}
            onOpenInAssets={onOpenAsset}
            onOpenInBrandKit={onOpenBrandKit}
            onOpenAgentSettings={onOpenAgentSettings}
            onOpenRuntimeSettings={openRuntimes}
            onOpenModelSettings={onOpenModelSettings}
            onOpenGameStudio={onOpenGameStudio ? () => onOpenGameStudio() : undefined}
            onOpenModelHub={onOpenModelHub}
            homeTemplates={homeTemplates}
            onOpenMcp={onOpenMcp}
            onError={message => showToast(message)}
          />
        </div>

      {viewerOpen && !viewerExpanded && !narrow && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t('Resize Artifact Viewer')}
          aria-valuemin={MIN_VIEWER_WIDTH}
          aria-valuemax={maxViewerWidth}
          aria-valuenow={effectiveViewerWidth ?? clampSuperAgentViewerWidth(560, containerWidth, getDockedSidebarWidth())}
          className="om-sa-resizer"
          onPointerDown={event => {
            event.preventDefault();
            startResize(event.clientX);
          }}
          onKeyDown={event => {
            const totalWidth = rootRef.current?.clientWidth ?? containerWidth;
            const dockedSidebar = getDockedSidebarWidth();
            const current = effectiveViewerWidth
              ?? Math.round(rootRef.current?.querySelector<HTMLElement>('.om-sa-viewer-slot')?.getBoundingClientRect().width || clampSuperAgentViewerWidth(560, totalWidth, dockedSidebar));
            if (event.key === 'ArrowLeft') {
              event.preventDefault();
              setViewerWidth(clampSuperAgentViewerWidth(current + 24, totalWidth, dockedSidebar));
            } else if (event.key === 'ArrowRight') {
              event.preventDefault();
              setViewerWidth(clampSuperAgentViewerWidth(current - 24, totalWidth, dockedSidebar));
            }
          }}
        />
      )}

      {viewerOpen && !viewerExpanded && narrow && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label={t('Resize Artifact Viewer height')}
          aria-controls={viewerPaneId}
          aria-valuemin={stackedViewer.min}
          aria-valuemax={stackedViewer.max}
          aria-valuenow={stackedViewer.value}
          className="om-sa-resizer om-sa-resizer--horizontal"
          onPointerDown={event => {
            if (event.button !== 0 || !event.isPrimary) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            heightDragRef.current = {
              pointerId: event.pointerId,
              startY: event.clientY,
              startHeight: stackedViewer.value,
            };
          }}
          onPointerMove={event => {
            const drag = heightDragRef.current;
            if (drag?.pointerId !== event.pointerId) return;
            const height = drag.startHeight + drag.startY - event.clientY;
            setViewerHeight(stackedArtifactViewerHeight(containerHeight, height).value);
          }}
          onLostPointerCapture={event => {
            if (heightDragRef.current?.pointerId === event.pointerId) heightDragRef.current = null;
          }}
          onKeyDown={event => {
            const { key } = event;
            const { min, max, value } = stackedViewer;
            if (key === 'ArrowUp' || key === 'ArrowDown') {
              event.preventDefault();
              setViewerHeight(stackedArtifactViewerHeight(containerHeight, value + (key === 'ArrowUp' ? 24 : -24)).value);
            } else if (key === 'Home' || key === 'End') {
              event.preventDefault();
              setViewerHeight(key === 'Home' ? min : max);
            }
          }}
        />
      )}

      {viewerOpen && (
        <div
          id={viewerPaneId}
          className="om-sa-viewer-slot"
          style={viewerSizeStyle}
        >
          <Suspense fallback={<RouteSurfaceFallback compact />}>
            <ArtifactBrowserPane
              active={active}
              openedGame={openedGame}
              studioMode={viewerStudioMode}
              chatId={activeChat?.id ?? null}
              previewBrowserSessionId={previewBrowserSessionIdRef.current}
              localPreviewArtifactIds={localPreviewArtifactIds}
              chatRunning={activeChatRunning}
              workingDir={activeChat?.workingDir}
              artifacts={viewerArtifacts}
              openTabIds={openTabIds}
              activeTabId={activeTabId}
              collapseMotionProjectListOnOpen={activeTabId === automaticallyOpenedMotionId}
              expanded={viewerExpanded}
              workspaceItems={resourcesCatalog?.items ?? []}
              onSelectTab={id => void handleOpenArtifactId(id)}
              onCloseTab={handleCloseTab}
              onNewTab={() => setActiveTabId(NEW_VIEWER_TAB_ID)}
              onOpenWebUrl={url => void handleOpenWebUrl(url)}
              onOpenFilePath={handleOpenFilePath}
              onOpenArtifact={id => void handleOpenArtifactId(id)}
              onModelCatalogAction={openModelCatalogItem}
              onAskAgent={loadingChat || activeChat?.approvals?.length || activeChat?.id !== chatId ? undefined : (id, prompt) => {
                if (id !== routedChatIdRef.current) return;
                flushSync(() => setViewerExpanded(false));
                catalogComposerRef.current?.(id, prompt);
              }}
              onOpenResource={item => void handleOpenResource(item)}
              onToggleExpand={() => {
                const expanded = !viewerExpanded;
                if (pendingViewerRestore.current) pendingViewerRestore.current.expanded = expanded;
                setViewerExpanded(expanded);
              }}
              onClosePane={() => {
                rememberViewerChoice(false);
                closeViewer();
              }}
              onAttachArtifact={handleAttachArtifact}
              onUseGameInAgent={handleUseGameInAgent}
              pendingDeployArtifactId={pendingDeployArtifactId}
              onConsumeDeployRequest={() => setPendingDeployArtifactId(null)}
              pendingCodeFile={pendingCodeFile}
              onConsumePendingCodeFile={() => setPendingCodeFile(null)}
              onOpenAccountSettings={onOpenAccountSettings}
              onOpenActionCardSettings={handleOpenActionCardSettings}
              onAttachBrowserAnnotation={handleAttachBrowserAnnotation}
              onNotify={(msg, tone) => showToast(msg, tone === 'error' ? 'error' : 'info', 'feedback')}
              onOpenInDesignStudio={onOpenDesignProject}
              onOpenInMotionStudio={onOpenMotionProject}
              onOpenInGameStudio={onOpenGameStudio}
              onOpenInAssets={onOpenAsset}
              onOpenInBrandKit={onOpenBrandKit}
              gameFeed={viewerStudioMode === 'game' ? {
                currentGame: (playingGameId && playedGamesRef.current.get(playingGameId)?.templatePublicationId
                  ? playedGamesRef.current.get(playingGameId) : null) ?? gameFeed.currentGame,
                nextGame: gameFeed.nextGame,
                nextGames: gameFeed.nextGames,
                previousGame: gameFeed.previousGame,
                canGoPrevious: gameFeed.canGoPrevious,
                libraryCount: gameLibraryCount,
                totalPoolCount: gameFeed.totalPoolCount,
                transitionDirection: gameFeed.transitionDirection,
                cycledNotice: gameFeed.cycledNotice,
                onNextGame: async () => {
                  await gameFeed.preparePool();
                  const next = goNextFeedGame();
                  if (next) void handleSwitchFeedGame(next);
                },
                onPreviousGame: () => {
                  const prev = goPreviousFeedGame();
                  if (prev) void handleSwitchFeedGame(prev);
                },
                onSurpriseMe: handleSurpriseMe,
                onGameUpdated: updateGameRecord,
                leaderboardOrigin: activeLeaderboardOrigin && activeLeaderboardOrigin.gameId === gameFeed.currentGame?.id
                  ? { id: activeLeaderboardOrigin.id, data: activeLeaderboardOrigin.data }
                  : null,
              } : undefined}
              buildStartedAt={buildStartedAt}
              // Only a build running in this chat can be followed; a standalone preview has no chat to come back to.
              onPlayWhileBuilding={viewerStudioMode === 'game' && activeChat ? handlePlayWhileBuilding : undefined}
            />
          </Suspense>
        </div>
      )}
      {showBuildWaitBanner && buildWait && (
        <GameBuildWaitBanner
          phase={buildWait.phase}
          title={buildWait.title}
          startedAt={buildWait.startedAt}
          onBack={() => returnToBuiltGame(buildWait.phase === 'building' ? 'back_to_build' : 'play_built_game')}
          onDismiss={() => {
            reportGameClick('game_build_wait', 'dismiss_build_notice');
            writeBuildWait(null);
          }}
        />
      )}

      {inlineLightbox && (
        <Suspense fallback={null}>
          <LazySupportingAssetLightbox
            artifact={
              inlineLightbox.siblings.find(item => item.id === inlineLightbox.artifactId)
              ?? viewerArtifacts.find(item => item.id === inlineLightbox.artifactId)
              ?? null
            }
            siblings={inlineLightbox.siblings}
            onSelectSibling={id => setInlineLightbox(prev => (prev ? { ...prev, artifactId: id } : null))}
            onClose={() => setInlineLightbox(null)}
            onOpenArtifactId={id => void handleOpenArtifactId(id)}
            onNotify={(msg, tone) => showToast(msg, tone === 'error' ? 'error' : 'info', 'feedback')}
            onOpenInAssets={onOpenAsset}
          />
        </Suspense>
      )}

      <Dialog.Root open={feedbackOpen} onOpenChange={setFeedbackOpen}>
        <Dialog.Portal container={portalContainer}>
          <Dialog.Backdrop className="om-sa-feedback-backdrop" />
          <Dialog.Popup className="om-sa-feedback-dialog" aria-label={t('Session feedback')}>
            <div className="om-sa-feedback-head">
              <Dialog.Title className="om-sa-feedback-title">{t('Session feedback')}</Dialog.Title>
              <IconButton
                variant="plain"
                aria-label={t('Close')}
                onClick={() => setFeedbackOpen(false)}
                icon={<RemixIcon name="close-line" size={16} />}
              />
            </div>

            <div className="om-sa-feedback-ratings" role="radiogroup" aria-label={t('Feedback type')}>
              {(
                [
                  { id: 'positive', label: t('Helpful'), icon: 'thumb-up-line' },
                  { id: 'negative', label: t('Issue'), icon: 'thumb-down-line' },
                  { id: 'note', label: t('Note'), icon: 'chat-1-line' },
                ] as const
              ).map(opt => (
                <Button
                  key={opt.id}
                  variant="plain"
                  type="button"
                  role="radio"
                  aria-checked={feedbackRating === opt.id}
                  data-selected={feedbackRating === opt.id || undefined}
                  className="om-sa-feedback-pill"
                  onClick={() => setFeedbackRating(opt.id)}
                >
                  <RemixIcon name={opt.icon} size={14} />
                  <span>{opt.label}</span>
                </Button>
              ))}
            </div>

            <textarea
              className="om-sa-feedback-input"
              rows={4}
              value={feedbackNote}
              placeholder={t('Share what worked well or what went wrong in this session…')}
              onChange={event => setFeedbackNote(event.target.value)}
              onKeyDown={event => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void handleSubmitFeedback();
                }
              }}
            />

            {activeChat && (
              <label className="om-sa-feedback-check">
                <input
                  type="checkbox"
                  checked={feedbackIncludeLogs}
                  onChange={event => setFeedbackIncludeLogs(event.target.checked)}
                />
                <span>{t('Include current session log for debugging')}</span>
              </label>
            )}

            <div className="om-sa-feedback-actions">
              {activeChat && (
                <Button
                  variant="plain"
                  type="button"
                  className="om-sa-feedback-export-btn"
                  onClick={handleExportSessionLogs}
                >
                  <RemixIcon name="download-2-line" size={14} />
                  <span>{t('Download log ZIP')}</span>
                </Button>
              )}
              <div className="om-sa-feedback-actions-right">
                <Button
                  variant="plain"
                  type="button"
                  className="om-sa-feedback-cancel-btn"
                  onClick={() => setFeedbackOpen(false)}
                >
                  {t('Cancel')}
                </Button>
                <Button
                  variant="primary"
                  type="button"
                  disabled={!feedbackNote.trim() || feedbackSubmitting}
                  onClick={() => void handleSubmitFeedback()}
                >
                  {feedbackSubmitting ? t('Saving…') : t('Submit feedback')}
                </Button>
              </div>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

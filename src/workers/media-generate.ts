import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { and, eq, isNotNull } from 'drizzle-orm';
import { MAX_MEDIA_BYTES, ProviderError, mediaType } from '../../gateway/network.ts';
import type { AssetReference } from '../../shared/asset-library.ts';
import type { Model } from '../../shared/gateway.ts';
import {
  BALANCE_GATE_ERROR_CODES,
  CONCURRENCY_GATE_ERROR_CODES,
  PLAN_GATE_ERROR_CODES,
} from '../../shared/monetization-gate.ts';
import type { CloudTrackingHandle } from '../cloud-tracking.ts';
import { workspaces } from '../db/schema/auth.ts';
import {
  normalizeClientApp,
  normalizeStudio,
  normalizeWorkType,
  normalizeWorkspaceType,
  sanitizeV2EntityId,
  sanitizeV2UpstreamErrorCode,
} from '../../tracking/v2/contract.ts';
import { GatewayError, normalizeGatewayErrorCode } from '../services/model-gateway.ts';
import type {
  V2BillingRoute,
  V2Caller,
  V2FailureCategory,
  V2GenerationFailureCode,
  V2GenerationFailureStage,
  V2Modality,
} from '../../tracking/v2/enums.ts';
import { classifyMediaGenerationFailure } from './media-generate-failure.ts';
export { classifyMediaGenerationFailure } from './media-generate-failure.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { JobProgressEvent } from '../contracts/events.ts';
import { readRetrySaveRequestId, type MediaGenerateJobName, type MediaGeneratePayloadMap } from '../contracts/jobs.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import { assets, assetVersions, type AssetModality } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import type { Logger } from '../infra/logger.ts';
import { cancelChannel, jobChannel, type RedisEventBus } from '../infra/redis.ts';
import { thumbnailKey, workspaceBlobKey } from '../infra/storage.ts';
import {
  deterministicUuid,
  locationColumns,
  readLibraryBuffer,
  type LibraryFileLocation,
  type LibraryFileStore,
} from '../services/shelf-asset-store.ts';
import { DEFAULT_GALLERY_THUMBNAIL_SPEC } from '../../shared/asset-library.ts';
import type { ThumbnailFormat } from '../services/image-thumbnail.ts';
import {
  defaultGenerateThumbnailBuffer,
  normalizeSdrPngFileIfApplicable,
  probeMediaFile,
  type ProbedMediaInfo,
} from './media-ingest.ts';

// ---------------------------------------------------------------------------
// PlatformModelGateway Port (structurally aligned with Spike 2 §3.3.1)
// ---------------------------------------------------------------------------

export interface GatewayCallContext {
  readonly workspaceId: string;
  readonly externalWorkspaceId?: string;
  readonly externalUserId?: string;
  readonly appUserId?: string;
  readonly amrWorkspaceMemberId?: string;
  readonly amrWorkspaceRole?: 'owner' | 'admin' | 'member';
  readonly amrWorkspaceLifecycleState?: string;
  readonly signal: AbortSignal;
  readonly idempotencyKey?: string;
}

export interface GatewayUploadedInput {
  readonly remoteAssetId: string;
  readonly role?: 'first_frame' | 'last_frame' | 'reference';
}

export interface GatewaySubmitInput {
  readonly jobId: string;
  readonly modality: AssetModality;
  readonly mode: 'text-to-image' | 'text-to-video' | 'text-to-audio' | 'text-to-speech';
  readonly modelId: string;
  readonly prompt: string;
  readonly parameters: Record<string, unknown>;
  readonly inputs: readonly GatewayUploadedInput[];
}

export interface GatewayTaskOutput {
  readonly remoteAssetId?: string;
  readonly downloadUrl?: string;
  readonly contentPath?: string;
  readonly inlineBytes?: Buffer;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
}

export interface GatewayTaskPollResult {
  readonly remoteTaskId: string;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly outputs?: readonly GatewayTaskOutput[];
  readonly metadata?: Record<string, unknown>;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly retryable?: boolean;
    readonly outcomeUnknown?: boolean;
    readonly upstreamCode?: string;
    readonly retryAfterMs?: number;
  };
}

export interface PlatformModelGateway {
  readonly providerId: 'opendesign';
  listMediaModels(ctx: GatewayCallContext): Promise<Model[]>;
  uploadReference(
    ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ): Promise<{ remoteAssetId: string }>;
  submitTask(ctx: GatewayCallContext, input: GatewaySubmitInput): Promise<{ remoteTaskId: string }>;
  pollTask(
    ctx: GatewayCallContext,
    input: { modality: AssetModality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult>;
  downloadOutput(
    ctx: GatewayCallContext,
    output: GatewayTaskOutput,
  ): Promise<ReadableStream<Uint8Array>>;
}

export interface MediaGenerateDeps {
  readonly db: Database;
  readonly storage: StoragePort;
  readonly eventBus: Pick<RedisEventBus, 'publish' | 'subscribe'>;
  readonly logger: Logger;
  readonly workerId: string;
  readonly gateway: PlatformModelGateway;
  readonly cloudTracking?: CloudTrackingHandle;
  readonly pollIntervalMs?: number;
  readonly maxPollMs?: number;
  readonly tmpBaseDir?: string;
  readonly probeMedia?: (filePath: string, modality: AssetModality) => Promise<ProbedMediaInfo>;
  readonly generateThumbnailBuffer?: (
    filePath: string,
    media: ProbedMediaInfo,
    options: { width: number; format?: ThumbnailFormat },
  ) => Promise<Buffer | null>;
  /** Library files in Shelf (OPEND-6234): generated results are committed here and references read from here. */
  readonly library?: LibraryFileStore | null;
  /**
   * Cooperative BullMQ delayed reschedule hook (`job.moveToDelayed`). When omitted, busy errors fail
   * immediately instead of returning the PG row to `queued` without a scheduled wakeup.
   */
  readonly delayJob?: (delayMs: number) => Promise<void>;
  readonly maxBusyRequeues?: number;
  readonly maxBusyQueueWindowMs?: number;
  readonly busyBaseDelayMs?: number;
  readonly jitterUnit?: () => number;
}

async function writeGeneratedThumbnail(storage: StoragePort, key: string, bytes: Buffer, contentType: string): Promise<void> {
  try {
    await storage.putObject(key, bytes, contentType, bytes.byteLength);
  } catch (error) {
    if (isCloudError(error)) throw error;
    throw new CloudError('STORAGE_ERROR', 'Could not store the generated media thumbnail', { status: 503, cause: error });
  }
}

function requireLibrary(deps: Pick<MediaGenerateDeps, 'library'>): LibraryFileStore {
  if (!deps.library) {
    throw new CloudError('SERVICE_UNAVAILABLE', 'Library files need Shelf, which is not configured for this worker', {
      status: 503,
    });
  }
  return deps.library;
}

interface ParsedGenerationInput {
  modality: AssetModality;
  mode: 'text-to-image' | 'text-to-video' | 'text-to-audio' | 'text-to-speech';
  modelId: string;
  prompt: string;
  parameters: Record<string, unknown>;
  assetId?: string;
  assetName: string;
  parentVersionId?: string;
  references: Array<{
    assetId: string;
    versionId: string;
    sha256: string;
    mimeType: string;
    role?: 'first_frame' | 'last_frame' | 'reference';
    /** Where the referenced file is in Shelf; absent for versions still in the S3 blob store. */
    location?: LibraryFileLocation;
  }>;
  externalWorkspaceId?: string;
  externalUserId?: string;
  appUserId?: string;
  accountId?: string;
  amrWorkspaceMemberId?: string;
  amrWorkspaceRole?: 'owner' | 'admin' | 'member';
  amrWorkspaceLifecycleState?: string;
  workspaceType?: 'personal' | 'team' | 'none';
  attemptNo: number;
  modelProvider: string;
  capabilityId?: string;
  billingRoute: V2BillingRoute;
  caller: V2Caller;
  clientApp?: string;
  studio?: string;
  workType?: string;
  workId?: string;
  chatId?: string;
  turnId?: string;
  traceId?: string;
  submitIdempotencyKey?: string;
  busyRequeueCount: number;
  cachedUploadedInputs: GatewayUploadedInput[];
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MAX_SINGLE_STEP_RETRY_AFTER_MS = 60_000;
const BUSY_JITTER_RATIO = 0.2;
const TRANSIENT_SERVER_BUSY_CODES = new Set<string>([
  'rate_limited',
  'rate_limit_exceeded',
  'upstream_rate_limited',
  'server_busy',
  'upstream_capacity_unavailable',
  'too_many_requests',
]);

function defaultMaxBusyRequeues(modality: AssetModality): number {
  return modality === 'video' ? 10 : 5;
}

function defaultMaxBusyQueueWindowMs(modality: AssetModality): number {
  return modality === 'video' ? 10 * 60_000 : 90_000;
}

function defaultBusyBaseDelayMs(modality: AssetModality): number {
  return modality === 'video' ? 8_000 : 4_000;
}

function defaultMaxSingleStepDelayMs(modality: AssetModality): number {
  return modality === 'video' ? 60_000 : 30_000;
}

type CloudBusyClassification = {
  canRequeue: boolean;
  kind?: 'pre_submit_busy' | 'remote_terminal_busy';
  queueReason?: 'concurrency_limit' | 'server_busy';
  retryAfterMs?: number;
};

function isHardNonQueueableErrorCode(code: string): boolean {
  if (!code) return false;
  return (
    PLAN_GATE_ERROR_CODES.has(code)
    || BALANCE_GATE_ERROR_CODES.has(code)
    || code === 'model_limit_exceeded'
    || code === 'unauthorized'
    || code === 'unauthenticated'
    || code === 'forbidden_api_key'
    || code === 'invalid_request'
    || code === 'asset_too_large'
    || code === 'unsupported_media_type'
    || code === 'upstream_timeout'
    || code === 'timeout'
  );
}

const isCommandCancelledError = (error: unknown): boolean => error instanceof Error && error.message === 'COMMAND_CANCELLED';

function classifyPreSubmitBusyError(error: unknown): CloudBusyClassification {
  if (!error || typeof error !== 'object') return { canRequeue: false };
  if ((error instanceof Error && error.name === 'TimeoutError') || isCommandCancelledError(error)) return { canRequeue: false };
  const outcomeUnknown =
    error instanceof GatewayError
      ? error.outcomeUnknown
      : (error as { outcomeUnknown?: unknown }).outcomeUnknown === true;
  if (outcomeUnknown) return { canRequeue: false };

  const status =
    error instanceof GatewayError
      ? error.status
      : error instanceof ProviderError
        ? error.status
        : typeof (error as { status?: unknown }).status === 'number'
          ? ((error as { status: number }).status)
          : undefined;
  if (status === 408 || status === 504) return { canRequeue: false };

  const rawCode =
    error instanceof GatewayError
      ? error.code
      : typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : '';
  const rawUpstream =
    error instanceof GatewayError
      ? (error.upstreamCode ?? '')
      : error instanceof ProviderError
        ? (error.upstreamCode ?? '')
        : '';
  const code = rawCode ? normalizeGatewayErrorCode(rawCode) : '';
  const upstream = rawUpstream ? normalizeGatewayErrorCode(rawUpstream) : '';

  if (isHardNonQueueableErrorCode(code) || isHardNonQueueableErrorCode(upstream)) {
    return { canRequeue: false };
  }

  const retryAfterMs =
    error instanceof GatewayError && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0
      ? error.retryAfterMs
      : undefined;
  if (retryAfterMs !== undefined && retryAfterMs > MAX_SINGLE_STEP_RETRY_AFTER_MS) {
    return { canRequeue: false };
  }

  const isConcurrency =
    (code !== '' && CONCURRENCY_GATE_ERROR_CODES.has(code))
    || (upstream !== '' && CONCURRENCY_GATE_ERROR_CODES.has(upstream));
  const isBusy =
    isConcurrency
    || TRANSIENT_SERVER_BUSY_CODES.has(code)
    || TRANSIENT_SERVER_BUSY_CODES.has(upstream)
    || status === 429;
  if (!isBusy) return { canRequeue: false };

  return {
    canRequeue: true,
    kind: 'pre_submit_busy',
    queueReason: isConcurrency ? 'concurrency_limit' : 'server_busy',
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function classifyRemoteTerminalBusyError(
  pollError: NonNullable<GatewayTaskPollResult['error']>,
): CloudBusyClassification {
  if (pollError.outcomeUnknown) return { canRequeue: false };
  const code = pollError.code ? normalizeGatewayErrorCode(pollError.code) : '';
  const upstream = pollError.upstreamCode ? normalizeGatewayErrorCode(pollError.upstreamCode) : '';
  if (isHardNonQueueableErrorCode(code) || isHardNonQueueableErrorCode(upstream)) {
    return { canRequeue: false };
  }
  const retryAfterMs =
    typeof pollError.retryAfterMs === 'number' && pollError.retryAfterMs > 0
      ? pollError.retryAfterMs
      : undefined;
  if (retryAfterMs !== undefined && retryAfterMs > MAX_SINGLE_STEP_RETRY_AFTER_MS) {
    return { canRequeue: false };
  }
  const isConcurrency =
    (code !== '' && CONCURRENCY_GATE_ERROR_CODES.has(code))
    || (upstream !== '' && CONCURRENCY_GATE_ERROR_CODES.has(upstream));
  const isRetryableServerBusy =
    pollError.retryable === true
    && (TRANSIENT_SERVER_BUSY_CODES.has(code) || TRANSIENT_SERVER_BUSY_CODES.has(upstream));
  if (!isConcurrency && !isRetryableServerBusy) {
    return { canRequeue: false };
  }
  return {
    canRequeue: true,
    kind: 'remote_terminal_busy',
    queueReason: isConcurrency ? 'concurrency_limit' : 'server_busy',
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function computeBusyRequeueDelayMs(params: {
  modality: AssetModality;
  requeueIndex: number;
  retryAfterMs?: number;
  baseDelayMs?: number;
  jitterUnit?: () => number;
}): number {
  const base = params.baseDelayMs ?? defaultBusyBaseDelayMs(params.modality);
  const maxStep = defaultMaxSingleStepDelayMs(params.modality);
  const exp = Math.min(maxStep, base * (2 ** Math.max(0, params.requeueIndex - 1)));
  const unitRaw = params.jitterUnit ? params.jitterUnit() : Math.random();
  const unit = Number.isFinite(unitRaw) ? Math.min(1, Math.max(0, unitRaw)) : 0.5;
  const jitteredExp = Math.max(10, Math.round(exp * (1 + (unit * 2 - 1) * BUSY_JITTER_RATIO)));
  if (params.retryAfterMs !== undefined && params.retryAfterMs > 0) {
    const cappedRetryAfter = Math.min(params.retryAfterMs, MAX_SINGLE_STEP_RETRY_AFTER_MS);
    const jitteredRetryAfter = Math.round(cappedRetryAfter * (1 + unit * BUSY_JITTER_RATIO));
    return Math.max(jitteredExp, jitteredRetryAfter);
  }
  return jitteredExp;
}
export const CLOUD_MEDIA_MODALITY_POLL_TIMEOUT_MS: Readonly<Record<AssetModality, number>> = {
  image: 15 * 60_000,
  audio: 15 * 60_000,
  video: 30 * 60_000,
};
export function resolveCloudMediaPollTimeoutMs(modality: AssetModality): number {
  return CLOUD_MEDIA_MODALITY_POLL_TIMEOUT_MS[modality];
}
const MAX_TRANSIENT_POLL_ERRORS = 5;

function parseLocation(raw: unknown): LibraryFileLocation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.projectId !== 'string' || typeof value.path !== 'string' || typeof value.revision !== 'string') return undefined;
  if (typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0) return undefined;
  return {
    projectId: value.projectId,
    path: value.path,
    revision: value.revision,
    ...(typeof value.etag === 'string' ? { etag: value.etag } : {}),
    size: value.size,
  };
}

function parseGenerationInput(raw: Record<string, unknown>): ParsedGenerationInput {
  const modalityRaw = raw.modality;
  if (modalityRaw !== 'image' && modalityRaw !== 'video' && modalityRaw !== 'audio') {
    throw new CloudError('INVALID_ARGUMENT', `Invalid generation modality: ${String(modalityRaw)}`, { status: 400 });
  }
  const modeRaw = raw.mode;
  const mode: ParsedGenerationInput['mode'] =
    modeRaw === 'text-to-image' ||
    modeRaw === 'text-to-video' ||
    modeRaw === 'text-to-audio' ||
    modeRaw === 'text-to-speech'
      ? modeRaw
      : modalityRaw === 'image'
        ? 'text-to-image'
        : modalityRaw === 'video'
          ? 'text-to-video'
          : 'text-to-audio';
  const modelId = typeof raw.modelId === 'string' && raw.modelId.trim() ? raw.modelId.trim() : '';
  if (!modelId) {
    throw new CloudError('INVALID_ARGUMENT', 'Generation job is missing modelId', { status: 400 });
  }
  const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
  const parameters =
    raw.parameters && typeof raw.parameters === 'object' && !Array.isArray(raw.parameters)
      ? (raw.parameters as Record<string, unknown>)
      : {};
  const assetName =
    typeof raw.assetName === 'string' && raw.assetName.trim()
      ? raw.assetName.trim().slice(0, 200)
      : typeof raw.title === 'string' && raw.title.trim()
        ? raw.title.trim().slice(0, 200)
        : `Generated ${modalityRaw}`;
  const rawRefs = Array.isArray(raw.references) ? raw.references : [];
  const references = rawRefs
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .filter(
      (entry) =>
        typeof entry.assetId === 'string' &&
        typeof entry.versionId === 'string' &&
        typeof entry.sha256 === 'string' &&
        typeof entry.mimeType === 'string',
    )
    .map((entry) => ({
      assetId: entry.assetId as string,
      versionId: entry.versionId as string,
      sha256: entry.sha256 as string,
      mimeType: entry.mimeType as string,
      role:
        entry.role === 'first_frame' || entry.role === 'last_frame' || entry.role === 'reference'
          ? (entry.role as 'first_frame' | 'last_frame' | 'reference')
          : undefined,
      location: parseLocation(entry.location),
    }));

  return {
    modality: modalityRaw,
    mode,
    modelId,
    prompt,
    parameters,
    assetId: typeof raw.assetId === 'string' ? raw.assetId : undefined,
    assetName,
    parentVersionId: typeof raw.parentVersionId === 'string' ? raw.parentVersionId : undefined,
    references,
    externalWorkspaceId: typeof raw.externalWorkspaceId === 'string' ? raw.externalWorkspaceId : undefined,
    externalUserId: typeof raw.externalUserId === 'string' ? raw.externalUserId : undefined,
    appUserId: typeof raw.appUserId === 'string' ? raw.appUserId : undefined,
    accountId: typeof raw.accountId === 'string' ? raw.accountId : undefined,
    amrWorkspaceMemberId: typeof raw.amrWorkspaceMemberId === 'string' ? raw.amrWorkspaceMemberId : undefined,
    amrWorkspaceRole:
      raw.amrWorkspaceRole === 'owner' || raw.amrWorkspaceRole === 'admin' || raw.amrWorkspaceRole === 'member'
        ? raw.amrWorkspaceRole
        : undefined,
    amrWorkspaceLifecycleState:
      typeof raw.amrWorkspaceLifecycleState === 'string' ? raw.amrWorkspaceLifecycleState : undefined,
    workspaceType:
      raw.workspaceType === 'team' || raw.workspaceType === 'personal' || raw.workspaceType === 'none'
        ? raw.workspaceType
        : undefined,
    attemptNo:
      typeof raw.attemptNo === 'number' && Number.isInteger(raw.attemptNo) && raw.attemptNo >= 1
        ? raw.attemptNo
        : 1,
    modelProvider:
      typeof raw.modelProvider === 'string' && raw.modelProvider.trim()
        ? raw.modelProvider.trim()
        : 'opendesign_gateway',
    capabilityId:
      typeof raw.capabilityId === 'string' && raw.capabilityId.trim() ? raw.capabilityId.trim() : undefined,
    billingRoute: raw.billingRoute === 'byok' ? 'byok' : 'platform',
    caller:
      raw.caller === 'user' || raw.caller === 'own_agent' || raw.caller === 'external_client'
        ? raw.caller
        : 'user',
    clientApp: typeof raw.clientApp === 'string' ? raw.clientApp : undefined,
    studio: typeof raw.studio === 'string' ? raw.studio : undefined,
    workType: typeof raw.workType === 'string' ? raw.workType : undefined,
    workId: typeof raw.workId === 'string' ? raw.workId : undefined,
    chatId: typeof raw.chatId === 'string' ? raw.chatId : undefined,
    turnId: typeof raw.turnId === 'string' ? raw.turnId : undefined,
    traceId: typeof raw.traceId === 'string' ? raw.traceId : undefined,
    submitIdempotencyKey:
      typeof raw.__submitIdempotencyKey === 'string' && raw.__submitIdempotencyKey.trim()
        ? raw.__submitIdempotencyKey.trim()
        : undefined,
    busyRequeueCount:
      typeof raw.__busyRequeueCount === 'number' && Number.isInteger(raw.__busyRequeueCount) && raw.__busyRequeueCount >= 0
        ? raw.__busyRequeueCount
        : 0,
    cachedUploadedInputs: Array.isArray(raw.__cachedUploadedInputs)
      ? raw.__cachedUploadedInputs
          .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
          .filter((entry) => typeof entry.remoteAssetId === 'string' && entry.remoteAssetId.trim().length > 0)
          .map((entry) => ({
            remoteAssetId: (entry.remoteAssetId as string).trim(),
            ...(entry.role === 'first_frame' || entry.role === 'last_frame' || entry.role === 'reference'
              ? { role: entry.role }
              : {}),
          }))
      : [],
  };
}

async function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('COMMAND_CANCELLED');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('COMMAND_CANCELLED'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function writeGatewayOutputToFile(
  gateway: PlatformModelGateway,
  callCtx: GatewayCallContext,
  output: GatewayTaskOutput,
  destPath: string,
): Promise<{ bytes: number; sha256: string }> {
  if (output.inlineBytes && output.inlineBytes.byteLength > 0) {
    if (output.inlineBytes.byteLength > MAX_MEDIA_BYTES) {
      throw new CloudError('INVALID_ARGUMENT', 'Generated media output exceeds byte limit', { status: 413 });
    }
    await writeFile(destPath, output.inlineBytes);
    return {
      bytes: output.inlineBytes.byteLength,
      sha256: createHash('sha256').update(output.inlineBytes).digest('hex'),
    };
  }

  const webStream = await gateway.downloadOutput(callCtx, output);
  const nodeStream = Readable.fromWeb(webStream as Parameters<typeof Readable.fromWeb>[0]);
  const digest = createHash('sha256');
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      if (bytes > MAX_MEDIA_BYTES) {
        callback(new CloudError('INVALID_ARGUMENT', 'Generated media output exceeds byte limit', { status: 413 }));
        return;
      }
      digest.update(buf);
      callback(null, buf);
    },
  });
  await pipeline(nodeStream, limiter, createWriteStream(destPath, { mode: 0o600 }));
  return { bytes, sha256: digest.digest('hex') };
}

async function defaultProbeGeneratedMedia(filePath: string, modality: AssetModality): Promise<ProbedMediaInfo> {
  try {
    return await probeMediaFile(filePath);
  } catch {
    // Fallback to deterministic magic-byte inspection when ffprobe is unavailable in minimal test environments.
    const bytes = await readFile(filePath);
    const detected = mediaType(bytes, modality);
    return {
      modality,
      mimeType: detected.mimeType,
      extension: detected.extension,
      sizeBytes: bytes.byteLength,
    };
  }
}

/**
 * Execute a `media-generate` job (`attempts: 1`, NO silent paid auto-replay):
 * 1. Claim job atomically with fencing `claim_token`.
 * 2. If `remote_id` is absent, upload pinned references + submit task with `Idempotency-Key: jobId`
 *    and IMMEDIATELY persist `remote_id` in PG `jobs` BEFORE entering the poll loop.
 * 3. Poll injected `PlatformModelGateway` port until terminal status or cancellation.
 * 4. Download output(s) to ephemeral `/tmp`, commit them to the workspace's Shelf library project BEFORE the PG tx,
 *    then commit `assets` + `asset_versions` + `jobs`, publish progress on `om:job:{jobId}`,
 *    and ALWAYS clean up `/tmp` in `finally`.
 */
export async function processMediaGenerateJob<K extends MediaGenerateJobName>(
  deps: MediaGenerateDeps,
  name: K,
  payload: MediaGeneratePayloadMap[K],
): Promise<Record<string, unknown>> {
  const { jobId, workspaceId } = payload;
  const claimToken = randomUUID();
  const retrySave = name === 'retry_save_generation';
  const workDir = path.join(deps.tmpBaseDir ?? os.tmpdir(), `om-gen-${jobId}-${claimToken}`);
  const abortController = new AbortController();
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  let unsubscribeCancel: (() => Promise<void>) | null = null;
  let claimedJob: typeof jobs.$inferSelect | null = null;
  let terminalHandled = false;
  let savePending = retrySave;
  let currentStage: V2GenerationFailureStage = 'upstream';
  let pollTimedOut = false;
  let parsedModality: AssetModality | null = null;
  let parsedSpec: ParsedGenerationInput | null = null;
  let actorUserId: string | undefined;
  let resolvedExternalWorkspaceId: string | null = null;
  let resolvedWorkspaceType: 'personal' | 'team' | 'none' = 'personal';
  let terminalResultTracked = false;
  const startedRunMs = Date.now();

  // Set when AMR refused the synchronous submit call, so a policy refusal there is an input rejection.
  let submitRefused = false;
  const classifyGenerationFailure = (
    rawCode?: string,
    stage?: string,
    upstreamCode?: string,
  ): {
    failureStage: V2GenerationFailureStage;
    failureCode: V2GenerationFailureCode;
    failureCategory: V2FailureCategory;
  } => classifyMediaGenerationFailure(rawCode, stage, savePending, { upstreamCode, policyPhase: submitRefused ? 'submit' : 'result' });

  const emitMediaResult = (
    jobState: 'completed' | 'failed' | 'cancelled',
    _assetCount: number,
    failure?: { errorCode?: string; stage?: string; upstreamErrorCode?: string },
  ) => {
    if (terminalResultTracked || !parsedModality || !deps.cloudTracking) return;
    terminalResultTracked = true;
    const spec = parsedSpec;
    const outcome =
      jobState === 'completed' ? 'success' : jobState === 'cancelled' ? 'cancelled' : 'failure';
    const safeUpstreamCode =
      outcome !== 'success' ? sanitizeV2UpstreamErrorCode(failure?.upstreamErrorCode) : undefined;
    const failInfo =
      outcome === 'failure'
        ? classifyGenerationFailure(failure?.errorCode, failure?.stage, safeUpstreamCode)
        : undefined;
    const createdAtMs = claimedJob?.createdAt ? claimedJob.createdAt.getTime() : startedRunMs;
    const queueMs = Math.max(0, Math.round(startedRunMs - createdAtMs));
    const durationMs = Math.max(0, Math.round(Date.now() - createdAtMs));
    const caller = spec?.caller ?? 'user';
    const clientApp =
      caller === 'external_client' ? normalizeClientApp(spec?.clientApp).clientApp : undefined;
    const attemptNo = Math.max(1, spec?.attemptNo ?? 1);
    const workId = sanitizeV2EntityId(claimedJob?.projectId ?? spec?.workId ?? undefined);
    const chatId = sanitizeV2EntityId(spec?.chatId);
    const turnId = sanitizeV2EntityId(spec?.turnId);
    const v2Modality: V2Modality = parsedModality;

    deps.cloudTracking.trackGenerationFinished(
      {
        accountId: actorUserId,
        workspaceId: resolvedExternalWorkspaceId,
        workspaceType: resolvedWorkspaceType,
        studio: normalizeStudio(
          spec?.studio ?? (workId ? 'motion' : caller === 'own_agent' ? 'super_agent' : 'none'),
        ),
        workType: normalizeWorkType(spec?.workType ?? (workId ? 'motion' : 'none')),
        surface: caller === 'external_client' ? 'external_mcp' : 'cloud_web',
        traceId: spec?.traceId ?? claimedJob?.requestId ?? jobId,
      },
      {
        generation_id: jobId,
        attempt_no: attemptNo,
        modality: v2Modality,
        model_id: spec?.modelId ?? 'unknown',
        model_provider: spec?.modelProvider ?? 'opendesign_gateway',
        ...(spec?.capabilityId ? { capability_id: spec.capabilityId } : {}),
        billing_route: spec?.billingRoute ?? 'platform',
        caller,
        ...(clientApp ? { client_app: clientApp } : {}),
        outcome,
        ...(failInfo
          ? {
              failure_stage: failInfo.failureStage,
              failure_code: failInfo.failureCode,
              failure_category: failInfo.failureCategory,
            }
          : {}),
        ...(safeUpstreamCode ? { upstream_error_code: safeUpstreamCode } : {}),
        duration_ms: durationMs,
        queue_ms: queueMs,
        ...(workId ? { work_id: workId } : {}),
        ...(chatId ? { chat_id: chatId } : {}),
        ...(turnId ? { turn_id: turnId } : {}),
      },
    );
  };

  const publishProgress = async (
    state: JobProgressEvent['state'],
    stage: string,
    progress: number,
    extra: Partial<JobProgressEvent> = {},
  ) => {
    const event: JobProgressEvent = {
      jobId,
      workspaceId,
      projectId: claimedJob?.projectId ?? null,
      kind: 'media_generate',
      state,
      stage,
      progress,
      ts: Date.now(),
      ...extra,
    };
    await deps.eventBus.publish(jobChannel(jobId), event).catch(() => {});
  };

  try {
    // 1. Atomic claim with fencing token (ensures single worker ownership).
    const now = new Date();
    const claimedRows = await deps.db
      .update(jobs)
      .set(
        asUpdate(jobs, {
          state: 'running',
          stage: 'claiming',
          progress: 5,
          workerId: deps.workerId,
          claimToken,
          ...(retrySave ? { failureStage: null, errorCode: null, errorMessage: null, terminalAt: null } : {}),
          startedAt: now,
          updatedAt: now,
        }),
      )
      .where(and(
        eq(jobs.id, jobId),
        eq(jobs.workspaceId, workspaceId),
        eq(jobs.state, 'queued'),
        retrySave ? and(eq(jobs.savePending, true), isNotNull(jobs.remoteId)) : undefined,
      ))
      .returning();

    if (claimedRows.length === 0) {
      deps.logger.info('Skipping ineligible media-generate job', { jobId, workspaceId, name });
      return { skipped: true, jobId };
    }
    claimedJob = claimedRows[0];
    const retrySaveRequestId = retrySave ? readRetrySaveRequestId(claimedJob.resultJson) : null;

    // Subscribe to Redis cancellation notifications (`om:cancel:{jobId}`).
    unsubscribeCancel = await deps.eventBus.subscribe(cancelChannel(jobId), () => {
      abortController.abort(new Error('COMMAND_CANCELLED'));
    });

    const spec = parseGenerationInput(claimedJob.inputPayload ?? {});
    parsedSpec = spec;
    parsedModality = spec.modality;
    actorUserId = spec.appUserId ?? spec.accountId ?? spec.externalUserId;
    resolvedExternalWorkspaceId = spec.externalWorkspaceId ?? null;
    resolvedWorkspaceType = normalizeWorkspaceType(spec.workspaceType ?? 'personal');
    if (!resolvedExternalWorkspaceId && deps.cloudTracking?.isEnabled()) {
      try {
        const query = deps.db
          .select({
            externalWorkspaceId: workspaces.externalWorkspaceId,
            workspaceType: workspaces.workspaceType,
          })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId));
        const rows = typeof query?.limit === 'function' ? await query.limit(1) : await query;
        const ws = Array.isArray(rows) ? rows[0] : undefined;
        if (ws) {
          resolvedExternalWorkspaceId = ws.externalWorkspaceId ?? null;
          resolvedWorkspaceType = normalizeWorkspaceType(ws.workspaceType);
        }
      } catch {
        // Best-effort workspace lookup for telemetry enrichment
      }
    }
    const callCtx: GatewayCallContext = {
      workspaceId,
      externalWorkspaceId: spec.externalWorkspaceId,
      externalUserId: spec.externalUserId,
      appUserId: spec.appUserId,
      amrWorkspaceMemberId: spec.amrWorkspaceMemberId,
      amrWorkspaceRole: spec.amrWorkspaceRole,
      amrWorkspaceLifecycleState: spec.amrWorkspaceLifecycleState,
      signal: abortController.signal,
      idempotencyKey: spec.submitIdempotencyKey ?? jobId,
    };

    const rawInputRecord: Record<string, unknown> =
      claimedJob.inputPayload && typeof claimedJob.inputPayload === 'object' && !Array.isArray(claimedJob.inputPayload)
        ? { ...(claimedJob.inputPayload as Record<string, unknown>) }
        : {};
    let uploadedInputsSnapshot: GatewayUploadedInput[] = [...spec.cachedUploadedInputs];

    const tryCooperativeBusyRequeue = async (
      busy: CloudBusyClassification,
    ): Promise<Record<string, unknown> | null> => {
      if (
        !busy.canRequeue
        || !deps.delayJob
        || name !== 'generate_media'
        || savePending
        || abortController.signal.aborted
      ) {
        return null;
      }
      const maxRequeues = deps.maxBusyRequeues ?? defaultMaxBusyRequeues(spec.modality);
      if (spec.busyRequeueCount >= maxRequeues) {
        return null;
      }
      const nextRequeueCount = spec.busyRequeueCount + 1;
      const delayMs = computeBusyRequeueDelayMs({
        modality: spec.modality,
        requeueIndex: nextRequeueCount,
        retryAfterMs: busy.retryAfterMs,
        baseDelayMs: deps.busyBaseDelayMs,
        jitterUnit: deps.jitterUnit,
      });
      const maxWindowMs = deps.maxBusyQueueWindowMs ?? defaultMaxBusyQueueWindowMs(spec.modality);
      const createdAtMs = claimedJob?.createdAt ? claimedJob.createdAt.getTime() : startedRunMs;
      const elapsedSinceCreatedMs = Math.max(0, Date.now() - createdAtMs);
      if (maxWindowMs <= 0 || elapsedSinceCreatedMs + delayMs > maxWindowMs) {
        return null;
      }

      const nextSubmitKey =
        busy.kind === 'remote_terminal_busy'
          ? randomUUID()
          : (spec.submitIdempotencyKey ?? jobId);
      const requeueNow = new Date();
      const nextAttemptAt = requeueNow.getTime() + delayMs;
      const resolvedQueueReason = busy.queueReason ?? 'server_busy';
      const nextInputPayload: Record<string, unknown> = {
        ...rawInputRecord,
        __busyRequeueCount: nextRequeueCount,
        __busyQueueReason: resolvedQueueReason,
        __busyNextAttemptAt: nextAttemptAt,
        __submitIdempotencyKey: nextSubmitKey,
        ...(uploadedInputsSnapshot.length > 0 ? { __cachedUploadedInputs: uploadedInputsSnapshot } : {}),
      };
      const updatedQueued = await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            state: 'queued',
            stage: 'queued_busy',
            progress: 0,
            remoteId: null,
            remoteTerminal: false,
            savePending: false,
            failureStage: null,
            errorCode: null,
            errorMessage: null,
            workerId: null,
            claimToken: null,
            inputPayload: nextInputPayload,
            updatedAt: requeueNow,
          }),
        )
        .where(
          and(
            eq(jobs.id, jobId),
            eq(jobs.workspaceId, workspaceId),
            eq(jobs.claimToken, claimToken),
            eq(jobs.state, 'running'),
          ),
        )
        .returning({ id: jobs.id });

      if (updatedQueued.length === 0) {
        const updatedCancelled = await deps.db
          .update(jobs)
          .set(
            asUpdate(jobs, {
              state: 'cancelled',
              stage: 'cancelled',
              savePending: false,
              terminalAt: requeueNow,
              updatedAt: requeueNow,
            }),
          )
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.workspaceId, workspaceId),
              eq(jobs.claimToken, claimToken),
              eq(jobs.state, 'cancelling'),
            ),
          )
          .returning({ id: jobs.id });
        if (updatedCancelled.length > 0) {
          await publishProgress('cancelled', 'cancelled', 0);
          emitMediaResult('cancelled', 0);
          terminalHandled = true;
          return { jobId, state: 'cancelled' };
        }
        return null;
      }

      try {
        await deps.delayJob(delayMs);
      } catch (delayErr) {
        // Reclaim ownership back to running so the outer catch marks the job failed instead of leaving an orphaned queued row.
        try {
          await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'running',
                stage: 'submitting',
                workerId: deps.workerId,
                claimToken,
                updatedAt: new Date(),
              }),
            )
            .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.state, 'queued')));
        } catch (rollbackErr) {
          deps.logger.warn('Failed to reclaim running state after delayed requeue failure', { jobId, error: rollbackErr });
        }
        deps.logger.warn('Failed to schedule delayed media requeue; falling back to terminal failure', {
          jobId,
          delayMs,
          error: delayErr,
        });
        return null;
      }

      await publishProgress('queued', 'queued_busy', 0, {
        queueReason: resolvedQueueReason,
        nextAttemptAt,
      });
      terminalHandled = true;
      return {
        jobId,
        state: 'requeued',
        stage: 'queued_busy',
        queueReason: resolvedQueueReason,
        delayMs,
        requeueCount: nextRequeueCount,
      };
    };

    // 2. Submit once. Save retries read the original result through the persisted remote ID.
    let remoteId: string | null =
      claimedJob.remoteId ??
      (name === 'resume_generation'
        ? (payload as MediaGeneratePayloadMap['resume_generation']).remoteId
        : null);

    if (!remoteId) {
      try {
        const uploadedInputs: GatewayUploadedInput[] = [];
        if (
          spec.references.length > 0
          && uploadedInputsSnapshot.length === spec.references.length
        ) {
          uploadedInputs.push(...uploadedInputsSnapshot);
        } else {
          await publishProgress('running', 'uploading', 10);
          for (const [index, ref] of spec.references.entries()) {
            abortController.signal.throwIfAborted();
            const cached = uploadedInputsSnapshot[index];
            if (cached && cached.remoteAssetId) {
              uploadedInputs.push(cached);
              continue;
            }
            currentStage = 'download';
            const bytes = ref.location
              ? await readLibraryBuffer(requireLibrary(deps), ref.location, MAX_MEDIA_BYTES)
              : await deps.storage.getObjectBuffer(workspaceBlobKey(workspaceId, ref.sha256), MAX_MEDIA_BYTES);
            currentStage = 'upstream';
            const uploaded = await deps.gateway.uploadReference(callCtx, {
              bytes,
              mimeType: ref.mimeType,
              idempotencyKey: `${jobId}-upload-${index}`,
            });
            const entry: GatewayUploadedInput = {
              remoteAssetId: uploaded.remoteAssetId,
              ...(ref.role ? { role: ref.role } : {}),
            };
            uploadedInputs.push(entry);
            uploadedInputsSnapshot = [...uploadedInputs];
          }
          if (uploadedInputs.length > 0) {
            rawInputRecord.__cachedUploadedInputs = uploadedInputs;
          }
        }

        currentStage = 'upstream';
        await publishProgress('running', 'submitting', 20);
        const submitted = await deps.gateway
          .submitTask(callCtx, {
            jobId,
            modality: spec.modality,
            mode: spec.mode,
            modelId: spec.modelId,
            prompt: spec.prompt,
            parameters: spec.parameters,
            inputs: uploadedInputs,
          })
          .catch((error: unknown) => {
            submitRefused = error instanceof GatewayError && !error.outcomeUnknown;
            throw error;
          });

        remoteId = submitted.remoteTaskId;
      } catch (submitErr) {
        if (currentStage === 'upstream') {
          const requeued = await tryCooperativeBusyRequeue(classifyPreSubmitBusyError(submitErr));
          if (requeued) return requeued;
        }
        throw submitErr;
      }

      // CRITICAL INVARIANT: Persist remote_id to PG BEFORE entering the poll loop!
      const persisted = await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            remoteId,
            stage: 'submitted',
            progress: 25,
            ...(uploadedInputsSnapshot.length > 0
              ? { inputPayload: { ...rawInputRecord, __cachedUploadedInputs: uploadedInputsSnapshot } }
              : {}),
            updatedAt: new Date(),
          }),
        )
        .where(
          and(
            eq(jobs.id, jobId),
            eq(jobs.workspaceId, workspaceId),
            eq(jobs.claimToken, claimToken),
          ),
        )
        .returning({ id: jobs.id });

      if (persisted.length === 0) {
        throw new Error('CLAIM_TOKEN_LOST');
      }
      await publishProgress('running', 'submitted', 25);
    } else if (claimedJob.remoteId !== remoteId) {
      await deps.db
        .update(jobs)
        .set(asUpdate(jobs, { remoteId, stage: 'polling', updatedAt: new Date() }))
        .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
    }

    // 3. Poll injected PlatformModelGateway port until terminal outcome.
    const maxPollMs = deps.maxPollMs ?? resolveCloudMediaPollTimeoutMs(spec.modality);
    const pollDeadline = Date.now() + maxPollMs;
    let pollResult: GatewayTaskPollResult | null = null;
    let transientErrors = 0;
    let pollAttempts = 0;

    while (Date.now() < pollDeadline) {
      if (abortController.signal.aborted) {
        throw new Error('COMMAND_CANCELLED');
      }
      if (pollAttempts > 0) {
        await delayWithSignal(pollIntervalMs, abortController.signal);
      }
      pollAttempts += 1;

      try {
        pollResult = await deps.gateway.pollTask(callCtx, {
          modality: spec.modality,
          remoteTaskId: remoteId,
        });
        transientErrors = 0;
      } catch (pollErr) {
        if (abortController.signal.aborted) throw new Error('COMMAND_CANCELLED');
        transientErrors += 1;
        if (transientErrors >= MAX_TRANSIENT_POLL_ERRORS) {
          throw pollErr;
        }
        await publishProgress('running', 'reconnecting', Math.min(80, 25 + pollAttempts * 3));
        continue;
      }

      if (pollResult.status === 'succeeded') {
        break;
      }
      if (pollResult.status === 'cancelled') {
        const outcomeUnknown = Boolean(pollResult.error?.outcomeUnknown);
        const errorCode = pollResult.error?.code ?? 'REMOTE_TASK_CANCELLED';
        const errorMessage =
          pollResult.error?.message ?? `Upstream generation task cancelled (${errorCode})`;
        let userCancelled: boolean = abortController.signal.aborted;
        if (!userCancelled) {
          try {
            const stateQuery = deps.db
              .select({ state: jobs.state })
              .from(jobs)
              .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
            const stateRows = typeof stateQuery?.limit === 'function' ? await stateQuery.limit(1) : await stateQuery;
            const currentRow = Array.isArray(stateRows) ? (stateRows[0] as { state?: unknown } | undefined) : undefined;
            if (currentRow?.state === 'cancelling' || currentRow?.state === 'cancelled') {
              userCancelled = true;
            }
          } catch {
            // Best-effort job state check; fall back to abort signal alone.
          }
        }
        const terminalNow = new Date();
        await deps.db
          .update(jobs)
          .set(
            asUpdate(jobs, {
              state: 'cancelled',
              stage: 'cancelled',
              remoteTerminal: !outcomeUnknown,
              savePending: false,
              failureStage: 'generating',
              errorCode,
              errorMessage,
              resultJson: pollResult.error ? { error: pollResult.error } : null,
              terminalAt: terminalNow,
              updatedAt: terminalNow,
            }),
          )
          .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));

        await publishProgress('cancelled', 'cancelled', 0, {
          errorCode,
          errorMessage,
          remoteTerminal: !outcomeUnknown,
        });
        if (userCancelled || abortController.signal.aborted) {
          emitMediaResult('cancelled', 0);
        } else {
          // Upstream-initiated cancellation is not a user cancel and must remain in the failure denominator.
          emitMediaResult('failed', 0, {
            errorCode,
            stage: 'upstream',
            upstreamErrorCode: pollResult.error?.upstreamCode,
          });
        }
        terminalHandled = true;
        return { jobId, state: 'cancelled', remoteId };
      }

      if (pollResult.status === 'failed') {
        if (pollResult.error) {
          const requeued = await tryCooperativeBusyRequeue(classifyRemoteTerminalBusyError(pollResult.error));
          if (requeued) return requeued;
        }
        const outcomeUnknown = Boolean(pollResult.error?.outcomeUnknown);
        const errorCode = pollResult.error?.code ?? 'REMOTE_TASK_FAILED';
        const errorMessage =
          pollResult.error?.message ?? `Upstream generation task failed (${errorCode})`;
        const terminalNow = new Date();
        const updatedFailed = await deps.db
          .update(jobs)
          .set(
            asUpdate(jobs, {
              state: 'failed',
              stage: 'failed',
              remoteTerminal: !outcomeUnknown,
              savePending: outcomeUnknown && savePending,
              failureStage: outcomeUnknown && savePending ? 'saving' : 'generating',
              errorCode,
              errorMessage,
              resultJson: pollResult.error ? { error: pollResult.error } : null,
              terminalAt: terminalNow,
              updatedAt: terminalNow,
            }),
          )
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.workspaceId, workspaceId),
              eq(jobs.claimToken, claimToken),
              eq(jobs.state, 'running'),
            ),
          )
          .returning();

        if (updatedFailed.length === 0) {
          const updatedCancelled = await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'cancelled',
                stage: 'cancelled',
                savePending: false,
                terminalAt: terminalNow,
                updatedAt: terminalNow,
              }),
            )
            .where(
              and(
                eq(jobs.id, jobId),
                eq(jobs.workspaceId, workspaceId),
                eq(jobs.claimToken, claimToken),
                eq(jobs.state, 'cancelling'),
              ),
            )
            .returning();
          if (updatedCancelled.length > 0) {
            await publishProgress('cancelled', 'cancelled', 0);
            emitMediaResult('cancelled', 0);
            terminalHandled = true;
            return { jobId, state: 'cancelled', remoteId };
          }
        } else {
          await publishProgress('failed', 'failed', 0, {
            errorCode,
            errorMessage,
            remoteTerminal: !outcomeUnknown,
          });
          emitMediaResult('failed', 0, {
            errorCode,
            stage: 'upstream',
            upstreamErrorCode: pollResult.error?.upstreamCode,
          });
        }
        terminalHandled = true;
        throw new GatewayError(errorCode, errorMessage, {
          retryable: pollResult.error?.retryable,
          outcomeUnknown,
          upstreamCode: pollResult.error?.upstreamCode,
        });
      }

      const estimatedProgress = Math.min(80, 30 + pollAttempts * 5);
      await publishProgress('running', 'generating', estimatedProgress);
    }

    if (!pollResult || pollResult.status !== 'succeeded') {
      pollTimedOut = true;
      throw new CloudError(
        'SERVICE_UNAVAILABLE',
        retrySave
          ? 'Timed out retrieving upstream media result; use retry_save to retry saving'
          : 'Upstream media generation timed out; use resume to continue polling',
        {
          status: 504,
        },
      );
    }

    const outputs = pollResult.outputs ?? [];
    if (outputs.length === 0) {
      throw new GatewayError('provider_error', 'Upstream generation completed without media outputs', {
        status: 502,
      });
    }
    // 4. Download outputs into ephemeral /tmp, probe, normalize SDR PNG, generate thumbnails, upload to CAS BEFORE PG tx.
    currentStage = 'download';
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    await publishProgress('running', 'downloading', 85);

    const preparedOutputs: Array<{
      sha256: string;
      sizeBytes: number;
      bytes: Buffer;
      probed: ProbedMediaInfo;
    }> = [];

    const probeFn = deps.probeMedia ?? defaultProbeGeneratedMedia;
    const thumbFn =
      deps.generateThumbnailBuffer ??
      ((file: string, media: ProbedMediaInfo, opts: { width: number; format?: ThumbnailFormat }) =>
        defaultGenerateThumbnailBuffer(file, media, opts));

    for (const [index, output] of outputs.entries()) {
      abortController.signal.throwIfAborted();
      const localPath = path.join(workDir, `output-${index}.bin`);
      await writeGatewayOutputToFile(deps.gateway, callCtx, output, localPath);
      const probed = await probeFn(localPath, spec.modality);
      const normalized = await normalizeSdrPngFileIfApplicable(localPath, probed.mimeType);
      const bytes = await readFile(localPath);
      const sha256 = normalized.sha256;

      const thumbBuf = await thumbFn(localPath, probed, { width: 320 }).catch(() => null);
      if (thumbBuf && thumbBuf.byteLength > 0) {
        await writeGeneratedThumbnail(deps.storage, thumbnailKey(workspaceId, sha256, 'w320'), thumbBuf, 'image/jpeg');
      }
      if (probed.modality === 'image' && probed.mimeType.toLowerCase() !== 'image/svg+xml') {
        const galleryThumbBuf = await thumbFn(localPath, probed, { width: 640, format: 'webp' }).catch(() => null);
        if (galleryThumbBuf && galleryThumbBuf.byteLength > 0) {
          await writeGeneratedThumbnail(
            deps.storage,
            thumbnailKey(workspaceId, sha256, DEFAULT_GALLERY_THUMBNAIL_SPEC),
            galleryThumbBuf,
            'image/webp',
          );
        }
      }

      preparedOutputs.push({ sha256, sizeBytes: bytes.byteLength, bytes, probed });
    }

    savePending = true;
    currentStage = 'save';
    await publishProgress('running', 'saving', 92);

    // Files go to the workspace's Shelf library project before the PG transaction (OPEND-6234). The asset and
    // version IDs derive from the job, so a save retry writes the same Shelf files once and S3 holds no copy.
    const library = requireLibrary(deps);
    const placements = preparedOutputs.map((_item, index) => ({
      assetId: index === 0 && spec.assetId ? spec.assetId : deterministicUuid(`${jobId}:asset:${index}`),
      versionId: deterministicUuid(`${jobId}:version:${index}`),
    }));
    const locations: LibraryFileLocation[] = [];
    for (const [index, item] of preparedOutputs.entries()) {
      locations.push(await library.put({
        workspaceId,
        assetId: placements[index].assetId,
        versionId: placements[index].versionId,
        filename: `media.${item.probed.extension}`,
        body: item.bytes,
        contentType: item.probed.mimeType,
      }));
    }

    const referencesJson: AssetReference[] = spec.references.map((r) => ({
      assetId: r.assetId,
      versionId: r.versionId,
      ...(r.role ? { role: r.role } : {}),
    }));

    // 5. Commit assets + asset_versions + jobs atomically.
    const committedResult: {
      cancelled: boolean;
      libraryAssets: Array<{ assetId: string; versionId: string; sha256: string }>;
    } = await deps.db.transaction(async (tx) => {
      const currentRows = await tx
        .select({ state: jobs.state, claimToken: jobs.claimToken })
        .from(jobs)
        .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)))
        .for('update')
        .limit(1);

      if (currentRows.length === 0 || currentRows[0].claimToken !== claimToken) {
        throw new Error('CLAIM_TOKEN_LOST');
      }
      if (currentRows[0].state === 'cancelling' || currentRows[0].state === 'cancelled' || abortController.signal.aborted) {
        const cancelNow = new Date();
        await tx
          .update(jobs)
          .set(
            asUpdate(jobs, {
              state: 'cancelled',
              stage: 'cancelled',
              savePending: false,
              terminalAt: cancelNow,
              updatedAt: cancelNow,
            }),
          )
          .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
        return { cancelled: true, libraryAssets: [] };
      }

      const commitNow = new Date();
      const libraryAssets: Array<{ assetId: string; versionId: string; sha256: string }> = [];

      for (const [index, item] of preparedOutputs.entries()) {
        let assetId: string | undefined = placements[index].assetId;
        const found = await tx
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.id, assetId), eq(assets.workspaceId, workspaceId)))
          .for('update')
          .limit(1);
        if (found.length === 0) {
          // A requested asset deleted meanwhile gets a new one; the file keeps the path it was written to.
          if (index === 0 && spec.assetId) assetId = deterministicUuid(`${jobId}:asset:${index}`);
          await tx.insert(assets).values(
            asInsert(assets, {
              id: assetId,
              workspaceId,
              name: preparedOutputs.length > 1 ? `${spec.assetName} (${index + 1})` : spec.assetName,
              modality: item.probed.modality,
              trashed: false,
              trashedAt: null,
              createdAt: commitNow,
              updatedAt: commitNow,
            }),
          );
        }

        const versionId = placements[index].versionId;
        await tx.insert(assetVersions).values(
          asInsert(assetVersions, {
            id: versionId,
            workspaceId,
            assetId,
            source: 'generated',
            filename: `media.${item.probed.extension}`,
            displayName: spec.assetName,
            sha256: item.sha256,
            sizeBytes: item.sizeBytes,
            mimeType: item.probed.mimeType,
            width: item.probed.width ?? null,
            height: item.probed.height ?? null,
            durationSec: item.probed.durationSec ?? null,
            prompt: spec.prompt,
            model: `opendesign:${spec.modelId}`,
            parameters: spec.parameters,
            references: referencesJson,
            parentVersionId: index === 0 ? spec.parentVersionId ?? null : null,
            jobId,
            providerResult: pollResult?.metadata ?? null,
            ...locationColumns(locations[index]),
            createdAt: commitNow,
          }),
        );

        await tx
          .update(assets)
          .set(asUpdate(assets, { currentVersionId: versionId, updatedAt: commitNow }))
          .where(and(eq(assets.id, assetId), eq(assets.workspaceId, workspaceId)));

        libraryAssets.push({ assetId, versionId, sha256: item.sha256 });
      }

      const resultJson = {
        remoteId,
        libraryAssets,
        ...(pollResult?.metadata ? { providerResult: pollResult.metadata } : {}),
        // Keep the retry_save request identity so the API can answer a replay of that request
        // with this saved result instead of a conflict.
        ...(retrySaveRequestId ? { retrySaveRequestId } : {}),
      };

      await tx
        .update(jobs)
        .set(
          asUpdate(jobs, {
            state: 'completed',
            stage: 'completed',
            progress: 100,
            savePending: false,
            failureStage: null,
            errorCode: null,
            errorMessage: null,
            resultJson,
            terminalAt: commitNow,
            updatedAt: commitNow,
          }),
        )
        .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));

      return { cancelled: false, libraryAssets };
    });

    if (committedResult.cancelled) {
      // Nothing references the files written for this job; remove them from the library project.
      for (const [index, location] of locations.entries()) {
        await library.remove(workspaceId, location, placements[index].versionId).catch(() => {});
      }
      await publishProgress('cancelled', 'cancelled', 0);
      emitMediaResult('cancelled', 0);
      return { jobId, state: 'cancelled' };
    }

    const finalPayload = {
      remoteId,
      libraryAssets: committedResult.libraryAssets,
    };
    await publishProgress('completed', 'completed', 100, { resultJson: finalPayload });
    emitMediaResult('completed', committedResult.libraryAssets.length);
    return { jobId, state: 'completed', ...finalPayload };
  } catch (error) {
    if (claimedJob && !terminalHandled) {
      const isCancelled = abortController.signal.aborted || isCommandCancelledError(error);
      const now = new Date();
      if (isCancelled) {
        try {
          await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'cancelled',
                stage: 'cancelled',
                savePending: false,
                failureStage: null,
                terminalAt: now,
                updatedAt: now,
              }),
            )
            .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
        } catch {
          // Best-effort terminal persistence during cancellation.
        }
        await publishProgress('cancelled', 'cancelled', 0);
        emitMediaResult('cancelled', 0);
      } else {
        const rawCode =
          !isCloudError(error) && error instanceof Error
            ? (error as Error & { code?: unknown }).code
            : undefined;
        const gatewayCode =
          typeof rawCode === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(rawCode) ? rawCode : null;
        const errorCode = isCloudError(error) ? error.code : (gatewayCode ?? 'MEDIA_GENERATE_FAILED');
        const errorMessage = error instanceof Error ? error.message : 'Media generation failed';
        let finalizedState: 'failed' | 'cancelled' | null = null;
        try {
          const updatedFailed = await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'failed',
                stage: 'failed',
                failureStage: savePending ? 'saving' : 'generate',
                savePending,
                errorCode,
                errorMessage,
                terminalAt: now,
                updatedAt: now,
              }),
            )
            .where(
              and(
                eq(jobs.id, jobId),
                eq(jobs.workspaceId, workspaceId),
                eq(jobs.claimToken, claimToken),
                eq(jobs.state, 'running'),
              ),
            )
            .returning();
          if (updatedFailed.length > 0) {
            finalizedState = 'failed';
          } else {
            const updatedCancelled = await deps.db
              .update(jobs)
              .set(
                asUpdate(jobs, {
                  state: 'cancelled',
                  stage: 'cancelled',
                  savePending: false,
                  terminalAt: now,
                  updatedAt: now,
                }),
              )
              .where(
                and(
                  eq(jobs.id, jobId),
                  eq(jobs.workspaceId, workspaceId),
                  eq(jobs.claimToken, claimToken),
                  eq(jobs.state, 'cancelling'),
                ),
              )
              .returning();
            if (updatedCancelled.length > 0) {
              finalizedState = 'cancelled';
            }
          }
        } catch {
          // Best-effort terminal persistence during failure handling.
        }
        if (finalizedState === 'cancelled') {
          await publishProgress('cancelled', 'cancelled', 0);
          emitMediaResult('cancelled', 0);
          return { jobId, state: 'cancelled' };
        }
        if (finalizedState === 'failed') {
          await publishProgress('failed', 'failed', 0, {
            errorCode,
            errorMessage,
            remoteTerminal: false,
          });
          const rawUpstreamCode =
            error instanceof GatewayError
              ? error.upstreamCode
              : error instanceof ProviderError
                ? (error.upstreamCode ?? (typeof error.status === 'number' ? `http_${error.status}` : undefined))
                : undefined;
          emitMediaResult('failed', 0, {
            errorCode: pollTimedOut ? 'UPSTREAM_TIMEOUT' : errorCode,
            stage: currentStage,
            upstreamErrorCode: rawUpstreamCode,
          });
        }
      }
    }
    throw error;
  } finally {
    if (unsubscribeCancel) {
      await unsubscribeCancel().catch(() => {});
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

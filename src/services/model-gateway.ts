import { NB3_FLAGSHIP_MODEL, NB3_LITE_MODEL, signupGrantState, type SignupGrant } from '../../shared/signup-grant.ts';
import type { GatewayStatus, Modality, Model } from '../../shared/gateway.ts';
import { BILLING_ATTENTION_ERROR_CODES, CONCURRENCY_GATE_ERROR_CODES } from '../../shared/monetization-gate.ts';
import type { AuthContext } from '../contracts/auth.ts';
import type { WorkspaceDefaultModels } from '../db/schema/auth.ts';
import type { AppConfig } from '../infra/config.ts';
import { MockModelGateway, type MockModelGatewayOptions } from './mock-model-adapter.ts';
import { OpenDesignModelGateway, type OpenDesignGatewayOptions } from './opendesign-adapter.ts';

export interface GatewayCallContext {
  readonly workspaceId: string;
  readonly externalWorkspaceId?: string | null;
  readonly externalUserId?: string | null;
  readonly appUserId?: string | null;
  readonly amrWorkspaceMemberId?: string | null;
  readonly amrWorkspaceRole?: 'owner' | 'admin' | 'member' | null;
  readonly amrWorkspaceLifecycleState?: string | null;
  readonly signal?: AbortSignal;
  readonly idempotencyKey?: string;
}

export function gatewayCallContextFromAuth(
  auth: Pick<
    AuthContext,
    | 'workspaceId'
    | 'externalWorkspaceId'
    | 'authUserId'
    | 'appUserId'
    | 'amrWorkspaceMemberId'
    | 'amrWorkspaceRole'
    | 'amrWorkspaceLifecycleState'
  >,
  extra: Pick<GatewayCallContext, 'signal' | 'idempotencyKey'> = {},
): GatewayCallContext {
  return {
    workspaceId: auth.workspaceId,
    externalWorkspaceId: auth.externalWorkspaceId,
    externalUserId: auth.authUserId ?? null,
    appUserId: auth.appUserId ?? null,
    amrWorkspaceMemberId: auth.amrWorkspaceMemberId ?? null,
    amrWorkspaceRole: auth.amrWorkspaceRole ?? null,
    amrWorkspaceLifecycleState: auth.amrWorkspaceLifecycleState ?? null,
    ...extra,
  };
}

export interface GatewayUploadedInput {
  readonly remoteAssetId: string;
  readonly role?: 'first_frame' | 'last_frame' | 'reference';
}

export interface GatewaySubmitInput {
  readonly jobId: string;
  readonly modality: Modality;
  readonly mode: 'text-to-image' | 'text-to-video' | 'text-to-audio' | 'text-to-speech';
  readonly modelId: string; // Unprefixed OpenDesign model ID, e.g. 'wan-2.7'
  readonly prompt: string;
  readonly parameters: Record<string, unknown>;
  readonly inputs: readonly GatewayUploadedInput[];
  readonly model?: Model;
}

export interface GatewayTaskOutput {
  readonly remoteAssetId?: string;
  readonly downloadUrl?: string;
  readonly contentPath?: string;
  readonly inlineBytes?: Buffer;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
}

export interface GatewayTaskError {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly outcomeUnknown?: boolean;
  /** Raw upstream AMR error code (or `http_<status>` when no response error code was present). */
  readonly upstreamCode?: string;
  /** Explicit upstream cooldown delay in milliseconds parsed from `Retry-After` or reset metadata. */
  readonly retryAfterMs?: number;
}

export interface GatewayTaskPollResult {
  readonly remoteTaskId: string;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly outputs?: readonly GatewayTaskOutput[];
  readonly metadata?: Record<string, unknown>;
  readonly error?: GatewayTaskError;
}

export interface GatewayBillingSummary {
  readonly plan: string;
  readonly mediaEntitlement: 'included' | 'not-included' | 'unknown';
  readonly hasBalance?: boolean;
  readonly balanceUsd?: string | null;
  readonly billingInterval?: 'month' | 'year';
  readonly signupGrant?: SignupGrant | null;
  readonly unavailable?: boolean;
  readonly errorStatus?: number;
}

export interface LinkModelEntry {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
}

export interface TranscriptSegment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface PlatformModelGateway {
  readonly providerId: 'opendesign';
  readonly mode: 'opendesign' | 'mock';
  listMediaModels(ctx: GatewayCallContext, options?: { refresh?: boolean }): Promise<Model[]>;
  listLinkModels?(ctx: GatewayCallContext): Promise<LinkModelEntry[]>;
  uploadReference(
    ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ): Promise<{ remoteAssetId: string }>;
  submitTask(ctx: GatewayCallContext, input: GatewaySubmitInput): Promise<{ remoteTaskId: string }>;
  pollTask(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult>;
  downloadOutput(
    ctx: GatewayCallContext,
    output: GatewayTaskOutput,
  ): Promise<ReadableStream<Uint8Array>>;
  getBillingSummary?(
    ctx: GatewayCallContext,
    options?: { refresh?: boolean },
  ): Promise<GatewayBillingSummary>;
  transcribeAudio?(
    ctx: GatewayCallContext,
    input: {
      audioWav: Buffer;
      modelId?: string;
      language?: string;
      parameters?: Record<string, unknown>;
    },
  ): Promise<TranscriptSegment[]>;
}

// ---------------------------------------------------------------------------
// Normalized Gateway Error Taxonomy (Aligned with OpenDesign Media API)
// ---------------------------------------------------------------------------

export const GATEWAY_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  unauthorized:
    'OpenDesign platform credentials were rejected. Contact your workspace administrator.',
  unauthenticated: 'Your OpenDesign session has expired. Sign in again and retry.',
  forbidden_api_key:
    'The OpenDesign platform API key is suspended or forbidden. Contact support@open-design.ai.',
  tier_model_not_entitled:
    'Your OpenDesign plan does not include this model. Choose another model or upgrade your plan.',
  tier_request_kind_not_entitled:
    'Your OpenDesign plan does not include this model. Choose another model or upgrade your plan.',
  model_access_denied:
    'Your OpenDesign plan does not include this model. Choose another model or upgrade your plan.',
  model_unavailable:
    'This model is no longer available on OpenDesign. Refresh models or choose another model.',
  insufficient_balance:
    'Your OpenDesign balance is too low for this request. Top up in OpenDesign Console, then try again.',
  quota_exceeded:
    'You have used up your OpenDesign plan quota. Check your usage or upgrade your plan.',
  billing_past_due:
    'Your OpenDesign payment is overdue. Open billing to resolve it before generating again.',
  signup_grant_exhausted: 'No active signup gift remains.',
  signup_grant_expired: 'Your signup gift has expired.',
  tier_limit_exceeded:
    'OpenDesign media rate or concurrency limit reached. Wait for running tasks to finish, then try again.',
  rate_limited:
    'Too many requests to OpenDesign. Wait for running tasks to finish, then try again.',
  upstream_timeout:
    'The OpenDesign media request timed out.',
  invalid_request:
    'OpenDesign rejected this request for the selected model. Choose another model or adjust parameters.',
  asset_too_large:
    'The reference image exceeds the OpenDesign upload size limit.',
  unsupported_media_type:
    'OpenDesign does not accept this reference media format.',
  request_state_unknown:
    'OpenDesign could not confirm whether this request ran, so it was not resubmitted. Inspect the original task before retrying.',
  media_execution_unknown:
    'OpenDesign could not confirm whether this request ran, so it was not resubmitted. Inspect the original task before retrying.',
  audio_outcome_unknown:
    'OpenDesign could not confirm the audio task outcome, so it was not resubmitted. Inspect the original task before retrying.',
  provider_error:
    'The model provider could not complete this request. Try again later or choose another model.',
  asr_provider_unconfigured:
    'Cloud ASR transcription is not configured (OPENDESIGN_ASR_URL is unset). Manual captions and SRT/VTT import remain available.',
};

export const OUTCOME_UNKNOWN_CODES: ReadonlySet<string> = new Set([
  'request_state_unknown',
  'media_execution_unknown',
  'audio_outcome_unknown',
]);

export class GatewayError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly outcomeUnknown: boolean;
  /** Raw upstream AMR error code (or `http_<status>` when no response error code was present). */
  readonly upstreamCode?: string;
  /** Explicit upstream cooldown delay in milliseconds parsed from `Retry-After` or reset metadata. */
  readonly retryAfterMs?: number;

  constructor(
    code: string,
    message?: string,
    options: {
      status?: number;
      retryable?: boolean;
      outcomeUnknown?: boolean;
      upstreamCode?: string;
      retryAfterMs?: number;
    } = {},
  ) {
    super(message ?? GATEWAY_ERROR_MESSAGES[code] ?? 'OpenDesign model gateway request failed');
    this.name = 'GatewayError';
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.outcomeUnknown = options.outcomeUnknown ?? OUTCOME_UNKNOWN_CODES.has(code);
    this.upstreamCode = options.upstreamCode;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function normalizeGatewayErrorCode(code: string): string {
  const normalized = code.toLowerCase();
  if (['insufficient_credits', 'credits_exhausted', 'balance_low', 'payment_required'].includes(normalized)) return 'insufficient_balance';
  if (BILLING_ATTENTION_ERROR_CODES.has(normalized)) return 'billing_past_due';
  if (['rate_limit_exceeded', 'upstream_rate_limited', 'too_many_requests'].includes(normalized)) return 'rate_limited';
  if (normalized === 'plan_not_entitled') return 'tier_model_not_entitled';
  if (['timeout', 'request_timeout', 'provider_timeout', 'gateway_timeout'].includes(normalized)) return 'upstream_timeout';
  return normalized;
}

export function classifyGatewayError(
  {
    rawCode,
    status,
    retryable,
    retryAfterMs,
  }: { rawCode?: string; status?: number; retryable?: boolean; retryAfterMs?: number },
  fallbackCode?: string,
): GatewayTaskError {
  const upstreamCode = rawCode ?? (status !== undefined ? `http_${status}` : undefined);
  let code = rawCode ? normalizeGatewayErrorCode(rawCode) : fallbackCode;
  if (status === 408 || status === 504) code = 'upstream_timeout';
  if (status === 429 && !(code && (CONCURRENCY_GATE_ERROR_CODES.has(code) || code === 'model_limit_exceeded'))) {
    code = 'rate_limited';
  }
  code ??= defaultGatewayErrorCode(status);
  const validRetryAfterMs =
    typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.round(retryAfterMs)
      : undefined;
  return {
    code,
    message: normalizeGatewayErrorMessage(code, status),
    retryable: retryable ?? false,
    outcomeUnknown: OUTCOME_UNKNOWN_CODES.has(code),
    ...(upstreamCode ? { upstreamCode } : {}),
    ...(validRetryAfterMs !== undefined ? { retryAfterMs: validRetryAfterMs } : {}),
  };
}

function defaultGatewayErrorCode(status?: number): string {
  if (status === 401) return 'unauthorized';
  if (status === 402) return 'insufficient_balance';
  if (status === 403) return 'forbidden_api_key';
  return status === undefined || status >= 500 ? 'provider_error' : 'invalid_request';
}

export function normalizeGatewayErrorMessage(code?: string, status?: number): string {
  if (code) code = normalizeGatewayErrorCode(code);
  if (code && Object.hasOwn(GATEWAY_ERROR_MESSAGES, code)) {
    return GATEWAY_ERROR_MESSAGES[code];
  }
  if (status === 401) return GATEWAY_ERROR_MESSAGES.unauthorized;
  if (status === 403) return code ? 'This workspace or model is not authorized for the request. Sync models or contact support.' : GATEWAY_ERROR_MESSAGES.forbidden_api_key;
  if (status === 402 && !code) return GATEWAY_ERROR_MESSAGES.insufficient_balance;
  if (status === 408 || status === 504) return GATEWAY_ERROR_MESSAGES.upstream_timeout;
  if (status === 400 || status === 422) return GATEWAY_ERROR_MESSAGES.invalid_request;
  if (status === 429) return GATEWAY_ERROR_MESSAGES.rate_limited;
  return GATEWAY_ERROR_MESSAGES.provider_error;
}

// ---------------------------------------------------------------------------
// Gateway Factory & Unified Single-Provider Status Builder
// ---------------------------------------------------------------------------

export interface CreateGatewayOptions {
  opendesign?: Partial<OpenDesignGatewayOptions>;
  mock?: MockModelGatewayOptions;
}

export function createPlatformModelGateway(
  config: Pick<
    AppConfig,
    | 'MODEL_GATEWAY_MODE'
    | 'OPENDESIGN_API_URL'
    | 'OPENDESIGN_LINK_URL'
    | 'OPENDESIGN_S2S_API_KEY'
    | 'OPENDESIGN_ASR_URL'
    | 'OPENDESIGN_BILLING_SYNC_ENABLED'
  > &
    Partial<Pick<AppConfig, 'OPENDESIGN_INTERNAL_API_TOKEN'>>,
  options: CreateGatewayOptions = {},
): PlatformModelGateway {
  if (config.MODEL_GATEWAY_MODE === 'mock') {
    return new MockModelGateway(options.mock);
  }
  const internalToken = config.OPENDESIGN_INTERNAL_API_TOKEN ?? config.OPENDESIGN_S2S_API_KEY;
  if (!internalToken) {
    throw new GatewayError(
      'unauthorized',
      'MODEL_GATEWAY_MODE=opendesign requires OPENDESIGN_INTERNAL_API_TOKEN (or OPENDESIGN_S2S_API_KEY)',
      { status: 500 },
    );
  }
  return new OpenDesignModelGateway({
    apiUrl: config.OPENDESIGN_API_URL,
    linkUrl: config.OPENDESIGN_LINK_URL,
    internalToken,
    s2sApiKey: internalToken,
    asrUrl: config.OPENDESIGN_ASR_URL,
    billingSyncEnabled: config.OPENDESIGN_BILLING_SYNC_ENABLED,
    ...options.opendesign,
  });
}

export function buildGatewayStatus(
  models: readonly Model[],
  defaultModels: WorkspaceDefaultModels,
  billing?: GatewayBillingSummary | null,
): GatewayStatus {
  const modalities: readonly Modality[] = ['image', 'video', 'audio'];
  const capabilities = modalities.map((modality) => {
    const matching = models.filter((model) => model.modality === modality);
    const preferred = defaultModels[modality];
    const selectedModelId =
      preferred && matching.some((m) => m.id === preferred || m.modelId === preferred)
        ? preferred
        : matching[0]?.id;
    return {
      modality,
      available: matching.length > 0,
      modelIds: matching.map((m) => m.id),
      ...(selectedModelId ? { selectedModelId } : {}),
    };
  });

  const routes: Partial<Record<Modality, string>> = {};
  for (const cap of capabilities) {
    if (cap.selectedModelId) routes[cap.modality] = cap.selectedModelId;
  }

  const grantState = signupGrantState(billing?.signupGrant);
  const signupGrantCoversLite = billing?.signupGrant?.allowedModels.includes(NB3_LITE_MODEL);
  const nonIncluded = billing?.mediaEntitlement === 'not-included';
  const liteEntitled = billing?.plan === 'go'
    || (billing?.plan === 'free' && grantState === 'active' && signupGrantCoversLite);
  // Preserve Go's previously authorized Lite route, without unlocking the flagship.
  // With unavailable billing, only an authenticated live flagship is evidence of paid model access.
  const entitledModelIds = models.filter(model => model.provider === 'opendesign' && model.source === 'live' && model.modality === 'image'
    && ((nonIncluded && liteEntitled && model.modelId === NB3_LITE_MODEL)
      || (billing?.mediaEntitlement === 'unknown' && model.modelId === NB3_FLAGSHIP_MODEL))).map(model => model.id);
  const reason =
    models.length > 0
      ? 'Unified OpenDesign platform gateway'
      : billing?.mediaEntitlement === 'not-included'
        ? 'Your current OpenDesign plan does not include multimodal media models. Upgrade to Plus or higher.'
        : 'No media models are currently available for this OpenDesign workspace. Upgrade your plan or sync models.';

  return {
    providers: [
      {
        id: 'opendesign',
        label: 'OpenDesign',
        enabled: true,
        configured: true,
        available: models.length > 0,
        credentialSource: 'environment',
        verification: 'verified',
        reason,
        ...(billing
          ? {
              mediaEntitlement: billing.mediaEntitlement,
              ...(!billing.unavailable && billing.plan ? { plan: billing.plan } : {}),
              ...(billing.hasBalance !== undefined ? { hasBalance: billing.hasBalance } : {}),
              ...(nonIncluded ? {
                signupGrantState: grantState,
                ...(grantState === 'active' && signupGrantCoversLite !== undefined ? { signupGrantCoversLite } : {}),
                ...(billing.signupGrant ? { signupGrantExpiresAt: billing.signupGrant.expiresAt } : {}),
                entitledModelIds,
              } : billing.mediaEntitlement === 'unknown' ? { signupGrantState: 'unknown' as const, entitledModelIds } : {}),
            }
          : { mediaEntitlement: 'unknown' as const }),
      },
    ],
    agents: [],
    routes,
    capabilities,
  };
}

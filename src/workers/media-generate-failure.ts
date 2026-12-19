import { normalizeGatewayErrorCode } from '../services/model-gateway.ts';
import type { V2FailureCategory, V2GenerationFailureCode, V2GenerationFailureStage } from '../../tracking/v2/enums.ts';
import { policyRejectionFailure, type PolicyRejectionPhase } from '../../tracking/v2/policy-rejection.ts';

/**
 * Maps a media generation failure (gateway code, job stage, upstream code) onto the closed
 * `generation_finished` failure stage, code and category.
 */
export function classifyMediaGenerationFailure(
  rawCode?: string,
  stage?: string,
  savePending = false,
  options?: { upstreamCode?: string; policyPhase?: PolicyRejectionPhase },
): {
  failureStage: V2GenerationFailureStage;
  failureCode: V2GenerationFailureCode;
  failureCategory: V2FailureCategory;
} {
  const code = normalizeGatewayErrorCode(rawCode ?? '').toUpperCase();
  const upstreamUpper = (options?.upstreamCode ?? '').toUpperCase();
  const explicitStage: V2GenerationFailureStage | null =
    stage === 'saving' || stage === 'save'
      ? 'save'
      : stage === 'downloading' || stage === 'download'
        ? 'download'
        : stage === 'validation'
          ? 'validation'
          : stage === 'enqueue' || stage === 'queue'
            ? 'queue'
            : stage === 'upstream' || stage === 'generate' || stage === 'generating'
              ? 'upstream'
              : null;
  const mappedStage: V2GenerationFailureStage = explicitStage ?? (savePending ? 'save' : 'upstream');

  const policyCode = policyRejectionFailure({
    codes: [code, rawCode, options?.upstreamCode],
    phase: options?.policyPhase,
  });
  if (policyCode) return { failureStage: mappedStage, failureCode: policyCode, failureCategory: 'policy' };
  if (code === 'QUOTA_EXCEEDED' || code === 'BILLING_PAST_DUE' || code.includes('BALANCE') || code.includes('CREDIT') || code.includes('INSUFFICIENT_FUNDS') || code.includes('PAYMENT_REQUIRED')) {
    return { failureStage: mappedStage, failureCode: 'insufficient_balance', failureCategory: 'user' };
  }
  if (
    code.includes('ENTITLEMENT') ||
    code.includes('NOT_ENTITLED') ||
    code.includes('TIER_MODEL_NOT_ENTITLED') ||
    code.includes('TIER_REQUEST_KIND_NOT_ENTITLED') ||
    code.includes('MODEL_ACCESS_DENIED') ||
    code.includes('PLAN_REQUIRED') ||
    code.includes('UPGRADE') ||
    code.includes('SIGNUP_GRANT')
  ) {
    return { failureStage: mappedStage, failureCode: 'entitlement_required', failureCategory: 'user' };
  }
  if (
    code.includes('TIER_LIMIT') ||
    code.includes('VIDEO_CONCURRENCY_LIMIT') ||
    code.includes('TENANT_CONCURRENCY') ||
    code.includes('WORKSPACE_CONCURRENCY') ||
    code === 'CONCURRENCY_LIMIT' ||
    code === 'CONCURRENCY_LIMIT_EXCEEDED'
  ) {
    return { failureStage: mappedStage, failureCode: 'rate_limited', failureCategory: 'user' };
  }
  if (
    code.includes('PROVIDER_CONCURRENCY') ||
    code.includes('UPSTREAM_RATE_LIMIT') ||
    code.includes('RATE_LIMIT') ||
    code.includes('TOO_MANY') ||
    upstreamUpper === 'HTTP_429'
  ) {
    return { failureStage: mappedStage, failureCode: 'rate_limited', failureCategory: 'upstream' };
  }
  if (code.includes('API_KEY') || code === 'UNAUTHORIZED' || code === 'UNAUTHENTICATED') {
    return { failureStage: mappedStage, failureCode: 'internal_error', failureCategory: 'infra' };
  }
  if (code.includes('TIMEOUT') || upstreamUpper === 'HTTP_408' || upstreamUpper === 'HTTP_504') {
    return {
      failureStage: mappedStage,
      failureCode: mappedStage === 'upstream' ? 'upstream_timeout' : 'timeout',
      failureCategory: mappedStage === 'upstream' ? 'upstream' : 'infra',
    };
  }
  if (code.includes('STORAGE')) {
    return { failureStage: mappedStage, failureCode: 'storage_failed', failureCategory: 'infra' };
  }
  if (mappedStage === 'download') {
    return { failureStage: 'download', failureCode: 'download_failed', failureCategory: 'infra' };
  }
  if (mappedStage === 'save') {
    return { failureStage: 'save', failureCode: 'storage_failed', failureCategory: 'infra' };
  }
  if (code.includes('INVALID') || code === 'UNSUPPORTED_MEDIA_TYPE' || code === 'ASSET_TOO_LARGE') {
    return { failureStage: 'validation', failureCode: 'invalid_input', failureCategory: 'product' };
  }
  return {
    failureStage: mappedStage,
    failureCode: mappedStage === 'upstream' ? 'upstream_error' : 'internal_error',
    failureCategory: mappedStage === 'upstream' ? 'upstream' : 'infra',
  };
}

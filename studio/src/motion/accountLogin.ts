import type { AccountSummary } from '../../../shared/provider-directory';
import { resolvePendingCloudDisklessMode } from '../utils/cloudRuntime';
import { isDesktopApp, startDesktopBrowserLogin } from '../utils/platformHost';
import { clearGuestStudioAutoSubmit, currentReturnToPath } from './authRecoveryStore';
import type { EntryAttribution } from './entitlementAttribution';
import { gatewayRequest } from './gatewayClient';
import { isOdSilentSignInOptedOut } from './odSilentSignIn';
import { isBrowserTrackingSuppressed } from './tracking';
import { appendV2AuthHandoffParams } from './trackingV2';

export function buildLoginUrl(
  returnTo = currentReturnToPath(),
  attribution?: {
    hookId?: string;
    entryId?: string;
    deviceId?: string;
    studio?: string;
    studioId?: string;
    workType?: string;
    popup?: boolean;
    popupAttemptId?: string;
  },
): string {
  const params = new URLSearchParams({ returnTo: returnTo || '/' });
  // Hosted sign-out deliberately preserves the OpenDesign session. Require fresh
  // authentication on the next explicit sign-in instead of silently adopting it.
  if (isOdSilentSignInOptedOut() && !isDesktopApp()) params.set('prompt', 'login');
  if (attribution?.popup) {
    params.set('popup', '1');
    if (attribution.popupAttemptId) params.set('popup_id', attribution.popupAttemptId);
  }
  const suppressed = isBrowserTrackingSuppressed();
  appendV2AuthHandoffParams(params, {
    hookId: attribution?.hookId,
    entryId: attribution?.entryId,
    deviceId: attribution?.deviceId,
    suppressDeviceId: suppressed,
    studio: attribution?.studio ?? attribution?.studioId,
    workType: attribution?.workType,
  });
  return `/auth/login?${params.toString()}`;
}

export async function startAccountLogin(attribution: EntryAttribution & { workType?: string }): Promise<AccountSummary | undefined> {
  if (attribution.hookId !== 'studio_generate') clearGuestStudioAutoSubmit();
  const returnTo = currentReturnToPath();
  if (!await resolvePendingCloudDisklessMode()) {
    return gatewayRequest<AccountSummary>('settings/account/login', 'POST', attribution);
  }
  const loginUrl = buildLoginUrl(returnTo, attribution);
  if (isDesktopApp()) {
    const result = await startDesktopBrowserLogin({ loginUrl, returnTo });
    if (!result.ok) throw new Error(result.error || 'Could not start sign-in');
    return;
  }
  window.location.assign(loginUrl);
}

import { imageResolutionCapForPlan, type ResolutionTier } from '../../../shared/image-resolution-cap';
import { takeBillingAccountRefresh } from './billingReturn';
import { motionLaneEnabled, redirectAfterLogout } from '../utils/motionLane';
import type { CloudAccountSummary, CloudSummaryApiResponse } from './cloudAccountTypes';
import { parseSignupGrant } from '../../../shared/signup-grant';
import {
  dispatchCloudSignOutAccountChanged,
  hasDocumentCloudAuthMeta,
  isCloudSignOutDispatch,
  isKnownCloudGuest,
  markInitialAccountHydrationEvent,
  resolvePendingCloudDisklessMode,
  setCloudAuthHint,
  useCloudDisklessMode,
  useIsKnownCloudGuest,
} from '../utils/cloudRuntime';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import {
  beginLaneLogout, finishLaneLogout, markOdSilentSignInResolved, pendingGameLogout,
  resetOdSilentSignInAfterSignIn, startOdSilentSignInIfEligible,
} from './odSilentSignIn';
import { suppressOneTapAfterConfirmedLogout } from './googleOneTap';
import { markAuthenticatedSession } from './authRecoveryStore';
import { clearPrivateSwrCache, getPrivateSwrIdentity, setPrivateSwrIdentity, subscribeRemoteAccountChange } from './swrCache';
import { resetMotionTrackingIdentity } from './trackingIdentity';
import type { V2Area, V2Page } from '../../../tracking/v2/enums.ts';
import { trackV2ElementViewedWithEntryId } from './trackingV2';
import { startAccountLogin } from './accountLogin';
import { isDesktopApp } from '../utils/platformHost';
export { buildLoginUrl } from './accountLogin';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import * as tracking from './pageTracking';
import type { StudioDestination } from './creativeStudios';
import { destinationTarget, reportCreativeClick } from './exploreTracking';
import { Tooltip } from "../components/ui/Tooltip";
import { Select } from '../components/ui/Select';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import type { AccountSummary } from '../../../shared/provider-directory';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { useMountEffect } from '../hooks/useMountEffect';
import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useSubscriptionOpener } from './useSubscriptionOpener';
import { gatewayRequest } from './gatewayClient';
import { GITHUB_REPOSITORY } from './githubRepository';
import { notifyProvidersChanged } from './useProviderDirectory';
import { createOfferVisit, reportOfferClick, useOfferImpression, type OfferVisit } from './offerTracking';
import { AccountOfferBadge } from './AccountOfferBadge';
import { MultimodalUpgradeButton } from './MultimodalOfferCard';
import { activeAccountOffer, DEFAULT_CONSOLE_URL, MULTIMODAL_CAPABILITIES, setHostedSubscriptionAccount } from './accountOffer';
import { ModelAvatar, SettingsError, SettingsLoading } from './settingsPrimitives';
import offerStyles from './GenerationOffer.module.css';
import { clearActiveTemplateAttribution, consumePendingAttribution, evaluateEntitlementRefresh, peekPendingAttribution, readAccountPlan, resolveSettingsAttribution, type EntryAttribution } from './entitlementAttribution';
import { setMotionSignedIn } from './trackingContext';
import { copyTextToClipboard } from '../utils/clipboard';
import { saveUpgradeIntent } from './upgradeIntent';
import { formatBalance } from './balanceFormat';

type GuideArea = 'account' | 'provider_detail' | StudioDestination;
type ShowToast = ReturnType<typeof useToast>['showToast'];

export interface PersonalAccessTokenRecord {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

const DEFAULT_PAT_SCOPES = [
  'projects:read',
  'projects:write',
  'assets:read',
  'assets:write',
  'exports:write',
  'media:generate',
  'mcp:tools',
] as const;

function formatTokenDate(value: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toISOString().slice(0, 10);
}

export type { CloudAccountSummary, CloudWorkspaceSummary } from './cloudAccountTypes';

function normalizeBalance(value: string | number | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  return typeof value === 'number' ? String(value) : value;
}

function normalizeAccountSummary(raw: CloudSummaryApiResponse): CloudAccountSummary {
  const consoleUrl = raw.consoleUrl || DEFAULT_CONSOLE_URL;
  if (raw.state) {
    return {
      state: raw.state,
      userId: raw.user?.id,
      appUserId: raw.user?.appUserId ?? null,
      consoleUrl,
      user: raw.user ? { name: raw.user.name ?? raw.user.displayName ?? undefined, email: raw.user.email ?? undefined } : undefined,
      plan: raw.plan,
      balance: normalizeBalance(raw.balance),
      billingInterval: raw.billingInterval ?? raw.billing?.billingInterval,
      quota: raw.quota,
      billingUnavailable: raw.billingUnavailable,
      billingError: raw.billingError,
      error: raw.error,
      errorCode: raw.errorCode,
      authMode: raw.authMode,
      authMethod: raw.authMethod,
      upgradeHandoffEnabled: raw.upgradeHandoffEnabled,
      patAuthEnabled: Boolean(raw.patAuthEnabled),
      activeWorkspace: raw.activeWorkspace,
      workspaces: raw.workspaces,
      modelGateway: raw.modelGateway,
    };
  }
  const authenticated = Boolean(raw.authenticated && raw.user);
  const plan = raw.billing?.plan ?? raw.user?.planTier ?? undefined;
  return {
    state: authenticated ? 'signed-in' : 'signed-out',
    userId: raw.user?.id,
    appUserId: raw.user?.appUserId ?? null,
    consoleUrl,
    user: raw.user
      ? {
          name: raw.user.displayName ?? raw.user.name ?? undefined,
          email: raw.user.email ?? undefined,
        }
      : undefined,
    plan,
    balance: normalizeBalance(raw.billing?.balanceUsd),
    billingInterval: raw.billing?.billingInterval ?? raw.billingInterval,
    quota: raw.quota,
    billingUnavailable: raw.billing?.unavailable,
    billingError: raw.billingError,
    authMode: raw.authMode ?? 'oidc',
    authMethod: raw.authMethod,
    upgradeHandoffEnabled: raw.upgradeHandoffEnabled,
    patAuthEnabled: Boolean(raw.patAuthEnabled),
    activeWorkspace: raw.activeWorkspace ?? null,
    workspaces: Array.isArray(raw.workspaces) ? raw.workspaces : [],
    mediaEntitlement: raw.billing?.mediaEntitlement,
    signupGrant: parseSignupGrant(raw.billing?.signupGrant),
    modelGateway: raw.modelGateway,
  };
}

export type { ResolutionTier };

const RESOLUTION_RANK: Record<ResolutionTier, number> = { '1K': 1, '2K': 2, '4K': 4 };

export function parseResolutionScore(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toUpperCase();
  const kMatch = /^(\d+(?:\.\d+)?)K$/.exec(trimmed);
  if (kMatch) {
    const score = Number.parseFloat(kMatch[1]!);
    return Number.isFinite(score) && score > 0 ? score : undefined;
  }
  const dimMatch = /^(\d{3,5})\s*[X×]\s*(\d{3,5})$/.exec(trimmed);
  if (dimMatch) {
    const longest = Math.max(Number.parseInt(dimMatch[1]!, 10), Number.parseInt(dimMatch[2]!, 10));
    if (Number.isFinite(longest) && longest > 0) return longest / 1024;
  }
  return undefined;
}

export function parseResolutionTier(value: unknown): ResolutionTier | undefined {
  if (typeof value !== 'string') return undefined;
  const upper = value.trim().toUpperCase();
  if (upper === '1K' || upper === '2K' || upper === '4K') return upper;
  return undefined;
}

export function imageResolutionCap(account: CloudAccountSummary | null | undefined, modelId?: string): ResolutionTier | undefined {
  if (account?.state !== 'signed-in' || account.billingUnavailable) return undefined;
  return imageResolutionCapForPlan(account.plan, modelId);
}

export function exceedsResolutionCap(selectedResolution: unknown, cap: ResolutionTier | undefined): boolean {
  if (!cap) return false;
  const score = parseResolutionScore(selectedResolution);
  return Boolean(score !== undefined && score > RESOLUTION_RANK[cap]);
}

export function isInsufficientBalanceError(error: string | null | undefined): boolean {
  if (!error) return false;
  // Never show top-up CTA for rate limits, concurrency limits, timeouts, or 503/5xx outages.
  if (/\b(429|503|502|504)\b|rate[\s_-]?limit|too many requests|concurrent|service unavailable|timed?\s?out/i.test(error)) {
    return false;
  }
  return /\b402\b|insufficient[\s_-]?(balance|credit|credits|funds|quota)|balance is too low|low[\s_-]?balance|out of credits|not enough credits|余额不足|额度不足/i.test(error);
}


export function upgradePlan(account: AccountSummary | null | undefined): 'free' | 'go' | undefined {
  const plan = account?.state === 'signed-in' && !account.billingUnavailable ? account.plan?.trim().toLowerCase() : undefined;
  return plan === 'free' || plan === 'go' ? plan : undefined;
}

function GuideCapabilities() {
  const { t } = useI18n();
  return <ul className="om-account-capabilities" aria-label={t('Multimodal')}>{MULTIMODAL_CAPABILITIES.map(item => <li key={item.label}><RemixIcon name={item.icon} size={16} />{t(item.label)}</li>)}</ul>;
}

function GuideOffer({ callout = false }: { callout?: boolean }) {
  const { t } = useI18n(), offer = activeAccountOffer();
  return offer && <AccountOfferBadge appearance={callout ? 'callout' : 'inline'} label={t(offer.title)} detail={offer.detail && t(offer.detail)} />;
}

/** Sign-in benefits shown in the OpenDesign provider settings. */
export function SignInGuide({ action, entryId, viewKey, onEntryIdResolved, v2Page = 'account' }: { action: ReactNode; entryId?: string; viewKey?: string; onEntryIdResolved?: (resolved: string) => void; v2Page?: V2Page }) {
  const { t } = useI18n();
  const fallbackEntryIdRef = useRef<string | undefined>(undefined);
  const resolvedEntryId = entryId ?? (fallbackEntryIdRef.current ??= tracking.newTrackingId());
  useEffect(() => {
    const result = trackV2ElementViewedWithEntryId(
      { page: v2Page, area: 'entitlement_gate', element: 'gate', hook_id: 'settings_signin', entry_id: resolvedEntryId },
      viewKey ? { viewKey } : undefined,
    );
    if (result.status === 'duplicate' && result.entryId && result.entryId !== resolvedEntryId) {
      onEntryIdResolved?.(result.entryId);
    }
    tracking.reportEntitlementGateView('settings', 'settings_signin');
  }, [resolvedEntryId, viewKey, onEntryIdResolved, v2Page]);
  return <section className="om-card om-plan-guide" data-guide="sign-in">
    <div className="om-plan-guide-head"><h2 className="om-title">{t('Sign in to start multimodal generation')}</h2><span className="om-badge">{t('Plus and above')}</span></div>
    <p className="om-muted" data-quiet>{t('Sign in, then upgrade to Plus to generate 3D assets, game art, SFX, voiceovers, and video right in OpenGame. No API keys to set up.')}</p>
    <GuideCapabilities />
    <div className="om-settings-actions">{action}<GuideOffer callout /></div>
  </section>;
}

type UpgradeGuideProps = { plan: 'free' | 'go'; subscription: ReturnType<typeof useSubscriptionOpener>; v2Page?: V2Page };

const subscriptionImageModels = [
  { id: 'nano-banana-3', name: 'Nano Banana 3' },
  { id: 'magi-2', name: 'Magi-2' },
  { id: 'seedream-5.5', name: 'Seedream 5.5' },
  { id: 'seedream-5.0', name: 'Seedream 5.0' },
] as const;

function SubscriptionGuide({ kind, visit, children }: { kind: 'sign-in' | 'upgrade'; visit: OfferVisit; children: ReactNode }) {
  const { t } = useI18n();
  const headingId = useId();
  const signedOut = kind === 'sign-in';
  const offerKind = signedOut ? 'sign_in' : 'upgrade';
  const card = useOfferImpression(visit, offerKind);
  const title = signedOut ? t('Sign in for {offer} on 10 flagships') : t('{offer} on 10 flagships');
  const [before, after] = title.split('{offer}');
  return <section ref={card} data-generation-offer={offerKind} className={offerStyles.subscriptionCard} data-guide={kind} aria-labelledby={headingId}>
    <div className={offerStyles.subscriptionHeading}>
      <h2 id={headingId}>{before}<span className={offerStyles.unlimitedText}>{t('up to 365 days unlimited')}</span>{after}</h2>
      <span className={offerStyles.dealTag}>
        {t('Year-End · Up to 60% Off')}
      </span>
    </div>
    <div className={offerStyles.benefits}>
      <p className={offerStyles.modelSummary}>
        {subscriptionImageModels.map(({ id, name }, index) => (
          <span className={offerStyles.modelItem} key={id}>
            <ModelAvatar modelId={id} name={name} />{name}
            {index < subscriptionImageModels.length - 1 && <span className={offerStyles.modelSeparator} aria-hidden="true">｜</span>}
          </span>
        ))}
      </p>
      {kind === 'upgrade' && <ul className={offerStyles.dealTags} aria-label={t('Subscription offers')}>
        <li className={offerStyles.dealTag}>{t('Go from')} <strong>{t('$7/mo')}</strong></li>
        <li className={offerStyles.dealTag}>{t('Pro / Max / Ultra')} <strong>{t('up to 60% off')}</strong></li>
      </ul>}
    </div>
    <div className={`om-settings-actions ${offerStyles.upgradeAction}`}>
      {children}
    </div>
  </section>;
}

/** Free / Go guide shared by the account page and the OpenDesign provider: what upgrading to Plus unlocks. */
export function UpgradeGuide({ plan, subscription, v2Page = 'account' }: UpgradeGuideProps) {
  const { t } = useI18n();
  const pendingEntryId = peekPendingAttribution('subscription')?.entryId;
  const [resolvedEntryId, setResolvedEntryId] = useState<string>(() => pendingEntryId ?? tracking.newTrackingId());
  const v1GateReportedRef = useRef(false);
  useEffect(() => {
    const result = trackV2ElementViewedWithEntryId(
      { page: v2Page, area: 'entitlement_gate', element: 'gate', hook_id: 'workspace_upgrade', entry_id: resolvedEntryId },
      pendingEntryId ? { viewKey: pendingEntryId } : undefined,
    );
    if (!pendingEntryId && result.status === 'duplicate' && result.entryId && result.entryId !== resolvedEntryId) {
      setResolvedEntryId(result.entryId);
    }
    if (!v1GateReportedRef.current) {
      v1GateReportedRef.current = true;
      tracking.reportEntitlementGateView('settings', 'settings_subscription');
    }
  }, [resolvedEntryId, pendingEntryId, v2Page]);
  return <section className="om-card om-plan-guide" data-guide="upgrade">
    <div className="om-plan-guide-head"><h2 className="om-title om-plan-name">{plan === 'free' ? t('Free plan') : 'Go'}</h2><span className="om-badge">{t('Current plan')}</span></div>
    <p className="om-muted">{t('Upgrade to Plus to generate 3D assets, game art, SFX, music, and video. Pro and Max include them too.')}</p>
    <GuideCapabilities />
    <GuideOffer />
    <div className="om-settings-actions">{subscription.button('view_plans', true, resolvedEntryId, { v2Area: 'entitlement_gate' })}{subscription.button('manage_subscription', false, resolvedEntryId, { v2Area: 'entitlement_gate' })}{subscription.link}</div>
  </section>;
}

const DEFAULT_CLOUD_GUEST_ACCOUNT: CloudAccountSummary = Object.freeze({
  state: 'signed-out',
  consoleUrl: DEFAULT_CONSOLE_URL,
  authMode: 'oidc',
});

let hostedAccountSummary: CloudAccountSummary | null = null;
let hostedAccountChange = 0;
const hostedAccountListeners = new Set<() => void>();
function publishHostedAccount(value: CloudAccountSummary | null) {
  if (value?.state === 'signed-in') {
    markOdSilentSignInResolved();
    // A cached summary or focus refresh cannot undo a lane logout.
    if (!motionLaneEnabled()) resetOdSilentSignInAfterSignIn();
  }
  hostedAccountSummary = value;
  setHostedSubscriptionAccount(value);
  for (const listener of hostedAccountListeners) listener();
}
function subscribeHostedAccount(listener: () => void) {
  hostedAccountListeners.add(listener);
  return () => {
    hostedAccountListeners.delete(listener);
    if (hostedAccountListeners.size === 0) {
      invalidateCloudAccountSummary();
      invalidateCloudBillingSummary();
    }
  };
}
const CLOUD_ACCOUNT_SUMMARY_FRESH_MS = 5_000;
const CLOUD_BILLING_SUMMARY_FRESH_MS = 10_000;
type CloudSummaryEpochStamp = {
  accountEpoch: number;
  billingEpoch: number;
  isBilling: boolean;
};
type PendingCloudSummaryEntry = {
  promise: Promise<CloudSummaryApiResponse>;
  accountEpoch: number;
  billingEpoch: number;
};
let pendingCloudAccountSummary: PendingCloudSummaryEntry | null = null;
let pendingCloudBillingSummary: PendingCloudSummaryEntry | null = null;
let recentCloudAccountSummary: { value: CloudSummaryApiResponse; at: number } | null = null;
let recentCloudBillingSummary: { value: CloudSummaryApiResponse; at: number } | null = null;
// An identity change discovered by a successful summary read is announced to
// other account-scoped consumers, but the shared account store is already fresh.
const verifiedSummaryEvents = new WeakSet<Event>();
// Deduplicate cache invalidation per external `motion:account-changed` event so
// multiple mounted `useAccountSummary()` subscribers coalesce onto one refetch.
const invalidatedAccountEvents = new WeakSet<Event>();
// Deduplicate post-silent-sign-in invalidation per `startOdSilentSignInIfEligible()`
// promise so multiple cold-mounted hooks coalesce onto one fresh summary fetch.
const invalidatedSilentSignInPromises = new WeakSet<Promise<boolean>>();
let cloudAccountEpoch = 0;
let cloudBillingEpoch = 0;
function invalidateCloudAccountSummary(): void {
  pendingCloudAccountSummary = null;
  recentCloudAccountSummary = null;
  cloudAccountEpoch++;
}
function invalidateCloudBillingSummary(): void {
  pendingCloudBillingSummary = null;
  recentCloudBillingSummary = null;
  cloudBillingEpoch++;
}
function recordFreshCloudSummary(raw: CloudSummaryApiResponse, billing: boolean): void {
  if (raw.authenticated !== true) return;
  const at = Date.now();
  recentCloudAccountSummary = { value: raw, at };
  if (billing) {
    recentCloudBillingSummary = { value: raw, at };
  }
}
function readFreshCloudSummary(billing: boolean): { value: CloudSummaryApiResponse; isBilling: boolean } | null {
  const now = Date.now();
  const billingFresh = recentCloudBillingSummary && now - recentCloudBillingSummary.at < CLOUD_BILLING_SUMMARY_FRESH_MS
    ? recentCloudBillingSummary
    : null;
  if (billing) {
    return billingFresh ? { value: billingFresh.value, isBilling: true } : null;
  }
  const accountFresh = recentCloudAccountSummary && now - recentCloudAccountSummary.at < CLOUD_ACCOUNT_SUMMARY_FRESH_MS
    ? recentCloudAccountSummary
    : null;
  if (billingFresh && (!accountFresh || billingFresh.at >= accountFresh.at)) {
    return { value: billingFresh.value, isBilling: true };
  }
  if (accountFresh) {
    return { value: accountFresh.value, isBilling: false };
  }
  return null;
}
export function resetAccountSummaryCacheForTest() {
  invalidateCloudAccountSummary();
  invalidateCloudBillingSummary();
  setCloudAuthHint(null);
  publishHostedAccount(null);
}
let pendingAccountSummary: Promise<AccountSummary> | null = null;
let lastSignedInIdentity: string | null = null;

function syncAccountAttributionBoundary(value: AccountSummary) {
  const next = value.state === 'signed-in'
    ? (value.user?.email?.trim().toLowerCase() || value.user?.name?.trim() || '__signed_in__')
    : null;
  if (lastSignedInIdentity !== null && next !== lastSignedInIdentity) {
    clearActiveTemplateAttribution();
  }
  lastSignedInIdentity = next;
}

function fetchCloudAccountSummary(
  options?: { billing?: boolean; coalesce?: boolean },
  stamp?: CloudSummaryEpochStamp,
): Promise<CloudSummaryApiResponse> {
  const applyStamp = (accountEpoch: number, billingEpoch: number, isBilling: boolean) => {
    if (!stamp) return;
    stamp.accountEpoch = accountEpoch;
    stamp.billingEpoch = billingEpoch;
    stamp.isBilling = isBilling;
  };
  if (options?.billing) {
    if (!options.coalesce) {
      invalidateCloudAccountSummary();
      invalidateCloudBillingSummary();
      const change = hostedAccountChange;
      const accountEpoch = cloudAccountEpoch;
      const billingEpoch = cloudBillingEpoch;
      let entry!: PendingCloudSummaryEntry;
      const promise = gatewayRequest<CloudSummaryApiResponse>('account/summary?refresh=true')
        .then(raw => {
          if (change === hostedAccountChange && billingEpoch === cloudBillingEpoch && raw.authenticated === true) {
            const at = Date.now();
            recentCloudBillingSummary = { value: raw, at };
            if (accountEpoch === cloudAccountEpoch) recentCloudAccountSummary = { value: raw, at };
          }
          return raw;
        })
        .finally(() => {
          if (pendingCloudBillingSummary === entry) pendingCloudBillingSummary = null;
        });
      entry = { promise, accountEpoch, billingEpoch };
      pendingCloudBillingSummary = entry;
      applyStamp(accountEpoch, billingEpoch, true);
      return promise;
    }
    const fresh = readFreshCloudSummary(true);
    if (fresh) {
      applyStamp(cloudAccountEpoch, cloudBillingEpoch, true);
      return Promise.resolve(fresh.value);
    }
    // Background chrome refreshes (mount, focus, visibilitychange, lazy routes) can overlap
    // or fire back-to-back. Coalesce in-flight and short-window settled reads; explicit reads bypass.
    if (!pendingCloudBillingSummary) {
      invalidateCloudAccountSummary();
      const change = hostedAccountChange;
      const accountEpoch = cloudAccountEpoch;
      const billingEpoch = cloudBillingEpoch;
      let entry!: PendingCloudSummaryEntry;
      const promise = gatewayRequest<CloudSummaryApiResponse>('account/summary?refresh=true')
        .then(raw => {
          if (change === hostedAccountChange && billingEpoch === cloudBillingEpoch && raw.authenticated === true) {
            const at = Date.now();
            recentCloudBillingSummary = { value: raw, at };
            if (accountEpoch === cloudAccountEpoch) recentCloudAccountSummary = { value: raw, at };
          }
          return raw;
        })
        .finally(() => {
          if (pendingCloudBillingSummary === entry) pendingCloudBillingSummary = null;
        });
      entry = { promise, accountEpoch, billingEpoch };
      pendingCloudBillingSummary = entry;
    }
    applyStamp(pendingCloudBillingSummary.accountEpoch, pendingCloudBillingSummary.billingEpoch, true);
    return pendingCloudBillingSummary.promise;
  }
  if (!options?.coalesce) {
    invalidateCloudAccountSummary();
    invalidateCloudBillingSummary();
    const change = hostedAccountChange;
    const accountEpoch = cloudAccountEpoch;
    const billingEpoch = cloudBillingEpoch;
    let entry!: PendingCloudSummaryEntry;
    const promise = gatewayRequest<CloudSummaryApiResponse>('account/summary')
      .then(raw => {
        if (change === hostedAccountChange && accountEpoch === cloudAccountEpoch && raw.authenticated === true) {
          recentCloudAccountSummary = { value: raw, at: Date.now() };
        }
        return raw;
      })
      .finally(() => {
        if (pendingCloudAccountSummary === entry) pendingCloudAccountSummary = null;
      });
    entry = { promise, accountEpoch, billingEpoch };
    pendingCloudAccountSummary = entry;
    applyStamp(accountEpoch, billingEpoch, false);
    return promise;
  }
  const fresh = readFreshCloudSummary(false);
  if (fresh) {
    applyStamp(cloudAccountEpoch, cloudBillingEpoch, fresh.isBilling);
    return Promise.resolve(fresh.value);
  }
  // A fresh billing read also contains the account identity and workspace.
  // Never issue a second read merely because another automatic consumer needs it.
  if (pendingCloudBillingSummary) {
    applyStamp(pendingCloudBillingSummary.accountEpoch, pendingCloudBillingSummary.billingEpoch, true);
    return pendingCloudBillingSummary.promise;
  }
  if (!pendingCloudAccountSummary) {
    const change = hostedAccountChange;
    const accountEpoch = cloudAccountEpoch;
    const billingEpoch = cloudBillingEpoch;
    let entry!: PendingCloudSummaryEntry;
    const promise = gatewayRequest<CloudSummaryApiResponse>('account/summary')
      .then(raw => {
        if (change === hostedAccountChange && accountEpoch === cloudAccountEpoch && raw.authenticated === true) {
          recentCloudAccountSummary = { value: raw, at: Date.now() };
        }
        return raw;
      })
      .finally(() => {
        if (pendingCloudAccountSummary === entry) pendingCloudAccountSummary = null;
      });
    entry = { promise, accountEpoch, billingEpoch };
    pendingCloudAccountSummary = entry;
  }
  applyStamp(pendingCloudAccountSummary.accountEpoch, pendingCloudAccountSummary.billingEpoch, false);
  return pendingCloudAccountSummary.promise;
}

async function readHostedAccountSummaryWithRaw(
  billing: boolean,
  coalesce: boolean,
  knownGuest = false,
  stamp?: CloudSummaryEpochStamp,
  pending = pendingGameLogout(),
): Promise<{ account: CloudAccountSummary; raw: CloudSummaryApiResponse | null; isBilling: boolean; silentSignedIn: boolean }> {
  let signedOut = DEFAULT_CLOUD_GUEST_ACCOUNT;
  if (!knownGuest) {
    try {
      const fromBilling = billing || (coalesce && Boolean(pendingCloudBillingSummary || readFreshCloudSummary(true)));
      const raw = await fetchCloudAccountSummary({ billing, coalesce }, stamp);
      const account = normalizeAccountSummary(raw);
      if (account.state !== 'signed-out' || account.authMode === 'dev') {
        return { account, raw, isBilling: fromBilling, silentSignedIn: false };
      }
      if (pending && raw.authenticated === false) finishLaneLogout(pending.raw);
      // Clear cached settled summaries without bumping epochs so the caller's own
      // `superseded()` check does not discard this `signed-out` result.
      recentCloudAccountSummary = null;
      recentCloudBillingSummary = null;
      signedOut = account;
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && error.status === 401)) throw error;
      if (pending) finishLaneLogout(pending.raw);
      recentCloudAccountSummary = null;
      recentCloudBillingSummary = null;
    }
  }
  const silentAttempt = startOdSilentSignInIfEligible();
  if (silentAttempt && await silentAttempt) {
    if (!invalidatedSilentSignInPromises.has(silentAttempt)) {
      invalidatedSilentSignInPromises.add(silentAttempt);
      invalidateCloudAccountSummary();
      invalidateCloudBillingSummary();
    }
    const raw = await fetchCloudAccountSummary({ coalesce: true }, stamp);
    return { account: normalizeAccountSummary(raw), raw, isBilling: false, silentSignedIn: true };
  }
  return { account: signedOut, raw: null, isBilling: false, silentSignedIn: false };
}

export async function readHostedAccountSummary(billing: boolean, coalesce: boolean, knownGuest = false): Promise<CloudAccountSummary> {
  return (await readHostedAccountSummaryWithRaw(billing, coalesce, knownGuest)).account;
}

/** Coalesces simultaneous cold-start `settings/account` reads without caching settled responses. */
export function fetchAccountSummary(options?: { billing?: boolean; coalesce?: boolean }): Promise<AccountSummary> {
  if (options?.billing) {
    pendingAccountSummary = null;
    return gatewayRequest<AccountSummary>('settings/account?refresh=true');
  }
  if (!options?.coalesce) {
    pendingAccountSummary = null;
    return gatewayRequest<AccountSummary>('settings/account');
  }
  if (!pendingAccountSummary) {
    const request = gatewayRequest<AccountSummary>('settings/account').finally(() => {
      if (pendingAccountSummary === request) pendingAccountSummary = null;
    });
    pendingAccountSummary = request;
  }
  return pendingAccountSummary;
}

export function getHostedAccountState(): CloudAccountSummary['state'] | null {
  return hostedAccountSummary?.state ?? (isKnownCloudGuest() ? 'signed-out' : null);
}

export function markHostedAccountSignedOut(): void {
  hostedAccountChange++;
  syncAccountAttributionBoundary(DEFAULT_CLOUD_GUEST_ACCOUNT);
  invalidateCloudAccountSummary();
  invalidateCloudBillingSummary();
  if (hasDocumentCloudAuthMeta()) setCloudAuthHint('guest');
  setMotionSignedIn(false);
  setPrivateSwrIdentity(null);
  publishHostedAccount(DEFAULT_CLOUD_GUEST_ACCOUNT);
}

subscribeRemoteAccountChange(change => {
  if (change === 'signed-out') {
    suppressOneTapAfterConfirmedLogout();
    markAuthenticatedSession(false);
    markHostedAccountSignedOut();
    resetMotionTrackingIdentity();
    // The originating tab has already purged origin-wide storage. Leave any
    // open private route in this tab as well after the synchronous invalidation.
    if (!isDesktopApp()) queueMicrotask(() => {
      if (getPrivateSwrIdentity() === null) redirectAfterLogout();
    });
  } else if (change === 'scope-cleared') {
    // A 401 or an identity transition can clear the scope before a verified account
    // summary arrives. Hide the previous account immediately without opting out of sign-in.
    markHostedAccountSignedOut();
  } else {
    // Reject summary reads that started in the previous tab-local account generation,
    // including reads pending when the storage event arrives before the React hooks.
    hostedAccountChange++;
    invalidateCloudAccountSummary();
    invalidateCloudBillingSummary();
    publishHostedAccount(null);
  }
});

/**
 * Sign out of the hosted cloud session and clear all client-side
 * session, One Tap / silent sign-in, SWR cache, and tracking identity state.
 */
export async function signOutHostedAccount(options?: { skipProviderRefresh?: boolean }): Promise<CloudAccountSummary> {
  const pending = beginLaneLogout(hostedAccountSummary?.userId);
  const response = await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
  if (!response.ok) throw new Error('Could not sign out');
  if (pending) {
    const result = await response.json().catch(cause => {
      throw new Error('Could not sign out', { cause });
    });
    if (result?.ok !== true) throw new Error('Could not sign out');
  }
  finishLaneLogout(pending);
  suppressOneTapAfterConfirmedLogout();
  markAuthenticatedSession(false);
  markHostedAccountSignedOut();
  resetMotionTrackingIdentity();
  if (!options?.skipProviderRefresh) notifyProvidersChanged();
  dispatchCloudSignOutAccountChanged();
  // The hosted web root is the existing guest landing. Replace the private
  // page only after the session and client-side account state are retired.
  if (!isDesktopApp()) redirectAfterLogout();
  return DEFAULT_CLOUD_GUEST_ACCOUNT;
}

/**
 * Refresh the hosted cloud account state in place after a popup sign-in completes.
 * Updates identity scope, hosted summary store, and provider directory without
 * clearing SWR caches prematurely if the summary request fails transiently.
 */
export async function syncHostedAccountAfterSignIn(): Promise<CloudAccountSummary | null> {
  const change = ++hostedAccountChange;
  const pending = pendingGameLogout();
  invalidateCloudBillingSummary();
  try {
    const raw = await gatewayRequest<CloudSummaryApiResponse>(
      'account/summary?refresh=true',
      'GET',
      undefined,
      { suppressAuthRecovery: true },
    );
    const value = normalizeAccountSummary(raw);
    if (change !== hostedAccountChange || value.state !== 'signed-in') {
      return null;
    }
    clearPrivateSwrCache();
    invalidateCloudAccountSummary();
    invalidateCloudBillingSummary();
    recordFreshCloudSummary(raw, true);
    setCloudAuthHint('authenticated');
    setMotionSignedIn(true);
    markAuthenticatedSession(true);
    setPrivateSwrIdentity({
      userId: value.userId ?? value.user?.email ?? 'signed-in',
      workspaceId: value.activeWorkspace?.id ?? 'default',
    });
    if (motionLaneEnabled()) resetOdSilentSignInAfterSignIn(pending, value.userId);
    publishHostedAccount(value);
    notifyProvidersChanged();
    return value;
  } catch {
    return null;
  }
}

/**
 * Probe the guest-safe `/auth/session` endpoint before hitting `/motion-api/account/summary`
 * so canceling an OIDC popup never emits a 401 in browser DevTools.
 * Falls back to `syncHostedAccountAfterSignIn()` only when `/auth/session` is unavailable.
 */
export async function probeHostedAccountAfterSignIn(): Promise<CloudAccountSummary | null> {
  const change = hostedAccountChange;
  const pending = pendingGameLogout();
  try {
    const response = await fetch('/auth/session', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (change !== hostedAccountChange) return null;
    if (pending && response.status === 401) {
      finishLaneLogout(pending.raw);
      return null;
    }
    if (response.ok) {
      const data = (await response.json().catch(() => null)) as { authenticated?: unknown } | null;
      if (change !== hostedAccountChange) return null;
      if (typeof data?.authenticated === 'boolean') {
        if (!data.authenticated) {
          if (pending) finishLaneLogout(pending.raw);
          return null;
        }
        return syncHostedAccountAfterSignIn();
      }
    }
  } catch {
    if (change !== hostedAccountChange) return null;
    // Fall back to direct summary sync when the lightweight probe cannot be reached.
  }
  return syncHostedAccountAfterSignIn();
}

export function useAccountSummary(options?: { eager?: boolean; enabled?: boolean }) {
  const cloud = useCloudDisklessMode();
  const cloudGuest = useIsKnownCloudGuest();
  const enabled = options?.enabled ?? true;
  const eager = options?.eager ?? true;
  const [localAccount, setLocalAccount] = useState<CloudAccountSummary | null>(null), [error, setError] = useState(false);
  const hostedAccount = useSyncExternalStore(
    subscribeHostedAccount,
    () => hostedAccountSummary ?? (cloud && cloudGuest ? DEFAULT_CLOUD_GUEST_ACCOUNT : null),
    () => null,
  );
  const account = cloud ? hostedAccount : localAccount;
  const updateAccount = cloud ? publishHostedAccount : setLocalAccount;
  const request = useRef(0);
  const setAccount = useCallback((value: AccountSummary) => { request.current++; syncAccountAttributionBoundary(value); setMotionSignedIn(value.state === 'signed-in'); updateAccount(value); setError(false); }, [updateAccount]);
  const refresh = useCallback(async (billing = false, coalesce = false, knownGuest = false) => {
    const current = ++request.current;
    const pending = cloud ? pendingGameLogout() : null;
    const change = hostedAccountChange;
    const stamp: CloudSummaryEpochStamp = {
      accountEpoch: cloudAccountEpoch,
      billingEpoch: cloudBillingEpoch,
      isBilling: cloud && (billing || (coalesce && Boolean(pendingCloudBillingSummary))),
    };
    const superseded = () => current !== request.current || (cloud && (
      change !== hostedAccountChange
      || stamp.accountEpoch !== cloudAccountEpoch
      || (stamp.isBilling && stamp.billingEpoch !== cloudBillingEpoch)
    ));
    try {
      let value: CloudAccountSummary;
      let rawForCache: CloudSummaryApiResponse | null = null;
      let cacheAsBilling = false;
      let silentSignedIn = false;
      if (cloud) {
        const result = await readHostedAccountSummaryWithRaw(billing, coalesce, knownGuest, stamp, pending);
        value = result.account;
        rawForCache = result.raw;
        cacheAsBilling = result.isBilling;
        silentSignedIn = result.silentSignedIn;
      } else {
        value = await fetchAccountSummary({ billing, coalesce });
      }
      if (superseded()) return;
      syncAccountAttributionBoundary(value);
      setMotionSignedIn(value.state === 'signed-in');
      let identityChanged = false;
      const previousHostedState = hostedAccountSummary?.state ?? null;
      const previousPrivateIdentity = getPrivateSwrIdentity();
      if (cloud) {
        if (value.state === 'signed-in') {
          setCloudAuthHint('authenticated');
          markAuthenticatedSession(true);
        } else {
          invalidateCloudAccountSummary();
          invalidateCloudBillingSummary();
          if (hasDocumentCloudAuthMeta()) setCloudAuthHint('guest');
        }
        identityChanged = setPrivateSwrIdentity(value.state === 'signed-in' ? {
          userId: value.userId ?? value.user?.email ?? 'signed-in', workspaceId: value.activeWorkspace?.id ?? 'default',
        } : null);
      }
      updateAccount(value); setError(false);
      if (identityChanged) {
        if (motionLaneEnabled() && value.state === 'signed-in' && rawForCache?.authenticated === true) {
          resetOdSilentSignInAfterSignIn(pending, value.userId);
        }
        hostedAccountChange++;
        invalidateCloudAccountSummary();
        invalidateCloudBillingSummary();
        if (rawForCache && value.state === 'signed-in') {
          recordFreshCloudSummary(rawForCache, cacheAsBilling);
        }
        const event = new Event('motion:account-changed');
        verifiedSummaryEvents.add(event);
        if (!silentSignedIn && previousHostedState === null && previousPrivateIdentity === null && !knownGuest && value.state === 'signed-in') {
          markInitialAccountHydrationEvent(event);
        }
        window.dispatchEvent(event);
      }
      return value;
    } catch (error) {
      if (superseded()) return;
      if (cloud && error instanceof Error && 'status' in error && error.status === 401) {
        invalidateCloudAccountSummary();
        invalidateCloudBillingSummary();
        if (hasDocumentCloudAuthMeta()) setCloudAuthHint('guest');
        setPrivateSwrIdentity(null);
        setAccount(DEFAULT_CLOUD_GUEST_ACCOUNT);
        return DEFAULT_CLOUD_GUEST_ACCOUNT;
      }
      setError(true);
    }
  }, [cloud, setAccount, updateAccount]);
  useEffect(() => {
    if (!enabled) return;
    if (eager) {
      const returning = cloud && takeBillingAccountRefresh();
      void refresh(returning, true, !returning && cloud && isKnownCloudGuest());
    }
    const update = (event: Event) => {
      if (cloud && isCloudSignOutDispatch()) return;
      if (cloud && verifiedSummaryEvents.has(event)) {
        request.current++;
        setError(false);
        return;
      }
      // Identity/workspace and checkout events must never reuse an older
      // background summary or billing read, even when the new account is signed in.
      // Invalidate once per event instance so all mounted hooks coalesce onto one refetch.
      if (cloud && !invalidatedAccountEvents.has(event)) {
        invalidatedAccountEvents.add(event);
        invalidateCloudAccountSummary();
        invalidateCloudBillingSummary();
        if (isKnownCloudGuest()) {
          setCloudAuthHint('unknown');
        }
      }
      void refresh(false, true);
    };
    window.addEventListener('motion:account-changed', update);
    return () => {
      request.current++;
      window.removeEventListener('motion:account-changed', update);
    };
  }, [enabled, eager, cloud, refresh]);
  useEffect(() => {
    if (!enabled || account?.state !== 'authorizing') return;
    let reading = false;
    const readStatus = async () => {
      if (reading) return;
      reading = true;
      try { await refresh(); } finally { reading = false; }
    };
    const onReturn = () => {
      if (document.visibilityState === 'visible') void readStatus();
    };
    const timer = setInterval(readStatus, 1500);
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [enabled, account?.state, refresh]);
  return { account, error, refresh, setAccount };
}
type AccountAction = 'login' | 'logout' | 'cancel';
/**
 * Sign-in state and actions shared by the account page and the OpenDesign provider, so either can sign in in place.
 * A finished sign-in reloads the provider directory and announces itself; plan details load with a billing refresh.
 */
export function useAccountSignIn(area: GuideArea, showToast: ShowToast, provider?: { id: string; custom?: boolean; protocol?: string }) {
  const { t } = useI18n(), state = useAccountSummary(), [busy, setBusy] = useState(false), previous = useRef<string | undefined>(undefined);
  const lastSignInAttributionRef = useRef<EntryAttribution | undefined>(undefined);
  const { account, refresh } = state;
  const accountState = account?.state;
  const inGenerator = typeof area !== 'string';
  const refreshBilling = useCallback(async (checkout?: EntryAttribution) => {
    const prevPlan = readAccountPlan(account);
    const updated = await refresh(true);
    const { billingOk, planChanged } = evaluateEntitlementRefresh(prevPlan, updated);
    const stateOrBillingChanged = Boolean(updated && (updated.state !== account?.state || updated.plan?.trim().toLowerCase() !== account?.plan?.trim().toLowerCase()
      || Boolean(updated.billingUnavailable) !== Boolean(account?.billingUnavailable)
      || JSON.stringify(updated.signupGrant) !== JSON.stringify(account?.signupGrant)));
    if (stateOrBillingChanged) notifyProvidersChanged();
    // The header balance reads its own copy of the account; announce a new balance so it follows.
    if (updated && updated.balance !== account?.balance) window.dispatchEvent(new Event('motion:account-changed'));
    if (checkout) {
      tracking.reportEntitlementRefresh(
        inGenerator ? 'creative_studio' : 'settings',
        checkout.hookId,
        checkout.entryId,
        billingOk ? 'success' : 'failure',
        planChanged,
        {
          ...(checkout.studioId ? { studio_id: checkout.studioId } : {}),
          ...(checkout.modality ? { modality: checkout.modality } : {}),
          ...(checkout.entryFrom ? { entry_from: checkout.entryFrom } : {}),
        },
      );
    }
  }, [account, refresh, inGenerator]);
  const trackAction = (
    element: Parameters<typeof tracking.reportSettingsClick>[1],
    includeProvider = false,
    attribution?: EntryAttribution,
    v2Only = false,
    v2Area?: V2Area,
  ) => {
    if (inGenerator) reportCreativeClick('creative_studio', 'asset_create', element, destinationTarget(area), attribution, { v2Only });
    else tracking.reportSettingsClick(area, element, {
      ...(includeProvider && provider ? { provider } : {}),
      ...(attribution ? {
        hook_id: attribution.hookId,
        entry_id: attribution.entryId,
        ...(attribution.studioId ? { studio_id: attribution.studioId } : {}),
        ...(attribution.modality ? { modality: attribution.modality } : {}),
        ...(attribution.gameId ? { game_id: attribution.gameId } : {}),
        ...(attribution.templateId ? { template_id: attribution.templateId } : {}),
      } : {}),
    }, { v2Only, v2Page: area === 'account' ? 'account' : 'settings', ...(v2Area ? { v2Area } : {}) });
  };
  const subscription = useSubscriptionOpener(
    (element, attribution, cardAttributed, clickOptions) => trackAction(element, false, attribution, cardAttributed, clickOptions?.v2Area),
    message => showToast(message, 'error'),
    refreshBilling,
  );
  // Order matters: the event below triggers a plain refresh, so the billing refresh must be issued after it to win.
  useEffect(() => {
    if (previous.current === 'authorizing' && accountState === 'signed-in') {
      if (!inGenerator) notifyProvidersChanged();
      window.dispatchEvent(new Event('motion:account-changed')); showToast(t('Signed in to OpenDesign'), 'info');
    }
    previous.current = accountState;
  }, [accountState, inGenerator, t, showToast]);
  useEffect(() => {
    if (accountState !== 'signed-in') return;
    const billing = refresh(true);
    // The composer replaces its sign-in card when the catalog reloads. Resolve the plan first.
    if (inGenerator) void billing.then(notifyProvidersChanged);
  }, [accountState, inGenerator, refresh]);
  async function action(name: AccountAction, cardAttribution?: EntryAttribution, fallbackEntryId?: string, options?: { v2Area?: V2Area }) {
    const fallbackSignInHook = accountState === 'reauth-required'
      ? 'session_expired_401'
      : inGenerator
        ? 'studio_generate'
        : 'settings_signin';
    const attribution = name === 'login'
      ? resolveSettingsAttribution(cardAttribution ?? consumePendingAttribution('sign_in', fallbackSignInHook, fallbackEntryId))
      : undefined;
    if (name === 'login') lastSignInAttributionRef.current = attribution;
    // Model providers opened by an Agent media request while signed out: the visitor signs in to generate media, which
    // Free and Go cannot do, so a Free/Go sign-in continues to the plans dialog (upgradeIntent.ts).
    if (name === 'login' && attribution?.entryFrom === 'agent_media_signed_out') {
      saveUpgradeIntent({ hookId: 'agent_media_gate', entryId: attribution.entryId,
        ...(attribution.studioId ? { studioId: attribution.studioId } : {}),
        ...(attribution.modality ? { modality: attribution.modality } : {}),
        ...(attribution.gameId ? { gameId: attribution.gameId } : {}) }, 'agent_media_sign_in');
    }
    if (!cardAttribution) trackAction(name === 'login' ? 'sign_in' : name === 'logout' ? 'sign_out' : 'cancel_sign_in', true, attribution, false, options?.v2Area);
    setBusy(true);
    try {
      if (name === 'logout' && await resolvePendingCloudDisklessMode()) {
        try {
          await signOutHostedAccount({ skipProviderRefresh: inGenerator });
        } catch {
          showToast(t('Could not sign out'), 'error');
        }
        return;
      }
      const updated = attribution ? await startAccountLogin(attribution)
        : await gatewayRequest<AccountSummary>('settings/account/' + name, 'POST', {});
      if (!updated) return;
      state.setAccount(updated);
      if (!inGenerator) notifyProvidersChanged();
      window.dispatchEvent(new Event('motion:account-changed'));
    }
    catch (error) { showToast(error instanceof Error ? error.message : t('Could not update account'), 'error'); }
    finally { setBusy(false); }
  }
  const trackBrowserSignIn = () => trackAction('open_browser_signin', false, lastSignInAttributionRef.current);
  return { state, busy, action, subscription, refreshBilling, trackBrowserSignIn };
}

/** Signed out: the multimodal sign-in guide. Otherwise the sign-in status card: browser authorization, expiry, failure, connected. */
export function AccountStatus({ account, busy, action, showToast, renderSignIn, onOpenBrowserSignIn, v2Page = 'account' }: {
  account: AccountSummary; busy: boolean; action: (name: AccountAction, cardAttribution?: EntryAttribution, fallbackEntryId?: string, options?: { v2Area?: V2Area }) => void | Promise<void>; showToast: ShowToast;
  renderSignIn?: () => ReactNode; onOpenBrowserSignIn?: () => void; v2Page?: V2Page;
}) {
  const { t } = useI18n();
  const [linkCopied, setLinkCopied] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const signInGuideEntryIdRef = useRef<string | undefined>(undefined);
  const signedIn = account.state === 'signed-in', pending = account.state === 'authorizing', expired = account.state === 'reauth-required';
  const syncing = pending && account.syncing, failure = !pending && !signedIn ? account.errorCode : undefined;
  const authUrl = pending && !syncing ? account.authorizationUrl : undefined;
  const showSignInGuide = !signedIn && !pending && !expired && !failure;
  const pendingSignInEntryId = showSignInGuide ? peekPendingAttribution('sign_in')?.entryId : undefined;
  if (!showSignInGuide) signInGuideEntryIdRef.current = undefined;
  const signInGuideEntryId = showSignInGuide
    ? (signInGuideEntryIdRef.current ??= pendingSignInEntryId ?? tracking.newTrackingId())
    : undefined;
  const handleSignInGuideEntryIdResolved = useCallback((resolved: string) => {
    if (!pendingSignInEntryId) signInGuideEntryIdRef.current = resolved;
  }, [pendingSignInEntryId]);
  useEffect(() => {
    setLinkCopied(false);
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = undefined;
    }
  }, [authUrl]);
  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);
  const retry = failure === 'setup_failed' || failure === 'connector_unavailable';
  const signInIcon = expired || failure
    ? <RemixIcon name={retry ? 'refresh-line' : 'login-box-line'} size={17} />
    : <span className="om-opendesign-mark" aria-hidden="true" />;
  const signIn = <Button variant="ghost" className="om-button h-auto" data-primary disabled={busy} onClick={() => void action('login', undefined, signInGuideEntryIdRef.current ?? signInGuideEntryId, showSignInGuide ? { v2Area: 'entitlement_gate' } : undefined)}>{signInIcon}{t(retry ? 'Retry' : expired || failure ? 'Sign in again' : 'Sign in with OpenDesign')}</Button>;
  // When the service cannot install the sign-in component itself, this command installs it where the service looks,
  // independent of the terminal's PATH; Retry then finds it without a restart.
  const command = failure === 'connector_unavailable' ? account.connectorInstall?.command : undefined;
  async function copyCommand() {
    try { await navigator.clipboard.writeText(command!); showToast(t('Command copied'), 'info'); }
    catch { showToast(t('Copy failed. Check clipboard permissions and try again.'), 'error'); }
  }
  async function copyAuthorizationUrl() {
    if (!authUrl) return;
    const copied = await copyTextToClipboard(authUrl);
    if (copied) {
      setLinkCopied(true);
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setLinkCopied(false);
        copyTimerRef.current = undefined;
      }, 2500);
      showToast(t('Sign-in link copied'), 'info');
      return;
    }
    setLinkCopied(false);
    showToast(t('Could not copy. Select and copy the text manually.'), 'error');
  }
  // The connector opens the activation page itself; the link is the fallback, and leads only when opening failed.
  const browserLink = authUrl && <a className="om-button" data-primary={account.browserOpened === false || undefined} href={authUrl} target="_blank" rel="noreferrer" onClick={() => (onOpenBrowserSignIn ? onOpenBrowserSignIn() : tracking.reportSettingsClick('account', 'open_browser_signin', {}, { v2Page }))}>{t('Continue in browser')}<RemixIcon name="external-link-line" size={15} /></a>;
  const copyAuthLinkButton = authUrl && <Button variant="ghost" className="om-button h-auto" onClick={() => void copyAuthorizationUrl()}><RemixIcon name={linkCopied ? 'check-line' : 'file-copy-line'} size={15} />{t(linkCopied ? 'Sign-in link copied' : 'Copy sign-in link')}</Button>;
  const modelProvidersEnabled = useCloudFeatureEnabled('modelProviders');
  if (showSignInGuide) return renderSignIn ? renderSignIn() : <SignInGuide action={signIn} entryId={signInGuideEntryId} viewKey={pendingSignInEntryId} onEntryIdResolved={handleSignInGuideEntryIdResolved} v2Page={v2Page} />;
  const signedInSubtitle = modelProvidersEnabled
    ? 'Account models and your own providers can be selected side by side.'
    : 'One account. Your models, together.';
  return <section className="om-card om-account-summary"><div><h2 className="om-subtitle">{t(signedIn ? 'Connected to OpenDesign' : syncing ? 'Finishing sign-in' : pending ? 'Complete sign-in in your browser' : expired ? 'OpenDesign sign-in expired' : 'Sign in to OpenDesign')}</h2><p className="om-muted">{t(signedIn ? signedInSubtitle : expired ? 'Sign in again to keep using your account models, subscription and usage.' : 'Sign in with OpenDesign to sync your models, subscription and usage.')}</p>
    {pending && <p className="om-muted" role="status">{t(syncing ? 'Authorized. Syncing your account…' : account.authorizationUrl ? 'Waiting for browser authorization…' : 'Connecting to OpenDesign. Please wait…')}{account.userCode && !syncing && <strong className="om-account-code">{account.userCode}</strong>}</p>}
    {authUrl && <><p className="om-muted">{t('Or copy this link to open it in another browser:')}</p><pre className="om-code-block" data-account-auth-url>{authUrl}</pre></>}
    {account.error && <p className="om-muted" role="alert">{t(account.error)}</p>}
    {command && <pre className="om-code-block">{command}</pre>}</div>
    <div className="om-settings-actions">{signedIn ? <Button variant="ghost" className="om-button h-auto" onClick={() => void action('logout')} disabled={busy}>{t('Sign out')}</Button> : pending ? <>{browserLink}{copyAuthLinkButton}<Button variant="ghost" className="om-button h-auto" disabled={busy || syncing} onClick={() => void action('cancel')}>{t('Cancel')}</Button></> : expired ? <>{signIn}<Button variant="ghost" className="om-button h-auto" onClick={() => void action('logout')} disabled={busy}>{t('Sign out')}</Button></> : <>{signIn}{command && <Button variant="ghost" className="om-button h-auto" onClick={() => void copyCommand()}>{t('Copy command')}</Button>}{failure === 'credentials_rejected' && <a className="om-button" href={`${GITHUB_REPOSITORY}/issues/new/choose`} target="_blank" rel="noreferrer">{t('Report an issue')}<RemixIcon name="external-link-line" size={15} /></a>}</>}</div>
  </section>;
}

export function AccountSettings({ subscription = false, openProviders, onHome }: {
  subscription?: boolean;
  openProviders: () => void;
  onHome?: () => void;
}) {
  const { t } = useI18n(), toast = useToast(), { state, busy, action, subscription: subscriptionOpener, refreshBilling, trackBrowserSignIn } = useAccountSignIn('account', toast.showToast);
  const cloud = useCloudDisklessMode();
  const modelProvidersEnabled = useCloudFeatureEnabled('modelProviders');
  const visit = useMemo(() => createOfferVisit({ settingsSection: subscription ? 'subscription' : 'account' }), [subscription]);
  const [refreshing, setRefreshing] = useState(false);
  const signedIn = state.account?.state === 'signed-in';
  async function refreshUsage() {
    tracking.reportSettingsClick('account', 'refresh_billing');
    setRefreshing(true);
    try { await refreshBilling(); } finally { setRefreshing(false); }
  }
  const account = state.account as CloudAccountSummary | null;
  const plan = upgradePlan(account);
  const name = account?.user?.name?.trim(), email = account?.user?.email, named = Boolean(name) && name!.toLowerCase() !== email?.toLowerCase();
  const showGuestAvatar = !signedIn;
  const accountKey = `${account?.userId ?? email ?? ''}:${account?.activeWorkspace?.id ?? ''}`;
  return <div className="om-settings-page">
    {onHome && (
      <header className="om-settings-actions">
        <Button type="button" variant="secondary" onClick={onHome} icon={<RemixIcon name="arrow-left-line" size={16} />}>
          {t('Back to home')}
        </Button>
      </header>
    )}
    {state.error ? <SettingsError retry={() => void state.refresh(true)} /> : !account ? <SettingsLoading /> : <>
      <div className="om-account-identity">
        <span className={showGuestAvatar ? 'om-avatar om-account-guest-avatar' : 'om-avatar'}><RemixIcon name="user-3-line" size={showGuestAvatar ? 26 : 36} /></span>
        <h1 className="om-title">{subscription ? t('Subscription & usage') : named ? name : email || t('Your OpenDesign account')}</h1>
        <p className="om-muted">{(subscription || named) && email ? email : t('Your creative workspace, connected.')}</p>
      </div>
      {plan && <SubscriptionGuide kind="upgrade" visit={visit}>
        <MultimodalUpgradeButton visit={visit} subscription={subscriptionOpener} label={t('Upgrade to Plus', undefined, 'subscription offer')} />
      </SubscriptionGuide>}
      {(!subscription || !signedIn) && <AccountStatus account={account} busy={busy} action={action} showToast={toast.showToast} onOpenBrowserSignIn={trackBrowserSignIn}
        renderSignIn={() => <SubscriptionGuide kind="sign-in" visit={visit}>
          <Button variant="plain" title={t('Sign in with OpenDesign')} disabled={busy} onClick={() => void action('login', reportOfferClick(visit, 'sign_in'))}>
            {t('Sign in now')}<RemixIcon name="arrow-right-up-line" size={12} />
          </Button>
        </SubscriptionGuide>} />}
      {subscription ? <>
        <section className="om-settings-section"><div className="om-settings-row"><h2 className="om-subtitle">{t('Subscription & usage')}</h2>{signedIn && <Tooltip label={t('Refresh account')} wrap><IconButton variant="ghost" className="motion-icon-button" aria-label={t('Refresh account')} disabled={refreshing} aria-busy={refreshing} onClick={() => void refreshUsage()} icon={<RemixIcon name={refreshing ? 'loader-4-line' : 'refresh-line'} size={17} className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />} /></Tooltip>}</div>
          {!(signedIn && account.billingUnavailable) && <div className="om-account-metrics"><div className="om-card"><span className="om-muted">{t('Current plan')}</span><h3 className="om-title">{signedIn && account.plan ? account.plan === 'free' ? t('Free plan') : account.plan : '—'}</h3><p className="om-muted">{t(signedIn ? 'Managed by OpenDesign' : 'Sign in to view your plan')}</p></div><div className="om-card"><span className="om-muted">{t('Available balance')}</span><h3 className="om-title">{signedIn && account.balance != null ? formatBalance(account.balance) : '—'}</h3><p className="om-muted">{t(signedIn ? 'Account credits in USD' : 'Sign in to view usage')}</p></div></div>}
          {signedIn && account.billingUnavailable && <div className="om-settings-row"><p className="om-muted">{t(account.billingError?.status === 403 ? "The billing service declined this request. Open Manage subscription to check your plan in OpenDesign." : "Couldn't load your plan and balance. Account models are unaffected and can be used as usual.")}</p><Button variant="ghost" className="om-button h-auto" disabled={refreshing} aria-busy={refreshing} onClick={() => void refreshUsage()}><RemixIcon name={refreshing ? 'loader-4-line' : 'refresh-line'} size={15} className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />{t('Refresh')}</Button></div>}
          {signedIn && plan !== 'free' && <>{subscriptionOpener.button('manage_subscription')}{!plan && subscriptionOpener.link}</>}
        </section>
      </> : <>
        {modelProvidersEnabled && (
          <section className="om-card om-settings-row">
            <div className="om-account-models-copy">
              <h2 className="om-subtitle">{t('Your models, your choice')}</h2>
              <p className="om-muted" data-quiet>{t('Use account models or connect your own API keys. Choose a default for each capability.')}</p>
            </div>
            <Button variant="ghost" className="om-button h-auto" onClick={openProviders}>{t('Model providers')}<RemixIcon name="arrow-right-line" size={15} /></Button>
          </section>
        )}
        {cloud && signedIn && Boolean(account?.patAuthEnabled) && <WorkspaceTokens key={accountKey} showToast={toast.showToast} />}
      </>}
    </>}
    <StudioToastViewport {...toast} />
  </div>;
}

function WorkspaceTokens({ showToast }: { showToast: ShowToast }) {
  const { t } = useI18n();
  const mounted = useRef(true);
  const latestRead = useRef(0);
  const [tokens, setTokens] = useState<PersonalAccessTokenRecord[] | null>(null);
  const [tokensError, setTokensError] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenExpiryDays, setTokenExpiryDays] = useState('90');
  const [creatingToken, setCreatingToken] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [createdToken, setCreatedToken] = useState<{ token: string; name: string } | null>(null);

  async function loadTokens() {
    if (!mounted.current) return;
    const request = ++latestRead.current;
    try {
      const response = await gatewayRequest<{ tokens: PersonalAccessTokenRecord[] }>('tokens');
      if (request !== latestRead.current) return;
      setTokens(Array.isArray(response.tokens) ? response.tokens : []);
      setTokensError(false);
    } catch {
      if (request === latestRead.current) setTokensError(true);
    }
  }

  useMountEffect(() => {
    mounted.current = true;
    void loadTokens();
    return () => {
      mounted.current = false;
      latestRead.current++;
    };
  });

  function notify(message: string, tone: 'info' | 'error') {
    if (mounted.current) showToast(message, tone);
  }

  async function createToken(event: FormEvent) {
    event.preventDefault();
    const trimmed = tokenName.trim();
    if (!trimmed) {
      notify(t('Enter a name for this token'), 'error');
      return;
    }
    setCreatingToken(true);
    try {
      const expiresInDays = tokenExpiryDays === 'never' ? null : Number(tokenExpiryDays);
      // Omit explicit `scopes` so `createPat()` intersects DEFAULT_PAT_SCOPES with the user's live workspace role.
      const response = await gatewayRequest<{
        id?: string;
        name?: string;
        token: string;
        scopes?: string[];
        record?: PersonalAccessTokenRecord;
      }>('tokens', 'POST', {
        name: trimmed,
        expiresInDays,
      });
      if (!mounted.current) return;
      setCreatedToken({ token: response.token, name: response.name ?? response.record?.name ?? trimmed });
      setTokenName('');
      await loadTokens();
      notify(t('Personal access token created'), 'info');
    } catch (error) {
      notify(error instanceof Error ? error.message : t('Could not create token'), 'error');
    } finally {
      setCreatingToken(false);
    }
  }

  async function revokeToken(id: string) {
    setRevokingId(id);
    try {
      await gatewayRequest(`tokens/${encodeURIComponent(id)}`, 'DELETE');
      await loadTokens();
      notify(t('Token revoked'), 'info');
    } catch (error) {
      notify(error instanceof Error ? error.message : t('Could not revoke token'), 'error');
    } finally {
      setRevokingId(null);
    }
  }

  async function copyCreatedToken() {
    if (!createdToken) return;
    const copied = await copyTextToClipboard(createdToken.token);
    if (copied) notify(t('Token copied'), 'info');
    else notify(t('Could not copy token'), 'error');
  }

  const activeTokens = (tokens ?? []).filter(item => !item.revokedAt);

  return (
    <section id="account-tokens" className="om-settings-section" aria-label={t('Personal access tokens')}>
      <div className="om-settings-row">
        <div>
          <h2 className="om-subtitle">{t('Personal access tokens')}</h2>
          <p className="om-muted">{t('Use a Bearer token to connect external MCP Agents or evaluation runners when OAuth 2.1 is unavailable.')}</p>
        </div>
        <Tooltip label={t('Refresh tokens')} wrap>
          <IconButton
            variant="ghost"
            className="motion-icon-button"
            aria-label={t('Refresh tokens')}
            onClick={() => void loadTokens()}
            icon={<RemixIcon name="refresh-line" size={17} />}
          />
        </Tooltip>
      </div>

      {createdToken && (
        <div className="om-card om-card-stack" role="status" data-pat-created="true">
          <div className="om-settings-row">
            <strong>{t('Copy your new token now')} · {createdToken.name}</strong>
            <div className="om-settings-actions">
              <Button variant="ghost" className="om-button h-auto" data-primary onClick={() => void copyCreatedToken()}>
                <RemixIcon name="file-copy-line" size={15} />{t('Copy token')}
              </Button>
              <IconButton
                variant="ghost"
                className="motion-icon-button"
                aria-label={t('Dismiss')}
                onClick={() => setCreatedToken(null)}
                icon={<RemixIcon name="close-line" size={16} />}
              />
            </div>
          </div>
          <p className="om-muted">{t('For security, this token is shown once and cannot be retrieved later.')}</p>
          <code className="om-inset">{createdToken.token}</code>
        </div>
      )}

      <form className="om-card om-card-stack" onSubmit={event => void createToken(event)}>
        <div className="om-settings-row">
          <label className="om-label" style={{ flex: 1 }}>
            {t('Token name')}
            <span className="om-field">
              <input
                type="text"
                value={tokenName}
                onChange={event => setTokenName(event.target.value)}
                placeholder={t('e.g. Cursor laptop or CI runner')}
                aria-label={t('Token name')}
                maxLength={80}
              />
            </span>
          </label>
          <div className="om-label">
            {t('Expiration')}
            <Select
              label={t('Expiration')}
              value={tokenExpiryDays}
              onCommit={setTokenExpiryDays}
              options={[
                { value: '30', label: t('30 days') },
                { value: '90', label: t('90 days') },
                { value: '365', label: t('1 year') },
                { value: 'never', label: t('No expiration') },
              ]}
            />
          </div>
        </div>
        <div className="om-settings-row">
          <span className="om-muted">{t('Scopes')}: {DEFAULT_PAT_SCOPES.join(', ')}</span>
          <Button variant="ghost" className="om-button h-auto" data-primary type="submit" disabled={creatingToken || !tokenName.trim()}>
            <RemixIcon name="lock-line" size={15} />
            {t(creatingToken ? 'Creating token…' : 'Create token')}
          </Button>
        </div>
      </form>

      <div className="om-card om-card-stack">
        {tokensError ? (
          <p className="om-muted">{t('Could not load personal access tokens.')}</p>
        ) : tokens === null ? (
          <p className="om-muted">{t('Loading tokens…')}</p>
        ) : activeTokens.length === 0 ? (
          <p className="om-muted">{t('No active personal access tokens yet.')}</p>
        ) : (
          activeTokens.map(item => (
            <div className="om-preference-row" key={item.id}>
              <div>
                <strong>{item.name}</strong>
                <p className="om-muted">
                  <code>{item.tokenPrefix}…</code> · {t('Created')} {formatTokenDate(item.createdAt)} · {t('Expires')} {item.expiresAt ? formatTokenDate(item.expiresAt) : t('Never')}
                  {item.lastUsedAt ? ` · ${t('Last used')} ${formatTokenDate(item.lastUsedAt)}` : ''}
                </p>
              </div>
              <Button
                variant="ghost"
                className="om-button h-auto"
                disabled={revokingId === item.id}
                onClick={() => void revokeToken(item.id)}
              >
                {t(revokingId === item.id ? 'Revoking…' : 'Revoke')}
              </Button>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

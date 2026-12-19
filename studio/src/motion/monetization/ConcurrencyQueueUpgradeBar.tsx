import { Button } from 'open-design-ui/button';
import { useMemo } from 'react';
import { resolvePlanConcurrencySlotCap } from '../../../../shared/monetization-gate';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useAccountSummary } from '../AccountSettings';
import { readAccountPlan } from '../entitlementAttribution';
import { openConcurrencyGate, type MonetizationGateRequest } from './monetizationGateBus';
import './concurrencyQueueUpgradeBar.css';

export interface ConcurrencyQueueJobLike {
  readonly state: string;
  readonly stage?: string;
  readonly phase?: string;
  readonly queueReason?: 'concurrency_limit' | 'server_busy';
  readonly concurrencyLimit?: number;
  readonly provider?: string | null;
  readonly model?: { readonly provider?: string | null } | string | null;
}

export interface ConcurrencyQueueBannerState {
  readonly activeCount: number;
  readonly queuedCount: number;
  readonly limitCount: number;
  readonly canUpgrade: boolean;
}

const UPGRADEABLE_CONCURRENCY_PLANS = new Set<string>([
  'free',
  'team_basic',
  'go',
  'team_go',
  'plus',
  'team_plus',
]);

const TOP_CONCURRENCY_PLANS = new Set<string>([
  'pro',
  'max',
  'ultra',
  'enterprise',
  'team_pro',
  'team_max',
  'team_ultra',
  'team_enterprise',
]);

const MIN_PLAN_CONCURRENCY_SLOTS = resolvePlanConcurrencySlotCap('free');

export { resolvePlanConcurrencySlotCap };

function normalizePlanTier(plan: string | null | undefined): string {
  return (plan ?? '').trim().toLowerCase();
}

function isKnownConcurrencyPlan(plan: string | null | undefined): boolean {
  const normalized = normalizePlanTier(plan);
  return UPGRADEABLE_CONCURRENCY_PLANS.has(normalized) || TOP_CONCURRENCY_PLANS.has(normalized);
}

/**
 * Fail-closed plan check: returns `true` ONLY when the account is confirmed on an
 * upgradeable OpenDesign tier (`free`, `go`, `plus`, and their team equivalents).
 * Missing, unhydrated, `unknown`, `cloud`, `team`, or top-tier plans return `false`.
 */
export function isPlanConcurrencyUpgradeable(plan: string | null | undefined): boolean {
  const normalized = normalizePlanTier(plan);
  if (!normalized) return false;
  return UPGRADEABLE_CONCURRENCY_PLANS.has(normalized);
}

function extractQueueJobProvider(job: ConcurrencyQueueJobLike): string | null | undefined {
  if (job.provider) return job.provider;
  if (typeof job.model === 'string') {
    const colonIdx = job.model.indexOf(':');
    return colonIdx > 0 ? job.model.slice(0, colonIdx) : undefined;
  }
  return job.model?.provider;
}

function isOpenDesignQueueJob(job: ConcurrencyQueueJobLike): boolean {
  const provider = extractQueueJobProvider(job);
  return (
    !provider
    || provider === 'account'
    || provider === 'opendesign'
    || provider === 'opendesign_gateway'
    || provider === 'amr_media'
  );
}

function isExplicitConcurrencyQueuedJob(job: ConcurrencyQueueJobLike): boolean {
  return (
    job.queueReason === 'concurrency_limit'
    || job.stage === 'queued_concurrency'
    || job.phase === 'queued_concurrency'
  );
}

function findReportedConcurrencyLimit(jobs: readonly ConcurrencyQueueJobLike[]): number | undefined {
  const raw = jobs.find(
    job => typeof job.concurrencyLimit === 'number' && Number.isFinite(job.concurrencyLimit) && job.concurrencyLimit >= 1,
  )?.concurrencyLimit;
  return raw !== undefined ? Math.floor(raw) : undefined;
}

/**
 * Necessary-condition precheck before triggering on-demand account summary hydration:
 * avoids network fetches when idle or when a single ordinary job is queued without
 * concurrency-limit signals or saturated slots.
 */
export function hasPotentialConcurrencyQueue(jobs: readonly ConcurrencyQueueJobLike[]): boolean {
  const openDesignJobs = jobs.filter(isOpenDesignQueueJob);
  const queuedJobs = openDesignJobs.filter(job => job.state === 'queued');
  if (queuedJobs.length === 0) return false;

  const explicitConcurrencyQueued = queuedJobs.some(isExplicitConcurrencyQueuedJob);
  const allExplicitServerBusy = queuedJobs.every(job => job.queueReason === 'server_busy');
  if (allExplicitServerBusy && !explicitConcurrencyQueued) return false;
  if (explicitConcurrencyQueued) return true;

  const runningCount = openDesignJobs.filter(job => job.state === 'running').length;
  const minLimit = findReportedConcurrencyLimit(openDesignJobs) ?? MIN_PLAN_CONCURRENCY_SLOTS;
  return runningCount >= minLimit;
}

/**
 * Pure detector for when active + queued media jobs are waiting on the account's plan
 * concurrency limit (e.g. 9 videos fired in 1 turn where 3–4 run and 5–6 queue).
 * Returns `null` when nothing is queued or when queueing is caused purely by an upstream 503 outage.
 */
export function resolveConcurrencyQueueBannerState(
  jobs: readonly ConcurrencyQueueJobLike[],
  plan: string | null | undefined,
): ConcurrencyQueueBannerState | null {
  const openDesignJobs = jobs.filter(isOpenDesignQueueJob);
  const queuedJobs = openDesignJobs.filter(job => job.state === 'queued');
  if (queuedJobs.length === 0) return null;

  const runningJobs = openDesignJobs.filter(job => job.state === 'running');
  const explicitConcurrencyQueued = queuedJobs.some(isExplicitConcurrencyQueuedJob);
  const allExplicitServerBusy = queuedJobs.every(job => job.queueReason === 'server_busy');
  if (allExplicitServerBusy && !explicitConcurrencyQueued) {
    return null;
  }

  const reportedLimit = findReportedConcurrencyLimit(openDesignJobs);
  const knownPlan = isKnownConcurrencyPlan(plan);
  const inferredLimit = reportedLimit ?? (knownPlan ? resolvePlanConcurrencySlotCap(plan) : undefined);
  const slotSaturated = inferredLimit !== undefined && runningJobs.length >= inferredLimit;

  if (!explicitConcurrencyQueued && !slotSaturated) {
    return null;
  }

  const limitCount = inferredLimit ?? Math.max(1, runningJobs.length || MIN_PLAN_CONCURRENCY_SLOTS);

  return {
    activeCount: runningJobs.length,
    queuedCount: queuedJobs.length,
    limitCount,
    canUpgrade: isPlanConcurrencyUpgradeable(plan),
  };
}

export interface ConcurrencyQueueUpgradeBarProps {
  readonly jobs: readonly ConcurrencyQueueJobLike[];
  readonly pageName?: MonetizationGateRequest['pageName'];
  readonly studioId?: string;
  /** Optional explicit plan override for deterministic tests / previews. */
  readonly planOverride?: string | null;
}

export function ConcurrencyQueueUpgradeBar({
  jobs,
  pageName = 'creative_studio',
  studioId,
  planOverride,
}: ConcurrencyQueueUpgradeBarProps) {
  const { t } = useI18n();
  const shouldHydrateAccount = useMemo(
    () => planOverride === undefined && hasPotentialConcurrencyQueue(jobs),
    [jobs, planOverride],
  );
  const { account } = useAccountSummary({
    enabled: planOverride === undefined,
    eager: shouldHydrateAccount,
  });
  const effectivePlan = useMemo(() => {
    if (planOverride !== undefined) return planOverride;
    if (account?.state !== 'signed-in' || account.billingUnavailable) return null;
    return readAccountPlan(account) ?? null;
  }, [account, planOverride]);

  const banner = useMemo(
    () => resolveConcurrencyQueueBannerState(jobs, effectivePlan),
    [jobs, effectivePlan],
  );

  if (!banner || !banner.canUpgrade) return null;

  const summaryText = banner.activeCount > 0
    ? t('{active} running · {queued} queued on current plan', {
        active: banner.activeCount,
        queued: banner.queuedCount,
      })
    : t('{queued} queued for an available plan slot', {
        queued: banner.queuedCount,
      });

  function handleUpgrade() {
    if (!banner) return;
    openConcurrencyGate({
      reason: 'concurrency_limit',
      pageName,
      ...(studioId ? { studioId } : {}),
      activeCount: Math.max(banner.activeCount, banner.limitCount),
      limitCount: banner.limitCount,
      hookId: 'concurrency_gate_upgrade',
    });
  }

  return (
    <div
      className="om-concurrency-queue-bar"
      role="status"
      aria-live="polite"
      data-testid="concurrency-queue-upgrade-bar"
    >
      <div className="om-concurrency-queue-bar__main">
        <span className="om-concurrency-queue-bar__icon" aria-hidden="true">
          <RemixIcon name="stack-line" size={14} />
        </span>
        <span className="om-concurrency-queue-bar__text">{summaryText}</span>
      </div>
      <Button
        variant="plain"
        className="om-concurrency-queue-bar__cta"
        data-testid="concurrency-queue-upgrade-cta"
        onClick={handleUpgrade}
      >
        <RemixIcon name="flashlight-line" size={13} />
        <span>{t('Upgrade for parallel speed')}</span>
      </Button>
    </div>
  );
}

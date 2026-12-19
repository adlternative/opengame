import { Button } from 'open-design-ui/button';
import type { GenerationJob, Modality } from '../../../../shared/gateway';
import { cleanBillingUrl } from '../../../../shared/product-identity';
import { useI18n } from '../../i18n/I18n';
import { isDesktopApp, openExternalUrl } from '../../utils/platformHost';
import { buildCloudSubscriptionUrl, getHostedSubscriptionAccount } from '../accountOffer';
import { useCloudWebMode } from '../entitlementModalBus';
import { jobErrorCode } from '../jobErrors';
import { newTrackingId, reportEntitlementGateClick } from '../pageTracking';
import type { Fields } from '../reporting';
import { useOptionalWorkspaceChrome } from '../WorkspaceChromeContext';
import { detectMonetizationGateFromError, failureCardHookId, openMonetizationGate } from './monetizationGateBus';

export function resolveFailureCardGate(
  job: Pick<GenerationJob, 'state' | 'error' | 'errorCode' | 'result' | 'modality' | 'model'>,
  context: {
    pageName: NonNullable<Fields<'surface_view'>['page_name']>;
    studioId?: string;
    fallbackModality?: Modality;
  },
) {
  if (job.state !== 'failed') return null;
  const modality: Modality =
    job.modality === 'image' || job.modality === 'video' || job.modality === 'audio'
      ? job.modality
      : (context.fallbackModality ?? 'image');
  const code = jobErrorCode(job);
  const gate = detectMonetizationGateFromError(
    { code, message: !code || code === 'rate_limited' ? job.error : undefined },
    {
      pageName: context.pageName,
      studioId: context.studioId,
      modality,
      provider: job.model.provider,
    },
  );
  if (!gate) return null;
  return {
    gate,
    modality,
    hookId: gate.reason === 'quota_exceeded' ? 'failure_card_tier_upgrade' as const : failureCardHookId(gate),
  };
}

export function FailureCardGateButton({
  job,
  pageName = 'creative_studio',
  studioId,
  fallbackModality,
  variant = 'plain',
  className,
  onRetryJob,
  onOpenBilling,
}: {
  job: GenerationJob;
  pageName?: NonNullable<Fields<'surface_view'>['page_name']>;
  studioId?: string;
  fallbackModality?: Modality;
  variant?: 'plain' | 'ghost';
  className?: string;
  onRetryJob?: (job: GenerationJob) => void | Promise<unknown>;
  onOpenBilling?: () => void;
}) {
  const { t } = useI18n();
  const cloudWeb = useCloudWebMode();
  const chrome = useOptionalWorkspaceChrome();
  const openBilling = onOpenBilling ?? chrome?.openSubscriptionSettings ?? chrome?.openAccountSettings;
  const resolved = resolveFailureCardGate(job, { pageName, studioId, fallbackModality });
  if (!resolved) return null;
  const { gate, modality, hookId } = resolved;
  const billingOverdue = gate.reason === 'billing_past_due';
  const balanceLow = gate.reason === 'insufficient_balance';
  const effectiveStudioId = studioId ?? (modality === 'video' ? 'video' : modality === 'audio' ? 'sound' : 'image');

  return (
    <Button
      type="button"
      variant={variant}
      className={className}
      data-monetization-gate={gate.kind}
      onClick={() => {
        const entryId = newTrackingId();
        reportEntitlementGateClick(pageName, billingOverdue ? 'view_billing' : 'open_pricing', hookId, {
          entry_id: entryId,
          studio_id: effectiveStudioId,
          modality,
        });
        if (billingOverdue) {
          if (openBilling) openBilling();
          else if (cloudWeb && !isDesktopApp() && getHostedSubscriptionAccount()?.authMode !== 'dev') {
            const url = buildCloudSubscriptionUrl(
              { hookId, entryId, studioId: effectiveStudioId, modality },
              getHostedSubscriptionAccount(),
              { requireAuth: true },
            );
            const page = window.open(url, '_blank');
            if (page) page.opener = null;
          } else {
            void openExternalUrl(cleanBillingUrl('d')).catch(() => {});
          }
          return;
        }
        openMonetizationGate({
          ...gate,
          studioId: effectiveStudioId,
          entryId,
          hookId,
          mediaFailure: true,
          ...(onRetryJob ? { onRecovered: () => onRetryJob(job) } : {}),
        });
      }}
    >
      {billingOverdue ? t('View billing') : balanceLow ? t('Top up credits') : t('Upgrade plan')}
    </Button>
  );
}

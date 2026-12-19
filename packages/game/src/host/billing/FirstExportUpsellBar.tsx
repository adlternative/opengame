import { useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { RemixIcon } from '../../../../../studio/src/icons/RemixIcons';
import { getGameHost } from '../binding.ts';
import { planMediaEntitlement } from '../../../../../shared/account-plan.ts';
import { gameAccount } from '../account/index.ts';
import { useAccountSummary } from '../account/runtime.ts';
import { newCampaignEntryId } from './campaignAttribution.ts';
import { openBalanceGate } from './gates.ts';

// Dismissal survives panel remounts without retaining a user identifier or writing browser storage.
const dismissed = new WeakSet<AbortSignal>();

export function FirstExportUpsellBar({ studioId, className }: { studioId: 'game'; className?: string }) {
  const { t } = getGameHost().i18n.useI18n();
  const { account } = useAccountSummary();
  const store = gameAccount();
  const [entryId] = useState(newCampaignEntryId);
  const lifetime = store.lifetime();
  const [hidden, setHidden] = useState<AbortSignal>();
  function dismiss() {
    dismissed.add(lifetime);
    setHidden(lifetime);
  }
  if (hidden === lifetime || dismissed.has(lifetime) || account?.state !== 'signed-in' || account.billingUnavailable ||
      planMediaEntitlement(account.plan) !== 'not-included') return null;

  return (
    <div className={['om-control-row', className].filter(Boolean).join(' ')} role="status" data-testid="first-export-upsell-bar">
      <div className="om-label">
        <strong>{t('Upgrade to Plus to unlock AI game art, SFX & music')}</strong>
        <span className="om-muted">{t('Includes 20 concurrent tasks and hosted multimodal models.')}</span>
      </div>
      <div className="om-control-row">
        <Button type="button" size="sm" variant="primary" onClick={() => openBalanceGate({
          reason: 'plan_not_included', hookId: 'export_done_upsell', studioId, entryId,
        })}>
          <RemixIcon name="sparkling-line" size={13} />
          {t('Upgrade to Plus')}
        </Button>
        <IconButton type="button" size="sm" variant="plain" aria-label={t('Dismiss')}
          icon={<RemixIcon name="close-line" size={14} />} onClick={dismiss} />
      </div>
    </div>
  );
}

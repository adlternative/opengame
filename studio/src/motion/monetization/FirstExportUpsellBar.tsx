import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { planMediaEntitlement } from '../../../../shared/account-plan';
import type { AccountSummary } from '../../../../shared/provider-directory';
import type { CreativePage } from '../exploreTracking';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { useV2RouteContext } from '../../router/V2RouteContext';
import { useAccountSummary } from '../AccountSettings';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation } from '../swrCache';
import { newCampaignEntryId } from '../campaignAttribution';
import { templateTrackingIds } from '../entitlementAttribution';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../pageTracking';
import { isTrackingV2Protocol, trackV2ElementClicked, trackV2ElementViewedWithEntryId } from '../trackingV2';
import { openBalanceGate } from './monetizationGateBus';

const DISMISSED_KEY_PREFIX = 'opengame.first-export-upsell.dismissed.v1:';
const dismissedAccountsInMemory = new Set<string>();
const dismissalListeners = new Set<() => void>();
subscribePrivateStorageInvalidation(() => {
  dismissedAccountsInMemory.clear();
  for (const listener of dismissalListeners) listener();
});

function accountDismissalKey(account?: AccountSummary | null): string {
  if (!account || account.state !== 'signed-in') return 'anonymous';
  const appUserId = (account as AccountSummary & { appUserId?: string | null }).appUserId?.trim();
  const raw = appUserId || account.user?.email?.trim().toLowerCase() || account.user?.name?.trim().toLowerCase();
  return raw || 'signed-in';
}

function readDismissed(accountKey: string): boolean {
  if (dismissedAccountsInMemory.has(accountKey)) return true;
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(`${DISMISSED_KEY_PREFIX}${accountKey}`) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(accountKey: string): void {
  dismissedAccountsInMemory.add(accountKey);
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(`${DISMISSED_KEY_PREFIX}${accountKey}`, '1');
  } catch {
    // Keep in-memory dismissal when storage is unavailable.
  }
  for (const listener of dismissalListeners) listener();
}

/** Test hook: reset all per-account dismissal state. */
export function resetFirstExportUpsellDismissal(): void {
  dismissedAccountsInMemory.clear();
  try {
    if (typeof window !== 'undefined') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(DISMISSED_KEY_PREFIX)) keysToRemove.push(key);
      }
      for (const key of keysToRemove) window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage failures in restricted environments.
  }
  for (const listener of dismissalListeners) listener();
}

const STUDIO_COPY: Record<'motion' | 'game' | 'design', { title: string; subtitle: string }> = {
  motion: {
    title: 'Upgrade to Plus to unlock hosted image, video & audio generation',
    subtitle: 'Includes 20 concurrent tasks and 30+ flagship models.',
  },
  game: {
    title: 'Upgrade to Plus to unlock AI game art, SFX & music',
    subtitle: 'Includes 20 concurrent tasks and hosted multimodal models.',
  },
  design: {
    title: 'Upgrade to Plus to unlock flagship models & cloud deploys',
    subtitle: 'Includes hosted image generation and 3 cloud deploys/mo.',
  },
};

export interface FirstExportUpsellBarProps {
  studioId: 'motion' | 'game' | 'design';
  pageName?: CreativePage;
  className?: string;
}

/**
 * Lightweight inline bar shown once per account after a Free/Go user's first export or deliverable.
 * Never blocks download/play actions, stays silent for Plus+ accounts, and syncs dismissal across mounted bars.
 */
export function FirstExportUpsellBar({
  studioId,
  pageName = 'creative_studio',
  className,
}: FirstExportUpsellBarProps) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const accountKey = accountDismissalKey(account);
  const storageEpoch = getPrivateStorageEpoch();
  const [dismissed, setDismissed] = useState(() => readDismissed(accountKey));
  const [entryId, setEntryId] = useState<string>(newCampaignEntryId);
  const entryIdRef = useRef(entryId);
  entryIdRef.current = entryId;
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(pageName) });
  const viewedAccountRef = useRef<string | null>(null);

  useEffect(() => {
    const sync = () => setDismissed(readDismissed(accountKey));
    sync();
    dismissalListeners.add(sync);
    return () => {
      dismissalListeners.delete(sync);
    };
  }, [accountKey]);

  const eligible = Boolean(
    !dismissed
      && account?.state === 'signed-in'
      && !account.billingUnavailable
      && planMediaEntitlement(account.plan) === 'not-included',
  );

  useEffect(() => {
    if (!eligible || routeCtx.suppressed || viewedAccountRef.current === accountKey) return;
    viewedAccountRef.current = accountKey;
    const v2Result = trackV2ElementViewedWithEntryId(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'artifact_upgrade',
        entry_id: entryIdRef.current,
        ...templateTrackingIds(),
      },
      { studio: studioId, viewKey: `first_export_upsell_bar:${studioId}` },
    );
    const effectiveEntryId =
      v2Result?.status === 'duplicate' && v2Result.entryId ? v2Result.entryId : entryIdRef.current;
    if (effectiveEntryId !== entryIdRef.current) {
      entryIdRef.current = effectiveEntryId;
      setEntryId(effectiveEntryId);
    }
    reportEntitlementGateView(pageName, 'export_done_upsell', {
      studio_id: studioId,
      entry_id: effectiveEntryId,
    });
  }, [eligible, routeCtx.suppressed, routeCtx.page, routeCtx.scene, accountKey, pageName, studioId]);

  if (!eligible) return null;

  const copy = STUDIO_COPY[studioId];

  function handleUpgrade() {
    const clickedId = entryIdRef.current;
    reportEntitlementGateClick(pageName, 'open_pricing', 'export_done_upsell', {
      studio_id: studioId,
      entry_id: clickedId,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'upgrade',
        hook_id: 'artifact_upgrade',
        entry_id: clickedId,
        ...templateTrackingIds(),
      },
      { studio: studioId },
    );
    openBalanceGate({
      reason: 'plan_not_included',
      pageName,
      studioId,
      modality: 'all',
      entryId: clickedId,
      hookId: 'export_done_upsell',
    });
    if (typeof isTrackingV2Protocol !== 'function' || !isTrackingV2Protocol()) {
      setEntryId(newCampaignEntryId());
    }
  }

  function handleDismiss() {
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'dismiss',
        hook_id: 'artifact_upgrade',
        entry_id: entryIdRef.current,
        ...templateTrackingIds(),
      },
      { studio: studioId },
    );
    if (isCurrentPrivateStorageEpoch(storageEpoch)) writeDismissed(accountKey);
  }

  return (
    <div
      className={className}
      role="status"
      data-testid="first-export-upsell-bar"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        padding: '8px 10px',
        marginTop: '8px',
        borderRadius: 'var(--motion-radius-lg, 10px)',
        background: 'var(--motion-inset)',
        border: '1px solid var(--motion-border-subtle)',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: '1 1 200px' }}>
        <strong style={{ fontSize: 'var(--motion-text-sm, 12px)', color: 'var(--motion-text)' }}>
          {t(copy.title)}
        </strong>
        <span style={{ fontSize: 'var(--motion-text-xs, 11px)', color: 'var(--motion-muted)' }}>
          {t(copy.subtitle)}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
        <Button size="sm" variant="primary" type="button" onClick={handleUpgrade}>
          <RemixIcon name="sparkling-line" size={13} />
          {t('Upgrade to Plus')}
        </Button>
        <IconButton
          size="sm"
          variant="plain"
          type="button"
          aria-label={t('Dismiss')}
          onClick={handleDismiss}
          icon={<RemixIcon name="close-line" size={14} />}
        />
      </div>
    </div>
  );
}

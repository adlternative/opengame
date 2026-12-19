import { useState, type MouseEvent } from 'react';
import { MenuItem } from '../components/ui/Menu';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import type { CreativePage } from './exploreTracking';
import type { AccountSummary } from '../../../shared/provider-directory';
import { useAccountSummary } from './AccountSettings';
import { markExternalCheckoutPending, useCloudWebMode } from './entitlementModalBus';
import { isDesktopApp } from '../utils/platformHost';
import { campaignPricingHref, campaignPricingUrl, newCampaignEntryId, pricingLinkTargetProps, productCampaignSource, useBlackFridayActive } from './campaignAttribution';
import { templateTrackingIds } from './entitlementAttribution';
import { trackMotion } from './tracking';
import { trackV2ElementClicked } from './trackingV2';
import { mapCreativePageToV2Page } from '../router/routeRegistry';
import { useV2RouteContext } from '../router/V2RouteContext';
import { routeUpgradeClick, type UpgradeDestination } from './upgradeRouting';
import { isUltraPlanTier } from './yearEndFlagships';
import { interactionMethod, reportYearEndClick, reportYearEndView, reportYearEndViewV2, useYearEndExposure, yearEndExposureKey, yearEndFields } from './yearEndTracking';
import styles from './BalanceEntry.module.css';
import { formatBalance } from './balanceFormat';

export { formatBalance };

/** The plan's display name: `free` becomes the Free plan; other tiers are capitalised, as the account service names them. */
export function planLabel(plan: string, t: (message: string, values?: Record<string, string | number>) => string) {
  const name = plan.trim();
  if (!name || name.toLowerCase() === 'free') return t('Free plan');
  return t('{plan} plan', { plan: name.charAt(0).toUpperCase() + name.slice(1) });
}

/** Share of the Design Plan quota left, 0–1, from the account's tightest quota window; null when there is none. */
export function quotaShare(quota?: AccountSummary['quota']) {
  if (!quota || !Number.isFinite(quota.remainingPercent)) return null;
  return Math.min(1, Math.max(0, quota.remainingPercent / 100));
}

/** A full 360-degree circle round the avatar, clockwise from 12 o'clock. */
const OUTLINE = 'M15 1.5 A13.5 13.5 0 1 1 14.999 1.5';
/** Maximum visual arc length so rounded stroke caps leave a crisp 12 o'clock track notch instead of welding shut. */
const MAX_VISUAL_ARC = 94;

/** Remaining plan credits as a full-circle progress ring round the avatar; laid over it, the ring adds no size of its own. */
export function BalanceRing({ share }: { share: number }) {
  const percent = Math.round(share * 100);
  const low = share <= 0.25;
  const visualArc = Math.min(percent, MAX_VISUAL_ARC);
  const dashOffset = percent > MAX_VISUAL_ARC ? -(100 - MAX_VISUAL_ARC) / 2 : undefined;
  return <svg className={styles.ring} viewBox="0 0 30 30" aria-hidden="true" data-share={percent} data-low={low || undefined}>
    <path className={styles.ringTrack} d={OUTLINE} pathLength={100} />
    {percent > 0 && <path className={styles.ringFill} data-low={low || undefined} d={OUTLINE} pathLength={100} strokeDasharray={`${visualArc} 100`} strokeDashoffset={dashOffset} />}
  </svg>;
}

/** Signed-in header avatar: a round initial concentrically framed by the remaining-credits ring. */
export function AccountAvatar({ initial, share }: { initial?: string; share: number | null }) {
  return <>
    {share !== null && <BalanceRing share={share} />}
    <span className={styles.face}>{initial}</span>
  </>;
}

/**
 * Account menu row: with a Design Plan quota, how much of it is left as a percentage and a bar, the wallet balance
 * below; without one, the wallet balance left. Opens Subscription & usage.
 */
export function BalanceMenuItem({ balance, quota, trackingPage, openUsage }: { balance: string | null; quota?: AccountSummary['quota']; trackingPage?: CreativePage; openUsage: () => void }) {
  const { t } = useI18n();
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(trackingPage) });
  const share = quotaShare(quota), wallet = balance === null ? null : formatBalance(balance);
  if (share === null && wallet === null) return null;
  const lowQuota = share !== null && share <= 0.25;
  const percent = share === null ? null : `${Math.round(share * 100)}%`;
  const label = percent ? t('Plan quota') : t('Available balance'), left = percent ?? wallet!;
  function open(event: MouseEvent) {
    if (trackingPage) {
      void trackMotion('ui_click', { page_name: trackingPage, area: 'header', element: 'open_balance', interaction_method: event.detail === 0 ? 'keyboard' : 'pointer' });
      trackV2ElementClicked({
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'header',
        element: 'manage_subscription',
        nav_target: 'account',
        ...templateTrackingIds(),
      });
    }
    openUsage();
  }
  return <MenuItem className={styles.item} onClick={open} aria-label={`${label} · ${t('Remaining')} ${left}${percent && wallet ? ` · ${t('Available balance')} ${wallet}` : ''}`}>
    <span className={styles.row}>
      <span>{label}</span>
      <span className={styles.left} data-low={lowQuota || undefined}>{t('Remaining')} {left}<RemixIcon name="arrow-right-s-line" size={14} /></span>
    </span>
    {share !== null && <span className={styles.meter} aria-hidden="true"><span className={styles.fill} data-low={lowQuota || undefined} style={{ width: `${Math.round(share * 100)}%` }} /></span>}
    {percent && wallet && <span className={styles.wallet}>{t('Available balance')} {wallet}</span>}
  </MenuItem>;
}

/** Account menu Year-End promo / low-quota nudge row (suppressed for Ultra subscribers and outside campaigns). */
export function YearEndAccountMenuItem({
  plan,
  billingInterval,
  share,
  trackingPage,
  onCheckout,
}: {
  plan?: string | null;
  billingInterval?: 'month' | 'year';
  share: number | null;
  trackingPage?: CreativePage;
  /** Arms the checkout-return refresh in the always-mounted account chrome: this row unmounts when the menu closes. */
  onCheckout?: (entryId: string) => void;
}) {
  const { locale, t } = useI18n();
  const campaign = useBlackFridayActive();
  const cloudWeb = useCloudWebMode();
  const { account } = useAccountSummary();
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const shown = campaign && !isUltraPlanTier(plan);
  const lowQuota = share !== null && share <= 0.25;
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(trackingPage) });
  // Touchpoint 06: the row is rendered only while the account menu is open, so each opening is one exposure.
  const yearEnd = yearEndFields('ye_06', { account: { state: 'signed-in', plan: plan ?? undefined, billingInterval }, campaign });
  const offerVariant = lowQuota ? { offer_variant: 'low_quota' as const } : {};
  useYearEndExposure(shown && !routeCtx.suppressed && Boolean(trackingPage), yearEndExposureKey(yearEnd, lowQuota ? 'low_quota' : 'promo'), () => {
    if (!trackingPage) return;
    reportYearEndView(trackingPage, 'account_menu', 'upgrade', { ...yearEnd, hook_id: 'header_pricing', entry_id: entryId, ...offerVariant });
    reportYearEndViewV2('account_menu', routeCtx.page, entryId, {}, templateTrackingIds());
  });
  if (!shown) return null;
  const source = productCampaignSource('header_pricing');
  const handoff = cloudWeb && !isDesktopApp() && account?.authMode !== 'dev';
  const binding = account?.state === 'signed-in' ? { requireAuth: true, expectedAppUserId: account.appUserId, expectedExternalWorkspaceId: account.activeWorkspace?.externalWorkspaceId } : undefined;
  const href = handoff
    ? campaignPricingHref(locale, source, entryId, true, binding)
    : campaignPricingUrl(locale, source, entryId, { studioId: 'account_menu', modality: 'all', account });
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    const clickedId = entryId;
    const method = interactionMethod(event);
    // Cloud Web has no local account refresh: the hosted checkout return is followed through markExternalCheckoutPending.
    if (cloudWeb) markExternalCheckoutPending('header_pricing', clickedId, { studioId: 'account_menu' });
    else onCheckout?.(clickedId);
    if (trackingPage) {
      trackV2ElementClicked({
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'user_menu',
        element: 'upgrade',
        nav_target: 'pricing',
        hook_id: 'pricing_cta',
        entry_id: clickedId,
        ...templateTrackingIds(),
      });
    }
    event.currentTarget.href = handoff
      ? campaignPricingHref(locale, source, clickedId, true, { ...binding, persistAuthContext: true })
      : campaignPricingUrl(locale, source, clickedId, { studioId: 'account_menu', modality: 'all', persistAuthContext: true, account });
    const report = (destination: UpgradeDestination) => {
      if (trackingPage) {
        reportYearEndClick(trackingPage, 'account_menu', 'open_pricing', {
          ...yearEnd,
          ...offerVariant,
          hook_id: 'header_pricing',
          entry_id: clickedId,
          destination,
          interaction_method: method,
        });
      }
    };
    if (cloudWeb) report('landing_pricing');
    else routeUpgradeClick(event, source, clickedId, { context: { studioId: 'account_menu', modality: 'all' }, report });
    window.setTimeout(() => setEntryId(newCampaignEntryId()), 0);
  };
  return (
    <MenuItem
      className={styles.yearEndItem}
      data-low-quota={lowQuota || undefined}
      data-testid="account-yearend-offer"
      render={
        <a
          href={href}
          {...pricingLinkTargetProps()}
          onClick={open}
          onAuxClick={event => { if (event.button === 1) open(event); }}
        />
      }
    >
      <span className={styles.yearEndRow}>
        <span className={styles.yearEndMain}>
          <RemixIcon name="flashlight-fill" size={16} className={styles.yearEndIcon} />
          <span className={styles.yearEndCopy}>
            <strong>{lowQuota ? t('Quota running low · Up to 60% off') : t('Year-End · Up to 60% Off')}</strong>
            <span>{t('10 flagships up to 365 days unlimited')}</span>
          </span>
        </span>
        <span className={styles.yearEndBadge} lang="en">-60%</span>
      </span>
    </MenuItem>
  );
}

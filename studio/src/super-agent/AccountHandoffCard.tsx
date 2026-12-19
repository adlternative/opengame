import { useEffect, useId, useRef, type MouseEvent } from 'react';
import { Button } from 'open-design-ui/button';
import type { SuperAgentActionCard } from '../../../shared/super-agent';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { YEAR_END_CAMPAIGN, campaignPlansAttribution, campaignPricingUrl, useBlackFridayActive } from '../motion/campaignAttribution';
import { yearEndFields } from '../motion/yearEndTracking';
import { openPlansDialogWith, routeUpgradeClick } from '../motion/upgradeRouting';
import { reportAgentGateClickV2, reportAgentGateViewV2, reportEntitlementGateClick, reportEntitlementGateView, reportUpgradeResumeOpen } from '../motion/pageTracking';
import { trackV2ElementClicked } from '../motion/trackingV2';
import { normalizeHookId } from '../../../tracking/v2/contract.ts';
import { useGameBillingAvailable } from '../gameHostBoundary/availability';
import { notifyUpgradePlansOpened, runUpgradeHandoff, useAccountLifetime } from '../gameHostBoundary/account';
import { clearUpgradeIntent } from '../motion/upgradeIntent';
import { useCloudWebMode } from '../motion/entitlementModalBus';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import { useAccountHandoff, type AccountHandoffResume } from './useAccountHandoff';

// Entries whose finished sign-in already opened the plans dialog by itself (survives remounts of the stream).
const autoOpenedEntries = new Set<string>();
/** Forget which sign-ins already opened the plans dialog when the account is released. */
export function resetAccountHandoffAutoOpen() { autoOpenedEntries.clear(); }

export function AccountHandoffCard({ card, handoffKey, onResume, onOpenSettings, copy }: {
  card: SuperAgentActionCard;
  /** Already-translated wording for the first view, for a card shown outside the chat (e.g. drawing a game hero). */
  copy?: { title?: string; description?: string };
  /** Unique per chat + turn; gateway card ids repeat across turns and chats. */
  handoffKey?: string;
  onResume?: AccountHandoffResume;
  onOpenSettings?: (card: SuperAgentActionCard, target: 'account' | 'api_key') => void;
}) {
  const { locale, t } = useI18n();
  const billingAvailable = useGameBillingAvailable();
  const cloud = useCloudWebMode();
  useAccountLifetime(resetAccountHandoffAutoOpen);
  const modelProvidersEnabled = useCloudFeatureEnabled('modelProviders');
  const descriptionId = useId();
  const {
    state, alreadySignedIn, signedInForPlans, entryId, hookId, beginAttempt, start, retry, cancel, refresh, openPlans,
  } = useAccountHandoff(card, onResume, handoffKey);
  const publish = card.kind === 'web_publish_sign_in';
  const signIn = card.kind === 'sign_in' || publish;
  // Exposure / click tracking matches the commercialization gate cards (#24): same hook ids, page and campaign.
  // Publish cards also carry publish_target, like the publish popover's own sign-in gate.
  const campaign = useBlackFridayActive();
  const campaignFields = {
    // Touchpoint 12 covers the upgrade handoff card (offering Plus); sign-in cards keep only the campaign id.
    ...(signIn ? (campaign ? { campaign_id: YEAR_END_CAMPAIGN } as const : {}) : yearEndFields('ye_12', { campaign, targetTier: 'plus' })),
    ...(publish && card.targetKind ? { publish_target: card.targetKind } : {}),
  };
  const v2HookId = normalizeHookId(hookId) ?? 'other_hook';
  const viewed = useRef(false);
  useEffect(() => {
    if ((!signIn && !billingAvailable) || viewed.current || !entryId) return;
    viewed.current = true;
    // Once per card, with the entry_id its first click reuses.
    reportEntitlementGateView('creative_studio', hookId, {
      studio_id: 'game', entry_id: entryId,
      ...campaignFields,
    });
    reportAgentGateViewV2(hookId, entryId);
  }, [entryId, hookId, campaign, publish, card.targetKind, signIn, billingAvailable]);
  const track = (element: 'start_sign_in' | 'open_pricing', id: string) => {
    reportAgentGateClickV2(element, hookId, id);
    reportEntitlementGateClick('creative_studio', element, hookId, { studio_id: 'game', entry_id: id, ...campaignFields });
  };
  const pricingUrl = entryId ? campaignPricingUrl(locale, 'opengame_agent_upgrade', entryId, { studioId: 'game', modality: 'all' }) : undefined;
  const upgradeLabel = campaign ? t('Upgrade · 60% OFF') : t('Upgrade to Plus');
  // A pricing anchor (user gesture, so popup blockers allow it) instead of a button for upgrade CTAs.
  let plansAnchor: string | undefined;
  const reopenPlans = (event: MouseEvent<HTMLAnchorElement>) => {
    const parsed = new URL(event.currentTarget.href);
    const stored =
      parsed.searchParams.get('entry_id') ??
      parsed.searchParams.get('od_entry_id')?.replace(/^[a-z]+-(?=[0-9a-f]{8}-)/, '');
    if (!stored) return;
    if (cloud) {
      event.currentTarget.href = campaignPricingUrl(locale, 'opengame_agent_upgrade', stored, {
        studioId: 'game',
        modality: 'all',
        persistAuthContext: true,
      });
      return;
    }
    routeUpgradeClick(event, 'opengame_agent_upgrade', stored, {
      context: { studioId: 'game', modality: 'all' },
      signedIn: true,
      report: destination => { reportAgentGateClickV2('open_pricing', hookId, stored); reportEntitlementGateClick('creative_studio', 'open_pricing', hookId, { studio_id: 'game', entry_id: stored, destination, ...campaignFields }); },
    });
  };
  // The plans anchor shows only to a signed-in Free/Go account, so it opens the console plans dialog directly.
  const openPricing = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!pricingUrl) return;
    if (cloud) {
      const clickPricingUrl = campaignPricingUrl(locale, 'opengame_agent_upgrade', entryId, {
        studioId: 'game',
        modality: 'all',
        persistAuthContext: true,
      });
      event.currentTarget.href = clickPricingUrl;
      track('open_pricing', entryId);
      openPlans(clickPricingUrl);
      return;
    }
    runUpgradeHandoff(() => routeUpgradeClick(event, 'opengame_agent_upgrade', entryId, {
      context: { studioId: 'game', modality: 'all' },
      signedIn: true,
      report: destination => { reportAgentGateClickV2('open_pricing', hookId, entryId); reportEntitlementGateClick('creative_studio', 'open_pricing', hookId, { studio_id: 'game', entry_id: entryId, destination, ...campaignFields }); },
    }), () => openPlans(pricingUrl));
  };
  // A sign-in this card just finished on Free or Go goes straight on to the plans dialog, the way an upgrade click
  // does (#347): the visitor asked for media, and Free/Go cannot generate it. Once per entry.
  const previousStatus = useRef(state.status);
  useEffect(() => {
    const from = previousStatus.current;
    previousStatus.current = state.status;
    if (!billingAvailable || state.status !== 'opening_plan' || from !== 'authorizing' || !entryId || !pricingUrl) return;
    if (autoOpenedEntries.has(entryId)) return;
    autoOpenedEntries.add(entryId);
    const attribution = campaignPlansAttribution('opengame_agent_upgrade', entryId, { studioId: 'game', modality: 'all' });
    // This card owns the upgrade now: an older remembered upgrade must not open a second dialog for the same sign-in.
    clearUpgradeIntent();
    runUpgradeHandoff(() => openPlansDialogWith(attribution), () => openPlans(pricingUrl), () => {
      reportUpgradeResumeOpen(attribution, 'agent_card_sign_in');
      notifyUpgradePlansOpened({ hookId: attribution.hookId, entryId: attribution.entryId, studioId: attribution.studioId });
    });
  }, [state.status, entryId, pricingUrl, openPlans, billingAvailable]);
  let title = t(publish ? 'Sign in to publish online' : signIn ? 'Sign in with OpenDesign' : 'Upgrade to OpenDesign Plus');
  let description = t(publish
    ? "Sign in with OpenDesign to get a shareable web link. I'll publish again automatically once you're signed in."
    : signIn
      ? "Sign in to generate AI images, video, music and voice. I'll continue automatically once you're signed in."
      : card.kind === 'upgrade_go'
        ? "Go plan does not include AI media generation. Upgrade to Plus and I'll continue automatically."
        : "Free plan does not include AI media generation. Upgrade to Plus and I'll continue automatically.");
  if (copy?.title) title = copy.title;
  if (copy?.description) description = copy.description;
  let label = publish ? t('Sign in & publish') : signIn ? t('Sign in & continue') : upgradeLabel;
  let action = () => { track(signIn ? 'start_sign_in' : 'open_pricing', beginAttempt()); void start(card); };
  const retryAction = () => { track(signIn ? 'start_sign_in' : 'open_pricing', beginAttempt()); void retry(); };
  let secondary: 'cancel' | 'refresh' | 'settings' | undefined;
  let link: string | undefined;
  let linkOpensPlans = false;
  let disabled = false;

  switch (state.status) {
    case 'idle':
      if (alreadySignedIn) { title = t("You're signed in"); description = ''; label = t(publish ? 'Publish again' : 'Continue'); action = () => { beginAttempt(); void start(card); }; }
      else if (!signIn) {
        if (modelProvidersEnabled) secondary = 'settings';
        // Already signed in on Free/Go: open the pricing page directly; otherwise sign in locally first.
        if (signedInForPlans) { plansAnchor = upgradeLabel; label = ''; }
      }
      break;
    case 'starting':
      label = t('Opening sign-in…'); disabled = true;
      break;
    case 'authorizing':
      title = t('Finish signing in in your browser');
      description = state.userCode ? t('Verification code: {code}', { code: state.userCode }) : '';
      if (state.browserOpened === false) {
        description = [description, t("Your browser didn't open — use Continue in browser.")].filter(Boolean).join(' ');
      }
      label = ''; link = state.authorizationUrl; secondary = 'cancel';
      break;
    case 'signed_in':
      title = t('Signed in. Opening plans…'); description = ''; label = '';
      break;
    case 'opening_plan':
      title = t("You're signed in");
      description = t("Upgrade to Plus and I'll continue generating here.");
      label = ''; plansAnchor = upgradeLabel;
      break;
    case 'awaiting_upgrade':
      title = t('Plans opened in your browser');
      description = t("Upgrade to Plus and I'll continue generating here.");
      // Only a signed-in account reaches this state, so "Continue in browser" reopens the plans dialog through the
      // local service with the entry the stored Pricing address carries, falling back to that address.
      label = ''; link = state.planUrl; linkOpensPlans = true; secondary = 'refresh';
      break;
    case 'resuming':
    case 'done':
      title = t(publish
        ? 'Signed in — publishing again'
        : !signIn
          ? 'Upgraded to Plus — continuing your request'
          : 'Signed in — continuing your request');
      description = ''; label = '';
      break;
    case 'failed':
      title = t(state.reason === 'timeout' ? 'Sign-in timed out.'
        : state.reason === 'cancelled' ? 'Sign-in was cancelled.'
        : state.reason === 'connector_unavailable' ? "The OpenDesign sign-in component isn't available on this device."
        : state.reason === 'plan_open_failed' ? "Couldn't open your browser."
        : state.reason === 'continue_failed' ? (publish ? "Signed in, but couldn't publish again." : "Signed in, but couldn't continue your request.") : 'Sign-in failed.');
      description = state.reason === 'unknown' || state.reason === 'start_failed' || state.reason === 'continue_failed' ? state.message || '' : '';
      label = t('Retry'); action = retryAction;
      if (state.phase === 'upgrade' && state.reason === 'timeout') {
        title = t("We haven't detected your upgrade yet.");
        description = t("If you've already paid, click Check again; otherwise reopen the plans.");
        label = ''; plansAnchor = t('Reopen plans'); secondary = 'refresh';
      }
      if (state.reason === 'connector_unavailable') secondary = 'settings';
      break;
  }

  const isPaidCard = (!signIn || state.status === 'opening_plan' || state.status === 'awaiting_upgrade' || (state.status === 'failed' && state.phase === 'upgrade'))
    && state.status !== 'done'
    && state.status !== 'resuming'
    && !(state.status === 'idle' && alreadySignedIn);

  if (!billingAvailable && (isPaidCard || !signIn)) return null;
  const statusTag = state.status === 'done' || state.status === 'resuming'
    ? ''
    : state.status === 'idle' && alreadySignedIn
      ? ''
      : state.status === 'authorizing'
        ? t('Authorizing')
        : state.status === 'awaiting_upgrade'
          ? t('Waiting for upgrade')
          : publish
            ? t('Free')
            : signIn && !isPaidCard
              ? ''
              : campaign
                ? t('60% OFF')
                : card.kind === 'upgrade_go'
                  ? 'Go → Plus'
                  : 'Free → Plus';

  const hasActions = Boolean(label || (plansAnchor && pricingUrl) || link || secondary === 'cancel' || secondary === 'refresh' || (secondary === 'settings' && onOpenSettings));
  const iconName = state.status === 'done' || state.status === 'resuming'
    ? 'checkbox-circle-line'
    : publish
      ? 'global-line'
      : isPaidCard
        ? 'flashlight-line'
        : 'account-circle-line';

  const actionsContent = hasActions ? (
    <div className="om-sa-action-card-actions">
      {secondary === 'cancel' && (
        <Button variant="plain" type="button" className="om-sa-action-card-ghost om-sa-action-card-btn" onClick={() => {
          trackV2ElementClicked(
            { page: 'chat', area: 'chat_action_card', element: 'dismiss', hook_id: v2HookId, entry_id: entryId },
            { studio: 'super_agent' },
          );
          void cancel();
        }}>
          {t('Cancel')}
        </Button>
      )}
      {secondary === 'settings' && onOpenSettings && (
        <Button variant="plain" type="button" className="om-sa-action-card-ghost om-sa-action-card-btn" onClick={() => {
          trackV2ElementClicked(
            {
              page: 'chat',
              area: 'chat_action_card',
              element: state.status === 'failed' ? 'open_account' : 'connect_provider',
              hook_id: v2HookId,
              entry_id: entryId,
            },
            { studio: 'super_agent' },
          );
          onOpenSettings(card, state.status === 'failed' ? 'account' : 'api_key');
        }}>
          {t(state.status === 'failed' ? 'Open account settings' : 'Use my own API key')}
        </Button>
      )}
      {secondary === 'refresh' && (
        <Button variant="plain" type="button" className="om-sa-action-card-ghost om-sa-action-card-btn" onClick={() => {
          trackV2ElementClicked(
            { page: 'chat', area: 'chat_action_card', element: 'refresh_billing', hook_id: v2HookId, entry_id: entryId },
            { studio: 'super_agent' },
          );
          void refresh();
        }}>
          {t(state.status === 'failed' ? 'Check again' : "I've upgraded")}
        </Button>
      )}
      {link && (
        <a className="om-sa-deliverable-btn om-sa-action-card-btn" data-primary={!(label || (plansAnchor && pricingUrl)) || undefined} href={link} target="_blank" rel="noreferrer"
          onClick={linkOpensPlans ? reopenPlans : undefined} onAuxClick={linkOpensPlans ? event => { if (event.button === 1) reopenPlans(event); } : undefined}>
          {t('Continue in browser')}
        </a>
      )}
      {label && (
        <Button
          variant="plain"
          type="button"
          className="om-sa-deliverable-btn om-sa-action-card-btn"
          data-primary
          disabled={disabled}
          aria-describedby={description ? descriptionId : undefined}
          onClick={action}
        >
          {label}
        </Button>
      )}
      {plansAnchor && pricingUrl && (
        <a
          className="om-sa-deliverable-btn om-sa-action-card-btn"
          data-primary
          href={pricingUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-describedby={description ? descriptionId : undefined}
          onClick={openPricing}
          onAuxClick={event => { if (event.button === 1) openPricing(event); }}
        >
          <span>{plansAnchor}</span>
        </a>
      )}
    </div>
  ) : null;

  if (isPaidCard) {
    const kvRows: Array<{ label: string; value: string }> = [];
    if (state.status === 'idle' && !alreadySignedIn) {
      kvRows.push({ label: t('Current plan'), value: card.kind === 'upgrade_go' ? 'Go' : 'Free' });
      kvRows.push({ label: t('Required plan'), value: t('Plus or above') });
    } else if (state.status === 'opening_plan') {
      kvRows.push({ label: t('Required plan'), value: t('Plus or above') });
    }
    const footHint = state.status === 'awaiting_upgrade' ? t('Checking every 5s…') : '';
    return (
      <div className="om-sa-action-card om-sa-action-card-structured" data-kind={card.kind} data-state={state.status} data-paid="true" role="group" aria-label={title}>
        <div className="om-sa-action-card-head">
          <div className="om-sa-action-card-title">
            <span className="om-sa-action-card-icon" aria-hidden="true">
              <RemixIcon name="flashlight-line" size={15} />
            </span>
            <strong>{title}</strong>
          </div>
          {statusTag && <span className="om-sa-action-card-tag" data-tone={campaign && statusTag === t('60% OFF') ? 'yearend' : undefined}>{statusTag}</span>}
        </div>
        {(description || kvRows.length > 0 || (campaign && state.status !== 'awaiting_upgrade' && state.status !== 'failed')) && (
          <div className="om-sa-action-card-body om-sa-action-card-copy" aria-live="polite">
            {description && <p id={descriptionId}>{description}</p>}
            {kvRows.length > 0 && (
              <div className="om-sa-action-card-kv-list">
                {kvRows.map(row => (
                  <div key={row.label} className="om-sa-action-card-kv">
                    <span>{row.label}</span>
                    <strong>{row.value}</strong>
                  </div>
                ))}
              </div>
            )}
            {campaign && state.status !== 'awaiting_upgrade' && state.status !== 'failed' && (
              <div className="om-sa-action-card-promo">
                <span className="om-sa-action-card-promo-copy">
                  <RemixIcon name="flashlight-fill" size={12} />
                  <span>{t('Year-End 60% off · Unlimited game assets up to 365 days')}</span>
                </span>
                <span className="om-sa-action-card-promo-badge" lang="en">-60%</span>
              </div>
            )}
          </div>
        )}
        {actionsContent && (
          <div className="om-sa-action-card-foot" data-has-hint={footHint ? 'true' : undefined}>
            {footHint && <span className="om-sa-action-card-hint">{footHint}</span>}
            {actionsContent}
          </div>
        )}
      </div>
    );
  }

  const isResolvedInline = state.status === 'done' || state.status === 'resuming';

  if (isResolvedInline) {
    return (
      <div className="om-sa-action-card om-sa-action-card-inline" data-kind={card.kind} data-state={state.status} role="status" aria-live="polite">
        <span className="om-sa-action-card-icon" aria-hidden="true">
          <RemixIcon name="checkbox-circle-line" size={14} />
        </span>
        <span className="om-sa-action-card-inline-text">{title}</span>
      </div>
    );
  }

  return (
    <div className="om-sa-action-card" data-kind={card.kind} data-state={state.status} role="group" aria-label={title}>
      <div className="om-sa-action-card-main om-sa-action-card-copy" aria-live="polite">
        <div className="om-sa-action-card-title">
          <span className="om-sa-action-card-icon" aria-hidden="true">
            <RemixIcon name={iconName} size={15} />
          </span>
          <strong>{title}</strong>
          {statusTag && (
            <span className="om-sa-action-card-tag">{statusTag}</span>
          )}
        </div>
        {description && <p id={descriptionId}>{description}</p>}
      </div>
      {actionsContent}
    </div>
  );
}

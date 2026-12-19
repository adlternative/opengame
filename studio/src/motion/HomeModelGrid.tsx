import { Button } from 'open-design-ui/button';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { isModelRunnableOnProvider, type Model } from '../../../shared/gateway';
import { openDesignModels } from '../../../shared/opendesign-models';
import { currentProductId } from '../../../shared/product-identity';
import { useI18n, type Translate } from '../i18n/I18n';
import { useCloudDisklessMode } from '../utils/cloudRuntime';
import { ModelAvatar } from './settingsPrimitives';
import { mediaEditorDestination, modelDestination, type StudioDestination } from './creativeStudios';
import { useMediaCatalog } from './useMediaCatalog';
import { modelFamilyLabel, providerReady } from './imageMenuModels';
import { modelFields, send } from './reporting';
import {
  YEAR_END_CAMPAIGN,
  campaignPricingUrl,
  newCampaignEntryId,
  pricingLinkTargetProps,
  readYearEndCountdown,
  yearEndHeroActive,
} from './campaignAttribution';
import { useCheckoutReturnRefresh } from './entitlementAttribution';
import { trackMotion } from './tracking';
import { trackV2ElementClicked, trackV2ElementViewed } from './trackingV2';
import { sanitizeSnakeEnum } from '../../../tracking/v2/contract.ts';
import { routeUpgradeClick, type UpgradeDestination } from './upgradeRouting';

/**
 * Six OpenDesign Cloud media models, in grid order. Each line comes from the Cloud catalogue's own description, so a
 * tile never promises more than the model does; a badge only states a fact (a new model, its top resolution).
 */
const GRID_MODELS: { modelId: string; medium: 'image' | 'video'; label?: string; note: string; badge?: { label: string; tone: 'new' | 'spec' } }[] = [
  { modelId: 'magi-2', medium: 'video', note: 'Native 1080p video with references', badge: { label: 'New', tone: 'new' } },
  { modelId: 'doubao-seedance-2-5-260628', medium: 'video', note: 'Up to 1080p video, 4–30s', badge: { label: '1080P', tone: 'spec' } },
  { modelId: 'gpt-image-2.6-sunburst', medium: 'image', note: 'High-fidelity images, up to 16 references' },
  { modelId: 'doubao-seedance-2-5-flash-261115', medium: 'video', note: 'Fast, budget-friendly 720p video' },
  { modelId: 'seedream-5.5', medium: 'image', note: 'Latest Seedream, low-cost 1K/2K images' },
  // Offline fallback label used only before the live catalogue loads.
  { modelId: 'nano-banana-2', medium: 'image', label: 'Nano Banana 2', note: 'High-detail 1K/2K images and edits, up to 5 references' },
];

const officialLabel = (entry: { modelId: string; label?: string }) => entry.label ?? openDesignModels.find(model => model.modelId === entry.modelId)?.label ?? entry.modelId;

/** The account-billed catalogue entry for a Cloud model, else the same model served by an OpenDesign API key. */
function cloudModel(models: readonly Model[] | undefined, modelId: string) {
  return models?.find(model => model.provider === 'account' && model.modelId === modelId)
    ?? models?.find(model => model.provider === 'opendesign' && model.modelId === modelId);
}

function resolveYearEndGridCopy(t: Translate) {
  const isOpenGame = currentProductId() === 'opengame';
  return {
    sectionLabel: t('Up to 60% Off'),
    titleLead: 'YEAR-END',
    titleHighlight: 'UP TO 60% OFF',
    headline: isOpenGame
      ? t('8 flagships unlimited up to 365 days for game art, trailers & code')
      : t('Unlimited GPT Image 2.0, Nano Banana 2 & Seedream 5.5'),
    primaryCta: t('Claim Up to 60% Off'),
  };
}

/** Compact Year-End campaign card beside the model tiles, with its own entry id. */
function CampaignCard({ active, onExpire, onMarkCheckoutReturn }: { active: boolean; onExpire: () => void; onMarkCheckoutReturn?: (entryId: string) => void }) {
  const { t, locale } = useI18n();
  const cloud = useCloudDisklessMode();
  const yearEndCopy = resolveYearEndGridCopy(t);
  const [time, setTime] = useState(() => readYearEndCountdown());
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const viewReportedRef = useRef(false);
  // The route viewport owns the listener so it outlives Explore; the local one is only a fallback when rendered alone.
  const localMarkCheckoutReturn = useCheckoutReturnRefresh('explore', 'explore_bf_grid', undefined, { enabled: !onMarkCheckoutReturn });
  const markCheckoutReturn = onMarkCheckoutReturn ?? localMarkCheckoutReturn;
  useEffect(() => {
    if (!active || viewReportedRef.current) return;
    viewReportedRef.current = true;
    trackV2ElementViewed({
      page: 'explore',
      area: 'card',
      element: 'banner',
      hook_id: 'campaign_cta',
      entry_id: entryId,
    });
  }, [active, entryId]);
  useEffect(() => {
    if (!active) return;
    const tick = () => {
      if (!yearEndHeroActive()) { onExpire(); return; }
      setTime(readYearEndCountdown());
    };
    const timer = window.setInterval(tick, 1000);
    tick();
    return () => window.clearInterval(timer);
  }, [active, onExpire]);
  const pricingContext = { campaignId: YEAR_END_CAMPAIGN };
  const claim = (event: MouseEvent<HTMLAnchorElement>) => {
    const clickedId = entryId;
    markCheckoutReturn(clickedId);
    const interactionMethod = event.detail === 0 ? 'keyboard' as const : 'pointer' as const;
    trackV2ElementClicked({
      page: 'explore',
      area: 'card',
      element: 'cta_primary',
      hook_id: 'campaign_cta',
      entry_id: clickedId,
    });
    event.currentTarget.href = campaignPricingUrl(locale, 'opengame_explore_bf_grid', clickedId, {
      campaignId: YEAR_END_CAMPAIGN,
      persistAuthContext: true,
    });
    const report = (destination: UpgradeDestination) => void trackMotion('ui_click', {
      page_name: 'explore', area: 'campaign_banner', element: 'claim_offer', hook_id: 'explore_bf_grid',
      campaign_id: YEAR_END_CAMPAIGN, entry_id: clickedId, destination, interaction_method: interactionMethod,
    });
    if (cloud) report('landing_pricing');
    else routeUpgradeClick(event, 'opengame_explore_bf_grid', clickedId, { report });
    window.setTimeout(() => setEntryId(newCampaignEntryId()), 0);
  };
  return (
    <div className="om-home-card om-home-grid-campaign" data-campaign-theme="year-end" role="group" aria-label={yearEndCopy.sectionLabel}>
      <time className="om-home-grid-countdown" dateTime={time.datetime}>
        <span><b>{time.hours}</b>h</span><span><b>{time.minutes}</b>m</span><span><b>{time.seconds}</b>s</span>
      </time>
      <strong className="om-home-grid-campaign-title" lang="en">
        <span>{yearEndCopy.titleLead}</span><span className="om-home-grid-campaign-title-accent">{yearEndCopy.titleHighlight}</span>
      </strong>
      <p>{yearEndCopy.headline}</p>
      <a className="om-home-grid-campaign-cta" href={campaignPricingUrl(locale, 'opengame_explore_bf_grid', entryId, pricingContext)} {...pricingLinkTargetProps()}
        onClick={claim} onAuxClick={event => { if (event.button === 1) claim(event); }}>{yearEndCopy.primaryCta}</a>
    </div>
  );
}

/**
 * Each featured model opens its compatible editor. The account variant takes precedence when runnable.
 */
export function HomeModelGrid({ active, showCampaign, yearEnd = true, onExpireCampaign, onMarkCheckoutReturn, onNavigate }: {
  active: boolean;
  showCampaign: boolean;
  yearEnd?: boolean;
  onExpireCampaign: () => void;
  onMarkCheckoutReturn?: (entryId: string) => void;
  onNavigate: (target: StudioDestination) => void;
}) {
  const { t } = useI18n();
  // Resolve a restored sign-in's plan first, so the grid picks account models (billed to credits), not an API key.
  const { catalog } = useMediaCatalog(active, true);
  const availableModels = catalog?.models.filter(model => {
    if (!isModelRunnableOnProvider(model, catalog.status.providers)) return false;
    const capability = catalog.status.capabilities.find(item => item.modality === model.modality);
    return !capability || (capability.available && capability.modelIds.includes(model.id));
  });
  const showYearEndCard = showCampaign && yearEnd;
  // Every visitor sees all six tiles (guests, accounts without Cloud media, a catalogue that failed to load): the
  // catalogue only decides where a click lands. A served runnable model opens with that exact entry picked. Otherwise
  // the tile pins the Cloud model only where the editor can resolve it: a signed-out picker previews the built-in
  // Cloud placeholders (with its own sign-in prompt). A model it cannot resolve opens the same editor unpinned, so
  // the editor picks its default model instead of showing nothing selected.
  const open = (entry: typeof GRID_MODELS[number], position: number) => {
    const scene = `text-to-${entry.medium}` as const;
    const served = cloudModel(availableModels, entry.modelId);
    // Only a loaded catalogue says the account is signed out; while it loads (or failed) the tile does not pin.
    const previewable = Boolean(catalog) && !providerReady([...(catalog?.status.providers ?? [])], 'account')
      && openDesignModels.some(model => model.modelId === entry.modelId && model.placeholder !== false);
    let target: StudioDestination | undefined;
    if (served) { try { target = modelDestination(served); } catch { /* fall through to the editor scene */ } }
    target ??= mediaEditorDestination(scene, served?.id ?? (previewable ? `account:${entry.modelId}` : null));
    const modelId = served?.id ?? `account:${entry.modelId}`;
    trackV2ElementClicked({
      page: 'explore',
      area: 'home_model_rail',
      element: 'open',
      position,
      option_value: sanitizeSnakeEnum(served?.modelId || entry.modelId),
      nav_target: 'studio',
    });
    send('ui_click', { page_name: 'explore', area: 'explore_featured', element: 'select_model', nav_target: 'media-editor',
      medium: entry.medium, position, ...modelFields(modelId) });
    onNavigate(target);
  };
  return (
    <section className="om-home-model-grid" data-campaign={showYearEndCard || undefined} data-tiles
      aria-label={t('Generate with a model')}>
      {showYearEndCard && <CampaignCard active={active} onExpire={onExpireCampaign} onMarkCheckoutReturn={onMarkCheckoutReturn} />}
      <div className="om-home-model-grid-tiles">
        {GRID_MODELS.map((entry, index) => {
          const served = cloudModel(availableModels, entry.modelId);
          const label = served ? modelFamilyLabel(served) : officialLabel(entry);
          return (
            <Button key={entry.modelId} variant="plain" type="button" className="om-home-model-tile" data-model={entry.modelId}
              onClick={() => open(entry, index + 1)}>
              <span className="om-home-model-tile-head">
                <ModelAvatar name={label} modelId={entry.modelId} provider={{ id: served?.provider ?? 'account', custom: false }} />
                {entry.badge && (
                  <em className="om-home-model-tile-badge" data-tone={entry.badge.tone}>
                    {entry.badge.tone === 'new' ? t(entry.badge.label) : entry.badge.label}
                  </em>
                )}
              </span>
              <span className="om-home-model-tile-body">
                <span className="om-home-model-tile-name">
                  <strong>{label}</strong>
                </span>
                <span className="om-home-model-tile-note" title={t(entry.note)}>{t(entry.note)}</span>
              </span>
            </Button>
          );
        })}
      </div>
    </section>
  );
}

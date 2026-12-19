import { useGameBillingAvailable } from '../account/runtime.ts';
import { useEffect, useState } from 'react';
import type { CampaignEntrySource } from '../../../../../studio/src/motion/campaignAttribution.ts';
import { getGameHost } from '../binding.ts';
import { gameAccount } from '../account/index.ts';
import type { GameAccount } from '../account/session.ts';

// Keep the tracking identifier without evaluating Studio's campaign and popup code.
export const YEAR_END_CAMPAIGN = "year_end_2026";

export type Source = CampaignEntrySource | 'header_pricing';

function hookFor(source: Source) {
  if (source.endsWith('header_pricing')) return 'header_pricing';
  if (source.endsWith('_publish_unlisted')) return 'game_publish_unlisted_upgrade';
  if (source.endsWith('_agent_upgrade')) return 'studio_free_gate';
  throw new Error('Unsupported upgrade entry');
}

type Template = { gameId?: string; templateId?: string };
type Context = Template & { hookId?: string; studioId?: string; modality?: 'image' | 'video' | 'audio' | 'all' };
const templates = new WeakMap<GameAccount, Template & { epoch: number; expires: number }>();

export function rememberActiveTemplateAttribution({ gameId, templateId }: Template) {
  const valid = (id?: string) => id && /^[A-Za-z0-9_.-]{1,128}$/.test(id) ? id : undefined;
  gameId = valid(gameId);
  templateId = valid(templateId);
  if (!gameId && !templateId) return;
  const account = gameAccount();
  templates.set(account, { gameId, templateId, epoch: account.epoch(), expires: Date.now() + 30 * 60_000 });
}

export function campaignPlansAttribution(source: Source, entryId: string, context: Context = {}) {
  const account = gameAccount();
  const recent = templates.get(account);
  const fallback = !context.gameId && !context.templateId && recent && recent.epoch === account.epoch() && recent.expires > Date.now() ? recent : undefined;
  return {
    hookId: context.hookId ?? hookFor(source),
    entryId, studioId: context.studioId ?? 'game', modality: context.modality ?? 'all',
    gameId: context.gameId ?? fallback?.gameId, templateId: context.templateId ?? fallback?.templateId,
    placement: source,
  };
}

export const newCampaignEntryId = () => crypto.randomUUID();
// The shell assigns the product name. Keep the original header touchpoint.
export const productCampaignSource = (kind: 'header_pricing') => kind;

// Legacy anchors read entry_id back on retry. Keep the href inside the product and
// let routeUpgradeClick pass the actual destination decision to the shell.
export function campaignPricingUrl(_locale: string, _source: Source, entryId: string) {
  const url = new URL(getGameHost().route.current());
  url.searchParams.set('entry_id', entryId);
  return url.href;
}

export const campaignPricingHref = campaignPricingUrl;
export const pricingLinkTargetProps = () => ({});

export function campaignActive() {
  const now = Date.now();
  return now >= Date.parse('2026-12-10T17:00:00+08:00') && now < Date.parse('2027-01-02T00:00:00+08:00');
}

export function useBlackFridayActive() {
  const [active, setActive] = useState(campaignActive);
  useEffect(() => {
    const timer = setInterval(() => setActive(campaignActive()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return useGameBillingAvailable() && active;
}

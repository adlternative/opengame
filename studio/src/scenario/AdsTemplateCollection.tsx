import { useMemo, useState, type RefObject } from 'react';
import { Button } from 'open-design-ui/button';
import type { ScenarioId } from '../../../shared/scenarios';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import type { AssetDraft } from '../motion/AssetComposer';
import { cinemaTemplates, type CinemaTemplate } from '../motion/cinemaTemplates';
import { mediaEditorDestination, type StudioDestination } from '../motion/creativeStudios';
import { GallerySearchField } from '../motion/GalleryFilters';
import { seedAdsStudioFromTemplate } from './adsStudioSeed';
import { reportAdsClick } from './adsTracking';
import { AdsTemplateRecreateDialog, type AdsTemplateDraft, type RecreateSinglePayload } from './AdsTemplateRecreateDialog';
import { curatedAdTemplates, type CuratedAdTemplate } from './curatedAdTemplates';
import { curatedAdTemplatesExtra } from './curatedAdTemplatesExtra';
import { curatedConversionTemplates } from './curatedConversionTemplates';
import {
  flagshipSuiteTemplates,
  S_TIER_ORDER_INDEX,
  S_TIER_STAGE_BY_ID,
  SQUARE_CURATED_SUITE_IDS,
  WIDE_CURATED_SUITE_IDS,
} from './sTierAdTemplates';

/** Strictly curated S-tier commercial templates only (purging dropshipping charts & generic slop). */
const sTierCuratedPool: readonly CuratedAdTemplate[] = [
  ...flagshipSuiteTemplates,
  ...curatedConversionTemplates,
  ...curatedAdTemplatesExtra,
  ...curatedAdTemplates,
]
  .filter(item => S_TIER_STAGE_BY_ID.has(item.id))
  .sort((a, b) => (S_TIER_ORDER_INDEX.get(a.id) ?? 999) - (S_TIER_ORDER_INDEX.get(b.id) ?? 999));

/** Center-framed pure product photography templates that crop cleanly to 1:1 storefront square. */
const CURATED_SQUARE_IDS = new Set([
  'curated-ambre-perfume',
  'curated-kaze-tea',
  'curated-lumen-audio',
  'curated-atelier-gift',
  'trend-chrome-earbuds',
  'trend-te-pocket-synth',
  'trend-glass-smartwatch',
  'trend-keycap-macro',
  'trend-glazed-serum',
  'trend-butter-blush',
  'trend-ceramic-home',
  'trend-puffer-bag',
  'trend-jelly-lamp',
  'trend-pastel-tumbler',
]);

/** Center-framed handheld UGC / reels portrait templates suited for 9:16 mobile vertical display. */
const CURATED_MOBILE_TALL_IDS = new Set([
  'curated-sola-ugc',
  'curated-mia-podcast',
  'trend-mirror-lip-ugc',
  'trend-car-golden-ugc',
  'trend-unboxing-pov',
  'trend-gym-bottle-ugc',
  'trend-desk-pov-reel',
  'trend-street-interview',
  'trend-founder-warehouse',
  'trend-tech-reviewer',
]);

export type AdsCollectionTabId =
  | 'all'
  | 'acquire'
  | 'convert'
  | 'promo'
  | 'launch';

type CollectionTab = {
  id: AdsCollectionTabId;
  zhLabel: string;
  enLabel: string;
};

const COLLECTION_TABS: readonly CollectionTab[] = [
  { id: 'all', zhLabel: '全部', enLabel: 'All' },
  { id: 'acquire', zhLabel: '拉新种草', enLabel: 'Acquire & UGC' },
  { id: 'convert', zhLabel: '卖点转化', enLabel: 'Convert & Proof' },
  { id: 'promo', zhLabel: '大促逼单', enLabel: 'Promo & Offers' },
  { id: 'launch', zhLabel: '官网与短片', enLabel: 'Landing & Film' },
];

/** Classifies every S-tier commercial template into one mutually exclusive marketing stage. */
function classifyCuratedStage(item: CuratedAdTemplate): Exclude<AdsCollectionTabId, 'all'> {
  return S_TIER_STAGE_BY_ID.get(item.id) ?? 'launch';
}

const PRODUCT_CINEMA_IDS = new Set([
  'product-window-light-push-in',
  'product-light-reveal',
]);

type TemplateFormatSpec = {
  id: 'desktop-16-9' | 'desktop-4-3' | 'square-1-1' | 'mobile-3-4' | 'mobile-9-16';
  aspectNum: number;
  cssAspect: string;
  ratio: '16:9' | '4:3' | '1:1' | '3:4' | '9:16';
  tagZh: string;
  tagEn: string;
  isWide: boolean;
};

const FORMAT_SPECS: Record<TemplateFormatSpec['id'], TemplateFormatSpec> = {
  'desktop-16-9': {
    id: 'desktop-16-9',
    aspectNum: 16 / 9,
    cssAspect: '16 / 9',
    ratio: '16:9',
    tagZh: 'Web 16:9',
    tagEn: 'Web 16:9',
    isWide: true,
  },
  'desktop-4-3': {
    id: 'desktop-4-3',
    aspectNum: 4 / 3,
    cssAspect: '4 / 3',
    ratio: '4:3',
    tagZh: 'Web 4:3',
    tagEn: 'Web 4:3',
    isWide: true,
  },
  'square-1-1': {
    id: 'square-1-1',
    aspectNum: 1,
    cssAspect: '1 / 1',
    ratio: '1:1',
    tagZh: '方图 1:1',
    tagEn: '1:1 Square',
    isWide: false,
  },
  'mobile-3-4': {
    id: 'mobile-3-4',
    aspectNum: 3 / 4,
    cssAspect: '3 / 4',
    ratio: '3:4',
    tagZh: '手机 3:4',
    tagEn: 'Mobile 3:4',
    isWide: false,
  },
  'mobile-9-16': {
    id: 'mobile-9-16',
    aspectNum: 9 / 16,
    cssAspect: '9 / 16',
    ratio: '9:16',
    tagZh: '手机 9:16',
    tagEn: 'Mobile 9:16',
    isWide: false,
  },
};

type UnifiedCollectionItem =
  | {
      key: string;
      kind: 'curated';
      badgeZh: string;
      badgeEn: string;
      curated: CuratedAdTemplate;
    }
  | {
      key: string;
      kind: 'cinema';
      badgeZh: string;
      badgeEn: string;
      cinema: CinemaTemplate;
    };

type FormattedItem = {
  item: UnifiedCollectionItem;
  format: TemplateFormatSpec;
};

type JustifiedRow = {
  entries: FormattedItem[];
  ratioSum: number;
  trailingSpacer: number;
};

function resolveItemFormat(item: UnifiedCollectionItem): TemplateFormatSpec {
  if (item.kind === 'cinema') {
    return item.cinema.aspect === '9:16'
      ? FORMAT_SPECS['mobile-9-16']
      : FORMAT_SPECS['desktop-16-9'];
  }
  if (WIDE_CURATED_SUITE_IDS.has(item.curated.id)) {
    return FORMAT_SPECS['desktop-16-9'];
  }
  if (CURATED_SQUARE_IDS.has(item.curated.id) || SQUARE_CURATED_SUITE_IDS.has(item.curated.id)) {
    return FORMAT_SPECS['square-1-1'];
  }
  if (CURATED_MOBILE_TALL_IDS.has(item.curated.id)) {
    return FORMAT_SPECS['mobile-9-16'];
  }
  return FORMAT_SPECS['mobile-3-4'];
}

const TARGET_ROW_RATIO_SUM = 3.55;

/**
 * Packs mixed-aspect items into balanced rows where every card in a row renders
 * at its true aspect ratio and shares an exact equal pixel height.
 */
function chunkIntoJustifiedRows(entries: readonly FormattedItem[]): JustifiedRow[] {
  const rows: JustifiedRow[] = [];
  let current: FormattedItem[] = [];
  let sum = 0;

  for (const entry of entries) {
    const nextSum = sum + entry.format.aspectNum;
    const shouldBreakBefore =
      current.length >= 2 &&
      (current.length >= 5 ||
        (sum >= 2.75 && Math.abs(nextSum - TARGET_ROW_RATIO_SUM) > Math.abs(sum - TARGET_ROW_RATIO_SUM)));

    if (shouldBreakBefore) {
      rows.push({ entries: current, ratioSum: sum, trailingSpacer: 0 });
      current = [entry];
      sum = entry.format.aspectNum;
      continue;
    }

    current.push(entry);
    sum = nextSum;

    if (sum >= TARGET_ROW_RATIO_SUM || current.length >= 5) {
      rows.push({ entries: current, ratioSum: sum, trailingSpacer: 0 });
      current = [];
      sum = 0;
    }
  }

  if (current.length > 0) {
    const trailingSpacer = sum < TARGET_ROW_RATIO_SUM * 0.78 ? TARGET_ROW_RATIO_SUM - sum : 0;
    rows.push({ entries: current, ratioSum: sum, trailingSpacer });
  }

  return rows;
}

/** Weaves curated portrait/square/mobile cards with genuine Web 16:9 video & ad templates from Row 1. */
function interleaveMixedFormats(
  primary: readonly UnifiedCollectionItem[],
  wideAndMulti: readonly UnifiedCollectionItem[],
  squarePool: readonly UnifiedCollectionItem[],
  mobilePool: readonly UnifiedCollectionItem[],
): UnifiedCollectionItem[] {
  const out: UnifiedCollectionItem[] = [];
  const seen = new Set<string>();
  const push = (item?: UnifiedCollectionItem) => {
    if (!item || seen.has(item.key)) return;
    seen.add(item.key);
    out.push(item);
  };

  let pIdx = 0;
  let wIdx = 0;
  let sIdx = 0;
  let mIdx = 0;

  const take = (arr: readonly UnifiedCollectionItem[], getIdx: () => number, setIdx: (v: number) => void) => {
    while (getIdx() < arr.length) {
      const candidate = arr[getIdx()];
      setIdx(getIdx() + 1);
      if (!seen.has(candidate.key)) {
        seen.add(candidate.key);
        out.push(candidate);
        return true;
      }
    }
    return false;
  };

  // First ~24 cards: crisp editorial rhythm mixing Mobile 3:4, Web 16:9, Square 1:1, and Mobile 9:16
  for (let cycle = 0; cycle < 6; cycle += 1) {
    if (cycle % 2 === 0) {
      take(primary, () => pIdx, v => { pIdx = v; });
      take(primary, () => pIdx, v => { pIdx = v; });
      take(wideAndMulti, () => wIdx, v => { wIdx = v; });
    } else {
      take(wideAndMulti, () => wIdx, v => { wIdx = v; });
      take(squarePool, () => sIdx, v => { sIdx = v; });
      take(mobilePool, () => mIdx, v => { mIdx = v; });
    }
    take(primary, () => pIdx, v => { pIdx = v; });
  }

  // Append all remaining items cleanly without duplicates
  for (const item of primary) push(item);
  for (const item of wideAndMulti) push(item);
  for (const item of squarePool) push(item);
  for (const item of mobilePool) push(item);

  return out;
}

/** Strips fictional brand prefix (e.g. "SOLV · ") so merchants immediately read the template's purpose. */
function cleanMerchantTitle(raw: string): string {
  const parts = raw.split(/\s*[·｜|]\s*/);
  if (parts.length >= 2) {
    const tail = parts.slice(1).join(' · ').trim();
    if (tail.length >= 4) return tail;
  }
  return raw.trim();
}

/** Ultra-concise 1-phrase merchant purpose ("对商家能做什么 / 卖点"). */
function curatedMerchantValue(item: CuratedAdTemplate, isZh: boolean): string {
  if (isZh) {
    if (item.funnelStageZh) {
      return item.funnelStageZh;
    }
    return item.badgeZh;
  }
  if (item.funnelStageEn) return item.funnelStageEn;
  return item.badgeEn;
}

function CollectionCuratedCard({
  item,
  format,
  isZh,
  actionLabel,
  onSelect,
}: {
  item: CuratedAdTemplate;
  format: TemplateFormatSpec;
  isZh: boolean;
  actionLabel: string;
  onSelect: () => void;
}) {
  const title = isZh ? cleanMerchantTitle(item.titleZh) : cleanMerchantTitle(item.titleEn);
  const merchantValue = curatedMerchantValue(item, isZh);
  return (
    <article
      className="om-ads-tpl-card"
      data-curated-template={item.id}
      data-format={format.id}
      data-wide={format.isWide || undefined}
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
    >
      <div
        className="om-ads-tpl-thumb"
        style={{ aspectRatio: format.cssAspect }}
      >
        <img
          src={item.poster}
          alt={title}
          loading="lazy"
          decoding="async"
          draggable={false}
        />
        <span className="om-ads-tpl-hover-cta" aria-hidden="true">
          {actionLabel}
        </span>
      </div>
      <div className="om-ads-tpl-meta">
        <strong className="om-ads-tpl-title">{title}</strong>
        <span className="om-ads-tpl-use">{merchantValue}</span>
      </div>
    </article>
  );
}

function CollectionCinemaCard({
  cinema,
  format,
  isZh,
  actionLabel,
  onSelect,
}: {
  cinema: CinemaTemplate;
  format: TemplateFormatSpec;
  isZh: boolean;
  actionLabel: string;
  onSelect: () => void;
}) {
  const copy = isZh ? cinema.zh : cinema.en;
  const merchantUse = isZh
    ? (cinema.scene === 'image-to-video' ? '产品慢推大片 · 官网与详情页' : '商业短片 · 新品宣发投流')
    : copy.tag;
  return (
    <article
      className="om-ads-tpl-card"
      data-cinema-template={cinema.id}
      data-format={format.id}
      data-wide={format.isWide || undefined}
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
    >
      <div
        className="om-ads-tpl-thumb"
        style={{ aspectRatio: format.cssAspect }}
      >
        <img src={cinema.poster} alt={copy.title} loading="lazy" decoding="async" draggable={false} />
        <span className="om-ads-tpl-hover-cta" aria-hidden="true">
          {actionLabel}
        </span>
      </div>
      <div className="om-ads-tpl-meta">
        <strong className="om-ads-tpl-title">{copy.title}</strong>
        <span className="om-ads-tpl-use">{merchantUse}</span>
      </div>
    </article>
  );
}

export type AdsVerticalTrack = 'game' | 'commerce';

export function AdsTemplateCollection({
  templateDraft,
  onSelectSkill,
  onOpenScenario,
  onCreate,
}: {
  root?: RefObject<HTMLElement | null>;
  templateDraft?: RefObject<AdsTemplateDraft | null>;
  defaultTab?: AdsCollectionTabId;
  verticalTrack?: AdsVerticalTrack;
  active?: boolean;
  activeSkillId?: string | null;
  onSelectSkill: (skillId: string) => void;
  onOpenScenario?: (id: ScenarioId) => void;
  onCreate?: (destination: StudioDestination, draft?: AssetDraft) => void;
}) {
  const { locale, t } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const [tab, setTab] = useState<AdsCollectionTabId>('all');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [recreateTarget, setRecreateTarget] = useState<{
    template: CuratedAdTemplate;
    aspect: string;
  } | null>(null);

  const productCinemas = useMemo(
    () => cinemaTemplates.filter(item => PRODUCT_CINEMA_IDS.has(item.id)),
    [],
  );

  const allItemsByTab = useMemo<Record<AdsCollectionTabId, UnifiedCollectionItem[]>>(() => {
    const toCuratedItem = (item: CuratedAdTemplate): UnifiedCollectionItem => ({
      key: `curated:${item.id}`,
      kind: 'curated',
      badgeZh: item.badgeZh,
      badgeEn: item.badgeEn,
      curated: item,
    });

    const curatedByStage = (stage: Exclude<AdsCollectionTabId, 'all'>): UnifiedCollectionItem[] =>
      sTierCuratedPool
        .filter(item => classifyCuratedStage(item) === stage)
        .map(toCuratedItem);

    const cinemaItems: UnifiedCollectionItem[] = productCinemas.map(cinema => ({
      key: `cinema:${cinema.id}`,
      kind: 'cinema',
      badgeZh: '产品大片',
      badgeEn: 'PRODUCT FILM',
      cinema,
    }));

    const mixStage = (
      curatedPool: readonly UnifiedCollectionItem[],
      extraWide: readonly UnifiedCollectionItem[] = [],
      extraMobile: readonly UnifiedCollectionItem[] = [],
    ): UnifiedCollectionItem[] => {
      const wideCurated = curatedPool.filter(
        it => it.kind === 'curated' && WIDE_CURATED_SUITE_IDS.has(it.curated.id),
      );
      const squareCurated = curatedPool.filter(
        it =>
          it.kind === 'curated' &&
          (CURATED_SQUARE_IDS.has(it.curated.id) || SQUARE_CURATED_SUITE_IDS.has(it.curated.id)),
      );
      const mobileCurated = curatedPool.filter(
        it => it.kind === 'curated' && CURATED_MOBILE_TALL_IDS.has(it.curated.id),
      );
      const portraitCurated = curatedPool.filter(
        it =>
          it.kind === 'curated' &&
          !WIDE_CURATED_SUITE_IDS.has(it.curated.id) &&
          !CURATED_SQUARE_IDS.has(it.curated.id) &&
          !SQUARE_CURATED_SUITE_IDS.has(it.curated.id) &&
          !CURATED_MOBILE_TALL_IDS.has(it.curated.id),
      );
      return interleaveMixedFormats(
        portraitCurated,
        [...wideCurated, ...extraWide],
        squareCurated,
        [...mobileCurated, ...extraMobile],
      );
    };

    const acquireItems = mixStage(curatedByStage('acquire'));
    const convertItems = mixStage(curatedByStage('convert'));
    const promoItems = mixStage(curatedByStage('promo'));
    const launchItems = mixStage(
      curatedByStage('launch'),
      cinemaItems.filter(it => resolveItemFormat(it).isWide),
      cinemaItems.filter(it => !resolveItemFormat(it).isWide),
    );

    const allCurated = sTierCuratedPool.map(toCuratedItem);
    const featuredMix = mixStage(
      allCurated,
      cinemaItems.filter(it => resolveItemFormat(it).isWide),
      cinemaItems.filter(it => !resolveItemFormat(it).isWide),
    );

    return {
      all: featuredMix,
      acquire: acquireItems,
      convert: convertItems,
      promo: promoItems,
      launch: launchItems,
    };
  }, [productCinemas]);

  const normalizedQuery = query.trim().toLowerCase();
  const currentItems = useMemo(() => {
    const base = allItemsByTab[tab];
    if (!normalizedQuery) return base;
    return base.filter(item => {
      const format = resolveItemFormat(item);
      const formatHay = `${format.tagZh} ${format.tagEn} ${format.ratio}`.toLowerCase();
      if (item.kind === 'curated') {
        const hay = `${item.curated.brand} ${item.curated.titleZh} ${item.curated.titleEn} ${item.curated.subZh} ${item.curated.subEn} ${item.badgeZh} ${item.badgeEn} ${formatHay}`.toLowerCase();
        return hay.includes(normalizedQuery);
      }
      const hay = `${item.cinema.zh.title} ${item.cinema.en.title} ${item.cinema.zh.materials} ${item.badgeZh} ${formatHay}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [allItemsByTab, normalizedQuery, tab]);

  const collapsedLimit = tab === 'all' ? 18 : 14;
  const visibleItems = expanded || normalizedQuery ? currentItems : currentItems.slice(0, collapsedLimit);
  const hiddenCount = Math.max(0, currentItems.length - visibleItems.length);

  const justifiedRows = useMemo(() => {
    const formatted: FormattedItem[] = visibleItems.map(item => ({
      item,
      format: resolveItemFormat(item),
    }));
    return chunkIntoJustifiedRows(formatted);
  }, [visibleItems]);

  const handleOpenCurated = (item: CuratedAdTemplate, format: TemplateFormatSpec, position: number) => {
    reportAdsClick('ads_templates', 'open_template', {
      templateId: item.id,
      position,
      modality: item.createModality === 'video' ? 'video' : 'image',
    });
    setRecreateTarget({ template: item, aspect: format.ratio });
  };

  const handleCreateSingleFromModal = (payload: RecreateSinglePayload) => {
    const basePrompt = isZh ? payload.template.promptZh : payload.template.promptEn;
    const customLines = [
      isZh ? `品牌 / 商品：${payload.brand}` : `Brand / Product: ${payload.brand}`,
      payload.sellingPoint ? (isZh ? `核心卖点：${payload.sellingPoint}` : `Selling point: ${payload.sellingPoint}`) : '',
      payload.priceTag ? (isZh ? `价格/优惠标：${payload.priceTag}` : `Offer badge: ${payload.priceTag}`) : '',
      isZh ? `输出比例：${payload.aspect}` : `Aspect ratio: ${payload.aspect}`,
      basePrompt,
    ].filter(Boolean).join('\n');
    setRecreateTarget(null);
    if (onCreate) {
      const modality = payload.template.createModality === 'video' ? 'video' : 'image';
      const references = payload.uploadedReference ? [payload.uploadedReference] : [];
      onCreate(
        mediaEditorDestination(modality === 'video' ? 'text-to-video' : 'text-to-image'),
        {
          modality,
          prompt: customLines,
          shotPreferences: { aspect: payload.aspect },
          references,
        },
      );
      return;
    }
    if (payload.template.skillId) {
      onSelectSkill(payload.template.skillId);
    }
  };

  const handleUpgradeToKitFromModal = (scenarioId: ScenarioId, payload: RecreateSinglePayload) => {
    seedAdsStudioFromTemplate(scenarioId, payload, isZh);
    setRecreateTarget(null);
    onOpenScenario?.(scenarioId);
  };

  const handleOpenCinema = (cinema: CinemaTemplate, position: number) => {
    if (!onCreate) return;
    reportAdsClick('ads_templates', 'open_template', {
      templateId: cinema.id,
      position,
      modality: 'video',
    });
    const copy = isZh ? cinema.zh : cinema.en;
    onCreate(mediaEditorDestination(cinema.scene), {
      modality: 'video',
      prompt: copy.prompt,
      shotPreferences: { aspect: cinema.aspect, duration: cinema.duration },
      references: [],
    });
  };

  return (
    <div className="om-ads-collection">
      <div className="om-ads-collection-bar">
        <nav className="om-design-scene-tabs om-ads-collection-tabs" aria-label={t('Ad template categories')}>
          {COLLECTION_TABS.map(entry => {
            const isSelected = tab === entry.id;
            return (
              <Button
                key={entry.id}
                type="button"
                size="sm"
                variant="plain"
                className="om-nav-item"
                aria-current={isSelected ? 'page' : undefined}
                onClick={() => {
                  setTab(entry.id);
                  setExpanded(false);
                  reportAdsClick('ads_templates', 'category_select', { filter: entry.id });
                }}
              >
                {t(entry.enLabel)}
              </Button>
            );
          })}
        </nav>

        <div className="om-ads-collection-tools">
          <GallerySearchField
            className="om-ads-template-search"
            label={t('Search templates or ratio…')}
            value={query}
            onChange={setQuery}
          />
        </div>
      </div>

      {visibleItems.length === 0 ? (
        <div className="om-discovery-empty om-ads-collection-empty">
          <span>{t('No matching templates.')}</span>
          <Button type="button" size="sm" variant="secondary" onClick={() => setQuery('')}>
            {t('Clear search')}
          </Button>
        </div>
      ) : (
        <div className="om-ads-justified-rows">
          {justifiedRows.map((row, rowIndex) => {
            const trackList = row.entries.map(entry => `${entry.format.aspectNum.toFixed(4)}fr`);
            if (row.trailingSpacer > 0.05) {
              trackList.push(`${row.trailingSpacer.toFixed(4)}fr`);
            }
            return (
              <div
                key={`row-${rowIndex}-${row.entries[0]?.item.key ?? 'empty'}`}
                className="om-ads-justified-row"
                style={{ gridTemplateColumns: trackList.join(' ') }}
              >
                {row.entries.map(({ item, format }, colIndex) => {
                  const position = rowIndex * 4 + colIndex;
                  if (item.kind === 'curated') {
                    return (
                      <CollectionCuratedCard
                        key={item.key}
                        item={item.curated}
                        format={format}
                        isZh={isZh}
                        actionLabel={t('Preview style')}
                        onSelect={() => handleOpenCurated(item.curated, format, position)}
                      />
                    );
                  }

                  return (
                    <CollectionCinemaCard
                      key={item.key}
                      cinema={item.cinema}
                      format={format}
                      isZh={isZh}
                      actionLabel={t('Use shot')}
                      onSelect={() => handleOpenCinema(item.cinema, position)}
                    />
                  );
                })}
                {row.trailingSpacer > 0.05 && <div className="om-ads-justified-spacer" aria-hidden="true" />}
              </div>
            );
          })}
        </div>
      )}

      {hiddenCount > 0 && (
        <div className="om-ads-collection-more">
          <Button
            type="button"
            variant="plain"
            className="om-ads-expand-trigger"
            onClick={() => {
              setExpanded(true);
              reportAdsClick('ads_templates', 'load_more', { filter: tab });
            }}
          >
            <span className="om-ads-expand-title">
              <span>
                {t('Show more templates ({count})', { count: hiddenCount })}
              </span>
              <RemixIcon name="arrow-down-s-line" size={18} />
            </span>
          </Button>
        </div>
      )}

      {recreateTarget && (
        <AdsTemplateRecreateDialog
          draft={templateDraft}
          template={recreateTarget.template}
          initialAspect={recreateTarget.aspect}
          onClose={() => setRecreateTarget(null)}
          onCreateSingle={handleCreateSingleFromModal}
          onUpgradeToKit={handleUpgradeToKitFromModal}
          onOpenSkill={onSelectSkill}
        />
      )}
    </div>
  );
}

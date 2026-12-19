import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type { ScenarioCategory, ScenarioId } from '../../../shared/scenarios';
import type { ScenarioRunSummary } from '../../../shared/scenario-runs';
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator } from '../components/ui/Menu';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useToast } from '../hooks/useToast';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import { useIsKnownCloudGuest, usePrivateCacheEpoch } from '../utils/cloudRuntime';
import { isDeferredP2Error } from '../motion/p2Deferred';
import { peekCachedScenarioList, scenarioClient } from './scenarioClient';

import type { TechniqueStudio } from '../../../shared/studio-catalog';
import { CoverPlaceholder } from '../components/ui/CoverPlaceholder';
import { ensureActiveLocaleNamespaces, useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import type { AssetDraft } from '../motion/AssetComposer';
import {
  creativeStudios,
  mediaEditorDestination,
  type StudioDestination,
} from '../motion/creativeStudios';
import type { SkillParameters } from '../motion/skillCatalog';
import { seedAdsStudioFromTemplate, setAdsStudioSeed } from './adsStudioSeed';
import { reportAdsClick, reportAdsHubPageView } from './adsTracking';
import {
  AdsTemplateCollection,
  type AdsVerticalTrack,
} from './AdsTemplateCollection';
import { AdsTemplateRecreateDialog, type AdsTemplateDraft, type RecreateSinglePayload } from './AdsTemplateRecreateDialog';
import { curatedAdArtwork, curatedAdTemplates, type CuratedAdTemplate } from './curatedAdTemplates';
import { curatedAdTemplatesExtra } from './curatedAdTemplatesExtra';
import { curatedConversionTemplates } from './curatedConversionTemplates';
import { flagshipSuiteTemplates } from './sTierAdTemplates';
import { scenarioCover } from './scenarioCovers';
import {
  studioScenes,
  studiosForScene,
  type StudioSceneId,
} from './scenarioStudios';
import '../../../packages/design-system/studio/discovery.css';
import '../motion/sceneDiscovery.css';
import '../design/design.css';
import './scenarioStyles';

const LazySkillsPage = lazy(() =>
  Promise.all([
    import('../motion/SkillsPage'),
    ensureActiveLocaleNamespaces(['skills', 'assets']).catch(() => {}),
  ]).then(([module]) => ({ default: module.SkillsPage })),
);

const SHORT_CARD_COPY: Record<
  ScenarioId,
  {
    index: string;
    icon: string;
    badgeEn: string;
    badgeZh: string;
    title: string;
    zhTitle: string;
    descEn: string;
    descZh: string;
    parts: readonly string[];
    zhParts: readonly string[];
  }
> = {
  'black-friday': {
    index: '01',
    icon: 'shopping-bag-3-line',
    badgeEn: 'E-commerce',
    badgeZh: '电商大促',
    title: 'E-commerce Promo Kit',
    zhTitle: '电商卖货全案',
    descEn: 'Supply product facts manually. Local pages and social drafts are available; media requires a supported model and sufficient balance.',
    descZh: '手动确认商品资料后可创建本地页面与社媒草稿；图和视频需可用模型与余额。',
    parts: ['Studio Shots', 'Local Page', 'Model-length Clip', 'Social Drafts'],
    zhParts: ['商品主图', '本地详情页', '模型时长片段', '社媒草稿'],
  },
  'ai-influencer': {
    index: '02',
    icon: 'slideshow-line',
    badgeEn: 'Creator UGC',
    badgeZh: '达人口播',
    title: 'AI Creator & UGC',
    zhTitle: 'AI 达人口播',
    descEn: 'Consistent virtual creator looks, natural voiceover hooks, and vertical 9:16 reels ready to post.',
    descZh: '定制专属出镜人设与自然口播配音，批量输出适配抖音与小红书的 9:16 竖屏带货短片。',
    parts: ['Persona Looks', 'Voiceover', '9:16 Video', 'Hook Captions'],
    zhParts: ['出镜形象', '口播配音', '竖屏带货片', '爆款字幕'],
  },
  'design-full-chain': {
    index: '03',
    icon: 'global-line',
    badgeEn: 'Product Launch',
    badgeZh: '新品发布',
    title: 'Product Launch Kit',
    zhTitle: '新品官网发布',
    descEn: 'Launch-ready landing page HTML, flagship key visuals, and reveal trailers aligned to your brand.',
    descZh: '品牌新品首发全套方案，涵盖可交互首发落地页、旗舰主视觉海报与发布会预热短片。',
    parts: ['Landing Page', 'Hero Visuals', 'Promo Film', 'Launch Deck'],
    zhParts: ['首发落地页', '品牌主视觉', '宣传短片', '社媒宣发'],
  },
  'motion-full-chain': {
    index: '04',
    icon: 'film-line',
    badgeEn: 'Brand Film',
    badgeZh: '品牌短片',
    title: 'Brand Story Film',
    zhTitle: '品牌动效短片',
    descEn: 'Editorial storyboard to 20s kinetic motion film with custom soundtrack and multi-ratio cutdowns.',
    descZh: '从创意分镜到 20s 品牌质感动效短片，自动配齐定制配乐与多平台画幅切片。',
    parts: ['Storyboard', '20s Film', 'Soundtrack', 'Cutdowns'],
    zhParts: ['分镜脚本', '20s 动效片', '定制配乐', '多平台切片'],
  },
  'gemini-4-neon': {
    index: '05',
    icon: 'code-s-slash-line',
    badgeEn: 'Code Motion',
    badgeZh: '交互动效',
    title: 'Interactive Code Motion',
    zhTitle: '交互代码动效',
    descEn: 'Real-time generative HTML motion graphics, high-res key frames, and seamless 15s loops.',
    descZh: '实时代码驱动的交互视觉与动态海报，支持导出高清关键帧与 15s 循环成片。',
    parts: ['Live HTML', 'Key Stills', '15s Loop'],
    zhParts: ['可交互代码', '高清帧', '循环成片'],
  },
};

export type AdsStudioDraft = {
  brief: RefObject<{
    heroUrl: string;
    agentFollowUp: string;
    verticalTrack: AdsVerticalTrack;
    scene: StudioSceneId;
  } | null>;
  template: RefObject<AdsTemplateDraft | null>;
};
export type ScenarioHubProps = {
  draft?: AdsStudioDraft;
  category: ScenarioCategory | null;
  active: boolean;
  onCategory(category: ScenarioCategory | null): void;
  onOpenScenario(id: ScenarioId, runId?: string): void;
  onExplore?: () => void;
  isMarketingRoute?: boolean;
  skillId?: string | null;
  onSkillChange?: (id: string | null) => void;
  onCreate?: (destination: StudioDestination, draft?: AssetDraft) => void;
  skillBriefs?: Map<string, SkillParameters>;
  hasProject?: boolean;
};

function formatHubRunName(
  run: ScenarioRunSummary,
  t: ReturnType<typeof useI18n>['t'],
  formatDate: (value: number | Date, options?: Intl.DateTimeFormatOptions) => string,
): string {
  if (run.productName?.trim()) return run.productName.trim();
  const cleaned = run.title
    .replace(/^((?:Draft|草稿|E-commerce Promo Kit|Black Friday|电商大促带货套件|电商卖货全案)\s*[·—-]\s*)/i, '')
    .trim();
  const isGeneric =
    !cleaned
    || /^(Draft|草稿|E-commerce Promo Kit|Black Friday|电商大促带货套件|电商卖货全案)$/i.test(cleaned)
    || /^\d{4}-\d{2}-\d{2}$/.test(cleaned);
  if (!isGeneric) return cleaned;
  const shortDate = formatDate(run.updatedAt, { month: 'numeric', day: 'numeric' });
  return shortDate
    ? t('Campaign kit · {date}', { date: shortDate })
    : t('Campaign kit');
}

function HubCampaignMenu({
  active,
  onOpenScenario,
}: Pick<ScenarioHubProps, 'active' | 'onOpenScenario'>) {
  const { t, formatDate } = useI18n();
  const [deferred, setDeferred] = useState(false);
  const [runs, setRuns] = useState<ScenarioRunSummary[]>(() => {
    const cached = peekCachedScenarioList({ offset: 0, limit: 12 });
    return (cached?.runs ?? []).filter(item => item.archivedAt === null);
  });

  const refreshRuns = useCallback(() => {
    void scenarioClient
      .list({ offset: 0, limit: 12 })
      .then(res => {
        setDeferred(false);
        setRuns((res.runs ?? []).filter(item => item.archivedAt === null));
      })
      .catch(err => {
        if (isDeferredP2Error(err)) {
          setDeferred(true);
        }
        // Non-blocking quick-resume menu.
      });
  }, []);

  useEffect(() => {
    if (!active) return;
    refreshRuns();
  }, [active, refreshRuns]);

  const sortedRuns = useMemo(() => {
    return [...runs]
      .filter(item => item.doneSteps > 0 || item.poolCount > 0 || item.pendingJobs > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 8);
  }, [runs]);

  if (deferred) {
    return (
      <div className="om-scenario-error-panel" role="status" data-deferred-p2="true">
        <RemixIcon name="route-line" size={16} />
        <span>{t('Workflows are coming in Phase 2.')}</span>
      </div>
    );
  }

  if (sortedRuns.length === 0) return null;

  return (
    <Menu
      presentation="panel"
      className="om-ads-campaign-menu"
      aria-label={t('Recent campaign kits')}
      onOpenChange={open => {
        if (open) refreshRuns();
      }}
      trigger={
        <Button
          variant="plain"
          type="button"
          className="om-fr-history-trigger"
          data-hub-campaign-switcher=""
        >
          <RemixIcon name="history-line" size={14} />
          <span>{t('My kits')}</span>
          <small>{sortedRuns.length}</small>
          <RemixIcon name="arrow-down-s-line" size={14} />
        </Button>
      }
    >
      <MenuGroup>
        <MenuGroupLabel className="om-ads-campaign-menu-head">
          <span>{t('Generated campaign kits')}</span>
        </MenuGroupLabel>
        {sortedRuns.map(item => {
          const isRunning = item.pendingJobs > 0;
          const shortDate = formatDate(item.updatedAt, { month: 'numeric', day: 'numeric' });
          const metaParts = [
            isRunning ? t('Running') : t('Generated'),
            item.poolCount > 0 ? t('{count} assets', { count: item.poolCount }) : null,
            shortDate || null,
          ].filter(Boolean);
          return (
            <MenuItem
              key={item.id}
              className="om-ads-campaign-item"
              onClick={() => onOpenScenario(item.scenarioId, item.id)}
            >
              <span className="om-ads-campaign-item-row">
                <span className="om-ads-campaign-item-dot" data-tone={isRunning ? 'running' : 'done'} aria-hidden="true" />
                <span className="om-ads-campaign-item-copy">
                  <strong className="om-ads-campaign-item-title">{formatHubRunName(item, t, formatDate)}</strong>
                  <span className="om-ads-campaign-item-meta">{metaParts.join(' · ')}</span>
                </span>
              </span>
            </MenuItem>
          );
        })}
      </MenuGroup>
      <MenuSeparator />
      <MenuItem
        className="om-ads-campaign-action"
        onClick={() => onOpenScenario('black-friday')}
      >
        <span className="om-ads-campaign-action-row">
          <RemixIcon name="add-line" size={14} />
          <span>{t('New campaign kit')}</span>
        </span>
      </MenuItem>
    </Menu>
  );
}

export function ScenarioHub({
  draft,
  category,
  active,
  onCategory,
  onOpenScenario,
  onExplore: _onExplore,
  isMarketingRoute = false,
  skillId = null,
  onSkillChange,
  onCreate,
  skillBriefs,
  hasProject = false,
}: ScenarioHubProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const accountEpoch = usePrivateCacheEpoch();
  const cloudGuest = useIsKnownCloudGuest();
  const workflowsEnabled = useCloudFeatureEnabled('workflows');
  const isZh = locale.toLowerCase().startsWith('zh');
  const hubScrollRef = useRef<HTMLElement>(null);
  const templatesSectionRef = useRef<HTMLElement>(null);
  const trackedActiveRef = useRef(false);
  useEffect(() => {
    if (active && !trackedActiveRef.current) {
      trackedActiveRef.current = true;
      reportAdsHubPageView(hasProject);
    } else if (!active) {
      trackedActiveRef.current = false;
    }
  }, [active, hasProject]);
  const [localSkillId, setLocalSkillId] = useState<string | null>(skillId);
  useEffect(() => {
    setLocalSkillId(skillId);
  }, [skillId]);
  const activeSkillId = isMarketingRoute ? skillId : localSkillId;
  const handleSkillSelect = useCallback(
    (nextId: string | null) => {
      setLocalSkillId(nextId);
      if (isMarketingRoute && onSkillChange) {
        onSkillChange(nextId);
      }
    },
    [isMarketingRoute, onSkillChange],
  );

  const marketingStudio = useMemo(
    () =>
      creativeStudios.find(
        (entry): entry is TechniqueStudio =>
          entry.surface === 'techniques' && entry.id === 'marketing',
      ),
    [],
  );
  const activeSkillStudio = useMemo(() => {
    if (!activeSkillId) return marketingStudio;
    return (
      creativeStudios.find(
        (entry): entry is TechniqueStudio =>
          entry.surface === 'techniques' && entry.techniques.some(id => id === activeSkillId),
      ) ?? undefined
    );
  }, [activeSkillId, marketingStudio]);

  const isPureGameTrack = false;
  const verticalTrack: AdsVerticalTrack = 'commerce';

  const [scene, setScene] = useState<StudioSceneId>(() => {
    if (category === 'campaign') return 'ecommerce';
    if (category === 'role') return 'social';
    return draft?.brief.current?.scene ?? 'all';
  });
  const [heroUrl, setHeroUrl] = useState(() => draft?.brief.current?.heroUrl ?? '');
  const [agentFollowUp, setAgentFollowUp] = useState(() => draft?.brief.current?.agentFollowUp ?? '');
  useLayoutEffect(() => {
    if (draft) draft.brief.current = { heroUrl, agentFollowUp, verticalTrack, scene };
  }, [draft, heroUrl, agentFollowUp, verticalTrack, scene]);
  const [agentVariantIdx, setAgentVariantIdx] = useState(0);
  const [kitsInView, setKitsInView] = useState(false);
  const [kitsHoveredId, setKitsHoveredId] = useState<ScenarioId | null>(null);
  const [kitSlideTick, setKitSlideTick] = useState(0);
  const [heroRecreateTarget, setHeroRecreateTarget] = useState<CuratedAdTemplate | null>(null);
  const carouselRailRef = useRef<HTMLDivElement>(null);
  const heroInputRef = useRef<HTMLInputElement>(null);
  const agentInputRef = useRef<HTMLInputElement>(null);
  const carouselPausedRef = useRef(false);
  const carouselManualUntilRef = useRef(0);
  const bentoSectionRef = useRef<HTMLElement>(null);
  const bentoStickyRef = useRef<HTMLDivElement>(null);
  const bentoProgrammaticScrollUntilRef = useRef(0);
  const kitsSectionRef = useRef<HTMLElement>(null);

  const templateById = useMemo(
    () =>
      new Map<string, CuratedAdTemplate>(
        [
          ...flagshipSuiteTemplates,
          ...curatedConversionTemplates,
          ...curatedAdTemplatesExtra,
          ...curatedAdTemplates,
        ].map(item => [item.id, item] as const),
      ),
    [],
  );

  // Interactive Framer-style S-Tier Agent Bento (1-to-1 Synced In-Place Tab Switcher)
  const agentShowcaseVariants = useMemo(() => {
    const pic = (id: string, fallback: string) => templateById.get(id)?.poster ?? fallback;
    type BentoCardOverlay =
      | { kind: 'video'; duration: string }
      | { kind: 'offer'; badgeZh: string; badgeEn: string; price: string; origPrice: string; ctaZh: string; ctaEn: string }
      | { kind: 'feature'; badgeZh: string; badgeEn: string };
    type BentoCard = {
      img: string;
      labelZh: string;
      labelEn: string;
      shape?: 'wide' | 'portrait';
      overlay?: BentoCardOverlay;
    };
    type BentoVariant = {
      id: string;
      indexLabel: string;
      scenarioId: ScenarioId;
      isGame: boolean;
      chipZh: string;
      chipEn: string;
      tagZh: string;
      tagEn: string;
      stageTitleZh: string;
      stageTitleEn: string;
      stageDescZh: string;
      stageDescEn: string;
      promptZh: string;
      promptEn: string;
      replyZh: string;
      replyEn: string;
      cards: BentoCard[];
    };

    const commerceVariants: BentoVariant[] = [
      {
        id: 'skincare-campaign',
        indexLabel: '01',
        scenarioId: 'black-friday' as ScenarioId,
        isGame: false,
        chipZh: '美妆个护全案',
        chipEn: 'Beauty Campaign',
        tagZh: '主视觉 + 独立站 + 短片',
        tagEn: 'Hero + Landing + Film',
        stageTitleZh: '同一品牌光影，一次出齐整套大牌物料',
        stageTitleEn: 'One luxury lighting language across every format',
        stageDescZh: '输入商品图或官网链接，自动保持统一瓶身材质与暖石光影，同步延展主图、独立站首屏与商业短片。',
        stageDescEn: 'Keep one cohesive lighting and packaging DNA from hero still to DTC landing page and film.',
        promptZh: '帮我的 SOLIS 护肤套装出 1 套统一暖石光影的主视觉、独立站首屏与晨间商业短片。',
        promptEn: 'Generate a cohesive sunlit travertine campaign for SOLIS: hero set, DTC landing page, and morning film.',
        replyZh: '已按统一暖米石材光影输出整套 SOLIS 物料：买赠主视觉、16:9 官网首屏与晨间仪式短片，点击任意卡片可换图精修。',
        replyEn: 'Generated the unified SOLIS suite: hero bundle still, 16:9 DTC hero page, and morning ritual brand film.',
        cards: [
          { img: pic('conv-offer-skincare', curatedAdArtwork.ambrePerfumeImg), labelZh: '暖石主视觉', labelEn: 'Hero Still' },
          { img: pic('suite-solis-page', curatedAdArtwork.atelierGiftImg), labelZh: '16:9 官网首屏', labelEn: 'DTC Hero Page' },
          { img: pic('suite-solis-film', curatedAdArtwork.ambrePerfumeImg), labelZh: '晨间商业短片', labelEn: 'Brand Film' },
        ],
      },
      {
        id: 'hardware-flagship',
        indexLabel: '02',
        scenarioId: 'design-full-chain' as ScenarioId,
        isGame: false,
        chipZh: '3C 旗舰首发',
        chipEn: 'Flagship Hardware',
        tagZh: '工业微距 + 发布会官网',
        tagEn: 'CNC Macro + Launch Site',
        stageTitleZh: 'Apple 级工业设计摄影与深色旗舰官网',
        stageTitleEn: 'Industrial macro photography & obsidian launch sites',
        stageDescZh: '告别廉价白底贴字图——用 CNC 金属轮廓光、极细参数引线与深色发布会网页，撑起旗舰硬件高客单。',
        stageDescEn: 'Replace generic cutouts with rim-lit CNC macro photography, crisp technical callouts, and dark launch pages.',
        promptZh: '给我的 AURA PRO 降噪耳机出 1 套深色工业风的 CNC 结构特写、桌搭电影帧与首发官网首屏。',
        promptEn: 'Build an obsidian industrial launch kit for AURA PRO: CNC macro, desk film frame, and launch website.',
        replyZh: '已输出 AURA PRO 深色工业首发套件：CNC 铝材结构微距、暗调桌搭电影帧与 16:9 发布会官网，全套参数支持实时改字。',
        replyEn: 'Prepared the AURA PRO dark launch kit: CNC aluminum macro, twilight desk commercial still, and flagship webpage.',
        cards: [
          { img: pic('suite-aura-detail', curatedAdArtwork.lumenAudioImg), labelZh: 'CNC 铝材微距', labelEn: 'CNC Macro' },
          { img: pic('suite-aura-page', curatedAdArtwork.lumenAudioImg), labelZh: '深色首发官网', labelEn: 'Launch Website' },
          { img: pic('suite-aura-film', curatedAdArtwork.lumenAudioImg), labelZh: '旗舰宣传短片', labelEn: 'Hero Film' },
        ],
      },
      {
        id: 'lifestyle-editorial',
        indexLabel: '03',
        scenarioId: 'motion-full-chain' as ScenarioId,
        isGame: false,
        chipZh: '新消费与轻奢',
        chipEn: 'Editorial Lifestyle',
        tagZh: '生活方式 + 品牌大片',
        tagEn: 'Lifestyle + Campaign',
        stageTitleZh: '高质感生活方式种草与杂志级品牌大片',
        stageTitleEn: 'Kinfolk-grade lifestyle seeding & editorial campaigns',
        stageDescZh: '用真实自然光影、建筑感构图与克制留白讲品牌故事，在信息流里一眼拉开与白牌投流图的审美代差。',
        stageDescEn: 'Stand out in social feeds with authentic daylight photography, sculptural framing, and quiet editorial craft.',
        promptZh: '给我的 BIOME 益生菌与轻奢生活方式品牌出 1 套北欧极简静物、独立站与晨间仪式短片。',
        promptEn: 'Create a Scandinavian editorial lifestyle set: clinical apothecary detail, Nordic store page, and morning film.',
        replyZh: '已配齐高审美品牌种草套组：北欧极简静物特写、象牙白独立站首屏与晨间仪式短片，点击即可换上你的产品。',
        replyEn: 'Ready to customize: Scandinavian apothecary still, ivory DTC storefront, and sunlit morning ritual film.',
        cards: [
          { img: pic('suite-biome-detail', curatedAdArtwork.kazeTeaImg), labelZh: '北欧极简静物', labelEn: 'Apothecary Still' },
          { img: pic('suite-biome-page', curatedAdArtwork.kazeTeaImg), labelZh: '象牙白独立站', labelEn: 'Nordic Store' },
          { img: pic('suite-biome-film', curatedAdArtwork.kazeTeaImg), labelZh: '晨间仪式短片', labelEn: 'Morning Film' },
        ],
      },
    ];

    return commerceVariants;
  }, [templateById]);
  const activeAgentVariant = agentShowcaseVariants[agentVariantIdx] ?? agentShowcaseVariants[0];

  // Multi-frame auto-cycling S-tier deliverable covers for Section 01 Campaign Kits
  const kitCarouselCovers = useMemo<Partial<Record<ScenarioId, readonly string[]>>>(() => {
    const pic = (id: string, fallback: string) => templateById.get(id)?.poster ?? fallback;
    return {
      'black-friday': [
        pic('conv-offer-skincare', curatedAdArtwork.northlineBagImg),
        pic('curated-northline-bag', curatedAdArtwork.northlineBagImg),
        pic('curated-noir-gift', curatedAdArtwork.atelierGiftImg),
      ],
      'ai-influencer': [
        pic('trend-mirror-lip-ugc', curatedAdArtwork.miaPodcastImg),
        pic('trend-gym-bottle-ugc', curatedAdArtwork.solaUgcImg),
        pic('trend-desk-pov-reel', curatedAdArtwork.miaPodcastImg),
      ],
      'design-full-chain': [
        pic('suite-aura-page', curatedAdArtwork.lumenAudioImg),
        pic('suite-biome-page', curatedAdArtwork.kazeTeaImg),
        pic('suite-solis-page', curatedAdArtwork.atelierGiftImg),
      ],
      'motion-full-chain': [
        pic('suite-aura-film', curatedAdArtwork.lumenAudioImg),
        pic('suite-solis-film', curatedAdArtwork.ambrePerfumeImg),
        pic('trend-glacier-sneaker', curatedAdArtwork.kineticSneakerImg),
      ],
    };
  }, [templateById]);

  // Curated seamless infinite Hero Carousel — pure commercial / e-commerce showcase
  const heroShowcaseStrip = useMemo<{ template: CuratedAdTemplate; wide?: boolean }[]>(() => {
    const commercePicks: { template: CuratedAdTemplate | undefined; wide?: boolean }[] = [
      { template: templateById.get('conv-offer-skincare') },
      { template: templateById.get('curated-ambre-perfume') },
      { template: templateById.get('suite-aura-film'), wide: true },
      { template: templateById.get('trend-chrome-earbuds') },
      { template: templateById.get('suite-solis-page'), wide: true },
      { template: templateById.get('curated-northline-bag') },
      { template: templateById.get('trend-glazed-serum') },
      { template: templateById.get('suite-biome-page'), wide: true },
      { template: templateById.get('trend-glacier-sneaker') },
    ];
    return commercePicks.filter((entry): entry is { template: CuratedAdTemplate; wide?: boolean } => Boolean(entry.template));
  }, [templateById]);

  // Silky seamless rAF auto-carousel (pauses on hover/focus/modal/reduced-motion; supports trackpad & arrows)
  useEffect(() => {
    const rail = carouselRailRef.current;
    if (!rail || !active || heroRecreateTarget) return;
    if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }

    let rafId = 0;
    let lastTs = performance.now();
    let carry = 0;
    const speedPxPerSec = 38;

    const tick = (now: number) => {
      const dt = Math.min(64, Math.max(0, now - lastTs));
      lastTs = now;
      const half = rail.scrollWidth / 2;
      if (half > 0) {
        if (!carouselPausedRef.current && !document.hidden && now > carouselManualUntilRef.current) {
          carry += (speedPxPerSec * dt) / 1000;
          const whole = Math.floor(carry);
          if (whole >= 1) {
            carry -= whole;
            rail.scrollLeft += whole;
          }
        }
        if (rail.scrollLeft >= half) {
          rail.scrollLeft -= half;
        } else if (rail.scrollLeft < 0) {
          rail.scrollLeft += half;
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [active, heroRecreateTarget]);

  // Scroll-linked module observers: auto-enable kit thumbnails when visible
  useEffect(() => {
    const rootEl = hubScrollRef.current;
    if (!rootEl || typeof IntersectionObserver === 'undefined') return;

    const sectionObserver = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.target === kitsSectionRef.current) setKitsInView(entry.isIntersecting);
        }
      },
      { root: rootEl, threshold: 0.12 },
    );
    if (kitsSectionRef.current) sectionObserver.observe(kitsSectionRef.current);

    return () => {
      sectionObserver.disconnect();
    };
  }, []);

  // Scroll-driven sticky Agent Bento: scrolling down/up through the bento track switches stages 1-to-1
  useEffect(() => {
    const rootEl = hubScrollRef.current;
    if (!rootEl || !active) return;

    let rafId = 0;
    const syncBentoFromScroll = () => {
      rafId = 0;
      if (performance.now() < bentoProgrammaticScrollUntilRef.current) return;
      const trackEl = bentoSectionRef.current;
      const stickyEl = bentoStickyRef.current;
      const count = agentShowcaseVariants.length;
      if (!trackEl || !stickyEl || count <= 1) return;
      const maxTravel = trackEl.offsetHeight - stickyEl.offsetHeight;
      if (maxTravel < 80) return;
      const rootRect = rootEl.getBoundingClientRect();
      const trackRect = trackEl.getBoundingClientRect();
      const stickyTop = Number.parseFloat(window.getComputedStyle(stickyEl).top) || 0;
      const scrolled = rootRect.top + stickyTop - trackRect.top;
      const progress = Math.max(0, Math.min(1, scrolled / maxTravel));
      const nextIdx = Math.min(count - 1, Math.floor(progress * count));
      setAgentVariantIdx(prev => (prev === nextIdx ? prev : nextIdx));
    };

    const scheduleSync = () => {
      if (!rafId) rafId = window.requestAnimationFrame(syncBentoFromScroll);
    };

    rootEl.addEventListener('scroll', scheduleSync, { passive: true });
    window.addEventListener('resize', scheduleSync, { passive: true });
    scheduleSync();

    return () => {
      rootEl.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [active, agentShowcaseVariants.length]);

  const selectAgentVariant = useCallback(
    (idx: number) => {
      setAgentVariantIdx(idx);
      const rootEl = hubScrollRef.current;
      const trackEl = bentoSectionRef.current;
      const stickyEl = bentoStickyRef.current;
      const count = agentShowcaseVariants.length;
      if (!rootEl || !trackEl || !stickyEl || count <= 1) return;
      const maxTravel = trackEl.offsetHeight - stickyEl.offsetHeight;
      if (maxTravel < 80) return;
      const rootRect = rootEl.getBoundingClientRect();
      const trackRect = trackEl.getBoundingClientRect();
      const stickyTop = Number.parseFloat(window.getComputedStyle(stickyEl).top) || 0;
      const trackStartScrollTop = rootEl.scrollTop + (trackRect.top - rootRect.top) - stickyTop;
      const targetProgress = (idx + 0.5) / count;
      const targetTop = Math.max(0, trackStartScrollTop + targetProgress * maxTravel);
      bentoProgrammaticScrollUntilRef.current = performance.now() + 550;
      rootEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    },
    [agentShowcaseVariants.length],
  );

  // Auto-rotate Section 01 Campaign Kit thumbnails while scrolled into view
  useEffect(() => {
    if (!active || !kitsInView || heroRecreateTarget) return;
    if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const id = window.setInterval(() => {
      if (!document.hidden) setKitSlideTick(prev => prev + 1);
    }, 3600);
    return () => window.clearInterval(id);
  }, [active, heroRecreateTarget, kitsInView]);

  const nudgeCarousel = (direction: -1 | 1) => {
    const rail = carouselRailRef.current;
    if (!rail) return;
    const half = rail.scrollWidth / 2;
    carouselManualUntilRef.current = performance.now() + 700;
    if (direction < 0 && rail.scrollLeft < 420 && half > 0) {
      rail.scrollLeft += half;
    } else if (direction > 0 && half > 0 && rail.scrollLeft > half - 420) {
      rail.scrollLeft -= half;
    }
    rail.scrollBy({ left: direction * 394, behavior: 'smooth' });
  };

  useEffect(() => {
    if (category === 'campaign') setScene('ecommerce');
    else if (category === 'role') setScene('social');
    else if (category === null && !draft) setScene('all');
  }, [category, draft]);

  const effectiveKitScene: StudioSceneId = scene;
  const visibleKitScenes = studioScenes;

  const filteredScenarios = useMemo(() => {
    const list = studiosForScene(effectiveKitScene);
    // Symmetrical 4-column flagship commercial row; Code Motion stays accessible via header button.
    return effectiveKitScene === 'all' ? list.filter(item => item.id !== 'gemini-4-neon') : list;
  }, [effectiveKitScene]);

  const launchScenarioOrCreate = (scenarioId: ScenarioId) => {
    onOpenScenario(scenarioId);
  };

  const handleHeroStart = (overrideBrief?: string) => {
    const raw = overrideBrief ?? heroUrl;
    if (overrideBrief === undefined && raw.trim().length === 0) {
      toast.showToast(
        t('Please enter a product link or brief first'),
        'error',
        'feedback',
      );
      heroInputRef.current?.focus();
      return;
    }
    const trimmed = raw.trim();
    const isUrl = /(https?:\/\/|www\.)/i.test(trimmed);
    const targetId: ScenarioId =
      trimmed && isUrl && !/(naver|shop|amazon|taobao|tmall|product|item|dp\/)/i.test(trimmed)
        ? 'design-full-chain'
        : 'black-friday';

    if (trimmed) {
      const urlMatch = trimmed.match(/https?:\/\/\S+|www\.\S+/i);
      const urlPart = urlMatch ? urlMatch[0] : undefined;
      const ideaPart = urlPart ? trimmed.replace(urlPart, '').replace(/^[\s·—-]+/, '').trim() : trimmed;
      setAdsStudioSeed({
        targetScenarioId: targetId,
        url: urlPart,
        idea: ideaPart || undefined,
        sourceTemplateTitle: isZh ? '广告工作室 · 快速生成' : 'Ads Studio Quick Start',
        sourceTemplatePoster: curatedAdArtwork.ambrePerfumeImg,
      });
    }
    reportAdsClick('ads_hero', 'try_prompt', {
      sceneId: targetId,
      promptEdited: Boolean(trimmed),
    });
    launchScenarioOrCreate(targetId);
  };

  const handleAgentComposerSubmit = () => {
    if (agentFollowUp.trim().length === 0) {
      toast.showToast(
        t('Please enter a product link or brief first'),
        'error',
        'feedback',
      );
      agentInputRef.current?.focus();
      return;
    }
    handleHeroStart(agentFollowUp);
  };

  const handleHeroCreateSingle = (payload: RecreateSinglePayload) => {
    const basePrompt = isZh ? payload.template.promptZh : payload.template.promptEn;
    const customLines = [
      isZh ? `品牌 / 商品：${payload.brand}` : `Brand / Product: ${payload.brand}`,
      payload.sellingPoint ? (isZh ? `核心卖点：${payload.sellingPoint}` : `Selling point: ${payload.sellingPoint}`) : '',
      payload.priceTag ? (isZh ? `价格/优惠标：${payload.priceTag}` : `Offer badge: ${payload.priceTag}`) : '',
      isZh ? `输出比例：${payload.aspect}` : `Aspect ratio: ${payload.aspect}`,
      basePrompt,
    ].filter(Boolean).join('\n');
    setHeroRecreateTarget(null);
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
      handleSkillSelect(payload.template.skillId);
    }
  };

  const handleHeroUpgradeToKit = (scenarioId: ScenarioId, payload: RecreateSinglePayload) => {
    seedAdsStudioFromTemplate(scenarioId, payload, isZh);
    setHeroRecreateTarget(null);
    onOpenScenario(scenarioId);
  };

  const openAgentVariant = (variant: (typeof agentShowcaseVariants)[number]) => {
    launchScenarioOrCreate(variant.scenarioId);
  };

  return (
    <div className="om-ads-hub-shell" data-skill-detail-open={Boolean(activeSkillId) || undefined}>
      <main
        ref={hubScrollRef}
        className="om-explore om-ads-framer-hub"
        data-scenario-hub=""
        data-category={category ?? 'all'}
        data-active={active ? 'true' : 'false'}
        aria-label="Ads Studio"
      >
        {/* HERO — Framer-Inspired Editorial Stack + Edge-to-Edge Showcase Strip + Floating 3-Zone Bar */}
        <header className="om-fr-hero" data-track={verticalTrack}>
          <div className="om-fr-container om-fr-hero-head om-fr-hero-head--unified">
            <div className="om-fr-hero-copy">
              <h1 className="om-fr-hero-title">
                <span>{t('Explore, generate, and refine')}</span>
                <span>{t('full-stack ad campaigns')}</span>
              </h1>
              <p className="om-fr-hero-sub">
                {t('One product link or photo to cohesive hero shots, landing page, promo shorts & social posts')}
              </p>
            </div>

            {/* Unified Centered Action Row: Command Bar + Matching-Height Campaign History Switcher */}
            <div className="om-fr-hero-action-row">
              <div className="om-fr-hero-command-bar">
                <RemixIcon name="link" size={16} className="om-fr-hero-command-ico" aria-hidden="true" />
                <input
                  ref={heroInputRef}
                  type="text"
                  value={heroUrl}
                  aria-label={t('Product URL or campaign brief')}
                  placeholder={t('Paste a product URL (Naver / Shopify / Amazon), or describe your product…')}
                  onChange={event => setHeroUrl(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      handleHeroStart();
                    }
                  }}
                />
                <Button
                  type="button"
                  size="md"
                  variant="primary"
                  className="om-fr-hero-command-cta"
                  icon={<RemixIcon name="sparkling-line" size={14} />}
                  onClick={() => handleHeroStart()}
                >
                  {t('Start campaign kit')}
                </Button>
              </div>
              {workflowsEnabled && !cloudGuest && (
                <HubCampaignMenu key={`hub-kits-${accountEpoch}`} active={active} onOpenScenario={onOpenScenario} />
              )}
            </div>
          </div>

          {/* Seamless Infinite Carousel Strip (Hover-to-Pause · Trackpad Swipe · Prev/Next Arrows · Click to Recreate) */}
          <div
            className="om-fr-showcase-stage"
            onMouseEnter={() => { carouselPausedRef.current = true; }}
            onMouseLeave={() => { carouselPausedRef.current = false; }}
          >
            <div
              ref={carouselRailRef}
              className="om-fr-showcase-rail"
              role="region"
              aria-label={isZh ? '精选广告作品轮播' : 'Featured ad carousel'}
            >
              {[0, 1].map(loopCopy => (
                <div
                  key={loopCopy}
                  className="om-fr-showcase-group"
                  aria-hidden={loopCopy === 1 || undefined}
                >
                  {heroShowcaseStrip.map(({ template, wide }, stripIdx) => (
                    <Button
                      key={`${loopCopy}:${template.id}`}
                      variant="plain"
                      type="button"
                      tabIndex={loopCopy === 1 ? -1 : 0}
                      className={wide ? 'om-fr-showcase-card om-fr-showcase-card--wide' : 'om-fr-showcase-card'}
                      onClick={() => {
                        reportAdsClick('ads_hero', 'open_template', {
                          templateId: template.id,
                          position: stripIdx,
                          modality: template.createModality === 'video' ? 'video' : 'image',
                        });
                        setHeroRecreateTarget(template);
                      }}
                    >
                      <img
                        src={template.poster}
                        alt={isZh ? template.titleZh : template.titleEn}
                        draggable={false}
                      />
                      <span className="om-fr-showcase-meta">
                        <span className="om-fr-showcase-brand">{template.brand}</span>
                        <span className="om-fr-showcase-cta">
                          {t('View style')}
                          <RemixIcon name="arrow-right-up-line" size={12} />
                        </span>
                      </span>
                    </Button>
                  ))}
                </div>
              ))}
            </div>

            <div className="om-fr-showcase-edge-fade om-fr-showcase-edge-fade--left" aria-hidden="true" />
            <div className="om-fr-showcase-edge-fade om-fr-showcase-edge-fade--right" aria-hidden="true" />

            <IconButton
              type="button"
              variant="secondary"
              size="md"
              className="om-fr-carousel-nav om-fr-carousel-nav--prev"
              aria-label={isZh ? '上一组作品' : 'Previous showcase'}
              icon={<RemixIcon name="arrow-left-s-line" size={18} />}
              onClick={event => {
                nudgeCarousel(-1);
                event.currentTarget.blur();
              }}
            />
            <IconButton
              type="button"
              variant="secondary"
              size="md"
              className="om-fr-carousel-nav om-fr-carousel-nav--next"
              aria-label={isZh ? '下一组作品' : 'Next showcase'}
              icon={<RemixIcon name="arrow-right-s-line" size={18} />}
              onClick={event => {
                nudgeCarousel(1);
                event.currentTarget.blur();
              }}
            />
          </div>
        </header>

        <div className="om-fr-container om-fr-sections">
          {/* AGENT BENTO SHOWCASE — Scroll-Linked Sticky Stage + Simplified Right Agent Rail */}
          <section
            ref={bentoSectionRef}
            className="om-fr-section om-fr-section--bento-track"
            style={{ '--om-fr-bento-steps': agentShowcaseVariants.length } as CSSProperties}
            aria-labelledby="om-ads-bento-heading"
          >
            <div ref={bentoStickyRef} className="om-fr-bento-sticky">
              <div className="om-fr-section-head">
                <div>
                  <h2 id="om-ads-bento-heading" className="om-fr-section-title">
                    {isPureGameTrack ? (
                      isZh ? (
                        <>
                          <span>更快出宣发，更像大作，</span>
                          <span>而且每一张都能随时改</span>
                        </>
                      ) : (
                        <>
                          <span>Launch faster. Look AAA.</span>
                          <span>Still yours to refine.</span>
                        </>
                      )
                    ) : isZh ? (
                      <>
                        <span>更快出创意，更像大牌，</span>
                        <span>而且每一张都能随时改</span>
                      </>
                    ) : (
                      <>
                        <span>Faster campaigns. Better visuals.</span>
                        <span>Still yours to refine.</span>
                      </>
                    )}
                  </h2>
                </div>
              </div>

              <div className="om-fr-agent-bento">
                {/* Left Column: Single Focused Stage Synced 1-to-1 With Scroll, Right Tabs & Bottom Dots */}
                {(() => {
                  const bentoItem = activeAgentVariant;
                  return (
                    <div
                      data-active="true"
                      className="om-fr-bento-stage om-fr-bento-stage--single"
                      onClick={() => openAgentVariant(bentoItem)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          openAgentVariant(bentoItem);
                        }
                      }}
                    >
                      <div
                        key={`${bentoItem.id}-stack`}
                        className={bentoItem.isGame ? 'om-fr-bento-stack om-fr-bento-stack--game' : 'om-fr-bento-stack'}
                        aria-hidden="true"
                      >
                        {bentoItem.cards.map((card, idx) => {
                          const shape = 'shape' in card ? card.shape : undefined;
                          const overlay = 'overlay' in card ? card.overlay : undefined;
                          return (
                            <figure
                              key={`${bentoItem.id}-${idx}`}
                              className="om-fr-bento-layer"
                              data-layer={idx}
                              data-shape={shape}
                            >
                              <img src={card.img} alt="" draggable={false} />
                              {overlay?.kind === 'video' && (
                                <div className="om-fr-bento-video-overlay">
                                  <span className="om-fr-bento-play-btn">
                                    <RemixIcon name="play-fill" size={14} />
                                  </span>
                                  <span className="om-fr-bento-duration" lang="en">{overlay.duration}</span>
                                </div>
                              )}
                              {overlay?.kind === 'feature' && (
                                <span className="om-fr-bento-feature-badge">
                                  {isZh ? overlay.badgeZh : overlay.badgeEn}
                                </span>
                              )}
                              {overlay?.kind === 'offer' && (
                                <div className="om-fr-bento-offer-hud">
                                  <span className="om-fr-bento-offer-close">×</span>
                                  <div className="om-fr-bento-offer-bottom">
                                    <span className="om-fr-bento-offer-pill">
                                      {isZh ? overlay.badgeZh : overlay.badgeEn}
                                    </span>
                                    <span className="om-fr-bento-offer-cta">
                                      <strong>{overlay.price}</strong>
                                      <s>{overlay.origPrice}</s>
                                      <span>{isZh ? overlay.ctaZh : overlay.ctaEn}</span>
                                    </span>
                                  </div>
                                </div>
                              )}
                              {overlay?.kind !== 'offer' && (
                                <figcaption>{isZh ? card.labelZh : card.labelEn}</figcaption>
                              )}
                            </figure>
                          );
                        })}
                      </div>

                      <div className="om-fr-bento-stage-foot">
                        <div key={`${bentoItem.id}-caption`} className="om-fr-bento-caption">
                          <span className="om-fr-bento-eyebrow">
                            {isZh ? bentoItem.chipZh : bentoItem.chipEn}
                          </span>
                          <h3>{isZh ? bentoItem.stageTitleZh : bentoItem.stageTitleEn}</h3>
                          <p>{isZh ? bentoItem.stageDescZh : bentoItem.stageDescEn}</p>
                        </div>

                        <div
                          className="om-fr-stage-dots"
                          role="group"
                          aria-label={isZh ? '切换演示方向' : 'Switch preview direction'}
                          onClick={event => event.stopPropagation()}
                        >
                          {agentShowcaseVariants.map((item, dotIdx) => (
                            <Button
                              key={item.id}
                              variant="plain"
                              type="button"
                              className="om-fr-stage-dot"
                              aria-pressed={agentVariantIdx === dotIdx}
                              aria-label={isZh ? item.tagZh : item.tagEn}
                              onClick={() => selectAgentVariant(dotIdx)}
                            />
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {/* Right Agent Panel — Minimal Borderless Rail Synced 1-to-1 With Scroll */}
                <aside className="om-fr-agent-rail" aria-label={isZh ? 'AI 方案推演演示' : 'AI agent demo'}>
                  <div key={`${activeAgentVariant.id}-bubble`} className="om-fr-agent-bubble">
                    <span className="om-fr-agent-context-chip">
                      {isZh ? activeAgentVariant.chipZh : activeAgentVariant.chipEn}
                    </span>
                    <span className="om-fr-agent-bubble-text">
                      {isZh ? activeAgentVariant.promptZh : activeAgentVariant.promptEn}
                    </span>
                  </div>

                  <div
                    className="om-fr-agent-switches"
                    role="tablist"
                    aria-label={isZh ? '切换演示方向' : 'Switch preview direction'}
                  >
                    {agentShowcaseVariants.map((variant, idx) => (
                      <Button
                        key={variant.id}
                        variant="plain"
                        type="button"
                        role="tab"
                        aria-selected={agentVariantIdx === idx}
                        className="om-fr-agent-switch-btn"
                        onClick={() => selectAgentVariant(idx)}
                        onKeyDown={event => {
                          if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
                            event.preventDefault();
                            selectAgentVariant((idx + 1) % agentShowcaseVariants.length);
                          } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
                            event.preventDefault();
                            selectAgentVariant((idx - 1 + agentShowcaseVariants.length) % agentShowcaseVariants.length);
                          }
                        }}
                      >
                        <span className="om-fr-agent-switch-label">
                          <span className="om-fr-agent-switch-index" lang="en">{variant.indexLabel}</span>
                          <span>{isZh ? variant.tagZh : variant.tagEn}</span>
                        </span>
                        <RemixIcon name="arrow-right-line" size={13} className="om-fr-agent-switch-arrow" />
                      </Button>
                    ))}
                  </div>

                  <div className="om-fr-agent-composer">
                    <input
                      ref={agentInputRef}
                      type="text"
                      value={agentFollowUp}
                      aria-label={isPureGameTrack ? (isZh ? '粘贴游戏链接或输入核心玩法' : 'Paste game URL or brief') : t('Paste a product URL or brief to build your full kit…')}
                      placeholder={isPureGameTrack ? (isZh ? '粘贴游戏链接或输入卖点，生成全套素材…' : 'Paste a game URL or brief to build your full kit…') : t('Paste a product URL or brief to build your full kit…')}
                      onChange={event => setAgentFollowUp(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          handleAgentComposerSubmit();
                        }
                      }}
                    />
                    <div className="om-fr-agent-composer-foot">
                      <span className="om-fr-agent-model" lang="en">OpenDesign Agent</span>
                      <Button
                        variant="plain"
                        type="button"
                        className="om-fr-agent-send"
                        data-ready={agentFollowUp.trim().length > 0 ? 'true' : undefined}
                        aria-label={isZh ? '立即生成全套物料' : 'Generate full kit'}
                        onClick={() => handleAgentComposerSubmit()}
                      >
                        <RemixIcon name="arrow-up-line" size={14} />
                      </Button>
                    </div>
                  </div>
                </aside>
              </div>
            </div>
          </section>

          {/* SECTION 01 — Commercial Campaign Kits (hidden on pure Game track to avoid duplicating Bento + Game Templates) */}
          {!isPureGameTrack && (
            <section
              ref={kitsSectionRef}
              className="om-fr-section"
              aria-labelledby="om-ads-kits-heading"
            >
            <div className="om-fr-section-head">
              <div>
                <h2 id="om-ads-kits-heading" className="om-fr-section-title">
                  {t('What commerce teams create with Ads Studio')}
                </h2>
                <p className="om-fr-section-sub">
                  {t('Guided campaign kits built to ship multi-format commercial ad assets in minutes.')}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="om-fr-kits-motion-cta"
                icon={<RemixIcon name="film-ai-line" size={14} />}
                onClick={() => {
                  reportAdsClick('ads_kits', 'open_scene', { sceneId: 'gemini-4-neon' });
                  launchScenarioOrCreate('gemini-4-neon');
                }}
              >
                <span>{t('Motion Ad Kit')}</span>
                <RemixIcon name="arrow-right-line" size={14} />
              </Button>
            </div>

            {!isPureGameTrack && (
              <nav className="om-design-scene-tabs" aria-label={t('Workflow categories')}>
                {visibleKitScenes.map(item => {
                  const activeTab = effectiveKitScene === item.id;
                  return (
                    <Button
                      key={item.id}
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-nav-item"
                      aria-current={activeTab ? 'page' : undefined}
                      onClick={() => {
                        setScene(item.id);
                        reportAdsClick('ads_kits', 'category_select', { filter: item.id });
                        onCategory(item.id === 'ecommerce' ? 'campaign' : item.id === 'social' ? 'role' : null);
                      }}
                    >
                      {isZh ? item.zhLabel : t(item.label)}
                    </Button>
                  );
                })}
              </nav>
            )}

            {/* Pure-Outline Transparent Grid Frame (Framer Marketers Style: Clean Header Top -> Large Auto-Cycling Visual Below) */}
            <div className="om-fr-hairline-grid" data-cols={filteredScenarios.length}>
              {filteredScenarios.map((scenario, cellIdx) => {
                const copy = SHORT_CARD_COPY[scenario.id];
                const frames = kitCarouselCovers[scenario.id];
                const frameIdx = frames && frames.length > 0
                  ? (kitsHoveredId === scenario.id ? 0 : (kitSlideTick + cellIdx) % frames.length)
                  : 0;
                const coverSrc = frames?.[frameIdx] ?? scenarioCover(scenario.id);
                const cardTitle = isZh ? copy.zhTitle : t(copy.title);
                const parts = isZh ? copy.zhParts : copy.parts;
                const launchKit = () => {
                  reportAdsClick('ads_kits', 'open_scene', { sceneId: scenario.id, position: cellIdx });
                  launchScenarioOrCreate(scenario.id);
                };
                return (
                  <article
                    key={`${scene}:${scenario.id}`}
                    className="om-fr-hairline-cell"
                    data-scenario-card={scenario.id}
                    onMouseEnter={() => setKitsHoveredId(scenario.id)}
                    onMouseLeave={() => setKitsHoveredId(null)}
                    onClick={launchKit}
                  >
                    <div className="om-fr-cell-head">
                      <Button
                        type="button"
                        variant="plain"
                        className="om-ads-tpl-title-btn"
                        onClick={event => {
                          event.stopPropagation();
                          launchKit();
                        }}
                      >
                        <h3>{cardTitle}</h3>
                      </Button>
                      <span className="om-fr-cell-enter" aria-hidden="true">
                        <RemixIcon name="arrow-right-up-line" size={15} />
                      </span>
                    </div>

                    <div className="om-fr-cell-media">
                      {coverSrc ? (
                        <img
                          key={coverSrc}
                          src={coverSrc}
                          alt=""
                          className="om-fr-cell-img-fade"
                          decoding="async"
                          draggable={false}
                        />
                      ) : (
                        <CoverPlaceholder fill />
                      )}
                      {frames && frames.length > 1 && (
                        <span className="om-fr-cell-dots" aria-hidden="true">
                          {frames.map((_, dotIdx) => (
                            <i key={dotIdx} data-active={dotIdx === frameIdx || undefined} />
                          ))}
                        </span>
                      )}
                    </div>

                    <p className="om-fr-cell-parts">{parts.join(' · ')}</p>
                  </article>
                );
              })}
            </div>
          </section>
          )}

          {/* SECTION 02 — Curated Templates (Pure Dual-Track) */}
          <section
            ref={templatesSectionRef}
            className="om-fr-section"
            aria-labelledby="om-ads-templates-heading"
          >
            <div className="om-fr-section-head">
              <div>
                <h2 id="om-ads-templates-heading" className="om-fr-section-title">
                  {t('Ad templates by stage — try one or build the kit')}
                </h2>
                <p className="om-fr-section-sub">
                  {isPureGameTrack
                    ? isZh
                      ? '挑一张游戏宣发样片，直连游戏工作室作品或贴商店链接，一键出全渠道规格与买量片'
                      : 'Pick a game placement template, sync from Game Studio directly, and ship every store ratio.'
                    : isZh
                      ? '先选一张顺眼的商业样片 10 秒换图做同款，满意再一键扩展为同系列整套物料'
                      : 'Pick a proven creative to swap in your product in seconds, or expand it into a full cohesive campaign kit.'}
                </p>
              </div>

            </div>

            <AdsTemplateCollection
              templateDraft={draft?.template}
              root={hubScrollRef}
              active={active && !activeSkillId}
              activeSkillId={activeSkillId}
              onSelectSkill={id => handleSkillSelect(activeSkillId === id ? null : id)}
              onOpenScenario={id => onOpenScenario(id)}
              onCreate={onCreate}
            />
          </section>

          {/* CLOSING CTA — Framer-Style Centered Bottom Prompt */}
          <section className="om-fr-closing" aria-label={isZh ? '立即开始' : 'Get started'}>
            <h2 className="om-fr-closing-title">
              {t('Your next campaign starts here')}
            </h2>
            <p className="om-fr-closing-sub">
              {isPureGameTrack
                ? isZh
                  ? '直连游戏工作室作品或粘贴 Steam / TapTap 链接，3 分钟出齐全渠道封面、实机截图与买量预告。'
                  : 'Sync your Game Studio project or paste a Steam / TapTap link to ship store covers, screenshots, and trailers in minutes.'
                : isZh
                  ? '链接目前仅保存。手动补充并确认商品资料后使用分步流程；图片和视频需可用模型及余额，发布前核对全部结果。'
                  : 'Links are saved without parsing. Confirm product facts manually and use the step-by-step workflow. Media requires a supported model and sufficient balance; review outputs before publishing.'}
            </p>
            <div className="om-fr-closing-bar">
              <input
                type="text"
                value={heroUrl}
                aria-label={isPureGameTrack ? (isZh ? '输入游戏链接与核心卖点' : 'Game URL or brief') : isZh ? '输入商品链接与核心卖点' : 'Product URL or brief'}
                placeholder={
                  isPureGameTrack
                    ? isZh
                      ? '粘贴 Steam / TapTap 链接，或输入游戏名与核心玩法…'
                      : 'Paste a Steam or TapTap URL, or describe your game…'
                    : isZh
                      ? '粘贴 Shopify / Amazon 链接，或输入品牌与核心卖点…'
                      : 'Paste a store URL, or describe your campaign…'
                }
                onChange={event => setHeroUrl(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    handleHeroStart();
                  }
                }}
              />
              <Button
                type="button"
                size="md"
                variant="primary"
                className="om-fr-hero-command-cta"
                onClick={() => handleHeroStart()}
              >
                {t('Start generating')}
              </Button>
            </div>
          </section>
        </div>
      </main>

      {heroRecreateTarget && (
        <AdsTemplateRecreateDialog
          draft={draft?.template}
          template={heroRecreateTarget}
          onClose={() => setHeroRecreateTarget(null)}
          onCreateSingle={handleHeroCreateSingle}
          onUpgradeToKit={handleHeroUpgradeToKit}
          onOpenSkill={handleSkillSelect}
        />
      )}

      {activeSkillId && (
        <Suspense fallback={null}>
          <LazySkillsPage
            detailOnly
            studio={activeSkillStudio}
            skillId={activeSkillId}
            onSkillChange={handleSkillSelect}
            onCreate={onCreate}
            briefs={skillBriefs}
            hasProject={hasProject}
          />
        </Suspense>
      )}
      <StudioToastViewport {...toast} />
    </div>
  );
}

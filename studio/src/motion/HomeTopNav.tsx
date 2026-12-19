import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { creativeStudios, type CreativeStudio, type MediaStudio } from '../../../shared/studio-catalog';
import { BrandLogo } from '../../../packages/design-system/react/BrandLogo';
import { HappyWanMark, NanoBananaMark } from '../../../packages/design-system/react/ExternalProductMarks';
import { brand } from '../../../packages/design-system/index.js';
import { RemixIcon } from '../icons/RemixIcons';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import { isDesktopApp, openExternalUrl } from '../utils/platformHost';
import { useI18n } from '../i18n/I18n';
import { DesktopWindowControls, useEffectiveStudioContext, type AppNavigationProps } from './AppSidebar';
import { useOptionalAgentTasks } from '../super-agent/AgentTasksContext';
import { ApplicationAccountMenu } from './ApplicationChrome';
import { BetaBadge } from './BetaBadge';
import { CommunityLink } from './CommunityLink';
import { FeedbackPopover } from './FeedbackPopover';
import { mediaNavDestination, primaryStudioBadge } from './studioDestinations';
import { reportCreativeClick } from './exploreTracking';
import { EXTERNAL_PRODUCT_LINKS, externalProductHref } from './externalProductLinks';
import { send, slugField } from './reporting';
import { trackV2ElementClicked } from './trackingV2';
import { useV2RouteContext } from '../router/V2RouteContext';
import { normalizeStudio, sanitizeSnakeEnum } from '../../../tracking/v2/contract';
import { GitHubLink } from './GitHubLink';
import { PricingEntry } from './PricingEntry';
import { useLocation } from 'react-router';
import { HOME_COMMUNITY_PATH } from './homeRoutes';
import { writeWorkspaceHistory } from '../utils/workspaceHistory';
import { workspacePageHref } from './workspacePageRouting';
import { useWorkspaceChrome } from './WorkspaceChromeContext';
import { WorkspaceSearchTrigger } from './WorkspaceSearchTrigger';
import './homeLanding.css';

/**
 * The Community path. Built from the Explore link so it keeps what every workspace link keeps (embedding
 * parameters, the open project, session and project hash), with Explore filters cleared and the path swapped for Community.
 */
function communityTarget() {
  const explore = new URL(workspacePageHref(window.location.href, { explore: true, community: null, medium: null }), window.location.origin);
  explore.pathname = HOME_COMMUNITY_PATH;
  return explore.pathname + explore.search + explore.hash;
}

/** Studios shown on the global top bar, in this order. */
const PRIMARY_STUDIOS = ['game', 'motion', 'design'] as const;

/** Remember the last active pill geometry across route remounts so tab switches still glide smoothly. */
let lastNavIndicator: { left: number; width: number } | null = null;

/**
 * Persistent global horizontal navigation bar across Explore, Studios, media editors, Community, and MCP.
 * Full-width browse pages keep the bar standalone; Studio and workspace routes dock the collapsible
 * workspace utility rail (New task · Library · Tasks) directly beneath it.
 */
export function HomeTopNav({
  currentPage,
  activeChatId,
  activeGameId,
  destination,
  soundTab,
  specialty,
  motionActive,
  designActive,
  cinemaActive,
  scenarioActive,
  settings,
  trackingPage,
  onNewTask,
  onSelectChat,
  onOpenPage,
  onChooseStudio,
  onNavigate,
  onOpenScenario,
  onOpenScenarioHub,
  openSettings,
  openAsset,
  onCommunity,
  onSkill,
  onOpenDesignScene,
  onOpenDesignProject,
  onOpenMotionProject,
  onOpenGame,
  onOpenBrandKit,
  onOpenMcp,
  onNotify,
}: AppNavigationProps & {
  onOpenSidebar?: () => void;
  sidebarDocked?: boolean;
  sidebarOpen?: boolean;
}) {
  const { t, locale } = useI18n();
  const { openAssets, assetsOpen } = useWorkspaceChrome();
  const agentTasks = useOptionalAgentTasks();
  const pathname = useLocation().pathname.replace(/\/$/, '');
  const isOnCommunity = pathname === HOME_COMMUNITY_PATH;
  const onMcp = currentPage === 'mcp' || pathname.startsWith('/mcp-setup');
  const onPlugins = currentPage === 'plugins' || pathname.startsWith('/plugins');
  const onSkills = pathname.startsWith('/skills');
  const studioById = new Map<string, CreativeStudio>(creativeStudios.map(studio => [studio.id, studio]));
  const gamesEnabled = useCloudFeatureEnabled('gameStudio');
  const designEnabled = useCloudFeatureEnabled('designStudio');
  const primary = PRIMARY_STUDIOS
    .filter(id => (gamesEnabled || id !== 'game') && (designEnabled || id !== 'design'))
    .map(id => studioById.get(id))
    .filter((studio): studio is CreativeStudio => Boolean(studio));
  const audioStudio = creativeStudios.find((studio): studio is MediaStudio => studio.surface === 'media' && studio.primaryModality === 'audio');
  const activeChatIntent = currentPage === 'agent' && activeChatId
    ? agentTasks?.conversations.find(item => item.id === activeChatId)?.intent ?? null
    : null;
  const activeStudioContext = useEffectiveStudioContext({
    currentPage,
    activeChatId,
    specialty,
    motionActive,
    designActive,
    cinemaActive,
    scenarioActive,
    destination,
    soundTab,
    activeChatIntent,
  });

  const rawStudioActive = (studio: CreativeStudio) => {
    if (studio.id === 'game') return activeStudioContext === 'game' || Boolean(activeGameId && specialty?.id === 'game');
    if (studio.id === 'motion') return activeStudioContext === 'motion';
    if (studio.id === 'design') return activeStudioContext === 'design';
    if (studio.id === 'cinema') return Boolean(cinemaActive);
    return (studio.id === destination?.studio.id && !destination?.landing && !destination?.mediaTab) || studio.id === specialty?.id;
  };
  const onNonNavSurface = Boolean(settings || onSkills);
  const activeNavKey = onNonNavSurface
    ? null
    : onMcp
      ? 'mcp'
      : onPlugins
        ? 'plugins'
        : isOnCommunity
          ? 'community'
          : (() => {
            const matchedStudio = primary.find(rawStudioActive);
            if (matchedStudio) return `studio:${matchedStudio.id}`;
            if (assetsOpen) return null;
            if (Boolean(soundTab) || destination?.scene.modality === 'audio') return 'audio';
            if (destination?.scene.modality === 'image') return 'image';
            if (destination?.scene.modality === 'video' || Boolean(cinemaActive)) return 'video';
            if (currentPage === 'explore') return 'explore';
            return null;
          })();
  const isStudioActive = (studio: CreativeStudio) => activeNavKey === `studio:${studio.id}`;
  const onAudio = activeNavKey === 'audio';
  const onImage = activeNavKey === 'image';
  const onVideo = activeNavKey === 'video';
  const onExplore = activeNavKey === 'explore';
  const onCommunityActive = activeNavKey === 'community';
  const onMcpActive = activeNavKey === 'mcp';
  const onPluginsActive = activeNavKey === 'plugins';

  const navRef = useRef<HTMLElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const positionedRef = useRef(false);
  const [hasIndicator, setHasIndicator] = useState(false);

  useLayoutEffect(() => {
    const nav = navRef.current;
    const indicator = indicatorRef.current;
    if (!nav || !indicator) return;
    const active = nav.querySelector<HTMLElement>('.om-home-topnav-link[aria-current="page"]');
    if (!active || active.offsetWidth === 0) {
      indicator.style.opacity = '0';
      if (!active) lastNavIndicator = null;
      return;
    }
    const target = { left: active.offsetLeft, width: active.offsetWidth };
    setHasIndicator(true);
    const prev = lastNavIndicator;
    const moved = Boolean(prev && (prev.left !== target.left || prev.width !== target.width));

    if (!positionedRef.current && moved && prev) {
      indicator.dataset.animate = 'false';
      indicator.style.transform = `translate3d(${prev.left}px, 0, 0)`;
      indicator.style.width = `${prev.width}px`;
      indicator.style.opacity = '1';
      void indicator.offsetWidth;
      indicator.dataset.animate = 'true';
      indicator.style.transform = `translate3d(${target.left}px, 0, 0)`;
      indicator.style.width = `${target.width}px`;
    } else {
      indicator.dataset.animate = positionedRef.current && moved ? 'true' : 'false';
      indicator.style.transform = `translate3d(${target.left}px, 0, 0)`;
      indicator.style.width = `${target.width}px`;
      indicator.style.opacity = '1';
    }
    positionedRef.current = true;
    lastNavIndicator = target;
  }, [activeNavKey, locale]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const indicator = indicatorRef.current;
      const active = nav.querySelector<HTMLElement>('.om-home-topnav-link[aria-current="page"]');
      if (!indicator || !active || active.offsetWidth === 0) return;
      const target = { left: active.offsetLeft, width: active.offsetWidth };
      indicator.dataset.animate = 'false';
      indicator.style.transform = `translate3d(${target.left}px, 0, 0)`;
      indicator.style.width = `${target.width}px`;
      lastNavIndicator = target;
    });
    observer.observe(nav);
    return () => observer.disconnect();
  }, []);

  const routeCtx = useV2RouteContext({
    page: currentPage === 'explore' ? 'explore' : currentPage === 'agent' ? 'chat' : currentPage === 'mcp' ? 'settings' : 'studio',
  });
  // Same events as the sidebar, tagged nav_layout=top so the two layouts can be compared.
  const click = (element: 'nav_explore' | 'nav_studio' | 'nav_media' | 'nav_mcp' | 'nav_more', navTarget: string, inOverflow = false, studioId?: string) => {
    send('ui_click', { page_name: trackingPage, area: 'creative_nav', element, nav_layout: 'top', in_overflow: inOverflow, ...slugField('nav_target', navTarget), ...slugField('studio_id', studioId) });
    trackV2ElementClicked({
      page: routeCtx.page,
      ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
      area: 'header',
      element: 'nav_item',
      option_value: sanitizeSnakeEnum(navTarget) ?? 'other',
      nav_target: sanitizeSnakeEnum(navTarget) ?? 'other',
    }, { studio: normalizeStudio(studioId ?? activeStudioContext ?? routeCtx.studio) });
  };
  const chooseStudio = (studio: CreativeStudio, inOverflow = false) => {
    click('nav_studio', studio.id, inOverflow, studio.id);
    onChooseStudio(studio);
  };
  return (
    <header className="om-home-topnav" aria-label={t('Home navigation')}>
      <Button variant="plain" type="button" className="om-nav-item om-home-topnav-brand" aria-label={`${brand.editorName} (Beta)`} onClick={() => { click('nav_explore', 'explore'); onOpenPage('explore'); }}>
        <BrandLogo variant="editor" compact />
        <BetaBadge />
      </Button>
      <nav ref={navRef} className="om-home-topnav-links" data-has-indicator={hasIndicator || undefined} aria-label={t('Home navigation')}>
        <span ref={indicatorRef} className="om-home-topnav-indicator" aria-hidden="true" />
        <Button variant="plain" type="button" className="om-home-topnav-link" aria-current={onExplore ? 'page' : undefined} onClick={() => { click('nav_explore', 'explore'); onOpenPage('explore'); }}>
          {t('Explore')}
        </Button>
        <span className="om-home-topnav-divider" aria-hidden="true" />
        {primary.map(studio => (
          <Button
            key={studio.id}
            variant="plain"
            type="button"
            className="om-home-topnav-link"
            data-studio={studio.id}
            data-badge={primaryStudioBadge(studio)}
            aria-current={isStudioActive(studio) ? 'page' : undefined}
            onClick={() => chooseStudio(studio)}
          >
            {t(studio.title)}
          </Button>
        ))}
        <span className="om-home-topnav-divider" aria-hidden="true" />
        <Button variant="plain" type="button" className="om-home-topnav-link" aria-current={onImage ? 'page' : undefined} onClick={() => { click('nav_media', 'image'); onNavigate(mediaNavDestination('image', destination)); }}>
          {t('Image')}
        </Button>
        <Button variant="plain" type="button" className="om-home-topnav-link" aria-current={onVideo ? 'page' : undefined} onClick={() => { click('nav_media', 'video'); onNavigate(mediaNavDestination('video', destination)); }}>
          {t('Video')}
        </Button>
        {audioStudio && (
          <Button variant="plain" type="button" className="om-home-topnav-link" aria-current={onAudio ? 'page' : undefined} onClick={() => { click('nav_media', 'audio'); onChooseStudio(audioStudio, 'audio'); }}>
            {t('Audio')}
          </Button>
        )}
        <span className="om-home-topnav-divider" aria-hidden="true" />
        {gamesEnabled && <Button variant="plain" type="button" className="om-home-topnav-link" aria-current={onCommunityActive ? 'page' : undefined} onClick={() => { click('nav_more', 'community'); writeWorkspaceHistory(communityTarget()); }}>
          {t('Community', undefined, 'home nav')}
        </Button>}
        <Button variant="plain" type="button" className="om-home-topnav-link" aria-current={onMcpActive ? 'page' : undefined} onClick={() => { click('nav_mcp', 'mcp'); onOpenPage('mcp'); }}>
          MCP
        </Button>
        <Button variant="plain" type="button" className="om-home-topnav-link" aria-current={onPluginsActive ? 'page' : undefined} onClick={() => { click('nav_more', 'plugins'); onOpenPage('plugins'); }}>
          {t('Plugins')}
        </Button>
        {EXTERNAL_PRODUCT_LINKS.map((link, index) => {
          const href = externalProductHref(link, locale);
          const hint = t('Open {value0} in a new tab', { value0: link.label });
          const hintId = `om-home-topnav-external-hint-${link.id}`;
          const reportExternalClick = () => {
            reportCreativeClick(
              trackingPage,
              'creative_nav',
              'open_external',
              { navTarget: link.id, position: index + 1, inOverflow: false },
              undefined,
              { v2Only: true },
            );
          };
          return (
            <a
              key={link.id}
              className="om-home-topnav-link om-home-topnav-external"
              data-external-product={link.id}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              title={hint}
              aria-label={link.label}
              aria-describedby={hintId}
              onClick={event => {
                reportExternalClick();
                if (isDesktopApp()) {
                  event.preventDefault();
                  void openExternalUrl(href);
                }
              }}
              onAuxClick={event => {
                if (event.button !== 1) return;
                reportExternalClick();
                if (isDesktopApp()) {
                  event.preventDefault();
                  void openExternalUrl(href);
                }
              }}
            >
              <span className="om-home-topnav-external-mark" aria-hidden="true">
                {link.id === 'nano3' ? <NanoBananaMark width={16} height={16} /> : <HappyWanMark width={16} height={16} />}
              </span>
              <span className="om-home-topnav-external-label" lang="en">{link.label}</span>
              <span className="om-home-topnav-external-arrow" aria-hidden="true">
                <RemixIcon name="arrow-right-up-line" size={12} />
              </span>
              <span className="sr-only" id={hintId}>{hint}</span>
            </a>
          );
        })}
      </nav>
      <div className="om-home-topnav-actions">
        <WorkspaceSearchTrigger
          onSkill={onSkill}
          destination={destination}
          onLibrary={openAssets}
          onAccount={() => openSettings('account')}
          onAsset={openAsset}
          onScene={onNavigate}
          onStudio={onChooseStudio}
          onCommunity={onCommunity}
          onNewAgentChat={onNewTask}
          onAgentChat={onSelectChat}
          onOpenDesignScene={onOpenDesignScene}
          onOpenDesignProject={onOpenDesignProject}
          onOpenMotionProject={onOpenMotionProject}
          onOpenGame={onOpenGame}
          onOpenBrandKit={onOpenBrandKit}
          onOpenMcp={onOpenMcp}
          onOpenSettings={openSettings}
          onOpenScenario={id => onOpenScenario?.(id)}
          onOpenScenarioHub={onOpenScenarioHub}
          onNotify={onNotify}
        />
        <FeedbackPopover />
        <CommunityLink />
        <PricingEntry trackingPage={trackingPage} layout="header" />
        <GitHubLink />
        <ApplicationAccountMenu variant="header" settings={settings} openSettings={openSettings} trackingPage={trackingPage} />
        <DesktopWindowControls />
      </div>
    </header>
  );
}

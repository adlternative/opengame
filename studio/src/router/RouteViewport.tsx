import type { ExploreCampaign } from '../motion/campaignAttribution';
import { Suspense, startTransition, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import type { AdsStudioDraft } from '../scenario/ScenarioHub';
import { usePrivateCacheEpoch } from '../utils/cloudRuntime';
import type { GameCard } from '../../../shared/game-contract';
import { creativeStudios, type CreativeStudio, type TechniqueStudio } from '../../../shared/studio-catalog';
import type { ScenarioId } from '../../../shared/scenarios';
import { findScenarioRouting } from '../motion/routingMeta';
import { OpenDesignLoadingMark } from '../components/ui/OpenDesignLoadingMark';
import { ensureActiveLocaleNamespaces, useI18n } from '../i18n/I18n';
import { lazyWithChunkReload } from '../utils/chunkReload';
import type { AssetDraft } from '../motion/AssetComposer';
import type { LibraryAssetTab } from '../motion/AssetsPage';
import { mediaEditorDestination, motionStudio, type StudioDestination } from '../motion/studioDestinations';
import { reportCreativeClick } from '../motion/exploreTracking';
import { useExploreClarity } from '../motion/exploreClarity';
import type { McpClient } from '../motion/mcpClients';
import type { McpEntry } from '../motion/pageTracking';
import { SettingsSurfaceBoundary } from '../motion/SettingsSurfaceBoundary';
import type { SkillParameters } from '../motion/skillCatalog';
import type { SoundTabId } from '../motion/soundTabs';
import { queueSuperAgentHandoff } from '../motion/superAgentHandoff';
import { useCheckoutReturnRefresh } from '../motion/entitlementAttribution';
import { WorkspaceBreadcrumb } from '../motion/WorkspaceBreadcrumb';
import type { WorkspaceChrome } from '../motion/WorkspaceChromeContext';
import type { ExploreFilters, SettingsSection, WorkspacePage, WorkspacePagePatch } from '../motion/workspacePageRouting';
import type { ProviderSetupEntry } from '../../../shared/workspace-url';
import type { FableAgentSelectionMatch } from '../motion/model-hubs/fableCollection';
import { restoreWorkspaceSource, type WorkspaceSource } from '../utils/workspaceHistory';
import {
  LazyAssetsPage,
  LazyBrandKitPage,
  LazyCinemaStudioPage,
  LazyCreativeWorkspace,
  LazyDesignProjectEditor,
  LazyDesignScenePage,
  LazyExploreStudios,
  LazySuperAgentWorkspace,
  LazyMcpConnectionPage,
  LazyModelHub,
  LazyModelOverview,
  LazyMotionStudioPage,
  LazyNotFoundPage,
  LazyPluginsPage,
  LazyScenarioHub,
  LazyScenarioWorkspace,
  LazySettingsCenter,
  LazySkillsPage,
} from './lazyPages';
import { KeepAliveSlot, useKeepAliveVisited } from './KeepAliveOutlet';
import { RouteErrorBoundary } from './RouteErrorBoundary';
import { resolveActiveWorkspaceRoute } from './routeRegistry';
import { useCloudFeatureEnabled, useExternalAgentSetupAvailable } from '../utils/cloudFeatures';
import { GameBuildReadyNotice } from '../super-agent/GameBuildReadyNotice';

function RouteLoadingFallback() {
  return (
    <div className="motion-route-skeleton" role="status" aria-busy="true">
      <OpenDesignLoadingMark height={32} />
    </div>
  );
}

const LazyHomeTemplateGallery = lazyWithChunkReload(async () => {
  const [gallery] = await Promise.all([
    import('../super-agent/HomeTemplateGallery'),
    ensureActiveLocaleNamespaces(['assets', 'design', 'skills', 'model-hub']),
  ]);
  return { default: gallery.HomeTemplateGallery };
});

const HOME_GALLERY_PLACEHOLDER = <section className="om-sa-home-templates" aria-hidden="true" />;

/**
 * Defer importing the below-the-fold template gallery chunk and its 4 extra locale namespaces
 * until after the Create hero and composer have painted, while reserving the gallery slot so
 * `.om-sa-home:has(.om-sa-home-templates)` keeps the hero top-aligned with zero CLS.
 */
function DeferredHomeTemplateGallery(props: ComponentProps<typeof LazyHomeTemplateGallery>) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!props.active || ready) return;
    let cancelled = false;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const activate = () => {
      if (cancelled) return;
      startTransition(() => setReady(true));
    };
    const rafId = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(() => {
          if (cancelled) return;
          const ric = (window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
          }).requestIdleCallback;
          if (typeof ric === 'function') {
            idleId = ric(activate, { timeout: 250 });
          } else {
            timerId = setTimeout(activate, 0);
          }
        })
      : null;
    if (rafId === null) timerId = setTimeout(activate, 0);
    return () => {
      cancelled = true;
      if (rafId !== null && typeof window !== 'undefined') window.cancelAnimationFrame?.(rafId);
      if (idleId !== null && typeof window !== 'undefined') {
        (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(idleId);
      }
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [props.active, ready]);

  if (!ready) return HOME_GALLERY_PLACEHOLDER;
  return (
    <Suspense fallback={HOME_GALLERY_PLACEHOLDER}>
      <LazyHomeTemplateGallery {...props} />
    </Suspense>
  );
}

/** Non-settings routes recover through the generic page boundary; Settings keeps its own. */
function RouteSurface({ children }: { children: ReactNode }) {
  return <RouteErrorBoundary>{children}</RouteErrorBoundary>;
}

export type RouteViewportProps = {
  page: WorkspacePage;
  projectId?: string;
  source: WorkspaceSource | null;
  fromExplore: boolean;
  fromSuperAgent: boolean;
  hostChrome: boolean;
  templatesPage: boolean;
  connectionsOpen: boolean;
  lastExplore: ExploreFilters;
  exploreCampaign: ExploreCampaign;
  motionEditorDisabled: boolean;
  motionTemplatesOpen: boolean;
  standaloneMcp: boolean;
  visibleSettings: SettingsSection | null;
  showStudioBackToExplore: boolean;
  connectionEntry: McpEntry;
  studioVisit: number;
  communityHubArrival: number;
  agentHomeVisit: number;
  selectedAgentMode?: string | null;
  studioDrafts: RefObject<Map<string, AssetDraft>>;
  skillBriefs: RefObject<Map<string, SkillParameters>>;
  libraryTrigger: RefObject<HTMLElement | null>;
  openLibrary: WorkspaceChrome['openLibrary'];
  openModelSettings: () => void;
  openProviderSettings?: (provider?: string, entryFrom?: ProviderSetupEntry) => void;
  navigatePage: (patch: WorkspacePagePatch, replace?: boolean, mode?: 'from-page' | 'keep') => void;
  openHome: () => void;
  openSettings: (section: SettingsSection, entry?: McpEntry) => void;
  closeSettings: () => void;
  openMcp: (client?: McpClient, example?: string, fromPage?: boolean) => void;
  openSkill: (skill: string) => void;
  closeSkills: () => void;
  openStudio: (studio: StudioDestination | null, seed?: string | AssetDraft, mode?: 'from-page') => void;
  openStudioFromPage: (studio: StudioDestination, seed?: string | AssetDraft) => void;
  chooseStudio: (entry: CreativeStudio, kind?: 'image' | 'video' | 'audio', mode?: 'from-page') => void;
  openModelFromPage: (id: string) => void;
  openModelHub: (id: string) => void;
  openScenarioHub: (fromPage?: boolean) => void;
  openScenario: (scenario: ScenarioId, runId?: string, fromPage?: boolean, entry?: WorkspacePage['scenarioEntry']) => void;
  openMotionEditor: (targetId?: string) => Promise<void>;
  openMotionProject: (id: string) => Promise<boolean>;
  returnToExplore: () => void;
  returnToSuperAgent: () => void;
  selectAssetRoute: (assetId: string | null, assetVersion: string | null) => void;
};

export function RouteViewport({
  page,
  projectId,
  source,
  fromExplore,
  fromSuperAgent,
  hostChrome,
  templatesPage,
  connectionsOpen,
  lastExplore,
  exploreCampaign,
  motionEditorDisabled,
  motionTemplatesOpen,
  standaloneMcp,
  visibleSettings,
  showStudioBackToExplore,
  connectionEntry,
  studioVisit,
  communityHubArrival,
  agentHomeVisit,
  selectedAgentMode,
  studioDrafts,
  skillBriefs,
  libraryTrigger,
  openLibrary,
  openModelSettings,
  openProviderSettings,
  navigatePage,
  openHome,
  openSettings,
  closeSettings,
  openMcp,
  openSkill,
  closeSkills,
  openStudio,
  openStudioFromPage,
  chooseStudio,
  openModelFromPage,
  openModelHub,
  openScenarioHub,
  openScenario,
  openMotionEditor,
  openMotionProject,
  returnToExplore,
  returnToSuperAgent,
  selectAssetRoute,
}: RouteViewportProps) {
  const gameStudioEnabled = useCloudFeatureEnabled('gameStudio');
  const externalAgentSetup = useExternalAgentSetupAvailable();
  const workflowsEnabled = useCloudFeatureEnabled('workflows');
  const openAdsEnabled = useCloudFeatureEnabled('openAds');
  const designStudioEnabled = useCloudFeatureEnabled('designStudio');
  const brandKitEnabled = useCloudFeatureEnabled('brandKit');
  const { t, locale } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const exploreClarityActive = Boolean(page.explore && !templatesPage && !page.settings && !connectionsOpen);
  useExploreClarity(exploreClarityActive, {
    locale,
    pathname: typeof window !== 'undefined' ? window.location.pathname : undefined,
  });
  // The Explore hero sits inside the `<Activity mode="hidden">` keep-alive boundary, so this viewport (mounted
  // across route switches) owns its checkout-return listener and stays reachable after the user leaves Explore.
  const markHeroCheckoutReturn = useCheckoutReturnRefresh('explore', 'explore_bf_hero');
  // Kept here, like the hero's, so a purchase finished after leaving Explore still refreshes the plan.
  const markGridCheckoutReturn = useCheckoutReturnRefresh('explore', 'explore_bf_grid');
  const [externalGameRemixSeed, setExternalGameRemixSeed] = useState<{ id: number; game: GameCard } | null>(null);
  const [externalSelectionSeed, setExternalSelectionSeed] = useState<{
    id: number;
    preferredSelection?: FableAgentSelectionMatch | null;
    targetLabel?: string;
  } | null>(null);
  const remixSeedSeqRef = useRef(0);
  const openGameStudioDetail = (gameId?: string, view?: 'templates' | 'news') => {
    const gameStudio = creativeStudios.find(
      (s): s is TechniqueStudio => s.surface === 'techniques' && s.id === 'game',
    );
    if (gameStudioEnabled && gameStudio) {
      navigatePage(
        { specialty: gameStudio, ...(!gameId && !view ? { selectedAgentMode: 'game' as const } : {}), gameId: gameId ?? null, gameTemplates: view === 'templates', gameNews: view === 'news', skill: null, templates: false, ...lastExplore },
        false,
        'from-page',
      );
    }
  };
  const returnFromGameStudio = () => {
    if (source) {
      try {
        if (new URL(source.href).pathname.startsWith('/model-hub/') && restoreWorkspaceSource(source)) return;
      } catch {
        // Ignore malformed source href and fall back to Explore.
      }
    }
    returnToExplore();
  };
  const { settings, assets: assetsOpen, skills: skillsOpen } = page;
  const [libraryTabRequest, setLibraryTabRequest] = useState<{ kind: LibraryAssetTab; epoch: number } | null>(null);
  const openLibraryBrandKit = useCallback((kitId?: string | null) => {
    navigatePage({ settings: 'brand-kit', brandKit: kitId ?? null, templates: false });
  }, [navigatePage]);
  const openLibraryAssetTab = useCallback((kind: LibraryAssetTab) => {
    setLibraryTabRequest(prev => ({ kind, epoch: (prev?.epoch ?? 0) + 1 }));
    navigatePage({ assets: true, settings: null, brandKit: null, templates: false });
  }, [navigatePage]);
  const activeRoute = resolveActiveWorkspaceRoute(page, { templatesPage, standaloneMcp });
  const keepAliveRouteId = activeRoute.id === 'game' ? 'agent' : activeRoute.id;
  const keepAliveVisited = useKeepAliveVisited(keepAliveRouteId, [
    ...(page.explore ? (['explore'] as const) : []),
    ...(page.superAgent || (gameStudioEnabled && page.specialty?.id === 'game') ? (['agent'] as const) : []),
    ...(assetsOpen ? (['assets'] as const) : []),
  ]);
  const superAgentActive = page.superAgent && !templatesPage && !settings;
  const gameStudioActive = gameStudioEnabled && page.specialty?.id === 'game' && !skillsOpen && !settings && !templatesPage;
  const adsStudioActive = openAdsEnabled && page.specialty?.id === 'ads' && !skillsOpen && !settings && !templatesPage;
  // Retain the brief and the last template form without keeping the media-heavy hub mounted.
  const accountEpoch = usePrivateCacheEpoch();
  const adsDraft = useMemo<AdsStudioDraft>(() => ({
    brief: { current: null }, template: { current: null },
  }), [accountEpoch]);
  const unifiedSuperAgentActive = superAgentActive || gameStudioActive;
  const designWorkflowEntry = page.scenarioEntry === 'design';
  const mcpPage = settings === 'mcp' && (
    <LazyMcpConnectionPage
      entry={connectionEntry}
      projectId={projectId}
      hasProject={Boolean(projectId)}
      previewsEnabled={!connectionsOpen}
      openLibrary={openLibrary}
      openProviders={provider => provider && openProviderSettings ? openProviderSettings(provider) : openModelSettings()}
      route={page}
      onRouteChange={navigatePage}
      inSettings={page.mcpInSettings}
      breadcrumb={page.mcpInSettings && source && <WorkspaceBreadcrumb source={source} destination="MCP" />}
      footerNav={{
        onNavigate: openStudioFromPage,
        onChooseStudio: studio => chooseStudio(studio, undefined, 'from-page'),
        onModelHub: openModelHub,
        onOpenAgent: () => navigatePage({ superAgent: true, superAgentChat: null, superAgentMode: null, templates: false }),
        onBrandKit: () => openSettings('brand-kit'),
        onMcp: () => openMcp(undefined, undefined, true),
        onStartScenario: id => openScenario(id, undefined, true),
        onOpenScenarioHub: () => openScenarioHub(true),
      }}
    />
  );

  // A single always-mounted Suspense boundary lets React's startTransition keep
  // the currently visible route painted while the next lazy chunk resolves,
  // avoiding blank flashes or skeleton flickers on in-app navigation.
  return (
    <>
    <Suspense fallback={<RouteLoadingFallback />}>
      {page.notFound && !templatesPage && <RouteSurface><LazyNotFoundPage onExplore={openHome} /></RouteSurface>}
      <KeepAliveSlot
        routeId="explore"
        active={page.explore && !templatesPage}
        visited={keepAliveVisited}
        className="om-explore-host"
      >
        <RouteSurface>
          <LazyExploreStudios
            campaign={exploreCampaign}
            onMarkHeroCheckoutReturn={markHeroCheckoutReturn}
            onMarkGridCheckoutReturn={markGridCheckoutReturn}
            initialTemplateCollection={page.templateCollection}
            onModel={openModelFromPage}
            onModelHub={openModelHub}
            onOpenMotionEditor={() => void openMotionEditor()}
            motionEditorDisabled={motionEditorDisabled}
            onOpenBlackFriday={trigger => {
              openLibrary(trigger);
            }}
            onCreators={trigger => {
              libraryTrigger.current = trigger;
              navigatePage({ templates: true, creators: true, creator: null, template: null });
            }}
            onBrandKit={brandKitEnabled ? () => openSettings('brand-kit') : undefined}
            onMcp={externalAgentSetup ? (client, example) => openMcp(client, example, true) : undefined}
            onSelectDesignScene={
              designStudioEnabled
                ? designScene => navigatePage({ designScene, designProject: null, templates: false, ...lastExplore })
                : undefined
            }
            onOpenDesignProject={
              designStudioEnabled
                ? id => navigatePage({ designScene: 'projects', designProject: id, templates: false, ...lastExplore })
                : undefined
            }
            onStartScenario={workflowsEnabled ? id => openScenario(id, undefined, true) : undefined}
            onOpenScenarioHub={workflowsEnabled ? () => openScenarioHub(true) : undefined}
            onOpenGameStudio={openGameStudioDetail}
            onOpenAgent={() => {
              navigatePage({ superAgent: true, superAgentChat: null, superAgentMode: null, templates: false });
            }}
            onBuildGameInSuperAgent={prompt => {
              const trimmed = prompt?.trim();
              if (trimmed) {
                queueSuperAgentHandoff({
                  prompt: trimmed,
                  mode: 'game',
                  newChat: true,
                  autoSend: true,
                });
              }
              navigatePage({ superAgent: true, superAgentChat: null, superAgentMode: 'game', selectedAgentMode: 'game', templates: false });
            }}
            filters={lastExplore}
            onChooseStudio={studio => chooseStudio(studio, undefined, 'from-page')}
            active={page.explore && !templatesPage && !connectionsOpen}
            onNavigate={openStudioFromPage}
            onSkill={openSkill}
          />
        </RouteSurface>
      </KeepAliveSlot>

      {((workflowsEnabled && page.scenarioHub) || adsStudioActive) && !templatesPage && !settings && (
        <div className="om-explore-host om-route-surface">
          <RouteSurface>
            <LazyScenarioHub
              key={adsStudioActive ? `ads-${accountEpoch}` : 'workflows'}
              draft={adsStudioActive ? adsDraft : undefined}
              category={page.scenarioCategory}
              active={!connectionsOpen}
              onCategory={scenarioCategory => navigatePage({ scenarioCategory }, true)}
              onOpenScenario={(id, runId) => openScenario(id, runId, true)}
              isMarketingRoute={adsStudioActive}
              skillId={adsStudioActive ? page.skill : null}
              onSkillChange={skill => navigatePage({ skill })}
              onCreate={openStudioFromPage}
              skillBriefs={skillBriefs.current}
              hasProject={Boolean(projectId)}
            />
          </RouteSurface>
        </div>
      )}

      {workflowsEnabled && page.scenario && !templatesPage && !settings && (
        <div className={`om-assets-host om-scenario-host${designWorkflowEntry ? '' : ' om-route-surface'}`} style={{ padding: 0 }}>
          <RouteSurface>
            <LazyScenarioWorkspace
              key={designWorkflowEntry ? `${page.scenario}:design` : page.scenario}
              scenarioId={page.scenario}
              designEntry={designWorkflowEntry}
              runId={page.scenarioRun}
              stepId={page.scenarioStep}
              mode={page.scenarioMode}
              active={!connectionsOpen}
              onRoute={(patch, replace) =>
                navigatePage(
                  {
                    ...(patch.run !== undefined ? { scenarioRun: patch.run } : {}),
                    ...(patch.step !== undefined ? { scenarioStep: patch.step } : {}),
                    ...(patch.mode !== undefined ? { scenarioMode: patch.mode } : {}),
                  },
                  Boolean(replace),
                )
              }
              onExplore={returnToExplore}
              onOpenHub={() => openScenarioHub()}
              breadcrumb={
                source && !fromExplore ? (
                  <WorkspaceBreadcrumb
                    source={source}
                    destination={
                      page.scenario
                        ? (() => {
                            const meta = findScenarioRouting(page.scenario);
                            if (!meta) return 'OpenAds';
                            return designWorkflowEntry ? t(meta.title) : (isZh ? meta.studioZhTitle : meta.studioTitle);
                          })()
                        : 'OpenAds'
                    }
                  />
                ) : undefined
              }
              onOpenDesignProject={id =>
                navigatePage(
                  { designScene: 'projects', designProject: id, templates: false, ...lastExplore },
                  false,
                  'from-page',
                )
              }
              onOpenMotionProject={id => openMotionProject(id)}
              onOpenModelHub={openModelHub}
              onOpenBlackFriday={trigger => {
                openLibrary(trigger);
              }}
              onOpenTemplateLibrary={trigger => openLibrary(trigger)}
              onOpenStudioScene={(target, prompt) => openStudioFromPage(target, prompt)}
              onOpenProviders={provider => {
                if (provider && openProviderSettings) openProviderSettings(provider);
                else openModelSettings();
              }}
              onOpenMcp={example => openMcp(undefined, example, true)}
            />
          </RouteSurface>
        </div>
      )}

      {page.cinemaLanding && !templatesPage && !settings && (
        <div className="om-explore-host om-route-surface">
          <RouteSurface>
            <LazyCinemaStudioPage
              onStart={() => openStudioFromPage(mediaEditorDestination('text-to-video'))}
              onTemplate={(template, position) => {
                reportCreativeClick('creative_studio', 'studio_bar', 'try_prompt', {
                  studio: 'cinema',
                  scene: template.scene,
                  template: template.id,
                  position,
                });
                navigatePage(
                  {
                    studio: mediaEditorDestination(template.scene),
                    cinemaTemplate: template.id,
                    templates: false,
                    ...lastExplore,
                  },
                  false,
                  'from-page',
                );
              }}
            />
          </RouteSurface>
        </div>
      )}

      {motionTemplatesOpen && (
        <div className="om-explore-host om-route-surface">
          <RouteSurface>
            <LazyMotionStudioPage
              active={!connectionsOpen}
              onOpenEditor={openMotionEditor}
              editorDisabled={motionEditorDisabled}
              onOpenSkill={openSkill}
              onBackToExplore={fromExplore ? returnToExplore : undefined}
              onOpenAgent={() => navigatePage({ superAgent: true, superAgentChat: null, superAgentMode: 'motion', selectedAgentMode: 'motion', templates: false })}
            />
          </RouteSurface>
        </div>
      )}

      {page.modelHub && (gameStudioEnabled || page.modelHub !== 'fable-5-2') && !templatesPage && (
        <div className="om-explore-host om-route-surface">
          <RouteSurface>
            <LazyModelHub
              id={page.modelHub}
              hasProject={Boolean(projectId)}
              backLabel={fromSuperAgent ? t('Back to {studio}', { studio: t('Game Studio') }) : undefined}
              onExplore={fromSuperAgent ? returnToSuperAgent : returnToExplore}
              onModel={openModelFromPage}
              onSettings={openSettings}
              onProvider={provider => navigatePage({ settings: 'providers', provider, templates: false })}
              onOpenMcp={() => openMcp(undefined, undefined, true)}
              onScene={openStudioFromPage}
              onUse={() => chooseStudio(motionStudio)}
              onStartScenario={
                workflowsEnabled && page.modelHub === 'gemini-4' ? () => openScenario('gemini-4-neon', undefined, true) : undefined
              }
              onPlayGame={game => openGameStudioDetail(game.id)}
              onBuildGame={preferredSelection => {
                setExternalSelectionSeed({
                  id: ++remixSeedSeqRef.current,
                  preferredSelection,
                  targetLabel: 'Claude Fable 5.2',
                });
                navigatePage({ superAgent: true, superAgentChat: null, superAgentMode: 'game', selectedAgentMode: 'game', templates: false });
              }}
              onRemixGame={game => {
                setExternalGameRemixSeed({ id: ++remixSeedSeqRef.current, game });
                navigatePage({ superAgent: true, superAgentChat: null, superAgentMode: 'game', selectedAgentMode: 'game', templates: false });
              }}
            />
          </RouteSurface>
        </div>
      )}

      {page.modelOverview && !templatesPage && (
        <div className="om-explore-host om-route-surface">
          <RouteSurface>
            <LazyModelOverview
              id={page.modelOverview}
              source={source}
              onExplore={hostChrome ? returnToExplore : undefined}
              onProvider={provider => navigatePage({ settings: 'providers', provider: provider ?? null, templates: false })}
              onScene={(studio, prompt, soundTab) =>
                soundTab
                  ? navigatePage(
                      {
                        studio,
                        soundTab,
                        skill: null,
                        settings: null,
                        assets: false,
                        skills: false,
                        templates: false,
                        ...lastExplore,
                      },
                      false,
                      'from-page',
                    )
                  : openStudioFromPage(studio, prompt)
              }
            />
          </RouteSurface>
        </div>
      )}

      {page.studio && (openAdsEnabled || page.studio.studio.id !== 'ads') && (gameStudioEnabled || page.studio.studio.id !== 'game') && (
        <div className="om-workspace-layer" hidden={templatesPage} aria-hidden={templatesPage} inert={templatesPage}>
          <RouteSurface>
            <LazyCreativeWorkspace
              onOpenBrandKit={hostChrome && brandKitEnabled ? () => openSettings('brand-kit') : undefined}
              soundTab={page.soundTab ?? null}
              skill={page.skill}
              onCollection={(specialty: TechniqueStudio, replace?: boolean) =>
                navigatePage({ specialty, templates: false }, Boolean(replace))
              }
              onSelectDesignScene={
                designStudioEnabled
                  ? designScene => navigatePage({ designScene, designProject: null, templates: false, ...lastExplore })
                  : undefined
              }
              breadcrumb={
                source && !showStudioBackToExplore ? (
                  <WorkspaceBreadcrumb
                    source={source}
                    destination={t(page.studio.landing ? page.studio.scene.label : page.studio.studio.title)}
                  />
                ) : undefined
              }
              onBackToExplore={showStudioBackToExplore || (hostChrome && !source) ? returnToExplore : undefined}
              onExplore={returnToExplore}
              drafts={studioDrafts}
              active={!connectionsOpen}
              destination={page.studio}
              studioTab={page.studioTab ?? null}
              communityHub={page.communityHub ?? null}
              communityHubArrival={communityHubArrival}
              onSelectStudioTab={(studioTab, communityHub = null, replace = true) =>
                navigatePage({ studioTab, communityHub }, replace, 'keep')
              }
              visit={studioVisit}
              hasProject={Boolean(projectId)}
              cinemaTemplateId={page.cinemaTemplate}
              onOpenStudio={studio => navigatePage({ studio, studioTab: null, communityHub: null, templates: false }, false, 'from-page')}
              onNavigate={(studio: StudioDestination, soundTab?: SoundTabId | null, replace = false) =>
                navigatePage(
                  {
                    studio,
                    soundTab: soundTab ?? null,
                    templates: false,
                    cinemaTemplate:
                      studio.scene.modality === 'video' && studio.scene.id === page.studio?.scene.id
                        ? page.cinemaTemplate
                        : null,
                  },
                  replace,
                  'keep',
                )
              }
            />
          </RouteSurface>
        </div>
      )}

      {designStudioEnabled && page.designScene && !templatesPage && (
        <div className="om-assets-host om-route-surface" style={{ padding: 0 }}>
          <RouteSurface>
            {page.designProject ? (
              <LazyDesignProjectEditor
                projectId={page.designProject}
                onBack={() => navigatePage({ designScene: page.designScene, designProject: null, templates: false })}
                onOpenMcp={() => openMcp(undefined, undefined, true)}
              />
            ) : (
              <LazyDesignScenePage
                scene={page.designScene}
                onSelectDesignScene={designScene =>
                  navigatePage({ designScene, designProject: null, templates: false })
                }
                onOpenProject={id =>
                  navigatePage({ designScene: page.designScene ?? 'projects', designProject: id, templates: false })
                }
                onExplore={returnToExplore}
                onOpenMcp={() => openMcp(undefined, undefined, true)}
                onStartScenario={workflowsEnabled ? () => openScenario('design-full-chain', undefined, true, 'design') : undefined}
              />
            )}
          </RouteSurface>
        </div>
      )}

      <KeepAliveSlot
        routeId="assets"
        active={assetsOpen && !settings && !templatesPage}
        visited={keepAliveVisited}
        className="om-assets-host"
      >
        <RouteSurface>
          <LazyAssetsPage
            hasProject={Boolean(projectId)}
            active={assetsOpen && !settings && !templatesPage}
            routeId={page.assetId}
            routeVersion={page.assetVersion}
            onAssetRoute={selectAssetRoute}
            requestedTab={libraryTabRequest}
            onOpenBrandKit={brandKitEnabled ? openLibraryBrandKit : undefined}
            backLabel={fromSuperAgent ? t('Back to {studio}', { studio: 'Super Agent' }) : undefined}
            onBackToSource={fromSuperAgent ? returnToSuperAgent : undefined}
          />
        </RouteSurface>
      </KeepAliveSlot>

      <KeepAliveSlot
        routeId="agent"
        active={unifiedSuperAgentActive}
        visited={keepAliveVisited}
        className="om-super-agent-host"
      >
        <RouteSurface>
          <LazySuperAgentWorkspace
            active={unifiedSuperAgentActive}
            chatId={gameStudioActive ? null : page.superAgentChat}
            homeVisit={agentHomeVisit}
            requestedModeExplicit={Boolean(selectedAgentMode && selectedAgentMode === (gameStudioActive ? 'game' : page.superAgentMode))}
            requestedMode={gameStudioActive ? 'game' : (page.superAgentMode ?? null)}
            requestedDesignModule={gameStudioActive ? null : (page.superAgentDesignModule ?? null)}
            requestedGameId={(gameStudioActive || (page.superAgent && page.superAgentMode === 'game')) ? (page.gameId ?? null) : null}
            requestedGamePublicationId={gameStudioActive ? page.gamePublicationId : undefined}
            onRequestedGameIdChange={nextGameId => {
              // Outside Game Studio, only sync an existing Game-mode selection.
              if (!gameStudioActive && !(page.superAgent && page.superAgentMode === 'game' && page.gameId)) return;
              if ((page.gameId ?? null) === nextGameId) return;
              navigatePage({ gameId: nextGameId }, true);
            }}
            browseGameTemplates={page.gameTemplates}
            browseGameNews={page.gameNews}
            isGameStudioRoute={gameStudioActive}
            onChangeRequestedMode={(mode, designModule) => {
              navigatePage(
                {
                  superAgent: true,
                  superAgentChat: gameStudioActive ? null : page.superAgentChat,
                  superAgentMode: mode,
                  selectedAgentMode: mode ?? undefined,
                  superAgentDesignModule: mode === 'design' ? (designModule ?? page.superAgentDesignModule ?? null) : null,
                  templates: false,
                },
                !gameStudioActive && mode === null,
              );
            }}
            onChatIdChange={(chat, replace, mode) =>
              navigatePage(
                {
                  superAgent: true,
                  superAgentChat: chat,
                  superAgentMode: chat
                    ? null
                    : (mode !== undefined ? mode : (gameStudioActive ? null : page.superAgentMode ?? null)),
                  superAgentDesignModule: chat
                    ? null
                    : (mode !== undefined
                      ? null
                      : (gameStudioActive ? null : (page.superAgentMode === 'design' ? page.superAgentDesignModule ?? null : null))),
                  templates: false,
                },
                replace,
              )
            }
            onOpenDesignProject={id => navigatePage({ designScene: 'projects', designProject: id, templates: false })}
            onOpenMotionProject={id => { void openMotionProject(id); }}
            onOpenMotionEditor={openMotionEditor}
            motionEditorDisabled={motionEditorDisabled}
            externalGameRemixSeed={externalGameRemixSeed}
            externalSelectionSeed={externalSelectionSeed}
            onOpenAsset={(assetId, assetVersion) => navigatePage(
              { assets: true, assetId, assetVersion: assetVersion ?? null, templates: false },
              false,
              'from-page',
            )}
            onOpenBrandKit={kitId => { if (brandKitEnabled) navigatePage({ settings: 'brand-kit', brandKit: kitId && !kitId.startsWith('catalog:') ? kitId : null, templates: false }); }}
            onOpenAgentSettings={() => openSettings('local')}
            onOpenModelSettings={() => openSettings('models')}
            onOpenProviderSettings={openProviderSettings}
            onOpenAccountSettings={() => openSettings('account')}
            onOpenMcp={() => openMcp(undefined, undefined, true)}
            // "Play while you wait" opens a community game on the game templates page.
            onOpenGameStudio={gameStudioEnabled ? openGameStudioDetail : undefined}
            onOpenModelHub={openModelHub}
            homeTemplates={
              <DeferredHomeTemplateGallery
                active={unifiedSuperAgentActive}
                onOpenGame={openGameStudioDetail}
                onNavigate={openStudio}
                onOpenProject={id => navigatePage({ designScene: 'projects', designProject: id, templates: false })}
              />
            }
          />
        </RouteSurface>
      </KeepAliveSlot>

      {(skillsOpen || page.specialty) &&
        !(page.specialty?.id === 'game' && !skillsOpen) &&
        !(page.specialty?.id === 'ads' && !skillsOpen) &&
        !settings &&
        !templatesPage && (
          <div className="om-skills-host om-route-surface">
            <RouteSurface>
              <LazySkillsPage
                previewsEnabled={!connectionsOpen}
                briefs={skillBriefs.current}
                onCreate={openStudioFromPage}
                key={page.specialty?.id ?? 'skills'}
                studio={page.specialty ?? undefined}
                onExplore={returnToExplore}
                onClose={skillsOpen ? closeSkills : undefined}
                skillId={page.skill}
                routeCategory={page.skills ? page.skillCategory : undefined}
                onCategoryChange={skillCategory => navigatePage({ skillCategory }, true)}
                onSkillChange={skill => navigatePage({ skill })}
                hasProject={Boolean(projectId)}
              />
            </RouteSurface>
          </div>
        )}

      {page.plugins && !settings && !templatesPage && (
        <div className="om-skills-host om-route-surface">
          <RouteSurface>
            <LazyPluginsPage
              previewsEnabled={!connectionsOpen}
              skillId={page.skill}
              onSkillChange={skill => navigatePage({ skill })}
              onOpenMcp={client => openMcp(client, undefined, true)}
              onOpenAllSkills={() => navigatePage({ skills: true, skill: null, skillCategory: null, templates: false }, false, 'from-page')}
              hasProject={Boolean(projectId)}
            />
          </RouteSurface>
        </div>
      )}

      {standaloneMcp && !templatesPage && <SettingsSurfaceBoundary>{mcpPage}</SettingsSurfaceBoundary>}

      {visibleSettings === 'brand-kit' && brandKitEnabled ? (
        <SettingsSurfaceBoundary key="brand-kit">
          <LazyBrandKitPage
            inWorkspace={!hostChrome}
            onClose={source?.sidebarSearch ? returnToExplore : openHome}
            onOpenLibraryTab={openLibraryAssetTab}
            selectedId={page.brandKit}
            onSelect={brandKit => navigatePage({ brandKit })}
            previewsEnabled={!connectionsOpen}
            hasProject={Boolean(projectId)}
          />
        </SettingsSurfaceBoundary>
      ) : (
        visibleSettings && visibleSettings !== 'brand-kit' && (
          <SettingsSurfaceBoundary key="settings">
            <LazySettingsCenter
              hasProject={Boolean(projectId)}
              section={visibleSettings}
              onBack={closeSettings}
              onHome={openHome}
              onSection={openSettings}
              openConnections={entry => openSettings('mcp', entry)}
              mcp={mcpPage}
              providerId={page.provider}
              onProviderChange={provider => navigatePage({ provider })}
            />
          </SettingsSurfaceBoundary>
        )
      )}
    </Suspense>
    {gameStudioEnabled && <GameBuildReadyNotice
      viewingChatId={superAgentActive ? page.superAgentChat ?? null : null}
      onOpenChat={chat => navigatePage({ superAgent: true, superAgentChat: chat, superAgentMode: 'game', templates: false })}
    />}
    </>
  );
}

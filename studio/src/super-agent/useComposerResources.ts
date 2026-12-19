import { embeddedEditors } from '../gameHostBoundary/editor';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { designRoutes } from '../../../shared/design-project';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { fetchWorkspaceResources, subscribeSuperAgentCacheOwner, superAgentCacheOwner } from './superAgentClient';
import { designSkillToAttachment, loadCloudMotionTemplatesForMention, loadPublicDesignTemplates, motionTemplateToAttachment } from './composerCatalog';
import { useCloudAccountEpoch, useCloudDisklessMode, useIsKnownCloudGuest } from '../utils/cloudRuntime';
import { useWorkspaceResourceList } from './useWorkspaceResourceList';
import { designClient } from '../design/designClient';
import { gameApi } from '../motion/game/gameCatalog';
import { motionApi, type ProjectCatalog } from '../motion/useWorkspace';

// The mixed resource catalog includes public templates and applies a global result cap.
// Read each project list before filtering so templates cannot crowd out workspace projects.
async function loadReferenceProjects() {
  const results = await Promise.allSettled([
    ...(embeddedEditors ? [designClient.listProjects({ trashed: false }).then(({ projects }) => projects
      .filter(project => !project.trashedAt)
      .map((project): SuperAgentResourceAttachment => ({
        kind: 'design-project', id: project.id, title: project.title, updatedAt: project.updatedAt,
        scenario: project.scenario, subtitle: project.scenario, previewUrl: project.previewBase ? project.previewBase + project.entry : designRoutes.raw(project.id, project.entry),
      }))),
    motionApi<ProjectCatalog>('/projects', { suppressAuthRecovery: true }).then(({ projects }) => (Array.isArray(projects) ? projects : [])
      .filter(project => !project.trashedAt && project.titleKey !== 'OpenMotion Sample Video')
      .map((project): SuperAgentResourceAttachment => ({
        kind: 'motion-project', id: project.id, title: project.title, subtitle: 'Video',
        updatedAt: project.openedAt ?? project.createdAt,
      }))),
    ] : []),
    gameApi.catalog().then(({ games }) => games
      .filter(game => game.source === 'mine')
      .map((game): SuperAgentResourceAttachment => ({
        kind: 'game-project', id: game.id, title: game.title, subtitle: 'Game project',
        updatedAt: Date.parse(game.updatedAt), playableAd: game.playableAd,
      }))),
  ]);
  const items = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return { items, failed: results.some(result => result.status === 'rejected') };
}

type CatalogKind = 'projects' | 'skills' | 'templates';
export type ComposerSubmenuKind = CatalogKind | 'asset' | 'brand-kit';

async function loadResources(kind: CatalogKind, locale: string, cloud: boolean, guest: boolean, query: string) {
  if (guest && kind === 'projects') return { items: [], failed: false };
  if (embeddedEditors && cloud && kind === 'templates') {
    const lists = await Promise.allSettled([
      loadPublicDesignTemplates(),
      loadCloudMotionTemplatesForMention(locale, query).then(items => items.map(motionTemplateToAttachment)),
    ]);
    return {
      items: lists.flatMap(list => list.status === 'fulfilled' ? list.value : []),
      failed: lists.some(list => list.status === 'rejected'),
    };
  }
  if (embeddedEditors && guest && kind === 'skills') {
    const { skills } = await designClient.listSkills();
    return { items: skills.map(designSkillToAttachment), failed: false };
  }
  if (kind === 'projects') return loadReferenceProjects();
  const kinds = kind === 'skills' ? ['workflow', 'skills'] : ['templates'];
  const results = await Promise.allSettled(kinds.map(category =>
    fetchWorkspaceResources({ kind: category, limit: 1000, locale }),
  ));
  return {
    items: results.flatMap(result => result.status === 'fulfilled' ? result.value.items : []),
    failed: results.some(result => result.status === 'rejected'),
  };
}

export function useComposerResources(kind: ComposerSubmenuKind, open: boolean, locale: string, query: string) {
  const cloud = useCloudDisklessMode();
  const guest = useIsKnownCloudGuest();
  const epoch = useCloudAccountEpoch();
  const owner = useSyncExternalStore(subscribeSuperAgentCacheOwner, superAgentCacheOwner, superAgentCacheOwner);
  const templateQuery = cloud && kind === 'templates' ? query.trim() : '';
  const libraryKind = kind === 'asset' || kind === 'brand-kit' ? kind : null;
  const library = useWorkspaceResourceList(libraryKind, open, undefined, libraryKind ? query.trim() : '', locale);
  const [result, setResult] = useState<Awaited<ReturnType<typeof loadResources>> | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setResult(null);
    if (!open || kind === 'asset' || kind === 'brand-kit') return;
    let cancelled = false;
    const load = () => {
      void loadResources(kind, locale, cloud, guest, templateQuery).then(next => {
        if (!cancelled) setResult(next);
      }).catch(() => {
        if (!cancelled) setResult({ items: [], failed: true });
      });
    };
    const timer = templateQuery ? setTimeout(load, 160) : undefined;
    if (!timer) load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, kind, locale, attempt, cloud, guest, epoch, owner, templateQuery]);
  if (libraryKind) {
    const { state, loadingMore, loadMore, retry } = library;
    const ready = state.status === 'ready';
    return {
      result: state.status === 'loading' ? null : {
        items: ready ? state.items : [],
        failed: !ready || Boolean(state.pageError),
      },
      retry: ready && state.pageError ? loadMore : retry,
      loadMore: ready && state.nextOffset !== null && !loadingMore && !state.pageError ? loadMore : undefined,
    };
  }
  return { result, retry: () => setAttempt(value => value + 1) };
}

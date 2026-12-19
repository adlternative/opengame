import './assets.css';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Popover } from '@base-ui/react/popover';
import { CreationEmblem, creationKinds } from './AssetCreationVisuals';
import { Children, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type ReactNode } from 'react';
import {
  assetImagePreviewUrl,
  assetMediaUrl,
  assetSourceLabel,
  assetVersion,
  DEFAULT_GALLERY_THUMBNAIL_SPEC,
  type AssetReference,
  type LibraryAsset,
  type AssetVersion,
  type AssetVersionGame,
  type AssetVersionProject,
} from '../../../shared/asset-library';
import type { AudioKind } from '../../../shared/audio-kind';
import { useI18n } from '../i18n/I18n';
import {
  DEFAULT_VIRTUALIZE_THRESHOLD,
  resolveAssetGridLayout,
  useVirtualContainerMetrics,
  useVirtualRows,
} from '../hooks/useVirtualGridRows';
import { RemixIcon } from '../icons/RemixIcons';
import { Skeleton } from '../components/ui/Skeleton';
import { VideoFrameThumbnail } from '../components/ui/VideoFrameThumbnail';
import { MediaDurationBadge } from '../components/sidebar/MediaDurationBadge';
import { Tab, TabPanel, Tabs, TabsList } from '../components/ui/Tabs';
import { Menu, MenuGroup, MenuGroupLabel, MenuRadioGroup, MenuRadioItem, POPUP_LAYER } from '../components/ui/Menu';
import { Select } from '../components/ui/Select';
import { Tooltip } from '../components/ui/Tooltip';
import { AssetAudioPreview } from './AssetAudioPreview';
import { ModelAssetPreview } from './ModelAssetPreview';
import { AssetHoverVideo } from './AssetHoverVideo';
import { releaseMediaElement } from '../utils/releaseMediaElement';
import { SettingsDialog } from './settingsPrimitives';
import { useCloudDisklessMode, useIsKnownCloudGuest } from '../utils/cloudRuntime';
import { getPrivateCacheEpoch, subscribePrivateCacheInvalidation } from './swrCache';
import { assetRequest } from './assetClient';
import { invalidateAssetListCache, peekCachedAssetList, runCachedAssetList, type AssetListArgs, type AssetListResult } from './assetCache';
import { AssetsGuestEmptyState } from './EntitlementTouchpointCards';
export const assetKinds = [{ id: 'all', label: 'All assets', icon: 'folder-open-line' }, { id: 'image', label: 'Images', icon: 'image-line' }, { id: 'video', label: 'Videos', icon: 'movie-line' }, { id: 'audio', label: 'Audio', icon: 'music-2-line' }] as const;
/** `assets.css` names these ancestors as the `asset-gallery` and `asset-workspace` containers. */
const ASSET_GRID_CONTEXT_SELECTORS = ['.om-assets-main', '.om-assets-host'] as const;
export type AssetKind = typeof assetKinds[number]['id'] | 'trash';
export const AssetPreview = memo(function AssetPreview({ asset, version = assetVersion(asset)!, controls = false, previewing = false, autoPlay = false }: { asset: LibraryAsset; version?: AssetVersion; controls?: boolean; previewing?: boolean; autoPlay?: boolean }) {
  return <AssetPreviewContent key={`${asset.id}/${version.id}`} asset={asset} version={version} controls={controls} previewing={previewing} autoPlay={autoPlay} />;
});
function AssetPreviewContent({ asset, version, controls, previewing, autoPlay }: { asset: LibraryAsset; version: AssetVersion; controls: boolean; previewing: boolean; autoPlay: boolean }) {
  const { t } = useI18n(), [failed, setFailed] = useState(false), [loaded, setLoaded] = useState(false), [thumbFailed, setThumbFailed] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const src = assetMediaUrl(asset.id, version.id);
  const imageSrc = !controls && asset.modality === 'image' && !thumbFailed
    ? assetImagePreviewUrl(asset.id, version, DEFAULT_GALLERY_THUMBNAIL_SPEC)
    : src;
  useEffect(() => { const element = video.current; return () => releaseMediaElement(element); }, [src, controls, failed]);
  useLayoutEffect(() => { if (image.current?.complete && image.current.naturalWidth > 0) setLoaded(true); }, [imageSrc]);
  // Transparent results sit on a checkerboard so their cut-out edges stay visible.
  const transparent = asset.modality === 'image' && version.parameters?.background === 'transparent';
  return <div className="om-asset-preview om-media-surface" data-kind={asset.modality} data-transparent={transparent || undefined}>
    {failed ? <div className="om-empty"><RemixIcon name="error-warning-line" size={24} /><span>{t('Preview unavailable')}</span>{controls && <Button variant="ghost" className="om-button h-auto" onClick={e => { e.stopPropagation(); setFailed(false); }}>{t('Retry')}</Button>}</div>
      : asset.modality === '3d' ? (controls ? <ModelAssetPreview src={src} title={asset.name} /> : <div className="om-asset-media-symbol"><RemixIcon name="folder-open-line" size={40} /><span>GLB</span></div>)
      : asset.modality === 'image' ? <>{!loaded && <Skeleton className="om-asset-poster-skeleton" />}<img ref={image} className={transparent ? 'motion-color-checkerboard' : undefined} src={imageSrc} alt={asset.name} width={version.width} height={version.height} loading={controls ? 'eager' : 'lazy'} decoding="async" onLoad={() => setLoaded(true)} onError={() => { if (imageSrc !== src) setThumbFailed(true); else setFailed(true); }} /></>
      : controls ? asset.modality === 'video' ? <video ref={video} src={src} controls autoPlay={autoPlay} playsInline preload="metadata" onError={() => setFailed(true)} /> : <AssetAudioPreview src={src} autoPlay={autoPlay} onError={() => setFailed(true)} />
      : <>{asset.modality === 'video' ? <><VideoFrameThumbnail src={src} fallbackLabel={t('Preview unavailable')} />{previewing && <AssetHoverVideo src={src} />}</> : <div className="om-asset-media-symbol"><RemixIcon name="music-2-line" size={40} /></div>}<MediaDurationBadge duration={version.duration} className="absolute top-2 right-2" /></>}
  </div>;
}
const titleOverflowListeners = new Map<Element, () => void>();
let sharedTitleObserver: ResizeObserver | null = null;
let sharedTitleObserverCtor: typeof ResizeObserver | null = null;

function observeTitleOverflow(element: Element, onMeasure: () => void) {
  titleOverflowListeners.set(element, onMeasure);
  if (typeof ResizeObserver !== 'undefined') {
    if (!sharedTitleObserver || sharedTitleObserverCtor !== ResizeObserver) {
      sharedTitleObserver?.disconnect();
      sharedTitleObserverCtor = ResizeObserver;
      sharedTitleObserver = new ResizeObserver(entries => {
        if (!entries.length) {
          for (const listener of titleOverflowListeners.values()) listener();
          return;
        }
        for (const entry of entries) titleOverflowListeners.get(entry.target)?.();
      });
    }
    sharedTitleObserver.observe(element);
  }
  return () => {
    titleOverflowListeners.delete(element);
    sharedTitleObserver?.unobserve(element);
    if (!titleOverflowListeners.size) {
      sharedTitleObserver?.disconnect();
      sharedTitleObserver = null;
      sharedTitleObserverCtor = null;
    }
  };
}

function AssetTitle({ name }: { name: string }) {
  const ref = useRef<HTMLElement>(null), [overflow, setOverflow] = useState(false);
  const measure = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    const next = element.scrollWidth > element.clientWidth;
    setOverflow(prev => (prev === next ? prev : next));
  }, []);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    return observeTitleOverflow(element, measure);
  }, [name, measure]);
  return <Tooltip label={name} disabled={!overflow} wrap withinDialog><strong ref={ref} onPointerEnter={measure} onFocus={measure}>{name}</strong></Tooltip>;
}
/** The gallery and detail filmstrip share one loaded collection and filter state. */
export function useAssetBrowser({ kind, revision = 0, active = true, lockedSource }: { kind: AssetKind; revision?: number; active?: boolean; lockedSource?: 'generated' | 'upload' }) {
  const [search, setSearch] = useState<{ query: string; submitSeq: number; submitBaseKey: string | null }>({
    query: '',
    submitSeq: 0,
    submitBaseKey: null,
  });
  const { query } = search;
  const [sourceState, setSource] = useState('all'), [sort, setSort] = useState('newest');
  const [audioKind, setAudioKind] = useState<'all' | AudioKind>('all');
  const source = lockedSource ?? sourceState;
  const effectiveAudioKind = kind === 'audio' ? audioKind : 'all';
  const baseKey = `${kind}|${effectiveAudioKind}|${source}|${sort}|${revision}`;
  const signature = `${kind}|${effectiveAudioKind}|${query}|${source}|${sort}|${revision}`;
  const [previous, setPrevious] = useState(signature);
  const [page, setPage] = useState(0);
  if (previous !== signature) { setPrevious(signature); setPage(0); }
  const requestKey = `${signature}|${page}`;
  const cloudGuest = useIsKnownCloudGuest();
  if (search.submitBaseKey && (search.submitBaseKey !== baseKey || page !== 0 || !active || cloudGuest)) {
    setSearch(prev => (prev.submitBaseKey ? { ...prev, submitBaseKey: null } : prev));
  }
  const submitted = search.submitBaseKey === baseKey && page === 0 && active && !cloudGuest;
  const submitSeq = submitted ? search.submitSeq : 0;
  const setQuery = useCallback((next: string | ((prev: string) => string)) => {
    setSearch(prev => {
      const value = typeof next === 'function' ? next(prev.query) : next;
      if (value === prev.query) return prev;
      return { query: value, submitSeq: prev.submitSeq, submitBaseKey: null };
    });
  }, []);
  const submitQuery = useCallback((next?: string) => {
    setPage(0);
    setSearch(prev => ({
      query: next ?? prev.query,
      submitSeq: prev.submitSeq + 1,
      submitBaseKey: baseKey,
    }));
  }, [baseKey]);
  const listArgs = useMemo<AssetListArgs>(() => ({
    ...(kind !== 'all' && kind !== 'trash' ? { modality: kind } : {}),
    ...(kind === 'audio' && effectiveAudioKind !== 'all' ? { audioKind: effectiveAudioKind } : {}),
    trash: kind === 'trash',
    query,
    ...(source !== 'all' ? { source } : {}),
    sort,
    offset: page * 40,
    limit: 40,
  }), [kind, effectiveAudioKind, query, source, sort, page]);
  const initialCached = !query ? peekCachedAssetList(listArgs) : undefined;
  const [result, setResult] = useState<{ key: string; assets: LibraryAsset[]; total: number; nextOffset: number | null; fromCache: boolean } | undefined>(() =>
    initialCached && !cloudGuest ? { ...initialCached, key: requestKey, fromCache: true } : undefined,
  );
  const [lastLoaded, setLastLoaded] = useState(result);
  const [error, setError] = useState(false), [loading, setLoading] = useState(() => !cloudGuest && !initialCached), [retry, setRetry] = useState(0);
  const [authRequired, setAuthRequired] = useState(() => cloudGuest);
  useEffect(() => {
    const onAccountChanged = () => {
      setResult(undefined);
      setLastLoaded(undefined);
      setAuthRequired(false);
      setRetry(value => value + 1);
    };
    return subscribePrivateCacheInvalidation(onAccountChanged);
  }, []);
  const stale = Boolean(result && result.key !== requestKey);
  // Search results and source-locked collections must match the current request.
  const data = (query || lockedSource) && (stale || error) ? undefined : result;
  useEffect(() => {
    if (!active) return;
    if (cloudGuest) {
      invalidateAssetListCache();
      setResult(undefined);
      setLastLoaded(undefined);
      setAuthRequired(true);
      setError(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const epoch = getPrivateCacheEpoch();
    const isCurrent = () => !cancelled && epoch === getPrivateCacheEpoch();
    const cached = !query && !submitted && revision === 0 && retry === 0 ? peekCachedAssetList(listArgs) : undefined;
    if (cached) {
      const next = { ...cached, key: requestKey, fromCache: true };
      setResult(next);
      setLastLoaded(next);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(false);
    let fetchedFromNetwork = false;
    const runFetch = () => {
      void runCachedAssetList(
        listArgs,
        normalized => {
          fetchedFromNetwork = true;
          return assetRequest<AssetListResult>({ action: 'list', ...normalized });
        },
        { force: revision > 0 || retry > 0 || submitted },
      )
        .then(next => {
          if (!isCurrent()) return;
          setAuthRequired(false);
          const settled = { ...next, key: requestKey, fromCache: !fetchedFromNetwork };
          setResult(settled);
          setLastLoaded(settled);
        })
        .catch((failure: unknown) => {
          if (!isCurrent()) return;
          if ((failure as { status?: number } | null)?.status === 401) {
            invalidateAssetListCache();
            setResult(undefined);
            setLastLoaded(undefined);
            setAuthRequired(true);
          } else if (!cached) {
            if (query) setResult(undefined);
            setAuthRequired(false);
            setError(true);
          }
        })
        .finally(() => { if (isCurrent()) setLoading(false); });
    };
    if (submitted) {
      runFetch();
      return () => { cancelled = true; };
    }
    const timer = setTimeout(runFetch, query ? 180 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [active, cloudGuest, listArgs, query, revision, retry, requestKey, submitted, submitSeq]);
  return { kind, audioKind: effectiveAudioKind, setAudioKind, query, setQuery, submitQuery, source, setSource, sort, setSort, data, settledData: lastLoaded, stale, loading: loading || (stale && !error && !authRequired), error, authRequired, page, setPage, retry: () => setRetry(v => v + 1) };
}
/** Source filter choices. Media found in games and saved exports exist only in the cloud library, so local Studio omits them. */
export function useAssetSourceOptions() {
  const { t } = useI18n();
  const cloud = useCloudDisklessMode();
  return [
    { value: 'all', label: t('All sources') },
    { value: 'generated', label: t('AI generated') },
    { value: 'upload', label: t('Local upload') },
    ...(cloud ? [{ value: 'game', label: t('From games') }, { value: 'render', label: t('Rendered export') }] : []),
  ];
}
/** Names the project, and the project version when known, that a saved export was rendered from. */
export function assetProjectLabel(project: AssetVersionProject, t: ReturnType<typeof useI18n>['t']): string {
  const title = project.title || t('Untitled project');
  return project.versionNumber ? t('{project} · project V{version}', { project: title, version: project.versionNumber }) : title;
}
function AssetTileSource({ version, position }: { version: AssetVersion | undefined; position: number }) {
  const { t } = useI18n();
  if (version?.source === 'game' && version.game) {
    return <span className="om-muted om-asset-tile-game" title={version.game.title}><RemixIcon name="gamepad-line" size={12} /><span>{version.game.title}</span><span>{` · V${position}`}</span></span>;
  }
  if (version?.source === 'render' && version.project) {
    const title = version.project.title || t('Untitled project');
    return <span className="om-muted om-asset-tile-game" title={assetProjectLabel(version.project, t)}><RemixIcon name="film-line" size={12} /><span>{title}</span><span>{` · V${position}`}</span></span>;
  }
  return <span className="om-muted">{`${t(assetSourceLabel(version?.source ?? 'generated', version?.mimeType))} · V${position}`}</span>;
}
type BrowserActions = {
  onOpen: (asset: LibraryAsset) => void;
  /** Opens the game a `game` version was found in; the card shows the action only when provided. */
  onOpenGame?: (game: AssetVersionGame) => void;
  onCreate?: (kind: 'image' | 'video' | 'audio') => void;
  compact?: boolean;
  minimalTiles?: boolean;
  selectedId?: string;
  selectedIds?: ReadonlySet<string>;
  attachedIds?: ReadonlySet<string>;
  onLoadedAssets?: (assets: LibraryAsset[]) => void;
};
export function AssetBrowser({ kind, revision, active, leadingTiles, ...actions }: BrowserActions & { kind: AssetKind; revision?: number; active?: boolean; leadingTiles?: ReactNode }) {
  const browser = useAssetBrowser({ kind, revision, active });
  return <AssetBrowserContent browser={browser} leadingTiles={leadingTiles} {...actions} />;
}
function AssetSearch({ browser }: { browser: ReturnType<typeof useAssetBrowser> }) {
  const { t } = useI18n();
  const { query, setQuery, submitQuery } = browser;
  return <label className="om-field om-asset-search">
    <RemixIcon name="search-line" size={16} />
    <input
      type="search"
      aria-label={t('Search assets')}
      placeholder={t('Search assets...')}
      value={query}
      onChange={event => setQuery(event.currentTarget.value)}
      onBlur={event => setQuery(event.currentTarget.value)}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) submitQuery(event.currentTarget.value);
      }}
      maxLength={200}
    />
  </label>;
}

function UploadPickerFilters({ browser, imageOnly, setKind }: {
  browser: ReturnType<typeof useAssetBrowser>;
  imageOnly: boolean;
  setKind: (kind: AssetKind) => void;
}) {
  const { t } = useI18n();
  const sorts = [
    { value: 'newest', label: 'Newest first', icon: 'time-line' },
    { value: 'oldest', label: 'Oldest first', icon: 'sort-desc' },
    { value: 'name', label: 'Name', icon: 'text' },
  ] as const;
  const kinds = imageOnly ? assetKinds.filter(item => item.id === 'image') : assetKinds;
  return <div className="om-control-row om-upload-picker-filters">
    <AssetSearch browser={browser} />
    <Menu modal={false} align="end" aria-label={t('Filter')} className="om-filter-menu om-upload-picker-menu"
      trigger={<Button variant="secondary" icon={<RemixIcon name="filter-3-line" size={16} />}>{t('Filter')}</Button>}>
      <MenuGroup>
        <MenuGroupLabel>{t('Sort')}</MenuGroupLabel>
        <MenuRadioGroup value={browser.sort} onValueChange={value => browser.setSort(String(value))}>
          {sorts.map(item => <MenuRadioItem value={item.value} key={item.value} closeOnClick>
            <span><RemixIcon name={item.icon} size={15} />{t(item.label)}</span>
          </MenuRadioItem>)}
        </MenuRadioGroup>
      </MenuGroup>
      <MenuGroup>
        <MenuGroupLabel>{t('Media type')}</MenuGroupLabel>
        <MenuRadioGroup value={browser.kind} onValueChange={value => {
          const kind = kinds.find(item => item.id === value);
          if (kind) setKind(kind.id);
        }}>
          {kinds.map(item => <MenuRadioItem value={item.id} key={item.id} closeOnClick>
            <span><RemixIcon name={item.icon} size={15} />{t(item.label)}</span>
          </MenuRadioItem>)}
        </MenuRadioGroup>
      </MenuGroup>
    </Menu>
  </div>;
}

export function AssetBrowserContent({ browser, onOpen, onOpenGame, onCreate, compact = false, minimalTiles = false, fixedColumns, selectedId, selectedIds, attachedIds, onLoadedAssets, toolbar, emptyContent, leadingTiles, hoverPreview = false }: BrowserActions & { browser: ReturnType<typeof useAssetBrowser>; fixedColumns?: number; toolbar?: ReactNode; emptyContent?: ReactNode; leadingTiles?: ReactNode; hoverPreview?: boolean }) {
  const { t } = useI18n();
  const { kind, query, setQuery, source, setSource, sort, setSort, data, stale, loading, error, page, setPage, retry } = browser;
  const sourceOptions = useAssetSourceOptions();
  const [previewId, setPreviewId] = useState<string>();
  const canPreview = hoverPreview && !compact && !loading;
  useEffect(() => {
    onLoadedAssets?.(data?.assets ?? []);
  }, [data?.assets, onLoadedAssets]);
  useEffect(() => {
    if (!canPreview) { setPreviewId(undefined); return; }
    if (!previewId) return;
    const stop = () => setPreviewId(undefined);
    const hidden = () => { if (document.hidden) stop(); };
    const preference = matchMedia('(prefers-reduced-motion: reduce)');
    document.addEventListener('visibilitychange', hidden);
    document.addEventListener('scroll', stop, true);
    window.addEventListener('blur', stop);
    window.addEventListener('resize', stop);
    preference.addEventListener('change', stop);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      document.removeEventListener('scroll', stop, true);
      window.removeEventListener('blur', stop);
      window.removeEventListener('resize', stop);
      preference.removeEventListener('change', stop);
    };
  }, [canPreview, previewId]);
  const preview = (asset: LibraryAsset) => {
    if (canPreview && asset.modality === 'video' && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) setPreviewId(asset.id);
  };

  const leadingList = useMemo(() => (leadingTiles ? Children.toArray(leadingTiles) : []), [leadingTiles]);
  const assetList = data?.assets ?? [];
  const totalItems = leadingList.length + assetList.length;
  const shouldVirtualize = Boolean((data || leadingList.length > 0) && totalItems > DEFAULT_VIRTUALIZE_THRESHOLD);
  // The virtual rows reuse the static grid's column recipe, so the list keeps one density
  // whether it renders above or below the virtualization threshold.
  const virtualMetrics = useVirtualContainerMetrics(shouldVirtualize || fixedColumns !== undefined, { contextSelectors: ASSET_GRID_CONTEXT_SELECTORS });
  const assetsMain = virtualMetrics.containerContext['.om-assets-main'];
  const workspace = virtualMetrics.containerContext['.om-assets-host'];
  const workspaceWidth = workspace?.matched ? workspace.width : 0;
  const gridLayout = resolveAssetGridLayout({
    galleryWidth: virtualMetrics.containerWidth,
    workspaceWidth,
    inAssetsMain: Boolean(assetsMain?.matched),
    compact,
  });
  const measuredWidth = virtualMetrics.containerWidth;
  const pickerColumns = fixedColumns && measuredWidth > 0 && measuredWidth < 400 ? 2 : fixedColumns;
  const columns = pickerColumns ?? gridLayout.columns;
  const fixedGridTemplate = pickerColumns ? `repeat(${pickerColumns}, minmax(0, 1fr))` : undefined;
  const gridGap = gridLayout.gap;
  const rowCount = Math.ceil(totalItems / columns);

  const pinnedRowIndexes = useMemo(() => {
    const indexes: number[] = [];
    if (selectedId) {
      const idx = assetList.findIndex(asset => asset.id === selectedId);
      if (idx >= 0) indexes.push(Math.floor((leadingList.length + idx) / columns));
    }
    if (previewId && previewId !== selectedId) {
      const idx = assetList.findIndex(asset => asset.id === previewId);
      if (idx >= 0) indexes.push(Math.floor((leadingList.length + idx) / columns));
    }
    return indexes;
  }, [assetList, leadingList.length, selectedId, previewId, columns]);

  const estimateRowHeight = useCallback(() => {
    const width = virtualMetrics.containerWidth > 0 ? virtualMetrics.containerWidth : 200;
    const cardWidth = Math.max(120, (width - (columns - 1) * gridGap) / columns);
    return Math.round(cardWidth * 0.75 + (minimalTiles ? 10 : compact ? 56 : 76));
  }, [virtualMetrics.containerWidth, columns, gridGap, compact, minimalTiles]);

  const getRowKey = useCallback((rowIndex: number) => {
    const firstIdx = rowIndex * columns;
    if (firstIdx < leadingList.length) return `leading:${firstIdx}`;
    const asset = assetList[firstIdx - leadingList.length];
    return asset ? `asset:${asset.id}` : `row:${rowIndex}`;
  }, [columns, leadingList.length, assetList]);

  const virtualRows = useVirtualRows({
    // Small picker grids also measure their width, but render all tiles in normal flow.
    metrics: shouldVirtualize ? virtualMetrics : { ...virtualMetrics, phase: 'fallback' },
    rowCount,
    estimateRowHeight,
    getRowKey,
    gap: gridGap,
    overscan: 3,
    pinnedRowIndexes,
    measureKey: `${fixedGridTemplate ?? gridLayout.template}|${gridGap}|${workspaceWidth}`,
  });

  const renderAssetTile = (asset: LibraryAsset) => {
    const isAttached = Boolean(attachedIds?.has(asset.id));
    const current = assetVersion(asset);
    const game = !compact && !minimalTiles && onOpenGame && current?.source === 'game' ? current.game : undefined;
    const isSelected = selectedId === asset.id || Boolean(selectedIds?.has(asset.id));
    return <div key={asset.id} className="om-asset-tile om-card" data-attached={isAttached || undefined} data-minimal={minimalTiles || undefined}><Button variant="plain" className="om-nav-item om-asset-open" onClick={() => onOpen(asset)} title={minimalTiles ? asset.name : undefined} aria-label={asset.name} aria-current={selectedId === asset.id ? 'true' : undefined} aria-pressed={selectedIds ? selectedIds.has(asset.id) : undefined}
    onPointerEnter={event => { if (event.pointerType !== 'touch') preview(asset); }} onPointerLeave={() => setPreviewId(undefined)} onPointerCancel={() => setPreviewId(undefined)}
    onFocus={event => { if (event.currentTarget.matches(':focus-visible')) preview(asset); }} onBlur={() => setPreviewId(undefined)}>
    <AssetPreview asset={asset} previewing={canPreview && previewId === asset.id} />
    {minimalTiles ? (
      <>
        <span className="om-sr-only">{asset.name}</span>
        {isAttached && <span className="om-picker-attached-tag">{t('Already attached')}</span>}
        {isSelected && <span className="om-picker-check" aria-hidden="true"><RemixIcon name="check-line" size={13} /></span>}
      </>
    ) : (
      <span className="om-asset-tile-caption"><AssetTitle name={asset.name} />{!compact && (isAttached ? <span className="om-muted">{t('Already attached')}</span> : <AssetTileSource version={current} position={asset.versions.findIndex(v => v.id === asset.currentVersionId) + 1} />)}</span>
    )}
  </Button>{game && <Tooltip label={t('Open {title} in Game Studio', { title: game.title })}><IconButton size="sm" variant="plain" className="om-asset-game-link" aria-label={t('Open {title} in Game Studio', { title: game.title })} icon={<RemixIcon name="external-link-line" size={14} />} onClick={() => onOpenGame?.(game)} /></Tooltip>}</div>;
  };

  return <section data-compact={compact} aria-label={t('Asset library')}>
    {toolbar ?? <div className="om-asset-filters om-control-row">
      <AssetSearch browser={browser} />
      {!compact && (minimalTiles ? (
        <>
          <div className="om-picker-segment" role="group" aria-label={t('Source')}>
            {([
              { value: 'all', label: 'All', context: undefined },
              { value: 'generated', label: 'Generated', context: 'asset picker' },
              { value: 'upload', label: 'Uploaded', context: undefined },
            ] as const).map(item => (
              <Button
                variant="plain"
                type="button"
                key={item.value}
                className="om-picker-segment-btn"
                aria-pressed={source === item.value}
                onClick={() => setSource(item.value)}
              >
                {item.context ? t(item.label, undefined, item.context) : t(item.label)}
              </Button>
            ))}
          </div>
          <div className="om-picker-segment" role="group" aria-label={t('Sort')}>
            {([
              { value: 'newest', label: 'Descending' },
              { value: 'oldest', label: 'Ascending' },
            ] as const).map(item => (
              <Button
                variant="plain"
                type="button"
                key={item.value}
                className="om-picker-segment-btn"
                aria-pressed={sort === item.value}
                onClick={() => setSort(item.value)}
              >
                {t(item.label)}
              </Button>
            ))}
          </div>
        </>
      ) : (
        <><Select label={t('Source')} value={source} onCommit={setSource} options={sourceOptions} />
        <Select label={t('Sort')} value={sort} onCommit={setSort} options={[{ value: 'newest', label: t('Newest first') }, { value: 'oldest', label: t('Oldest first') }, { value: 'name', label: t('Name') }]} /></>
      ))}
      {(query || (!minimalTiles && source !== 'all')) && <Button variant="plain" className="om-nav-item" onClick={() => { setQuery(''); setSource('all'); }}>{t('Clear filters')}</Button>}
    </div>}
    <div className="om-asset-results" aria-busy={loading} inert={stale && !error}>
      {browser.authRequired ? <AssetsGuestEmptyState /> : error && !leadingTiles ? <div className="om-empty"><RemixIcon name="error-warning-line" size={32} /><p>{t('Could not load assets')}</p><Button variant="ghost" className="om-button h-auto" onClick={retry}>{t('Retry')}</Button></div>
        : !data && !leadingTiles ? <>
          {!compact && <Skeleton className="om-asset-count-skeleton" />}
          <div ref={virtualMetrics.containerRef} className="om-asset-grid" style={{ gridTemplateColumns: fixedGridTemplate }}>
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="om-asset-tile om-card om-asset-skeleton-tile" aria-hidden="true">
                <div className="om-asset-open">
                  <div className="om-asset-preview om-media-surface">
                    <Skeleton className="om-asset-poster-skeleton om-asset-loading-card" />
                  </div>
                  {!minimalTiles && (
                    <span className="om-asset-tile-caption">
                      <Skeleton className="om-asset-skeleton-line" style={{ width: `${64 + (i % 3) * 10}%` }} />
                      {!compact && <Skeleton className="om-asset-skeleton-subline" style={{ width: `${42 + (i % 2) * 12}%` }} />}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
        : !data?.assets.length && !leadingTiles && emptyContent && !query && source === 'all' ? emptyContent
        : !data?.assets.length && !leadingTiles && onCreate && !query && source === 'all' && kind !== 'trash' ? <div className="om-asset-welcome"><span className="om-creation-kicker">{t('YOUR NEXT CREATION STARTS HERE')}</span><h2 className="om-title">{t('One idea. Endless possibilities.')}</h2><p className="om-muted">{t('Upload your own media or create an image, video or audio asset.')}</p><div className="om-asset-starters">{creationKinds.filter(k => kind === 'all' || kind === k.id).map(item => <Button variant="plain" className="om-creation-suggestion om-asset-starter" key={item.id} onClick={() => onCreate(item.id)}><CreationEmblem kind={item.id} /><strong>{t(item.title)}</strong><span className="om-muted">{t(item.hint)}</span><span className="om-asset-starter-action">{t(item.action)}<RemixIcon name="arrow-right-line" size={16} /></span></Button>)}</div></div>
        : !data?.assets.length && !leadingTiles ? <div className="om-empty om-asset-empty"><RemixIcon name={kind === 'trash' ? 'delete-bin-line' : 'image-line'} size={40} /><h2 className="om-subtitle">{t(query || source !== 'all' ? 'No matching assets' : kind === 'trash' ? 'Trash is empty' : 'Your next idea starts here')}</h2><p className="om-muted">{t(kind === 'trash' ? 'Assets moved to trash can be restored.' : 'Upload your own media or create an image, video or audio asset.')}</p></div>
        : <>{data && data.total > 0 && <p className="om-muted">{t('{count} assets', { count: data.total })}</p>}{virtualRows.virtualized ? (
          <div
            ref={virtualMetrics.containerRef}
            className="om-asset-grid-virtual"
            style={{ height: virtualRows.totalSize }}
          >
            {virtualRows.virtualItems.map(virtualRow => {
              const startIdx = virtualRow.index * columns;
              const endIdx = Math.min(totalItems, startIdx + columns);
              const rowChildren: ReactNode[] = [];
              for (let idx = startIdx; idx < endIdx; idx++) {
                if (idx < leadingList.length) {
                  rowChildren.push(leadingList[idx]);
                } else {
                  rowChildren.push(renderAssetTile(assetList[idx - leadingList.length]));
                }
              }
              return (
                <div
                  key={virtualRow.key}
                  ref={virtualRows.measureElement}
                  data-index={virtualRow.index}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    display: 'grid',
                    gridTemplateColumns: fixedGridTemplate ?? gridLayout.template,
                    columnGap: gridGap,
                    transform: `translateY(${virtualRow.start - virtualRows.scrollMargin}px)`,
                  }}
                >
                  {rowChildren}
                </div>
              );
            })}
          </div>
        ) : (
          <div ref={virtualMetrics.containerRef} className="om-asset-grid" style={{ gridTemplateColumns: fixedGridTemplate }}>
            {!virtualRows.pending && <>{leadingTiles}{assetList.map(renderAssetTile)}</>}
          </div>
        )}{data && (page > 0 || data.nextOffset !== null) && <div className="om-asset-pagination"><Button variant="ghost" className="om-button h-auto" disabled={!page || loading} onClick={() => setPage(v => v - 1)}>{t('Previous')}</Button><span className="om-muted">{page + 1}</span><Button variant="ghost" className="om-button h-auto" disabled={data.nextOffset === null || loading} onClick={() => setPage(v => v + 1)}>{t('Next')}</Button></div>}</>}
    </div>
  </section>;
}
export function AssetPicker({
  sidebarAnchor,
  dockAnchor,
  onClose,
  onPick,
  onPickMany,
  onUploadFiles,
  uploading = false,
  uploadAccept,
  multiple = false,
  maxSelect,
  attachedVersionKeys,
  title = 'Choose an asset',
  confirmLabel = 'Use selected version',
  multiConfirmLabel = 'Import ({count})',
  busyLabel = 'Working…',
  busy = false,
  revision = 0,
  imageOnly = false,
}: {
  sidebarAnchor?: RefObject<HTMLSpanElement | null>;
  dockAnchor?: RefObject<HTMLDivElement | null>;
  imageOnly?: boolean;
  multiple?: boolean;
  maxSelect?: number;
  attachedVersionKeys?: ReadonlySet<string>;
  onClose: () => void;
  onPick?: (reference: AssetReference, asset: LibraryAsset) => void;
  onPickMany?: (items: { reference: AssetReference; asset: LibraryAsset }[]) => void;
  onUploadFiles?: (files: File[]) => void;
  uploading?: boolean;
  uploadAccept?: string;
  title?: string;
  confirmLabel?: string;
  multiConfirmLabel?: string;
  busyLabel?: string;
  busy?: boolean;
  revision?: number;
}) {
  const { t } = useI18n(), [kind, setKind] = useState<AssetKind>(imageOnly ? 'image' : 'all'), [selected, setSelected] = useState<LibraryAsset>(), [version, setVersion] = useState('');
  const [sourceTab, setSourceTab] = useState<'upload' | 'generated'>('upload');
  const hasSourceTabs = Boolean(dockAnchor || onUploadFiles);
  const browser = useAssetBrowser({ kind, revision, lockedSource: hasSourceTabs ? sourceTab : undefined });
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const effectiveBusy = busy || uploading;
  const [selectedMap, setSelectedMap] = useState<Map<string, { asset: LibraryAsset; versionId: string }>>(() => new Map());
  const [statusNotice, setStatusNotice] = useState<'limit' | 'attached' | undefined>();
  const [loadedAssets, setLoadedAssets] = useState<LibraryAsset[]>([]);
  const selectedIds = useMemo(() => new Set(selectedMap.keys()), [selectedMap]);
  const selectedList = useMemo(() => Array.from(selectedMap.values()), [selectedMap]);
  const defaultVersionFor = useCallback((asset: LibraryAsset): string | undefined => {
    if (!attachedVersionKeys) return asset.currentVersionId;
    return attachedVersionKeys.has(`${asset.id}/${asset.currentVersionId}`) ? undefined : asset.currentVersionId;
  }, [attachedVersionKeys]);
  const attachedIds = useMemo(() => {
    if (!attachedVersionKeys || !attachedVersionKeys.size) return undefined;
    const ids = new Set<string>();
    for (const asset of loadedAssets) {
      if (!defaultVersionFor(asset)) ids.add(asset.id);
    }
    return ids.size ? ids : undefined;
  }, [attachedVersionKeys, defaultVersionFor, loadedAssets]);
  const selectableLoadedAssets = useMemo(
    () => (attachedIds ? loadedAssets.filter(asset => !attachedIds.has(asset.id)) : loadedAssets),
    [attachedIds, loadedAssets],
  );
  const allLoadedSelected = selectableLoadedAssets.length > 0 && selectableLoadedAssets.every(asset => selectedMap.has(asset.id));

  useEffect(() => {
    if (!multiple) return;
    setSelectedMap(prev => {
      let changed = false;
      const next = new Map<string, { asset: LibraryAsset; versionId: string }>();
      for (const [id, entry] of prev) {
        if (attachedVersionKeys?.has(`${entry.asset.id}/${entry.versionId}`)) {
          const fallback = defaultVersionFor(entry.asset);
          if (!fallback) { changed = true; continue; }
          if (fallback !== entry.versionId) {
            next.set(id, { asset: entry.asset, versionId: fallback });
            changed = true;
            continue;
          }
        }
        if (maxSelect !== undefined && next.size >= maxSelect) {
          changed = true;
          break;
        }
        next.set(id, entry);
      }
      return changed ? next : prev;
    });
  }, [attachedVersionKeys, defaultVersionFor, maxSelect, multiple]);

  const pick = useCallback((asset: LibraryAsset) => {
    if (busy) return;
    if (multiple) {
      if (selectedMap.has(asset.id)) {
        setStatusNotice(undefined);
        setSelectedMap(prev => {
          if (!prev.has(asset.id)) return prev;
          const next = new Map(prev);
          next.delete(asset.id);
          return next;
        });
        return;
      }
      const chosenVersion = defaultVersionFor(asset);
      if (!chosenVersion) {
        setStatusNotice('attached');
        return;
      }
      if (maxSelect !== undefined && selectedMap.size >= maxSelect) {
        setStatusNotice('limit');
        return;
      }
      setStatusNotice(undefined);
      setSelectedMap(prev => {
        if (prev.has(asset.id) || (maxSelect !== undefined && prev.size >= maxSelect)) return prev;
        const next = new Map(prev);
        next.set(asset.id, { asset, versionId: chosenVersion });
        return next;
      });
      return;
    }
    setSelected(asset);
    setVersion(defaultVersionFor(asset) ?? asset.currentVersionId);
  }, [busy, defaultVersionFor, maxSelect, multiple, selectedMap]);

  const toggleSelectAllLoaded = useCallback(() => {
    if (busy || selectableLoadedAssets.length === 0) return;
    setStatusNotice(undefined);
    setSelectedMap(prev => {
      const next = new Map(prev);
      if (selectableLoadedAssets.every(asset => next.has(asset.id))) {
        for (const asset of selectableLoadedAssets) next.delete(asset.id);
      } else {
        for (const asset of selectableLoadedAssets) {
          if (maxSelect !== undefined && next.size >= maxSelect) break;
          if (next.has(asset.id)) continue;
          const chosenVersion = defaultVersionFor(asset);
          if (chosenVersion) next.set(asset.id, { asset, versionId: chosenVersion });
        }
      }
      return next;
    });
  }, [busy, defaultVersionFor, maxSelect, selectableLoadedAssets]);

  const updateSelectedVersion = useCallback((assetId: string, nextVersionId: string) => {
    if (attachedVersionKeys?.has(`${assetId}/${nextVersionId}`)) {
      setStatusNotice('attached');
      return;
    }
    setStatusNotice(undefined);
    setSelectedMap(prev => {
      const existing = prev.get(assetId);
      if (!existing || existing.versionId === nextVersionId) return prev;
      const next = new Map(prev);
      next.set(assetId, { ...existing, versionId: nextVersionId });
      return next;
    });
  }, [attachedVersionKeys]);

  const uploadTile = onUploadFiles && sourceTab === 'upload' ? (
    <div key="__picker_upload" className="om-asset-tile om-picker-upload-tile" data-minimal="true">
      <Button
        variant="plain"
        type="button"
        className="om-nav-item om-asset-open om-picker-upload-trigger"
        disabled={effectiveBusy}
        aria-busy={uploading || undefined}
        onClick={() => uploadInputRef.current?.click()}
      >
        <span className="om-asset-preview om-picker-upload-preview">
          <RemixIcon
            name={uploading ? 'loader-4-line' : 'add-line'}
            size={18}
            className={uploading ? 'animate-spin motion-reduce:animate-none' : undefined}
          />
          <strong className="om-picker-upload-label">{t(uploading ? 'Uploading…' : 'Upload local media')}</strong>
        </span>
      </Button>
    </div>
  ) : undefined;

  const collection = <AssetBrowserContent
    browser={browser}
    onOpen={pick}
    toolbar={hasSourceTabs ? <UploadPickerFilters browser={browser} imageOnly={imageOnly} setKind={setKind} /> : undefined}
    minimalTiles
    fixedColumns={sidebarAnchor || dockAnchor || (imageOnly && onUploadFiles) ? 4 : undefined}
    leadingTiles={uploadTile}
    selectedId={!multiple ? selected?.id : undefined}
    selectedIds={multiple ? selectedIds : undefined}
    attachedIds={attachedIds}
    onLoadedAssets={multiple || Boolean(attachedVersionKeys?.size) ? setLoadedAssets : undefined}
  />;
  const sourceTabs = hasSourceTabs && <TabsList className="om-picker-source-tabs" aria-label={t('Source')}>
    <Tab className="om-nav-item" value="upload">{t('Local upload')}</Tab>
    <Tab className="om-nav-item" value="generated">{t('AI generated')}</Tab>
  </TabsList>;
  const contents = <div className="om-asset-picker">
    {onUploadFiles && (
      <input
        ref={uploadInputRef}
        type="file"
        data-picker-upload="true"
        multiple={multiple}
        accept={uploadAccept ?? (imageOnly ? 'image/*' : 'image/*,video/*,audio/*')}
        hidden
        onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length) onUploadFiles(files);
        }}
      />
    )}
    {!imageOnly && (!hasSourceTabs || multiple) && (
      <div className="om-asset-picker-toolbar">
        {!hasSourceTabs && <div className="om-asset-tabs">{assetKinds.map(item => <Button variant="plain" key={item.id} className="om-nav-item" disabled={effectiveBusy} aria-pressed={kind === item.id} onClick={() => setKind(item.id)}>{t(item.label)}</Button>)}</div>}
        {multiple && (
          <div className="om-asset-picker-bulk">
            <Button variant="secondary" size="sm" type="button" disabled={effectiveBusy || selectableLoadedAssets.length === 0} onClick={toggleSelectAllLoaded}>
              {t(allLoadedSelected ? 'Deselect all' : 'Select all ({count})', { count: selectableLoadedAssets.length })}
            </Button>
            {selectedMap.size > 0 && (
              <Button variant="ghost" size="sm" type="button" disabled={effectiveBusy} onClick={() => { setSelectedMap(new Map()); setStatusNotice(undefined); }}>
                {t('Clear')}
              </Button>
            )}
          </div>
        )}
      </div>
    )}
    {hasSourceTabs ? <TabPanel value={sourceTab} className="om-upload-picker-panel">{collection}</TabPanel> : collection}
    {multiple ? (
      <div className="om-asset-picker-selection">
        {selectedList.length === 1 ? (
          <>
            <strong>{selectedList[0].asset.name}</strong>
            <Select
              disabled={busy}
              label={t('Version')}
              value={selectedList[0].versionId}
              onCommit={nextVersionId => updateSelectedVersion(selectedList[0].asset.id, nextVersionId)}
              options={selectedList[0].asset.versions.map((v, i) => ({ value: v.id, label: `V${i + 1}` }))}
            />
            {maxSelect !== undefined && <span className="om-muted om-asset-picker-count">{t('{count} / {max} selected', { count: 1, max: maxSelect })}</span>}
          </>
        ) : selectedList.length > 1 ? (
          <strong>{maxSelect !== undefined ? t('{count} / {max} selected', { count: selectedList.length, max: maxSelect }) : t('{count} selected', { count: selectedList.length })}</strong>
        ) : maxSelect !== undefined ? (
          <span className="om-sr-only">{t('Select up to {count} images.', { count: maxSelect })}</span>
        ) : null}
        {statusNotice && <span className="om-muted" role="status">{t(statusNotice === 'attached' ? 'Already attached' : 'Reference limit reached.')}</span>}
        <div className="om-asset-picker-footer-actions">
          {imageOnly && selectedList.length > 0 && (
            <Button variant="ghost" size="sm" type="button" disabled={busy} onClick={() => { setSelectedMap(new Map()); setStatusNotice(undefined); }}>
              {t('Clear')}
            </Button>
          )}
          {maxSelect === undefined && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              disabled={busy || selectableLoadedAssets.length === 0}
              onClick={() => onPickMany?.(selectableLoadedAssets.map(asset => ({ reference: { assetId: asset.id, versionId: defaultVersionFor(asset) ?? asset.currentVersionId }, asset })))}
            >
              {t('Import all ({count})', { count: selectableLoadedAssets.length })}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            type="button"
            disabled={busy || selectedList.length === 0}
            aria-busy={busy}
            onClick={() => {
              onPickMany?.(selectedList.map(({ asset, versionId }) => ({ reference: { assetId: asset.id, versionId }, asset })));
            }}
          >
            {busy && <RemixIcon name="loader-4-line" size={16} className="animate-spin motion-reduce:animate-none" />}
            {t(busy ? busyLabel : multiConfirmLabel, { count: selectedList.length })}
          </Button>
        </div>
      </div>
    ) : selected && <div className="om-asset-picker-selection"><strong>{selected.name}</strong><Select disabled={busy} label={t('Version')} value={version} onCommit={setVersion} options={selected.versions.map((v, i) => ({ value: v.id, label: `V${i + 1}` }))} /><Button variant="ghost" className="om-button h-auto" data-primary disabled={busy} aria-busy={busy} onClick={() => onPick?.({ assetId: selected.id, versionId: version }, selected)}>{busy && <RemixIcon name="loader-4-line" size={16} className="animate-spin motion-reduce:animate-none" />}{t(busy ? busyLabel : confirmLabel)}</Button></div>}
  </div>;
  const anchor = sidebarAnchor ?? dockAnchor;
  const dialog = anchor ? (
    <Popover.Root open modal={false} onOpenChange={open => { if (!open) onClose(); }}>
      <Popover.Portal>
        <Popover.Positioner anchor={anchor} positionMethod="fixed" side={sidebarAnchor ? 'right' : 'top'} align={sidebarAnchor ? 'start' : 'center'}
          sideOffset={6} collisionPadding={8} collisionAvoidance={{ side: 'none', align: 'shift' }} className={POPUP_LAYER}>
          <Popover.Popup className={sidebarAnchor ? 'om-dialog om-settings-dialog om-upload-picker-dialog om-video-picker-flyout' : 'om-dialog om-image-picker-flyout'} aria-label={t(title)}>
            <header className="om-settings-row">
              {sourceTabs || <Popover.Title className="om-subtitle">{t(title)}</Popover.Title>}
              <Popover.Close className="motion-icon-button" aria-label={t('Close')}><RemixIcon name="close-line" size={20} /></Popover.Close>
            </header>
            {contents}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  ) : <SettingsDialog title={t(title)} onClose={onClose} className={imageOnly && onUploadFiles ? 'om-compact-image-upload' : onUploadFiles ? 'om-upload-picker-dialog' : undefined} headerContent={sourceTabs}>
    {contents}
  </SettingsDialog>;
  return hasSourceTabs ? <Tabs value={sourceTab} onValueChange={value => setSourceTab(value === 'generated' ? 'generated' : 'upload')}>{dialog}</Tabs> : dialog;
}

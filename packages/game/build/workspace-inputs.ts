import manifest from "../open-design.json" with { type: "json" };
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { normalizePath } from "vite";
import { isDisplayableCommunityItem, type CommunityFeedItem } from "../../../shared/game-community-feed.ts";

const root = resolve(import.meta.dirname, "../../..");
const motion = resolve(root, "studio/src/motion");

const communityFeed: CommunityFeedItem[] = JSON.parse(readFileSync(resolve(root, "shared/game-community-feed.json"), "utf8"));

export const gameDefines = {
  // The mounted Game package does not serve the standalone Create preview videos.
  __STUDIO_PREVIEW_URLS__: "{}",
  __GAME_COMMUNITY_ITEM_IDS__: JSON.stringify(communityFeed.filter(isDisplayableCommunityItem).map(item => item.id)),
  __OD_MOUNTED_PRODUCT__: JSON.stringify(manifest.od.tracking.product),
};

// Exact source files used by Game. Non-Game views can still be reached through
// lazy imports, so all imports of each reviewed file are checked separately.
export const workspaceInputs = new Set([
  "AssetHoverVideo.tsx", "HorizontalRail.tsx", "MediaModelPopover.tsx", "mediaModelPopover.css",
  "RouteSurfaceFallback.tsx", "settingsPrimitives.tsx",
  "creationModels.ts", "creativeStudios.ts", "generationLabels.ts", "imageMenuModels.ts",
  "modelHubMeta.ts", "studioDestinations.ts", "model-hubs/fableCollection.ts",
  "monetization/ConcurrencyQueueUpgradeBar.tsx", "monetization/concurrencyQueueUpgradeBar.css",
  "modelAssetPreview.css",
  "gameAssetPreview/index.ts", "gameAssetPreview/GameAssetPreview.tsx", "gameAssetPreview/InspectorControls.tsx",
  "gameAssetPreview/SpritePreview.tsx", "gameAssetPreview/TiledMap.ts",
  "gameAssetPreview/TiledMapPreview.tsx", "gameAssetPreview/atlas.ts", "gameAssetPreview/formats.ts",
  "gameAssetPreview/gltfResources.js",
  "p2Deferred.ts", "useCoveredTemplates.ts", "templateCollectionRoutes.ts", "templateCollections.ts",
  "templateDiscovery.ts", "templateDiscoveryTaxonomy.ts", "templatePurposeAliases.json",
  "waveform.ts",
].map((name) => normalizePath(resolve(motion, name))));

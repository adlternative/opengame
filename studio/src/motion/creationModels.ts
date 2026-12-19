import { NB3_LITE_MODEL } from '../../../shared/signup-grant';
import { capabilitySupportsModel, findCapability, type CapabilityDefinition } from '../../../shared/capability-registry';
import { isModelRunnableOnProvider, modelReferenceLimit, type Modality, type Model, type ProviderState } from '../../../shared/gateway';
import { imageFeatures } from '../../../shared/image-features';
import { videoFeatures } from '../../../shared/video-features';
import { isFeatureScene, sceneFeature, sceneVideoFeature, supportsScene, type StudioDestination, type StudioScene } from './creativeStudios';
import type { loadGateway } from './gatewayClient';
import { generationAccountPrompt, isOpenDesignProvider, isUnifiedCloudGateway, modelFamilyLabel, providerRank, providerReady, studioModelRank, withOpenDesignModels } from './imageMenuModels';
import { hubIdForModelSpec, isModelHubId, matchesModelHubText, prefersModelHubText, type ModelHubId } from './modelHubMeta';

/**
 * Picks the highest-priority live backend model matching a ModelHub for an optional scene.
 * Strictly reads from `models` returned by the gateway — returns `undefined` when no matching
 * model is present so callers never force-select an unavailable model.
 */
export function selectModelForHub(
  hubId: string,
  models: readonly Model[],
  scene?: StudioScene,
  providers: readonly ProviderState[] = [],
): Model | undefined {
  if (!isModelHubId(hubId) || !models.length) return undefined;
  const availableProviders = new Set(
    providers
      .filter(item => item.available && item.mediaEntitlement !== 'not-included')
      .map(item => item.id),
  );
  const freeHosted = hubId === 'nano-banana-3' && (
    !providers.length || providers.some(provider => provider.id === 'opendesign'
      && provider.credentialSource === 'environment' && (provider.plan === 'free' || provider.plan === 'go'
        || (provider.mediaEntitlement === 'unknown' && (!provider.signupGrantState || provider.signupGrantState === 'unknown'))))
  );
  const matches = models.filter(model =>
    (!scene || supportsScene(model, scene))
    && matchesModelHubText(hubId, [model.id, model.modelId, model.label])
    && (!freeHosted || model.modelId === NB3_LITE_MODEL),
  );
  if (!matches.length) return undefined;
  return [...matches].sort((a, b) =>
    (hubId === 'nano-banana-3'
      ? Number(isModelRunnableOnProvider(b, providers)) - Number(isModelRunnableOnProvider(a, providers))
      : 0)
    || Number(prefersModelHubText(hubId, [b.id, b.modelId, b.label])) - Number(prefersModelHubText(hubId, [a.id, a.modelId, a.label]))
    || Number(availableProviders.has(b.provider)) - Number(availableProviders.has(a.provider))
    || Number(isOpenDesignProvider(b.provider)) - Number(isOpenDesignProvider(a.provider))
    || providerRank(a.provider) - providerRank(b.provider)
    || studioModelRank(a) - studioModelRank(b)
    || modelFamilyLabel(a).localeCompare(modelFamilyLabel(b)),
  )[0];
}

export function findPreferredTemplateModel(
  models: readonly Model[],
  templateModelSpec?: string,
  scene?: StudioScene,
  providers: readonly ProviderState[] = [],
): Model | undefined {
  if (!templateModelSpec || !models.length) return undefined;
  if (templateModelSpec.startsWith('hub:')) {
    return selectModelForHub(templateModelSpec.slice(4), models, scene, providers);
  }
  const exact = models.find(model => model.id === templateModelSpec);
  if (exact) return exact;
  const matches = models.filter(model => model.modelId === templateModelSpec);
  if (matches.length) {
    return matches.sort((a, b) =>
      Number(isModelRunnableOnProvider(b, providers)) - Number(isModelRunnableOnProvider(a, providers))
      || providerRank(a.provider) - providerRank(b.provider)
      || a.id.localeCompare(b.id),
    )[0];
  }
  const hubId: ModelHubId | undefined = hubIdForModelSpec(templateModelSpec);
  return hubId ? selectModelForHub(hubId, models, scene, providers) : undefined;
}

/**
 * Resolves eligible models for Studio scenes and ordinary Assets library generation.
 * Every scene matches models dynamically by modality and declared capabilities (`supportsScene`)
 * without static model-ID allowlists, so newly published OpenDesign models appear automatically.
 * With two or more image references, models that accept fewer drop out (e.g. Seedream 5.5 accepts 1).
 */
export function creationModels(
  gateway: Awaited<ReturnType<typeof loadGateway>> | undefined,
  modality: Modality,
  modelId?: string | null,
  destination?: StudioDestination,
  referenceCount = 0,
  templateModelId?: string,
) {
  const providers = gateway?.status.providers ?? [];
  const scene = destination?.scene;
  const feature = scene && sceneFeature(scene);
  const videoFeature = scene && sceneVideoFeature(scene);
  const activeCap = scene ? findCapability(feature ?? videoFeature ?? scene.id, gateway?.capabilities) : undefined;
  const strictCapabilityFilter = Boolean(activeCap && (activeCap.executor.kind === 'dedicated-model' || (scene && 'capabilityId' in scene)));
  const featureScene = isFeatureScene(scene);
  const mediaStudio = destination?.studio.id === 'design' || destination?.studio.id === 'cinema';
  const accountPrompt = mediaStudio ? generationAccountPrompt(providers) : undefined;
  // Every Studio scene follows the live gateway catalog without static model-ID allowlists; flagship rank orders display only.
  // Keep unconfigured third-party BYOK presets out of Studio pickers unless that provider is ready or explicitly pinned.
  const previewLocalSetup = scene && !gateway?.mode && !(featureScene && isUnifiedCloudGateway(providers));
  const catalogModels = gateway && (previewLocalSetup ? withOpenDesignModels(gateway.models, providers, accountPrompt === 'upgrade') : gateway.models);
  const listed = (catalogModels ?? []).filter(model => model.modality === modality
    && (!scene || isOpenDesignProvider(model.provider) || (model.provider === 'codex' && model.modelId === 'image-generation') || providerReady(providers, model.provider) || model.id === modelId)
    && (!scene || supportsScene(model, scene))
    && (!strictCapabilityFilter || !activeCap || capabilitySupportsModel(activeCap, model))
    && (!featureScene || isOpenDesignProvider(model.provider)))
    .sort((a, b) => providerRank(a.provider) - providerRank(b.provider)
      || (scene ? studioModelRank(a) - studioModelRank(b) || modelFamilyLabel(a).localeCompare(modelFamilyLabel(b)) : 0));
  // When nothing takes every reference, keep the list so the page can explain the limit instead of offering setup.
  const fitting = referenceCount >= 2 && modality === 'image' ? listed.filter(model => modelReferenceLimit(model) >= referenceCount) : listed;
  // Keep the chosen hub model visible when attached references exceed its limits; the composer
  // validates the references rather than switching a restored draft to another model.
  const compatible = fitting.length && templateModelId !== 'hub:nano-banana-3' ? fitting : listed;
  const available = compatible.filter(model => isModelRunnableOnProvider(model, providers));
  const pinned = modelId ? compatible.find(model => model.id === modelId) : undefined;
  const capRecommended = activeCap && (activeCap.executor.kind === 'prompt-preset' || activeCap.executor.kind === 'dedicated-model')
    ? activeCap.executor.recommendedModel
    : undefined;
  const recommendedId = capRecommended ?? (feature ? imageFeatures[feature].recommended : videoFeature ? videoFeatures[videoFeature].recommended : undefined);
  const recommended = (models: typeof listed) => recommendedId ? models.find(model => model.modelId === recommendedId) : undefined;
  const accountPreviews = accountPrompt ? compatible.filter(model => model.provider === 'account') : [];
  const liveIds = new Set(gateway?.models.map(model => model.id));
  const templateMatch = (models: Model[]) => templateModelId
    ? findPreferredTemplateModel(models.filter(model => liveIds.has(model.id)), templateModelId, scene, providers)
    : undefined;
  const nb3Hub = templateModelId === 'hub:nano-banana-3';
  const nb3Provider = providers.find(provider => provider.id === 'opendesign' && provider.credentialSource === 'environment');
  const nb3Strict = nb3Hub && (!nb3Provider || nb3Provider.mediaEntitlement !== 'included' || nb3Provider.plan === 'free');
  const automatic = nb3Strict ? templateMatch(available) ?? templateMatch(compatible)
    : templateMatch(available) ?? recommended(available)
      ?? available.find(model => model.id === gateway?.status.routes[modality]) ?? available[0]
      ?? templateMatch(accountPreviews) ?? recommended(accountPreviews) ?? accountPreviews[0]
      ?? (scene ? templateMatch(compatible) ?? recommended(compatible) ?? compatible[0] : undefined);
  const preferred = pinned ?? (modelId && !featureScene ? undefined : automatic);
  const selected = available.find(model => model.id === preferred?.id);
  const choices = scene ? compatible : available;
  return { available, selected, choices, compatible, preferred, automatic, accountPrompt };
}

/**
 * Maximum number of reference images the user can attach in a Studio scene.
 * Feature scenes (e.g. Image blend, 2 to 5 references) cap attachments to the best available
 * (or compatible) model's limit clamped by the feature/capability rule — even before provider setup.
 */
export function attachableReferenceLimit(
  resolved: ReturnType<typeof creationModels>,
  scene?: StudioScene,
  capabilities?: readonly CapabilityDefinition[],
): number {
  const feature = scene && sceneFeature(scene);
  const videoFeature = scene && sceneVideoFeature(scene);
  const activeCap = scene ? findCapability(feature ?? videoFeature ?? scene.id, capabilities) : undefined;
  const featureMax = feature ? imageFeatures[feature].maxReferences : undefined;
  const capMax = scene?.id === 'text-to-video' ? undefined : activeCap?.input.maxReferences;
  const ceiling = Math.min(
    featureMax ?? Infinity,
    capMax ?? Infinity,
  );
  if (isFeatureScene(scene)) {
    const pool = resolved.available.length ? resolved.available : resolved.compatible;
    if (!pool.length) return Number.isFinite(ceiling) ? ceiling : 1;
    const best = pool.reduce((max, model) => Math.max(max, modelReferenceLimit(model)), 0);
    return Math.min(best, ceiling);
  }
  const activeModel = resolved.selected ?? resolved.preferred;
  const limit = activeModel ? modelReferenceLimit(activeModel) : 1;
  return Math.min(limit, ceiling);
}

import type { AssetDraft } from './AssetComposer';

const STUDIO_URL_RATIO_PATTERN = /^\d{1,2}:\d{1,2}$/;
const STUDIO_URL_DURATION_PATTERN = /^(\d+)s?$/i;

export interface StudioUrlPrefill {
  prompt?: string;
  shotPreferences?: AssetDraft['shotPreferences'];
}

/** Parse landing-page composer query parameters (`prompt`, `ratio`/`aspect`, `duration`). */
export function readStudioUrlPrefill(
  params: URLSearchParams,
  modality: AssetDraft['modality'],
): StudioUrlPrefill | null {
  // Template remix links are resolved by StudioCommunityShowcase from catalog metadata.
  if (params.has('remix')) return null;
  const prompt = params.get('prompt')?.trim() || undefined;
  const rawRatio = (params.get('ratio') ?? params.get('aspect'))?.trim();
  const aspect = modality !== 'audio' && rawRatio && STUDIO_URL_RATIO_PATTERN.test(rawRatio)
    ? rawRatio
    : undefined;
  const rawDuration = params.get('duration')?.trim();
  const durationMatch = modality === 'video' && rawDuration
    ? rawDuration.match(STUDIO_URL_DURATION_PATTERN)
    : null;
  const parsedDuration = durationMatch ? Number(durationMatch[1]) : undefined;
  const duration = parsedDuration && parsedDuration > 0 ? parsedDuration : undefined;
  const shotPreferences = aspect || duration !== undefined
    ? { ...(aspect ? { aspect } : {}), ...(duration !== undefined ? { duration } : {}) }
    : undefined;
  if (!prompt && !shotPreferences) return null;
  return { ...(prompt ? { prompt } : {}), ...(shotPreferences ? { shotPreferences } : {}) };
}

/** Merge a URL prefill over an optional stored draft while clearing stale overrides. */
export function applyStudioUrlPrefill(
  modality: AssetDraft['modality'],
  baseDraft: AssetDraft | undefined,
  prefill: StudioUrlPrefill,
  pinnedModel?: string | null,
): AssetDraft {
  return {
    modality,
    prompt: prefill.prompt ?? baseDraft?.prompt ?? '',
    preferredModel: pinnedModel ? undefined : baseDraft?.preferredModel,
    model: pinnedModel ?? baseDraft?.model,
    shotPreferences: prefill.shotPreferences ?? baseDraft?.shotPreferences,
    parameters: prefill.shotPreferences ? undefined : baseDraft?.parameters,
    references: prefill.prompt ? [] : (baseDraft?.references ?? []),
    source: prefill.prompt ? undefined : baseDraft?.source,
  };
}

/** Remove consumed composer prefill params from the current URL without altering history state. */
export function clearStudioUrlPrefillParams(): boolean {
  if (typeof window === 'undefined') return false;
  const url = new URL(window.location.href);
  let changed = false;
  for (const key of ['prompt', 'ratio', 'aspect', 'duration']) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) window.history.replaceState(window.history.state, '', url);
  return changed;
}

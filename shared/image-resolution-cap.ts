export type ResolutionTier = '1K' | '2K' | '4K';

export function imageResolutionCapForPlan(planName?: string | null, modelId?: string): ResolutionTier | undefined {
  const plan = planName?.trim().toLowerCase();
  if (!plan) return undefined;
  if (plan === 'plus' || plan === 'go plus' || plan === 'go_plus') {
    if (modelId === 'gpt-image-2') return '2K';
    return modelId && /gpt[-_\s]?image[-_\s]?2\.0|gpt[-_\s]?2\.0/i.test(modelId) ? '2K' : '1K';
  }
  if (plan === 'pro' || plan === 'go pro' || plan === 'go_pro') return '2K';
  if (plan === 'max' || plan === 'go max' || plan === 'go_max') return '4K';
  return undefined;
}

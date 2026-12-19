import type { Model } from '../../../../shared/gateway';
import { generationOptions, type GenerationOption } from '../../../../shared/generation-options';

export const durationKeys = new Set(['duration', 'duration_seconds', 'music_length_ms']);
const minimalFieldKeys = new Set(['aspect_ratio', 'ratio', 'image_size', 'n', 'num_images', 'voice', ...durationKeys]);

export function workflowMusicDurationField(model: Model | undefined) {
  if (model?.modelId === 'elevenlabs-music-v2' && model.mode === 'text-to-audio'
    && (model.provider === 'account' || model.provider === 'opendesign')) {
    const account = model.provider === 'account';
    const unit = account ? 1 : 1000;
    return {
      unit,
      field: { key: account ? 'duration' : 'music_length_ms', label: 'Duration (seconds)', kind: 'number', min: 3 * unit, max: 60 * unit, step: unit, default: 3 * unit } as const,
    };
  }
}

export function pickMinimalFields(model: Model | undefined, hasInputImage: boolean): GenerationOption[] {
  if (!model) return [];
  const options = generationOptions(model, hasInputImage);
  if (!options) return [];
  return options.fields.filter(
    field =>
      (field.kind === 'choice' && field.choices && field.choices.length > 0 && (minimalFieldKeys.has(field.key) || field.presentation === 'ratio' || field.presentation === 'count')) ||
      (field.kind === 'number' && (minimalFieldKeys.has(field.key) || field.presentation === 'count')),
  ).slice(0, 3);
}

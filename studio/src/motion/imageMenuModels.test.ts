import { describe, expect, it } from 'vitest';
import type { Model, ProviderState } from '../../../shared/gateway';
import {
  isFreeAfterSignInImageModel,
  modelFamilies,
  modelFamilyLabel,
  openDesignImageModelTier,
} from './imageMenuModels';

describe('imageMenuModels server display_name precedence', () => {
  it('uses server-published display_name verbatim for OpenDesign image, video, and audio models', () => {
    const gptImage2: Model = {
      id: 'account:gpt-image-2',
      provider: 'account',
      modelId: 'gpt-image-2',
      label: 'GPT Image 2.0',
      modality: 'image',
      mode: 'text-to-image',
      source: 'live',
    };
    const byteplusSpeech: Model = {
      id: 'account:byteplus-tts-2',
      provider: 'account',
      modelId: 'byteplus-tts-2',
      label: 'BytePlus Seed Speech',
      modality: 'audio',
      mode: 'text-to-speech',
      source: 'live',
    };
    const elevenSfx: Model = {
      id: 'opendesign:elevenlabs-sound-v3',
      provider: 'opendesign',
      modelId: 'elevenlabs-sound-v3',
      label: 'ElevenLabs SFX V3',
      modality: 'audio',
      mode: 'text-to-audio',
      source: 'live',
    };
    const renamedVideo: Model = {
      id: 'account:wan-2.7',
      provider: 'account',
      modelId: 'wan-2.7',
      label: 'Wan 2.7 Cinema',
      modality: 'video',
      mode: 'text-to-video',
      source: 'live',
    };
    const newImage: Model = {
      id: 'account:nano-banana-3-lite',
      provider: 'account',
      modelId: 'nano-banana-3-lite',
      label: 'Nano Banana 3 Lite',
      modality: 'image',
      mode: 'text-to-image',
      source: 'live',
    };

    expect(modelFamilyLabel(gptImage2)).toBe('GPT Image 2.0');
    expect(modelFamilyLabel(byteplusSpeech)).toBe('BytePlus Seed Speech');
    expect(modelFamilyLabel(elevenSfx)).toBe('ElevenLabs SFX V3');
    expect(modelFamilyLabel(renamedVideo)).toBe('Wan 2.7 Cinema');
    expect(modelFamilyLabel(newImage)).toBe('Nano Banana 3 Lite');
  });

  it('merges OpenDesign and BYOK variants of the same flagship image family while displaying AMR display_name', () => {
    const accountGpt2: Model = {
      id: 'account:gpt-image-2',
      provider: 'account',
      modelId: 'gpt-image-2',
      label: 'GPT Image 2.0',
      modality: 'image',
      mode: 'text-to-image',
      source: 'live',
    };
    const byokGpt2: Model = {
      id: 'openai:gpt-image-2',
      provider: 'openai',
      modelId: 'gpt-image-2',
      label: 'gpt-image-2',
      modality: 'image',
      mode: 'text-to-image',
      source: 'builtin',
    };
    const providers: ProviderState[] = [
      { id: 'account', label: 'OpenDesign', available: true },
      { id: 'openai', label: 'OpenAI', available: true },
    ];

    const families = modelFamilies([byokGpt2, accountGpt2], providers);
    expect(families).toHaveLength(1);
    expect(families[0]?.label).toBe('GPT Image 2.0');
    expect(families[0]?.variants.map(v => v.id)).toEqual(['account:gpt-image-2', 'openai:gpt-image-2']);
  });

  it('classifies OpenDesign image model tiers by modelId even if display_name changes', () => {
    const renamedFlare: Model = {
      id: 'account:gpt-image-2.6-flare',
      provider: 'account',
      modelId: 'gpt-image-2.6-flare',
      label: 'Flare Studio',
      modality: 'image',
      mode: 'text-to-image',
      source: 'live',
    };
    const renamedSeedream55: Model = {
      id: 'account:seedream-5.5',
      provider: 'account',
      modelId: 'seedream-5.5',
      label: 'Seedream Ultra',
      modality: 'image',
      mode: 'text-to-image',
      source: 'live',
    };

    expect(isFreeAfterSignInImageModel(renamedFlare)).toBe(true);
    expect(openDesignImageModelTier(renamedFlare)).toBe('free');
    expect(openDesignImageModelTier(renamedSeedream55)).toBe('pro');
  });
});

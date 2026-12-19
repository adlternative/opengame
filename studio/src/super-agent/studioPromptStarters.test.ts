import { describe, expect, it } from 'vitest';
import { NON_ENGLISH_LOCALES } from '../i18n/manifest';
import { bundledGames } from '../motion/game/gameCatalog';
import {
  DEFAULT_RANDOM_INSPIRATION_IDS,
  HOME_PLACEHOLDER_IDS,
  getHomePlaceholderPrompts,
  getStudioPromptStarters,
  getStudioRandomInspirations,
  pickNextRandomInspiration,
  resolvePromptStarterStudio,
  type PromptStarterStudio,
} from './studioPromptStarters';

declare const __STUDIO_PREVIEW_URLS__: Record<string, string>;

const ALL_STUDIOS: PromptStarterStudio[] = [
  'default',
  'game',
  'motion',
  'design',
  'image',
  'video',
  'music',
  'sfx',
  'speech',
];

describe('studioPromptStarters', () => {
  it('keeps the nine creation home examples separate from random inspiration', () => {
    const prompts = getHomePlaceholderPrompts('zh-CN');
    expect(prompts[0]).toBe('你能帮我做什么？推荐一个 2 分钟上手的玩法');
    expect(prompts.at(-1)).toBe('做一个可交互的 3 页产品亮点演示 Demo');
    expect(HOME_PLACEHOLDER_IDS).toHaveLength(9);
    expect(new Set(HOME_PLACEHOLDER_IDS).size).toBe(9);
    for (const id of HOME_PLACEHOLDER_IDS) expect(id).toMatch(/^[a-z0-9]+(_[a-z0-9]+)*$/);
    expect(DEFAULT_RANDOM_INSPIRATION_IDS).toHaveLength(10);
    expect(new Set(DEFAULT_RANDOM_INSPIRATION_IDS).size).toBe(10);
    for (const id of DEFAULT_RANDOM_INSPIRATION_IDS) expect(id).toMatch(/^[a-z0-9]+(_[a-z0-9]+)*$/);
    for (const locale of ['zh-CN', 'en']) {
      const examples = getHomePlaceholderPrompts(locale);
      expect(examples).toHaveLength(9);
      expect(new Set(examples).size).toBe(9);
      expect(examples).not.toBe(getStudioRandomInspirations('default', locale));
    }
  });

  it('provides curated visual cards and a 10-item non-overlapping random inspiration pool per studio', () => {
    for (const studio of ALL_STUDIOS) {
      for (const locale of ['en', 'zh-CN']) {
        const cards = getStudioPromptStarters(studio, locale);
        const pool = getStudioRandomInspirations(studio, locale);

        expect(cards.length).toBeGreaterThanOrEqual(3);
        expect(pool).toHaveLength(10);

        const cardPrompts = new Set(cards.map(card => card.prompt.trim()));
        for (const card of cards) {
          expect(card.label.trim().length).toBeGreaterThan(0);
          expect(card.hint.trim().length).toBeGreaterThan(0);
          expect(card.prompt.trim().length).toBeGreaterThan(10);
          expect(card.coverUrl.length).toBeGreaterThan(0);
        }
        for (const prompt of pool) {
          expect(prompt.trim().length).toBeGreaterThan(10);
          expect(cardPrompts.has(prompt.trim())).toBe(false);
        }
      }
    }
  });

  it('picks a different random inspiration without repeating current text or last pick', () => {
    const pool = ['Prompt A', 'Prompt B', 'Prompt C'];
    for (let i = 0; i < 12; i += 1) {
      const picked = pickNextRandomInspiration(pool, 'Prompt A', 'Prompt B');
      expect(picked).toBe('Prompt C');
    }
  });

  it('maps Super Agent mode ids accurately and returns null for non-studio modes', () => {
    expect(resolvePromptStarterStudio(undefined)).toBe('default');
    expect(resolvePromptStarterStudio('game')).toBe('game');
    expect(resolvePromptStarterStudio('motion')).toBe('motion');
    expect(resolvePromptStarterStudio('design')).toBe('design');
    expect(resolvePromptStarterStudio('media')).toBe('video');
    expect(resolvePromptStarterStudio('audio')).toBe('music');
    expect(resolvePromptStarterStudio('audio', 'sfx')).toBe('sfx');
    expect(resolvePromptStarterStudio('audio', 'voiceover')).toBe('speech');
    expect(resolvePromptStarterStudio('audio', 'speech')).toBe('speech');
    expect(resolvePromptStarterStudio('coding')).toBeNull();
    expect(resolvePromptStarterStudio('research')).toBeNull();
  });

  it('backs every Game Studio starter card with a real bundled playable game template', () => {
    const bundledIds = new Set(bundledGames.map(game => game.id));
    const gameCards = getStudioPromptStarters('game', 'zh-CN');
    expect(gameCards).toHaveLength(4);
    for (const card of gameCards) {
      expect(card.gameTemplateId).toBeTruthy();
      expect(bundledIds.has(card.gameTemplateId!)).toBe(true);
    }
  });

  it('previews four home prompts and binds the game, film and brand site to their templates', () => {
    const cards = getStudioPromptStarters('default', 'zh-CN');
    expect(cards.map(card => card.label)).toEqual([
      '极速漂移3D小游戏', '产品发布大片', '可交互的品牌官网', '商品详情页',
    ]);
    expect(cards.map(card => card.preview?.aspect)).toEqual(['portrait', 'landscape', 'desktop', 'mobile']);
    expect(new Set(cards.map(card => card.preview?.poster ?? card.coverUrl)).size).toBe(4);
    for (const card of cards) {
      expect(card.preview?.poster || card.preview?.video).toBeTruthy();
      expect(card.prompt).not.toContain('模板');
    }
    expect(cards.filter(card => card.gameTemplateId).map(card => card.gameTemplateId)).toEqual(['apex-drift-3d']);
    expect(cards[0].gameTemplateId).toBe(getStudioPromptStarters('game', 'zh-CN')[0].gameTemplateId);
    expect(cards[0].preview?.video).toBeTruthy();
    for (const [card, filename] of [[cards[1], 'example-aesthetics.mp4'], [cards[2], 'example-velar.mp4']] as const) {
      const hosted = __STUDIO_PREVIEW_URLS__[filename];
      expect(hosted).toMatch(/\/media\/sha256\/[a-f0-9]{64}\.mp4$/);
      expect(card.preview?.video).toBe(import.meta.env.DEV ? `/preview-media/${filename}` : hosted);
    }
    expect(cards[2].preview?.poster).toBeTruthy();
    expect(cards[1].preview?.poster).toBeUndefined();
    expect(cards[1].prompt).toContain('Aesthetics');
    expect(cards[1].projectTemplate).toEqual({
      kind: 'motion-template', id: 'motion-46f34492-8ba1-4ba5-ac6e-4b4a13c80373', title: 'Aesthetics',
    });
    expect(cards[2].projectTemplate).toEqual({
      kind: 'design-template', id: 'velar-luxury-real-estate', title: 'Velar Luxury Real Estate', scenario: 'prototype',
    });
    expect(cards[2].prompt).toContain('Velar');
    expect(cards[3].projectTemplate).toBeUndefined();
    expect(cards[3].prompt).toContain('商品详情页');
    expect(cards[3].prompt).toContain('立即购买');
  });

  it('localizes the nine home placeholders, ten Create inspirations, and four Create starters across all supported non-English locales', () => {
    const enPlaceholders = getHomePlaceholderPrompts('en');
    const enInspirations = getStudioRandomInspirations('default', 'en');
    const enCards = getStudioPromptStarters('default', 'en');
    for (const locale of NON_ENGLISH_LOCALES) {
      const placeholders = getHomePlaceholderPrompts(locale);
      expect(placeholders).toHaveLength(9);
      for (let i = 0; i < enPlaceholders.length; i++) {
        expect(placeholders[i], `${locale} placeholder ${i}`).not.toBe(enPlaceholders[i]);
      }
      const inspirations = getStudioRandomInspirations('default', locale);
      expect(inspirations).toHaveLength(10);
      for (let i = 0; i < enInspirations.length; i++) {
        expect(inspirations[i], `${locale} inspiration ${i}`).not.toBe(enInspirations[i]);
      }
      const cards = getStudioPromptStarters('default', locale);
      expect(cards).toHaveLength(4);
      for (let i = 0; i < enCards.length; i++) {
        expect(cards[i].label, `${locale} card ${i} label`).not.toBe(enCards[i].label);
        expect(cards[i].prompt, `${locale} card ${i} prompt`).not.toBe(enCards[i].prompt);
        if (cards[i].id === 'default-featured-launch-film') {
          expect(cards[i].hint).toBe('Lovable · Aesthetics');
          expect(cards[i].prompt).toContain('Aesthetics');
        } else {
          expect(cards[i].hint, `${locale} card ${i} hint`).not.toBe(enCards[i].hint);
        }
      }
      expect(cards[2].prompt).toContain('Velar');
      expect(cards[3].prompt).toContain('Aura Pro');
    }
  });
});

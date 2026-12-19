import { useEffect, type ReactNode } from 'react';
import { Button } from 'open-design-ui/button';
import type { SuperAgentDesignModuleId } from '../../../shared/super-agent';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import type { ModeComposerOptions } from './ModeComposerControls';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';
import { trackV2ElementClicked, trackV2ElementViewed } from '../motion/trackingV2';
import { sanitizeSnakeEnum } from '../../../tracking/v2/contract';
import designArt from './art/home-design.webp';
import prototypeArt from './art/home-prototype.webp';
import happyWanArt from './art/home-happywan.webp';
import motionArt from './art/home-motion.webp';
import launchArt from './art/home-launch.webp';
import remakeArt from './art/home-recreate.webp';
import './creationHome.css';

type Starter = {
  key: string;
  id: SuperAgentCreationModeId;
  title: string;
  designModule?: SuperAgentDesignModuleId;
  optionsPatch?: Partial<ModeComposerOptions>;
  prompt?: string;
  hub?: string;
};

const GAME_STARTER: Starter = { key: 'game', id: 'game', title: 'Build a game' };

const FEATURED_STARTERS: (Starter & { art: string; description: string })[] = [
  { key: 'design', id: 'design', art: designArt, title: 'Design Studio', description: 'Websites and posters' },
  { key: 'prototype', id: 'design', designModule: 'prototype', art: prototypeArt, title: 'Interactive Prototype', description: 'Create clickable prototypes' },
  {
    key: 'happywan', id: 'motion', art: happyWanArt, title: 'HappyWan', description: 'Text or image to video',
    hub: 'happywan', optionsPatch: { motionEngine: 'video-model' },
  },
  { key: 'motion', id: 'motion', art: motionArt, title: 'Motion Studio', description: 'Create editable videos' },
  {
    key: 'product_launch', id: 'motion', art: launchArt, title: 'Product launch film', description: 'From a product photo',
    optionsPatch: { motionStyle: 'product' },
    prompt: 'Create a launch film from my product photo. Reveal the product, highlight its key features and finish with a hero shot.',
  },
  {
    key: 'video_reproduction', id: 'motion', art: remakeArt, title: 'Video reproduction', description: 'Match the reference pacing',
    prompt: 'Recreate the pacing and transitions of my reference video as an editable Motion project.',
  },
];

export function CreationHome({ active, composer, examples, templates, onEnterMode, onOpenModelHub }: {
  active: boolean;
  composer: ReactNode;
  examples: ReactNode;
  templates: ReactNode;
  onOpenModelHub?: (id: string) => void;
  onEnterMode: (mode: SuperAgentCreationModeId, designModule?: SuperAgentDesignModuleId, patch?: Partial<ModeComposerOptions>, prompt?: string) => void;
}) {
  const { t } = useI18n();
  const [gameTitleStart, gameTitleAccent, gameTitleEnd] = t('One sentence.\n{highlightStart}One mini-game.{highlightEnd}')
    .split(/\{highlightStart\}|\{highlightEnd\}/);
  useEffect(() => {
    if (!active) return;
    trackV2ElementViewed(
      { page: 'home', area: 'hero', element: 'start_entry' },
      { viewKey: 'creation_home_starters', studio: 'super_agent' },
    );
  }, [active]);
  const openStarter = (card: Starter, position: number) => {
    const mode = card.id;
    trackV2ElementClicked({
      page: 'home',
      area: 'hero',
      element: 'start_entry',
      option_value: sanitizeSnakeEnum(card.key) ?? 'other',
      position,
    }, { studio: mode === 'game' ? 'game' : mode === 'motion' ? 'motion' : mode === 'design' ? 'design' : 'super_agent' });
    if (card.hub && onOpenModelHub) {
      onOpenModelHub(card.hub);
      return;
    }
    onEnterMode(mode, card.designModule, card.optionsPatch, card.prompt && t(card.prompt));
  };
  return (
    <div className="om-sa-home">
      <h2 className="om-sa-home-hero">{t('What would you like to create today?')}</h2>
      {composer}
      {examples}
      <div className="om-sa-starter-grid">
        <Button type="button" variant="plain" className="om-sa-starter-card om-sa-game-feature" aria-label={t(GAME_STARTER.title)} onClick={() => openStarter(GAME_STARTER, 1)}>
          <span className="om-sa-starter-surface">
            <span className="om-sa-game-copy">
              <strong>{gameTitleStart}<span className="om-sa-game-title-accent">{gameTitleAccent}</span>{gameTitleEnd}</strong>
              <span className="om-sa-game-cta">{t(GAME_STARTER.title)} <RemixIcon name="arrow-right-up-line" size={14} /></span>
            </span>
          </span>
        </Button>
        {FEATURED_STARTERS.map((card, index) => (
          <Button
            key={card.key}
            type="button"
            variant="plain"
            className="om-sa-starter-card"
            data-starter={card.key}
            data-hub={card.hub}
            onClick={() => openStarter(card, index + 2)}
          >
            <span className="om-sa-starter-surface">
              <img className="om-sa-tile-art" src={card.art} alt="" draggable={false} />
              <span className="om-sa-tile-copy">
                <strong>{card.hub ? card.title : t(card.title)}</strong>
                <small>{t(card.description)}</small>
              </span>
              <RemixIcon className="om-sa-tile-arrow" name="arrow-right-up-line" size={18} />
            </span>
          </Button>
        ))}
      </div>
      {templates}
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/I18n';
import { useNearViewport } from '../hooks/useNearViewport';
import { gamePreviewUrl } from '../motion/game/gamePreviewUrl';
import { AssetHoverVideo } from '../motion/AssetHoverVideo';
import moneyBallMatchArt from '../../../templates/games/ball-match/cover.webp';
import moneyBlockBlastArt from '../motion/game/hero-art/money-block-blast.webp';
import moneyCatchFishArt from '../../../templates/games/catch-fish/cover.webp';
import moneyCatchGooseArt from '../motion/game/hero-art/money-catch-goose-3d.webp';
import moneyCatchPiggyArt from '../../../templates/games/catch-piggy/cover.webp';
import moneyScrewPuzzleArt from '../motion/game/hero-art/money-screw-puzzle.webp';
import moneySnowDashArt from '../../../templates/games/snow-dash-runner/cover.webp';
import moneyTileStackArt from '../motion/game/hero-art/money-tile-stack.webp';

type MoneyGameCover = { id: string; src: string; genre?: string };
const MONEY_HERO_COLUMNS: [MoneyGameCover, MoneyGameCover][] = [
  [
    { id: 'screw-puzzle', src: moneyScrewPuzzleArt, genre: 'Screw puzzle' },
    { id: 'ball-match', src: moneyBallMatchArt },
  ],
  [
    { id: 'catch-piggy', src: moneyCatchPiggyArt, genre: 'Match three' },
    { id: 'tile-stack', src: moneyTileStackArt },
  ],
  [
    { id: 'snow-dash-runner', src: moneySnowDashArt, genre: 'Casual runner' },
    { id: 'block-blast', src: moneyBlockBlastArt },
  ],
  [
    { id: 'catch-goose-3d', src: moneyCatchGooseArt, genre: 'Hidden objects' },
    { id: 'catch-fish', src: moneyCatchFishArt },
  ],
];

export function useGameHeroPlayback() {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const visible = useNearViewport(stage, '0px');
  const [playback, setPlayback] = useState<'hidden' | 'still' | 'play'>('hidden');
  useEffect(() => {
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const syncPlayback = () => {
      if (document.hidden) setPlayback('hidden');
      else setPlayback(reducedMotion?.matches ? 'still' : 'play');
    };
    syncPlayback();
    document.addEventListener('visibilitychange', syncPlayback);
    reducedMotion?.addEventListener('change', syncPlayback);
    return () => {
      document.removeEventListener('visibilitychange', syncPlayback);
      reducedMotion?.removeEventListener('change', syncPlayback);
    };
  }, []);
  return { setStage, playback: visible ? playback : 'hidden' };
}

function GameHeroHighlight({ id }: { id: string }) {
  const clip = gamePreviewUrl(`hero-${id}`);
  return clip ? <AssetHoverVideo src={clip} className="om-sa-game-highlight" /> : null;
}

function MoneyGameCoverColumn({ column: [upper, lower], playing }: {
  column: [MoneyGameCover, MoneyGameCover];
  playing: boolean;
}) {
  const { t } = useI18n();
  const upperImage = useRef<HTMLImageElement>(null);
  const lowerSlot = useRef<HTMLElement>(null);
  const [showLower, setShowLower] = useState(() => typeof ResizeObserver === 'undefined');

  useEffect(() => {
    const image = upperImage.current;
    const slot = lowerSlot.current;
    if (!image || !slot || typeof ResizeObserver === 'undefined') return;
    // The upper cover's natural aspect ratio can leave the second row at zero height.
    // Wait for it to settle before measuring the space left in this column.
    const observer = new ResizeObserver(([entry]) => {
      setShowLower(entry.contentRect.width > 0 && entry.contentRect.height > 0);
    });
    const observe = () => observer.observe(slot);
    if (image.complete) observe();
    else {
      image.addEventListener('load', observe);
      image.addEventListener('error', observe);
    }
    return () => {
      image.removeEventListener('load', observe);
      image.removeEventListener('error', observe);
      observer.disconnect();
    };
  }, []);

  return (
    <div className="om-sa-game-cover-column">
      <figure className="om-sa-game-hero-cover" data-cover-id={upper.id}>
        <img ref={upperImage} src={upper.src} alt="" decoding="async" />
        {playing && <GameHeroHighlight id={upper.id} />}
        {upper.genre && <figcaption>{t(upper.genre)}</figcaption>}
      </figure>
      <figure ref={lowerSlot} className="om-sa-game-hero-cover" data-cover-id={lower.id}>
        {showLower && <img src={lower.src} alt="" decoding="async" />}
        {showLower && playing && <GameHeroHighlight id={lower.id} />}
      </figure>
    </div>
  );
}

export function MoneyGameCoverGallery() {
  const { setStage, playback } = useGameHeroPlayback();
  return (
    <div className="om-sa-game-cover-grid" ref={setStage}>
      {MONEY_HERO_COLUMNS.map(column => (
        <MoneyGameCoverColumn key={column[0].id} column={column} playing={playback === 'play'} />
      ))}
    </div>
  );
}

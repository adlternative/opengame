import { act } from 'react';
import { expect, vi } from 'vitest';
import { gamePreviewUrl } from '../../motion/game/gamePreviewUrl';

export function watchGameHeroCovers() {
  const resizeCover = new WeakMap<Element, (height: number) => void>();
  vi.stubGlobal('ResizeObserver', class extends ResizeObserver {
    constructor(private notify: ResizeObserverCallback) { super(notify); }
    observe(target: Element) {
      if (!target.matches('.om-sa-game-cover-column > :last-child')) return super.observe(target);
      resizeCover.set(target, height => this.notify([
        { target, contentRect: new DOMRect(0, 0, 240, height) } as ResizeObserverEntry,
      ], this));
    }
  });

  return async (container: HTMLElement) => {
    // The landing hero returns after closing the trial. Happy DOM has no layout,
    // so report the space left below each upper poster after it loads.
    const uppers = container.querySelectorAll('.om-sa-game-cover-column > :first-child img');
    expect(uppers).toHaveLength(4);
    const slots = container.querySelectorAll('.om-sa-game-cover-column > :last-child');
    await act(async () => {
      for (const image of uppers) image.dispatchEvent(new Event('load'));
      for (const slot of slots) resizeCover.get(slot)!(0);
    });
    expect(container.querySelectorAll('.om-sa-game-cover-grid img')).toHaveLength(4);
    await act(async () => {
      for (const slot of slots) resizeCover.get(slot)!(60);
    });
    expect(container.querySelectorAll('.om-sa-game-cover-grid img')).toHaveLength(8);
    const covers = [...container.querySelectorAll<HTMLElement>('.om-sa-game-cover-grid [data-cover-id]')];
    const sources = covers.map(cover => cover.querySelector('video')?.getAttribute('src'));
    expect(sources).toEqual(covers.map(cover => gamePreviewUrl(`hero-${cover.dataset.coverId}`)));
    expect(new Set(sources).size).toBe(8);
    expect(container.querySelectorAll('.om-sa-game-cover-grid figcaption')).toHaveLength(4);
    expect(container.querySelector('.om-sa-game-cover-column > :last-child figcaption')).toBeNull();
  };
}

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type Locale } from '../i18n/I18n';
import { setCloudFeatureOverridesForTest } from '../utils/cloudFeatures';
import * as platformHost from '../utils/platformHost';
import { HomeTopNav } from './HomeTopNav';
import * as trackingV2 from './trackingV2';
import { WorkspaceChromeContext, type WorkspaceChrome } from './WorkspaceChromeContext';

vi.mock('./ApplicationChrome', () => ({
  ApplicationAccountMenu: () => <div data-testid="account-menu" />,
}));

vi.mock('./CommunityLink', () => ({
  CommunityLink: () => <div data-testid="community-link" />,
}));

vi.mock('./GitHubLink', () => ({
  GitHubLink: () => <div data-testid="github-link" />,
}));

vi.mock('./WorkspaceSearchTrigger', () => ({
  WorkspaceSearchTrigger: () => <div data-testid="search-trigger" />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const mockChrome = {
  openAssets: vi.fn(),
  assetsOpen: false,
} as unknown as WorkspaceChrome;

function renderTopNav(initialLocale: Locale = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <MemoryRouter initialEntries={['/explore']}>
        <I18nProvider initialLocale={initialLocale}>
          <WorkspaceChromeContext.Provider value={mockChrome}>
            <HomeTopNav
              currentPage="explore"
              activeChatId={null}
              activeGameId={null}
              destination={null}
              soundTab={null}
              specialty={null}
              motionActive={false}
              designActive={false}
              cinemaActive={false}
              scenarioActive={false}
              settings={null}
              trackingPage="explore"
              onNewTask={vi.fn()}
              onSelectChat={vi.fn()}
              onOpenPage={vi.fn()}
              onChooseStudio={vi.fn()}
              onNavigate={vi.fn()}
              onOpenScenario={vi.fn()}
              onOpenScenarioHub={vi.fn()}
              openSettings={vi.fn()}
              openAsset={vi.fn()}
              onCommunity={vi.fn()}
              onSkill={vi.fn()}
              onOpenDesignScene={vi.fn()}
              onOpenDesignProject={vi.fn()}
              onOpenMotionProject={vi.fn()}
              onOpenGame={vi.fn()}
              onOpenBrandKit={vi.fn()}
              onOpenMcp={vi.fn()}
              onNotify={vi.fn()}
            />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>
      </MemoryRouter>,
    );
  });
  return container;
}

describe('HomeTopNav external product links', () => {
  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    setCloudFeatureOverridesForTest(null);
    vi.restoreAllMocks();
  });

  it('places Nano Banana 3 and HappyWan right after Plugins with accessible hints and English URLs', () => {
    const el = renderTopNav('en');
    const navItems = Array.from(el.querySelectorAll('.om-home-topnav-links > button, .om-home-topnav-links > a'));
    const labels = navItems.map(node => node.getAttribute('aria-label') || node.textContent?.trim());
    const pluginsIndex = labels.indexOf('Plugins');

    expect(pluginsIndex).toBeGreaterThan(-1);
    expect(labels[pluginsIndex + 1]).toBe('Nano Banana 3');
    expect(labels[pluginsIndex + 2]).toBe('HappyWan');

    const nano = el.querySelector('a[data-external-product="nano3"]') as HTMLAnchorElement;
    const happy = el.querySelector('a[data-external-product="happywan"]') as HTMLAnchorElement;
    expect(nano.getAttribute('href')).toBe('https://banana3.live/');
    expect(happy.getAttribute('href')).toBe('https://happywan4.live/');
    expect(nano.getAttribute('target')).toBe('_blank');
    expect(nano.getAttribute('rel')).toBe('noopener noreferrer');
    expect(document.getElementById(nano.getAttribute('aria-describedby') || '')?.textContent).toContain('Nano Banana 3');
    expect(document.getElementById(happy.getAttribute('aria-describedby') || '')?.textContent).toContain('HappyWan');
  });

  it('routes HappyWan to /zh when the active locale is zh-CN', () => {
    const el = renderTopNav('zh-CN');
    const nano = el.querySelector('a[data-external-product="nano3"]') as HTMLAnchorElement;
    const happy = el.querySelector('a[data-external-product="happywan"]') as HTMLAnchorElement;

    expect(nano.getAttribute('href')).toBe('https://banana3.live/');
    expect(happy.getAttribute('href')).toBe('https://happywan4.live/zh');
  });

  it('emits v2 element_clicked on left click and middle click, ignores right click, and uses openExternalUrl on desktop', () => {
    const trackSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked').mockReturnValue('queued');
    vi.spyOn(platformHost, 'isDesktopApp').mockReturnValue(true);
    const openExternalSpy = vi.spyOn(platformHost, 'openExternalUrl').mockResolvedValue(undefined);

    const el = renderTopNav('en');
    const nano = el.querySelector('a[data-external-product="nano3"]') as HTMLAnchorElement;
    const happy = el.querySelector('a[data-external-product="happywan"]') as HTMLAnchorElement;

    act(() => {
      nano.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      page: 'explore',
      area: 'creative_nav',
      element: 'open_external',
      nav_target: 'nano3',
      position: 1,
    }));
    expect(openExternalSpy).toHaveBeenCalledWith('https://banana3.live/');

    // Right click (button 2) must not trigger tracking or external open
    act(() => {
      happy.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 2 }));
    });
    expect(trackSpy).toHaveBeenCalledTimes(1);

    // Middle click (button 1) must trigger tracking and desktop external open
    act(() => {
      happy.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(trackSpy).toHaveBeenCalledTimes(2);
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      page: 'explore',
      area: 'creative_nav',
      element: 'open_external',
      nav_target: 'happywan',
      position: 2,
    }));
    expect(openExternalSpy).toHaveBeenCalledWith('https://happywan4.live/');
  });

  it.each([true, false])('omits OpenAds from Explore navigation when openAds is %s', openAds => {
    setCloudFeatureOverridesForTest({ openAds });
    const nav = renderTopNav().querySelector('.om-home-topnav-links')!;
    expect(nav.querySelector('[data-studio="motion"]')).not.toBeNull();
    expect(nav.querySelector('[data-studio="ads"]')).toBeNull();
  });
});

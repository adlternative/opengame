// Run after build:studio with node --test tests/studio-login-redirect-browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { PILOT_RUNTIME_ID } from '../shared/agent-runtimes.ts';

const build = new URL('../studio/build/', import.meta.url);
const designSystem = new URL('../packages/design-system/', import.meta.url);
const prompt = 'Race gliders through a canyon.';
const agent = {
  id: 'pilot', label: 'Pilot', installed: true, auth: 'signed-in',
  models: [{ id: 'cloud-model', label: 'Cloud model', default: true }],
};
const types = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json' };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function capture(cdp) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  return sharp(Buffer.from(data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
}

function pixelAt({ data, info }, x, y) {
  const offset = (Math.floor(y) * info.width + Math.floor(x)) * info.channels;
  return Array.from(data.subarray(offset, offset + 3));
}

function contrast(a, b) {
  return Math.max(...a.map((value, i) => Math.abs(value - b[i])));
}

function assertNotBlankFrame(frame, phase) {
  const colors = new Map();
  // Sample the original pixels so a small but visible loading label isn't
  // averaged away, and count uniform backgrounds of every shade.
  for (let y = 0; y < frame.info.height; y += 2) {
    for (let x = 0; x < frame.info.width; x += 2) {
      const key = pixelAt(frame, x, y).map(v => Math.round(v / 8)).join(',');
      colors.set(key, (colors.get(key) ?? 0) + 1);
    }
  }
  const count = Math.ceil(frame.info.width / 2) * Math.ceil(frame.info.height / 2);
  assert.ok(Math.max(...colors.values()) / count < 0.9998, phase + ': no uniform blank frame');
}

function visiblePixels(frame, rect, background) {
  let count = 0;
  for (let y = Math.ceil(rect.y); y < Math.floor(rect.y + rect.height); y++) {
    for (let x = Math.ceil(rect.x); x < Math.floor(rect.x + rect.width); x++) {
      if (contrast(pixelAt(frame, x, y), background) > 24) count++;
    }
  }
  return count;
}

async function assertNotBlank(cdp, phase) {
  assertNotBlankFrame(await capture(cdp), phase);
}

async function assertDepartingLoading(cdp, phase) {
  // Chromium suspends Runtime.evaluate on the outgoing document once a
  // navigation is pending, but the compositor can still capture that page.
  // The full-page mark and label occupy the two centered regions of the
  // shared loading surface. Require the surrounding surface to be uniform.
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const frame = await capture(cdp);
    const { width, height } = frame.info;
    const background = pixelAt(frame, 24, 24);
    const mark = { x: width / 2 - 100, y: height / 2 - 50, width: 200, height: 50 };
    const label = { x: width / 2 - 100, y: height / 2, width: 200, height: 50 };
    const shell = [[width - 24, 24], [24, height - 24], [width - 24, height - 24], [width / 2, 24]];
    if (shell.every(([x, y]) => contrast(pixelAt(frame, x, y), background) < 8) &&
        visiblePixels(frame, mark, background) >= 20 && visiblePixels(frame, label, background) >= 20) {
      assertNotBlankFrame(frame, phase);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(phase + ': centered loading mark and label are visible while the login response waits');
}

async function assertLoading(cdp, selector, phase) {
  // CDP can inspect the new document while its external module graph waits.
  const deadline = Date.now() + 8_000;
  let loading, markPixels = 0;
  while (Date.now() < deadline) {
    const response = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        const mark = el?.querySelector('.motion-loading-mark');
        if (!el || !mark) return null;
        const box = node => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
            visible: style.visibility === 'visible' && style.display !== 'none' && Number(style.opacity) > 0 };
        };
        return { surface: box(el), mark: box(mark), text: el.innerText.trim(),
          background: getComputedStyle(el).backgroundColor };
      })()`,
      returnByValue: true,
    }).catch(() => null);
    loading = response?.result?.value;
    if (loading && loading.surface.visible &&
        loading.mark.visible && loading.mark.width > 0 && loading.mark.height > 0 &&
        loading.background !== 'rgba(0, 0, 0, 0)') {
      const frame = await capture(cdp);
      const background = pixelAt(frame, loading.surface.x + 24, loading.surface.y + 24);
      markPixels = visiblePixels(frame, loading.mark, background);
      // Wait for the scan to paint enough of the wordmark to verify the same frame.
      if (markPixels >= 300) {
        assertNotBlankFrame(frame, phase);
        break;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(loading && loading.surface.width > 1300 && loading.surface.height > 700, phase + ': full loading surface');
  assert.ok(markPixels >= 300, phase + ': loading mark has visible pixels');
  assert.equal(loading.text, '', phase + ': only the brand mark appears on return');
}

test('Home and Game Studio restore sign-in drafts and confirmed sign-out returns both tabs to the guest landing', { timeout: 120_000 }, async () => {
  const html = await readFile(new URL('index.html', build), 'utf8');
  const browser = await chromium.launch({ executablePath: process.env.HYPERFRAMES_BROWSER_PATH || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true });
  try {
    // Both entries and themes, with no actual identity provider or billable API.
    for (const [routePath, theme] of [['/explore', 'dark'], ['/studios/game', 'light']]) {
      const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'en-US', serviceWorkers: 'block' });
      const returnAssets = deferred();
      const loginResponse = deferred();
      const loginStarted = deferred();
      let signedIn = false;
      let loginRequested = false;
      let invalidLogin = false;
      const writes = [];
      const returnTo = routePath + '?draft=login-test';
      let origin, idp;
      const product = createServer((req, res) => {
        void (async () => {
          const url = new URL(req.url, origin);
          const pathname = url.pathname;
          const send = (body, type = 'text/plain', status = 200) => {
            res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
            res.end(body);
          };
          const json = (value, status = 200) => send(JSON.stringify(value), 'application/json', status);
          const redirect = location => { res.writeHead(302, { location }); res.end(); };
          if (pathname === '/explore' || pathname === '/studios/game' || pathname === '/settings/account' || pathname === '/') {
            return send(html.replace('</head>',
              '<script>window.__OM_SOURCE_PRODUCT__="opengame"</script><meta name="openmotion-runtime" content="cloud-diskless"><meta name="openmotion-auth" content="' + (signedIn ? 'session' : 'guest') + '" data-one-tap="0"><meta name="cloud-features" content="gameStudio"></head>'), 'text/html');
          }
          if (pathname.startsWith('/editor-assets/')) {
            // The real HTTP redirect must be followed by the browser, not a
            // synthetic route handler that skips intercepted redirect targets.
            if (signedIn && /\.(js|css)$/.test(pathname)) await returnAssets.promise;
            try {
              return send(await readFile(new URL('.' + pathname, build)), types[path.extname(pathname)] || 'application/octet-stream');
            } catch { return send('', 'text/plain', 404); }
          }
          if (pathname.startsWith('/design-system/')) {
            try {
              return send(await readFile(new URL(pathname.slice('/design-system/'.length), designSystem)),
                types[path.extname(pathname)] || 'application/octet-stream');
            } catch { return send('', 'text/plain', 404); }
          }
          if (pathname === '/auth/login') {
            loginRequested = true;
            loginStarted.resolve();
            invalidLogin = url.searchParams.has('popup') || url.searchParams.has('popup_id') || url.searchParams.get('returnTo') !== returnTo;
            await loginResponse.promise;
            return invalidLogin ? send('Incorrect return path', 'text/plain', 400) : redirect(idp + '/login');
          }
          if (pathname === '/auth/callback') {
            signedIn = true;
            return redirect(origin + returnTo);
          }
          if (pathname === '/auth/logout' && req.method === 'POST') {
            signedIn = false;
            return json({ ok: true });
          }
          if (pathname === '/auth/session') return json({ authenticated: signedIn });
          if (pathname.includes('/template-catalog')) return json({ items: [], total: 0, next: null, catalogVersion: 'test' });
          if (req.method === 'POST' && /\/(?:games|super-agent\/chats)(?:\/.*)?$/.test(pathname)) {
            writes.push(pathname);
            return json({ error: 'Unexpected generation request' }, 409);
          }
          if (pathname.endsWith('/games') || pathname.includes('/games/')) return json({ games: [], items: [], counts: {}, total: 0, nextOffset: null });
          if (!signedIn) return json({ code: 'UNAUTHORIZED', errorCode: 'auth_required', sessionExpired: false, error: 'Authentication required' }, 401);
          if (pathname.endsWith('/account/summary')) return json({ authenticated: true, user: { id: 'test-user' }, activeWorkspace: { id: 'test-workspace' }, billing: { plan: 'free' } });
          if (pathname.endsWith('/settings/agents')) return json({ agents: [agent] });
          if (pathname.endsWith('/agent-runtimes')) return json({ deploymentMode: 'cloud', defaultRuntimeId: PILOT_RUNTIME_ID, localDirectAvailable: false, runtimes: [{ id: PILOT_RUNTIME_ID, kind: 'remote-service', name: 'Cloud', status: 'online', agents: [agent], runnableAgentIds: ['pilot'] }] });
          if (pathname.endsWith('/projects')) return json({ projects: [], sessions: [] });
          if (pathname.endsWith('/super-agent/chats')) return json({ conversations: [] });
          return json({});
        })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
      });
      const identity = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<a href="' + origin + '/auth/callback">Complete test login</a>');
      });
      try {
        product.listen(0, '127.0.0.1');
        identity.listen(0, '127.0.0.1');
        await Promise.all([once(product, 'listening'), once(identity, 'listening')]);
        origin = 'http://127.0.0.1:' + product.address().port;
        idp = 'http://127.0.0.1:' + identity.address().port;
        await context.route('**/*', route => [origin, idp].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
        await context.addCookies([{ name: 'od_bf_yearend_modal_seen_cloud', value: '1', url: origin }]);
        await context.addInitScript(preference => {
          window.__documentMarker = crypto.randomUUID();
          localStorage.setItem('hf-studio-ui-preferences', JSON.stringify({ theme: preference }));
        }, theme);
        const page = await context.newPage();
        await page.goto(origin + returnTo);
        const home = routePath === '/explore';
        const homeInputSelector = '.om-home-agent-input, [data-arcade-hero="yearend-purple"] input[type="text"]';
        const input = home ? page.locator(homeInputSelector).first() : page.locator('.om-sa-composer-editor');
        await input.fill(prompt);
        const documentMarker = await page.evaluate(() => window.__documentMarker);
        const cdp = await context.newCDPSession(page);
        await cdp.send('Page.enable');
        let fullNavigations = 0;
        let mainNavigations = 0;
        cdp.on('Page.frameNavigated', event => { if (!event.frame.parentId) fullNavigations++; });
        page.on('framenavigated', frame => { if (frame === page.mainFrame()) mainNavigations++; });
        const send = () => home
          ? page.locator('.om-home-agent button[aria-label="Send"], [data-arcade-hero="yearend-purple"] form button[type="submit"]').first()
          : page.getByRole('button', { name: 'Sign in to send', exact: true }).first();
        await send().click();
        await page.getByRole('button', { name: 'Sign in now', exact: true }).waitFor();
        await assertNotBlank(cdp, routePath + ' outgoing gate');
        await page.getByRole('button', { name: 'Sign in now', exact: true }).click({ noWaitAfter: true });
        assert.equal(writes.length, 0);
        await loginStarted.promise;
        await assertDepartingLoading(cdp, routePath + ' departing');
        loginResponse.resolve();
        await page.waitForURL(idp + '/login');
        assert.equal(loginRequested, true);
        assert.equal(invalidLogin, false);
        assert.equal(context.pages().length, 1);
        assert.equal(fullNavigations, 1);

        await page.getByRole('link', { name: 'Complete test login' }).click({ noWaitAfter: true });
        await page.waitForURL(origin + returnTo, { waitUntil: 'commit' });
        await assertLoading(cdp, '#root > .motion-loading', routePath + ' returning');
        returnAssets.resolve();
        await input.waitFor({ state: 'visible' });
        await page.waitForFunction(({ home, homeInputSelector, prompt }) => {
          const input = document.querySelector(home ? homeInputSelector : '.om-sa-composer-editor');
          return (home ? input?.value : input?.textContent) === prompt;
        }, { home, homeInputSelector, prompt });
        await assertNotBlank(cdp, routePath + ' restored');
        assert.notEqual(await page.evaluate(() => window.__documentMarker), documentMarker);
        assert.equal(page.url(), origin + returnTo);
        assert.equal(fullNavigations, 2, 'one committed document in each direction');
        assert.ok(mainNavigations <= 3, 'no additional navigation except initial router history bookkeeping');
        assert.equal(writes.length, 0, 'authentication is not permission to send a generation');
        if (home) {
          await page.goto(origin + '/settings/account');
          const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
          await signOut.waitFor();
          const otherTab = await context.newPage();
          await otherTab.goto(origin + '/settings/account');
          await otherTab.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
          await page.evaluate(() => {
            localStorage.setItem('motion.super-agent.read-result.fixture-chat', '{}');
            localStorage.setItem('om:multipart:v1:fixture-project:asset', '{}');
          });
          const loggedOut = Promise.all([page, otherTab].map(tab => tab.waitForURL(origin + '/', { waitUntil: 'commit' })));
          const logoutResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/auth/logout');
          await signOut.click();
          assert.equal((await logoutResponse).status(), 200);
          await loggedOut;
          assert.equal(await page.evaluate(() => localStorage.getItem('motion.super-agent.read-result.fixture-chat')), null);
          assert.equal(await page.evaluate(() => localStorage.getItem('om:multipart:v1:fixture-project:asset')), null);
          assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('hf-studio-ui-preferences')).theme), theme);
          assert.equal(await otherTab.evaluate(() => localStorage.getItem('motion.super-agent.read-result.fixture-chat')), null);
          await otherTab.close();
        }
      } finally {
        loginResponse.resolve();
        returnAssets.resolve();
        await context.close();
        product.closeAllConnections(); identity.closeAllConnections();
        product.close(); identity.close();
      }
    }
  } finally {
    await browser.close();
  }
});

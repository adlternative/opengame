import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AmrEmbeddedAuthClient, createEmbeddedAuthRoutes, embeddedAuthConfigured } from '../../src/auth/embedded-auth.ts';
import { InMemoryAuthCache, InMemoryAuthStore, sha256Hex } from '../../src/auth/store.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { amrPilotSessionCacheKey, oneTapSessionProofCacheKey, resolveBrowserSession } from '../../src/auth/session.ts';
import { createAuthRoutes } from '../../src/auth/routes.ts';
import type { AmrIdentityClient } from '../../src/auth/amr-identity.ts';
import type { OidcService } from '../../src/auth/oidc.ts';

const origin = 'https://app.example.test';
const email = 'fixture@example.test';
const identity = { authUserId: 'auth-fixture', appUserId: 'app-fixture', email, name: 'Fixture', image: null, isNewUser: false };
const result = { ok: true, ...identity };

function config(overrides: Record<string, string | undefined> = {}) {
  return parseConfig({
    NODE_ENV: 'test', AUTH_MODE: 'oidc', APP_PUBLIC_ORIGIN: origin,
    OIDC_ISSUER: 'https://idp.example.test', OIDC_CLIENT_ID: 'fixture', SESSION_SECRET: 's'.repeat(32),
    PREVIEW_PUBLIC_ORIGIN: 'https://preview.example.test', STUDIO_CSP_ENFORCE: 'true',
    AMR_EMBEDDED_AUTH_ENABLED: 'true', AMR_EMBEDDED_AUTH_ORIGIN: 'https://idp.example.test',
    AMR_EMBEDDED_AUTH_CLIENT_ID: 'fixture-client', AMR_EMBEDDED_AUTH_CLIENT_SECRET: 'x'.repeat(32),
    OPENGAME_INTERNAL_API_TOKEN: 'p'.repeat(32), OPENDESIGN_INTERNAL_API_TOKEN: 'i'.repeat(32),
    MODEL_GATEWAY_MODE: 'mock', DATABASE_URL: 'postgres://localhost/fixture', REDIS_URL: 'redis://localhost:6379',
    ...overrides,
  });
}

function fixture(handler: (action: string, body: Record<string, unknown>) => Response | Promise<Response>,
  turnstile: { enabled: boolean; siteKey?: string } = { enabled: false }) {
  const store = new InMemoryAuthStore();
  const cache = new InMemoryAuthCache();
  const settings = config({ OPENDESIGN_CONSOLE_URL: 'https://accounts.example.test/cloud/?unused=value#section' });
  const requests: Record<string, unknown>[] = [];
  const client = new AmrEmbeddedAuthClient(settings, async (input, init) => {
    assert.equal(new URL(String(input)).origin, 'https://idp.example.test');
    const action = new URL(String(input)).pathname.split('/').at(-1)!;
    assert.equal(new URL(String(input)).pathname, `/api/internal/auth/embedded/v1/${action}`);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('cookie'), null);
    assert.equal(headers.get('origin'), null);
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('x-embedded-client-id'), settings.AMR_EMBEDDED_AUTH_CLIENT_ID);
    assert.equal(headers.get('x-embedded-client-secret'), settings.AMR_EMBEDDED_AUTH_CLIENT_SECRET);
    assert.equal(init?.redirect, 'error');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.expectedOrigin, origin);
    assert.equal(body.remoteIp, '192.0.2.1');
    assert.match(String(body.browserBindingHash), /^[a-f0-9]{64}$/);
    // Keep only non-sensitive assertion fields from the local fixture.
    requests.push({ action, flowId: body.flowId, attemptId: body.attemptId, email: body.email });
    if (action === 'providers') return Response.json({ providers: ['email', 'google', 'github'], turnstile });
    return handler(action, body);
  });
  const app = createEmbeddedAuthRoutes({
    config: settings, cache, store, client,
    identity: { resolveAndProjectLogin: async () => ({
      membership: await store.projectAmrUserAndWorkspace({
        oidcSub: identity.authUserId, appUserId: identity.appUserId, email, displayName: identity.name,
        externalWorkspaceId: 'workspace-fixture', workspaceName: 'Fixture', workspaceType: 'personal', role: 'owner',
      }),
      identity,
    }) as never },
    pilot: { resolveIdentity: async () => ({ actor: 'actor-fixture', workspace: 'workspace-fixture' }) },
    cancelSilent: async () => {}, rotateIntent: () => {}, nextEpoch: () => 1, loggedOut: async () => false,
  });
  let cookie = '';
  let attemptId = '';
  const post = (action: string, body: object = {}, options?: { origin?: string; attemptId?: string }) =>
    app.request(`${origin}/${action}`, {
      method: 'POST', body: JSON.stringify(body), headers: {
        'content-type': 'application/json', origin: options?.origin ?? origin, 'sec-fetch-site': 'same-origin',
        'x-forwarded-for': '192.0.2.1', cookie, 'x-embedded-attempt': options?.attemptId ?? attemptId,
      },
    });
  const begin = async () => {
    const response = await post('begin');
    assert.equal(response.status, 200);
    const data = await response.json();
    const attemptCookie = response.headers.getSetCookie()[0];
    if (data.embeddedEmailEnabled) {
      assert.ok(attemptCookie);
      cookie = attemptCookie.split(';')[0]!;
      assert.match(attemptCookie, /HttpOnly/);
      assert.match(attemptCookie, /Secure/);
    } else {
      assert.equal(attemptCookie, undefined);
    }
    attemptId = data.attemptId;
    return data;
  };
  const assertSession = async (response: Response) => {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { authenticated: true });
    const token = response.headers.getSetCookie().find(value => value.startsWith('om_session='))?.split(';')[0]?.slice('om_session='.length);
    assert.ok(token);
    const session = await resolveBrowserSession(store, token, { authMode: 'oidc', cache });
    assert.equal(session?.auth.appUserId, identity.appUserId);
    assert.deepEqual(JSON.parse((await cache.get(amrPilotSessionCacheKey(sha256Hex(token))))!), { actor: 'actor-fixture', workspace: 'workspace-fixture' });
    return token;
  };
  return { begin, post, requests, store, cache, assertSession };
}

describe('First-party embedded authentication BFF', () => {
  it('is disabled by default and refuses enrollment without enforceable isolation', () => {
    assert.equal(embeddedAuthConfigured(config()), true);
    assert.equal(embeddedAuthConfigured(config({ AMR_EMBEDDED_AUTH_ENABLED: 'false' })), false);
    assert.throws(() => config({ STUDIO_CSP_ENFORCE: 'false' }), /AMR_EMBEDDED_AUTH_ENABLED requires/);
  });

  it('advertises only the configured hosted recovery path before the user enters an email', async () => {
    const f = fixture(() => { throw new Error('No email request expected'); });
    assert.equal((await f.begin()).forgotPasswordUrl, 'https://accounts.example.test/cloud/forgot-password');
    assert.deepEqual(f.requests.map(request => request.action), ['providers']);
  });

  it('enables native email with a required site key and forwards fresh challenge tokens only to AMR', async () => {
    const f = fixture((action, body) => {
      if (action === 'start') {
        if (!body.turnstileToken) return Response.json({ code: 'TURNSTILE_REQUIRED' }, { status: 400 });
        assert.equal(body.turnstileToken, 'fixture-start');
        return Response.json({ kind: 'password' });
      }
      if (body.turnstileToken === 'fixture-rejected') return Response.json({ code: 'TURNSTILE_FAILED' }, { status: 403 });
      assert.equal(body.turnstileToken, 'fixture-password-check');
      return Response.json(result);
    }, { enabled: true, siteKey: 'fixture-site' });
    assert.deepEqual((await f.begin()).turnstile, { enabled: true, siteKey: 'fixture-site' });
    const missing = await f.post('start', { email });
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).code, 'TURNSTILE_REQUIRED');
    const overlong = await f.post('start', { email, turnstileToken: 'x'.repeat(2049) });
    assert.equal(overlong.status, 400);
    assert.deepEqual(await (await f.post('start', { email, turnstileToken: 'fixture-start' })).json(), { kind: 'password' });
    const rejected = await f.post('password', { password: 'fixture-password', turnstileToken: 'fixture-rejected' });
    assert.equal(rejected.status, 403);
    assert.equal((await rejected.json()).code, 'TURNSTILE_FAILED');
    assert.equal(f.store.sessions.size, 0);
    await f.assertSession(await f.post('password', { password: 'fixture-password', turnstileToken: 'fixture-password-check' }));
  });

  it('forwards a new resend token with only server-owned flow and email state', async () => {
    const f = fixture((action, body) => {
      assert.equal(action, 'start');
      assert.equal(body.email, email);
      if (body.flowId) {
        assert.equal(body.flowId, 'internal-flow');
        assert.equal(body.turnstileToken, 'fixture-resend');
        return Response.json({ code: 'TURNSTILE_UNAVAILABLE' }, { status: 503 });
      }
      assert.equal(body.turnstileToken, 'fixture-start');
      return Response.json({ kind: 'register', stage: 'verify', email, needsName: true, flowId: 'internal-flow' });
    }, { enabled: true, siteKey: 'fixture-site' });
    await f.begin();
    assert.equal((await f.post('start', { email, turnstileToken: 'fixture-start' })).status, 200);
    const error = await f.post('resend', { turnstileToken: 'fixture-resend' });
    assert.equal(error.status, 503);
    assert.equal((await error.json()).code, 'TURNSTILE_UNAVAILABLE');
    assert.equal(f.store.sessions.size, 0);
    assert.equal((await f.post('resend', { turnstileToken: 'fixture-next' })).status, 409);
  });

  it('retains hosted recovery without issuing an attempt when a required site key is missing', async () => {
    for (const siteKey of [undefined, '', '   ']) {
      const f = fixture(() => { throw new Error('No native request expected'); }, { enabled: true, siteKey });
      assert.equal((await f.begin()).embeddedEmailEnabled, false);
      assert.equal((await f.post('start', { email })).status, 409);
    }
  });

  it('logs in a password account, retains rate-limit UX, rejects browser-supplied AMR state and never returns upstream credentials', async () => {
    let attempts = 0;
    const f = fixture((action) => {
      if (action === 'start') return Response.json({ kind: 'password' });
      if (++attempts === 1) return Response.json({ code: 'INVALID_EMAIL_OR_PASSWORD' }, { status: 401 });
      if (attempts === 2) return Response.json({ code: 'RATE_LIMITED', retryAfterSeconds: 10 }, { status: 429 });
      return Response.json({ ...result, unexpectedPrivateField: 'fixture-secret' });
    });
    await f.begin();
    assert.equal((await f.post('start', { email }, { origin: 'https://other.example.test' })).status, 403);
    assert.equal((await f.post('start', { email, flowId: 'caller-input' })).status, 400);
    assert.equal((await f.post('start', { email }, { attemptId: 'different-attempt' })).status, 409);
    assert.deepEqual(await (await f.post('start', { email })).json(), { kind: 'password' });
    assert.equal((await f.post('password', { password: 'fixture-password' })).status, 401);
    const limited = await f.post('password', { password: 'fixture-password' });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '10');
    await f.assertSession(await f.post('password', { password: 'fixture-password' }));
    assert.equal((await f.post('password', { password: 'fixture-password' })).status, 409);
  });

  it('requests explicit hosted reauthentication for billing after a v1 embedded email sign-in', async () => {
    const f = fixture(action => action === 'start' ? Response.json({ kind: 'password' }) : Response.json(result));
    await f.begin();
    await f.post('start', { email });
    const token = await f.assertSession(await f.post('password', { password: 'fixture-password' }));
    assert.equal(await f.cache.get(oneTapSessionProofCacheKey(sha256Hex(token))), null);

    let ticketRequests = 0;
    const amrIdentity = {
      isOneTapConfigured: () => true,
      verifyAndEnrichAuthContext: async (_store: unknown, auth: object) => ({ ...auth, authUserId: identity.authUserId, appUserId: identity.appUserId }),
      createOneTapHandoffTicket: async () => { ticketRequests += 1; throw new Error('Unexpected billing ticket request'); },
    } as unknown as AmrIdentityClient;
    const app = createAuthRoutes({
      config: config(), store: f.store, cache: f.cache, amrIdentity,
      oidc: {} as OidcService,
    });
    const url = `${origin}/auth/upgrade-handoff?targetPath=%2Fpricing&requireAuth=1`;
    const headers = { cookie: `om_session=${token}` };
    const api = await app.request(url, { headers });
    assert.equal(api.status, 401);
    const body = await api.json();
    assert.equal(body.code, 'REAUTH_REQUIRED');
    assert.match(body.error, /fresh sign-in before opening billing/);
    assert.match(body.loginUrl, /^\/auth\/login\?prompt=login&returnTo=/);

    const browser = await app.request(url, { headers: { ...headers, accept: 'text/html' } });
    assert.equal(browser.status, 302);
    const login = new URL(browser.headers.get('location')!, origin);
    assert.equal(login.pathname, '/auth/login');
    assert.equal(login.searchParams.get('prompt'), 'login');
    const returnTo = new URL(login.searchParams.get('returnTo')!, origin);
    assert.equal(returnTo.pathname, '/auth/upgrade-handoff');
    assert.equal(returnTo.searchParams.get('targetPath'), '/pricing');
    assert.equal(returnTo.searchParams.get('reauth'), '1');
    const notice = await app.request(returnTo, { headers: { ...headers, accept: 'text/html' } });
    assert.equal(notice.status, 401);
    assert.match(await notice.text(), /fresh sign-in before opening billing/);
    assert.equal(ticketRequests, 0);
  });

  it('holds the registration flow identifier server-side through verification and completion', async () => {
    const f = fixture(action => {
      if (action === 'start') return Response.json({ kind: 'register', stage: 'verify', email, needsName: true, flowId: 'internal-flow' });
      if (action === 'verify') return Response.json({ kind: 'register', stage: 'profile', email, needsName: true });
      return Response.json(result);
    });
    await f.begin();
    assert.deepEqual(await (await f.post('start', { email })).json(), { kind: 'register', stage: 'verify', email, needsName: true });
    assert.equal((await f.post('complete', { name: 'Fixture', password: 'fixture-password' })).status, 409);
    // Start again after invalid action consumed the attempt.
    await f.begin();
    await f.post('start', { email });
    const verified = await f.post('verify', { otp: '123456' });
    assert.equal(verified.status, 200);
    assert.equal(f.store.sessions.size, 0);
    await f.assertSession(await f.post('complete', { name: 'Fixture', password: 'fixture-password' }));
    assert.equal(f.requests.find(request => request.action === 'verify')?.flowId, 'internal-flow');
    assert.equal(f.requests.find(request => request.action === 'complete')?.flowId, 'internal-flow');
  });

  it('cancels a pending login before a delayed authoritative success can establish a session', async () => {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const f = fixture(async action => {
      if (action === 'start') return Response.json({ kind: 'password' });
      entered();
      await pending;
      return Response.json(result);
    });
    await f.begin();
    await f.post('start', { email });
    const login = f.post('password', { password: 'fixture-password' });
    await started;
    assert.equal((await f.post('cancel')).status, 204);
    release();
    assert.equal((await login).status, 409);
    assert.equal(f.store.sessions.size, 0);
  });

  it('revokes a session if the modal is canceled after the credential response but before confirmation', async () => {
    const f = fixture(action => action === 'start' ? Response.json({ kind: 'password' }) : Response.json(result));
    await f.begin();
    await f.post('start', { email });
    const response = await f.post('password', { password: 'fixture-password' });
    const token = await f.assertSession(response);
    assert.equal((await f.post('cancel')).status, 204);
    assert.equal(await resolveBrowserSession(f.store, token, { authMode: 'oidc', cache: f.cache }), null);
  });

});

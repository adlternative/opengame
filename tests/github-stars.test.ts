import assert from 'node:assert/strict';
import test from 'node:test';
import { createGithubStarsRelay, failureCooldown } from '../gateway/github-stars.ts';

test('relay reads GitHub once per refresh window for every caller', async () => {
  let now = 1_000_000;
  const calls: Array<{ url: string; auth?: string }> = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
    return Response.json({ stargazers_count: 111646 + calls.length });
  }) as typeof fetch;
  const read = createGithubStarsRelay({ fetcher, now: () => now, token: 'tkn' });
  const [a, b] = await Promise.all([read(), read()]);
  assert.equal(a?.stars, 111647);
  assert.equal(b?.stars, 111647);
  assert.equal(a?.repository, 'nexu-io/open-design');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/nexu-io/open-design');
  assert.equal(calls[0].auth, 'Bearer tkn');
  now += 4 * 60_000;
  assert.equal((await read())?.stars, 111647);
  now += 61_000;
  assert.equal((await read())?.stars, 111648);
  assert.equal(calls.length, 2);
});

test('relay reads GITHUB_TOKEN at request time, not at import', async () => {
  const previous = process.env.GITHUB_TOKEN;
  let auth: string | undefined;
  const fetcher = (async (_url: string, init?: RequestInit) => {
    auth = (init?.headers as Record<string, string>)?.Authorization;
    return Response.json({ stargazers_count: 1 });
  }) as typeof fetch;
  const read = createGithubStarsRelay({ fetcher });
  process.env.GITHUB_TOKEN = 'late-token';
  try {
    await read();
    assert.equal(auth, 'Bearer late-token');
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = previous;
  }
});

test('relay keeps the last count when GitHub fails and is empty before the first success', async () => {
  let now = 1_000_000;
  let status = 500;
  const fetcher = (async () => (status === 200 ? Response.json({ stargazers_count: 5 }) : new Response('', { status }))) as typeof fetch;
  const read = createGithubStarsRelay({ fetcher, now: () => now, token: '' });
  assert.equal(await read(), null);
  status = 200;
  now += 4 * 60_000;
  assert.equal(await read(), null, 'waits out the five-minute failure cooldown');
  now += 61_000;
  assert.equal((await read())?.stars, 5);
  status = 500;
  now += 6 * 60_000;
  assert.equal((await read())?.stars, 5);
});

test('rate limits back off until GitHub says the window resets', () => {
  const now = 1_000_000_000;
  const reset = new Response('', { status: 403, headers: { 'x-ratelimit-reset': String(now / 1000 + 40 * 60) } });
  assert.equal(failureCooldown(reset, now), 40 * 60_000);
  const retryAfter = new Response('', { status: 429, headers: { 'retry-after': '900' } });
  assert.equal(failureCooldown(retryAfter, now), 900_000);
  const soon = new Response('', { status: 403, headers: { 'retry-after': '10' } });
  assert.equal(failureCooldown(soon, now), 5 * 60_000, 'never retries sooner than the default cooldown');
  const far = new Response('', { status: 403, headers: { 'retry-after': '86400' } });
  assert.equal(failureCooldown(far, now), 60 * 60_000, 'caps the wait at one hour');
  assert.equal(failureCooldown(undefined, now), 5 * 60_000);
});

test('relay rejects invalid counts', async () => {
  const fetcher = (async () => Response.json({ stargazers_count: '12' })) as typeof fetch;
  assert.equal(await createGithubStarsRelay({ fetcher, token: '' })(), null);
});

test('relay clears pending and retries after a synchronous fetcher throw', async () => {
  let now = 1_000_000;
  let calls = 0;
  const fetcher = ((() => {
    calls += 1;
    if (calls === 1) throw new TypeError('fetch unavailable');
    return Promise.resolve(Response.json({ stargazers_count: 112000 }));
  }) as unknown) as typeof fetch;
  const read = createGithubStarsRelay({ fetcher, now: () => now, token: '' });
  assert.equal(await read(), null);
  now += 6 * 60_000;
  assert.equal((await read())?.stars, 112000);
  assert.equal(calls, 2);
});

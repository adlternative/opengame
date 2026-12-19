/**
 * Server-side relay for the OpenDesign repository star count shown in the studio header.
 *
 * Browsers calling api.github.com anonymously share 60 requests per hour per IP, so visitors behind an office
 * or carrier NAT get 403 and fall back to a stale snapshot. The server reads GitHub at most once per
 * refresh window for every visitor, so the header stays live. GITHUB_TOKEN, when set, raises the server's own limit.
 */
export const OPENDESIGN_STARS_REPOSITORY = 'nexu-io/open-design';
const STARS_API = `https://api.github.com/repos/${OPENDESIGN_STARS_REPOSITORY}`;
const REFRESH_MS = 5 * 60 * 1000;
/** Default cooldown after a failure; rate limits extend it to GitHub's own reset time. */
const FAILURE_RETRY_MS = 5 * 60 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000;

export type GithubStars = { repository: string; stars: number; fetchedAt: string };

type Fetcher = typeof fetch;

/** How long to wait before asking GitHub again, honouring Retry-After and X-RateLimit-Reset on 403/429. */
export function failureCooldown(response: Response | undefined, now: number): number {
  if (response && (response.status === 403 || response.status === 429)) {
    const retryAfter = Number(response.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(MAX_RETRY_MS, Math.max(FAILURE_RETRY_MS, retryAfter * 1000));
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    if (Number.isFinite(reset) && reset > 0) return Math.min(MAX_RETRY_MS, Math.max(FAILURE_RETRY_MS, reset * 1000 - now));
  }
  return FAILURE_RETRY_MS;
}

export function createGithubStarsRelay(options: { fetcher?: Fetcher; now?: () => number; token?: string } = {}) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  let cached: { stars: number; at: number } | undefined;
  let retryAt = 0;
  let pending: Promise<GithubStars | null> | undefined;

  const snapshot = (): GithubStars | null => cached
    ? { repository: OPENDESIGN_STARS_REPOSITORY, stars: cached.stars, fetchedAt: new Date(cached.at).toISOString() }
    : null;

  /** Latest known count; null only when GitHub has never answered since the server started. */
  return function read(): Promise<GithubStars | null> {
    if (cached && now() - cached.at < REFRESH_MS) return Promise.resolve(snapshot());
    if (now() < retryAt) return Promise.resolve(snapshot());
    if (pending) return pending;
    const task = (async () => {
      let response: Response | undefined;
      try {
        // Read the token per request so a value configured after startup still applies.
        const token = options.token ?? process.env.GITHUB_TOKEN;
        const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'opendesign-studio' };
        if (token) headers.Authorization = `Bearer ${token}`;
        response = await fetcher(STARS_API, { headers, signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`GitHub ${response.status}`);
        const { stargazers_count: stars } = await response.json() as { stargazers_count?: unknown };
        if (typeof stars !== 'number' || !Number.isSafeInteger(stars) || stars < 0) throw new Error('Invalid star count');
        cached = { stars, at: now() };
      } catch {
        retryAt = now() + failureCooldown(response, now());
      }
      return snapshot();
    })();
    pending = task;
    void task.finally(() => {
      if (pending === task) pending = undefined;
    });
    return task;
  };
}

export const readGithubStars = createGithubStarsRelay();

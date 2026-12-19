import { gameShelf } from '../../gateway/cloud/shelf/client.ts';
import type { AppConfig } from '../infra/config.ts';
import { resolveCorsAllowedOrigins } from '../infra/storage.ts';

export function resolveApiCorsAllowedOrigins(
  config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'>,
): string[] {
  return resolveCorsAllowedOrigins(
    config.APP_PUBLIC_ORIGIN,
    config.PREVIEW_PUBLIC_ORIGIN ? [config.PREVIEW_PUBLIC_ORIGIN] : [],
  );
}

export function resolveIncomingRequestHost(request: Request, trustProxyHops: number): string {
  if (trustProxyHops > 0) {
    const forwardedHost = request.headers.get('x-forwarded-host');
    if (forwardedHost) {
      const first = forwardedHost.split(',')[0]?.trim().toLowerCase();
      if (first) return first;
    }
  }
  const hostHeader = request.headers.get('host')?.trim().toLowerCase();
  if (hostHeader) return hostHeader;
  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    // fail-open: A malformed URL cannot match either isolated host.
    return '';
  }
}

export function normalizeHostForOrigin(rawHost: string, expectedOrigin: URL): string {
  const lower = rawHost.trim().toLowerCase();
  if (expectedOrigin.protocol === 'https:' && lower.endsWith(':443')) {
    return lower.slice(0, -4);
  }
  if (expectedOrigin.protocol === 'http:' && lower.endsWith(':80')) {
    return lower.slice(0, -3);
  }
  return lower;
}

/**
 * The isolated preview origin, when it is a host of its own: project previews, game play and cloud Design Studio files
 * are served there, away from the session cookie. Null when it is unset or the app's own host.
 */
export function isolatedPreviewOrigin(config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'>): URL | null {
  const preview = config.PREVIEW_PUBLIC_ORIGIN ? new URL(config.PREVIEW_PUBLIC_ORIGIN) : null;
  return preview && preview.origin !== new URL(config.APP_PUBLIC_ORIGIN).origin ? preview : null;
}

/**
 * Whether the cloud serves Design Studio (OPEND-6489): it needs Shelf for the files, PostgreSQL for the records and
 * the isolated preview origin for the pages, which run the projects' own scripts. Without any of them it stays off.
 */
export function cloudDesignStudioEnabled(config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'>, hasDb: boolean): boolean {
  return hasDb && Boolean(gameShelf()) && Boolean(isolatedPreviewOrigin(config));
}

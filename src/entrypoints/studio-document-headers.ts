import { prismGuideFiles } from '../../shared/template-motion-guide-document.ts';
import { STUDIO_CSP_REPORT_PATH } from '../routes/csp-report.ts';
import { DEFAULT_EMBEDDABLE_GAME_FRAME_ORIGINS, parseStudioCspExtraFrameOrigins } from '../infra/studio-csp.ts';

export function normalizeCspOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || /[\s;,"'\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    // fail-open: Invalid optional origins are omitted from the source list.
    return null;
  }
}

/**
 * Main-document security headers required by Google Identity Services (GIS) One Tap + FedCM
 * and Studio's embedded game/preview frames. Enforces the `identity-credentials-get`
 * Permissions-Policy and `Cross-Origin-Opener-Policy: same-origin-allow-popups` (never
 * `same-origin`). The document CSP `frame-src` allowlist merges `'self'`, `blob:`, GIS,
 * `previewOrigin`, server-derived embeddable game origins (embeddable community games plus
 * approved external playable H5 embed hosts), and validated HTTPS origins from
 * `STUDIO_CSP_EXTRA_FRAME_ORIGINS` so new embeddable partners can be onboarded via server
 * config without a frontend or desktop release. Framing is denied by default (`'none'` /
 * `DENY`) and relaxed to same-origin (`'self'` / `SAMEORIGIN`) only when
 * `allowSameOriginEmbed` is explicitly enabled for Studio's own `?embed=1` frames; the full
 * policy is enforced in test deployments and after production evidence and approval.
 */
export function buildStudioDocumentSecurityHeaders(
  options: {
    appOrigin?: string | null;
    previewOrigin?: string | null;
    storagePublicOrigin?: string | null;
    extraFrameOrigins?: string | readonly string[] | null;
    enforce?: boolean;
    embeddedAuth?: boolean;
    allowSameOriginEmbed?: boolean;
    clarityEnabled?: boolean;
  } = {},
): Record<string, string> {
  const preview = normalizeCspOrigin(options.previewOrigin) ?? '';
  const storageOrigin = normalizeCspOrigin(options.storagePublicOrigin) ?? '';
  const extraFrames = parseStudioCspExtraFrameOrigins(options.extraFrameOrigins).origins;
  const challengeOrigin = options.embeddedAuth && options.enforce ? 'https://challenges.cloudflare.com' : '';
  const uniqueSources = (sources: string[]) => [...new Set(sources.filter(Boolean))].join(' ');
  const scriptSrc = uniqueSources([
    "'self'",
    "'unsafe-inline'",
    "'wasm-unsafe-eval'",
    'https://accounts.google.com/gsi/client',
    'https://static.cloudflareinsights.com/beacon.min.js',
    'https://static.cloudflareinsights.com/beacon.min.js/',
    challengeOrigin,
    ...(options.clarityEnabled ? ['https://www.clarity.ms', 'https://scripts.clarity.ms'] : []),
  ]);
  const frameSrc = uniqueSources([
    "'self'",
    'blob:',
    'https://accounts.google.com/gsi/',
    challengeOrigin,
    preview,
    // A published guide can fall back to sandboxed navigation when CORS blocks reads.
    prismGuideFiles,
    ...DEFAULT_EMBEDDABLE_GAME_FRAME_ORIGINS,
    ...extraFrames,
  ]);
  const connectSrc = uniqueSources([
    "'self'",
    // Model previews fetch locally created, same-origin blob URLs for validated GLB assets.
    'blob:',
    'https://accounts.google.com/gsi/',
    challengeOrigin,
    'http://127.0.0.1:*',
    'http://localhost:*',
    'https:',
    'wss:',
    preview,
    storageOrigin,
  ]);
  const imgSrc = uniqueSources(["'self'", 'data:', 'blob:', 'https:', storageOrigin]);
  const mediaSrc = uniqueSources(["'self'", 'data:', 'blob:', 'https:', storageOrigin]);
  const fontSrc = uniqueSources(["'self'", 'data:', 'https:', storageOrigin]);
  const frameAncestors = options.allowSameOriginEmbed ? "frame-ancestors 'self'" : "frame-ancestors 'none'";
  const xFrameOptions = options.allowSameOriginEmbed ? 'SAMEORIGIN' : 'DENY';
  return {
    ...(!options.enforce ? { 'Content-Security-Policy': frameAncestors } : {}),
    [options.enforce ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only']: [
      "default-src 'self'",
      // Cloudflare injects this existing Web Analytics beacon at the edge. It posts
      // to the same-origin /cdn-cgi/rum endpoint; remove the source if injection is disabled.
      // Local model-viewer Draco/Basis decoders require Wasm compilation, not JavaScript eval.
      `script-src ${scriptSrc}`,
      "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
      `frame-src ${frameSrc}`,
      `connect-src ${connectSrc}`,
      `img-src ${imgSrc}`,
      `media-src ${mediaSrc}`,
      `font-src ${fontSrc}`,
      "worker-src 'self' blob:",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
      frameAncestors,
      `report-uri ${STUDIO_CSP_REPORT_PATH}`,
      "report-to studio-csp",
    ].join('; '),
    'Reporting-Endpoints': `studio-csp="${normalizeCspOrigin(options.appOrigin) ?? ''}${STUDIO_CSP_REPORT_PATH}"`,
    'X-Frame-Options': xFrameOptions,
    'Permissions-Policy': 'identity-credentials-get=(self "https://accounts.google.com")',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
  };
}

export function applyIsolatedPreviewHeaders(
  response: Response,
  appOrigin: string,
  allowedCorsOrigins: ReadonlySet<string>,
  requestOrigin: string | null,
): Response {
  const apply = (headers: Headers): void => {
    const existingCsp = headers.get('Content-Security-Policy');
    if (existingCsp && existingCsp.trim()) {
      if (!/\bframe-ancestors\b/i.test(existingCsp)) {
        headers.set(
          'Content-Security-Policy',
          `${existingCsp.replace(/;\s*$/, '')}; frame-ancestors ${appOrigin}`,
        );
      }
    } else {
      headers.set('Content-Security-Policy', `frame-ancestors ${appOrigin};`);
    }
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Origin-Agent-Cluster', '?1');
    headers.delete('Set-Cookie');
    if (requestOrigin && allowedCorsOrigins.has(requestOrigin)) {
      headers.set('Access-Control-Allow-Origin', requestOrigin);
      const existingVary = headers.get('Vary');
      if (!existingVary) {
        headers.set('Vary', 'Origin');
      } else if (!existingVary.toLowerCase().includes('origin')) {
        headers.set('Vary', `${existingVary}, Origin`);
      }
    }
  };

  try {
    apply(response.headers);
    return response;
  } catch {
    const clonedHeaders = new Headers(response.headers);
    apply(clonedHeaders);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: clonedHeaders,
    });
  }
}

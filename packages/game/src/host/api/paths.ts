import type { Service } from '../types.ts';
import { productApiPrefix } from '@opendesignai/contracts';
import manifest from '../../../open-design.json' with { type: 'json' };

export const CLOUD_API_PREFIX = productApiPrefix(manifest.name);
export const LEGACY_API_PREFIX = CLOUD_API_PREFIX;
export const CLOUD_API_GROUPS = ['agent-runtimes', 'settings/agents', 'super-agent', 'games'] as const;

export function apiRelativePath(path: string): string | null {
  // Legacy card readers may already have converted /api/ to /motion-api/.
  if (path.startsWith(CLOUD_API_PREFIX + '/')) return path.slice(CLOUD_API_PREFIX.length);
  return /^\/(?:motion-api(?:\/game)?|cloud-api|api)(\/.*)$/s.exec(path)?.[1] ?? null;
}

// The gateway owns a single product prefix. Only registered groups can be forwarded.
export function mappedService(path: string): Service | undefined {
  const [, group, child] = path.split(/[?#]/, 1)[0].split('/');
  switch (group) {
    case 'games': return 'game';
    case 'agent-runtimes':
    case 'super-agent':
    case 'launch-host': return 'agent';
    case 'settings': if (child === 'agents') return 'agent'; break;
    case 'brand-kits':
    case 'assets':
    case 'exports':
    case 'phase1': return 'media';
    case 'models':
    case 'model-catalog':
    case 'template-catalog': return 'catalog';
    case 'web-publish':
    case 'publish': return 'publish';
  }
}

export function serviceFor(path: string): Service {
  const service = mappedService(path);
  if (!service) throw new Error('No Game gateway mapping for this request');
  return service;
}

export function validGatewayPath(relative: string): boolean {
  const pathname = relative.split(/[?#]/, 1)[0];
  return !pathname.includes('\\') && !/[\u0000-\u0020]|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(pathname);
}

export function apiUrl(path: string): string {
  const relative = apiRelativePath(path) ?? (path.startsWith('/') ? path : '/' + path);
  if (!validGatewayPath(relative)) throw new Error('Invalid Game gateway path');
  serviceFor(relative);
  return CLOUD_API_PREFIX + relative;
}

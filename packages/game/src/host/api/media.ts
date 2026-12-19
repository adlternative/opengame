import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getGameHost } from '../binding.ts';
import { gatewayRequest, loadGateway } from './client.ts';

type Catalog = Awaited<ReturnType<typeof loadGateway>>;

export function useMediaCatalog(active: boolean, resolveAccountPlan = false) {
  const { account, root, models } = getGameHost();
  const owner = useSyncExternalStore(account.subscribe, account.owner);
  const previous = useRef(owner);
  const [state, setState] = useState<{ owner: string | null; catalog?: Catalog; failed: boolean }>({ owner, failed: false });
  const [attempt, bump] = useState(0);
  const retry = useCallback(() => bump(value => value + 1), []);
  useEffect(() => {
    setState({ owner, failed: false });
    if (!active) return;
    const changed = previous.current !== owner;
    previous.current = owner;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && account.owner() === owner;
    const read = async (refresh: boolean) => {
      try {
        let catalog = await loadGateway({ refresh });
        if (!current()) return;
        const needsPlan = (resolveAccountPlan || changed) && catalog.status.providers.some(provider =>
          provider.id === 'account' && provider.available &&
          provider.mediaEntitlement !== 'included' && provider.mediaEntitlement !== 'not-included');
        if (needsPlan) {
          try {
            await gatewayRequest('settings/account?refresh=true', 'GET', undefined, { signal, timeoutMs: 8000 });
            if (current()) catalog = await loadGateway({ refresh: true });
          } catch {
            // Plan discovery is optional. The original providers remain usable.
            if (current()) setState({ owner, catalog, failed: false });
            return;
          }
        }
        if (current()) setState({ owner, catalog, failed: false });
      } catch {
        if (current()) setState({ owner, failed: true });
      }
    };
    void read(changed || attempt > 0);
    const doc = root.ownerDocument;
    const off = models?.on('catalogChanged', retry);
    const resume = () => { if (!doc.hidden && current()) void read(false); };
    doc.defaultView?.addEventListener('focus', resume);
    doc.addEventListener('visibilitychange', resume);
    return () => {
      controller.abort();
      off?.();
      doc.defaultView?.removeEventListener('focus', resume);
      doc.removeEventListener('visibilitychange', resume);
    };
  }, [active, owner, account, attempt, resolveAccountPlan, root, models, retry]);
  return { catalog: active && state.owner === owner ? state.catalog : undefined, failed: state.failed, retry };
}

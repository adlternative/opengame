import type { SuperAgentHandoffPayload } from "../../../../../shared/capability-hub";
import { getGameHost } from "../binding.ts";
import type { BoundGameHost } from "../types.ts";

type Slot = { pending: SuperAgentHandoffPayload | null; listeners: Set<() => void> };
const slots = new WeakMap<BoundGameHost, Slot>();

function slot() {
  const host = getGameHost();
  const existing = slots.get(host);
  if (existing) return existing;
  const state: Slot = { pending: null, listeners: new Set() };
  const unsubscribe = host.account.subscribe(() => { state.pending = null; });
  host.signal.addEventListener("abort", () => {
    unsubscribe();
    state.listeners.clear();
    state.pending = null;
    slots.delete(host);
  }, { once: true });
  slots.set(host, state);
  return state;
}

export function queueSuperAgentHandoff(payload: SuperAgentHandoffPayload) {
  const state = slot();
  state.pending = payload;
  const listeners = [...state.listeners];
  for (const listener of listeners) listener();
}

export function holdSuperAgentHandoff(payload: SuperAgentHandoffPayload) {
  slot().pending ??= payload;
}

export function consumeSuperAgentHandoff() {
  const state = slot();
  const payload = state.pending;
  state.pending = null;
  return payload;
}

export function subscribeSuperAgentHandoff(listener: () => void) {
  const { listeners } = slot();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

import type { UpgradeAttribution } from '@opendesignai/contracts';
import { classifyMonetizationGateError } from '../../../../../shared/monetization-gate.ts';
import type { MonetizationGateContext, MonetizationGateRequest } from '../../../../../studio/src/motion/monetization/monetizationGateBus.ts';
import { currentReturnToPath, gameAccount } from '../account/index.ts';

const hooks = {
  plan: 'studio_free_gate', balance: 'balance_gate_topup',
  resolution: 'studio_res_gate', concurrency: 'concurrency_gate_upgrade',
} as const;

function reasonFor(gate: MonetizationGateRequest): UpgradeAttribution['gateReason'] {
  if (gate.reason === 'plan_not_included' || gate.kind === 'plan') return 'plan_locked';
  if (gate.reason === 'quota_exceeded') return 'quota_exhausted';
  if (gate.kind === 'resolution') return 'resolution_locked';
  if (gate.reason === 'insufficient_balance') return 'insufficient_credits';
  return 'other';
}

export function detectMonetizationGateFromError(error: unknown, context: MonetizationGateContext = {}): MonetizationGateRequest | null {
  const { provider, ...fields } = context;
  const gate = classifyMonetizationGateError(error, { provider });
  if (!gate) return null;
  return { pageName: 'creative_studio', ...gate, ...fields, hookId: context.hookId ?? hooks[gate.kind] };
}

function openGate(gate: MonetizationGateRequest) {
  const account = gameAccount();
  const { studioId = 'game', modality, hookId = hooks[gate.kind], entryId = crypto.randomUUID() } = gate;
  const gateReason = reasonFor(gate);
  const attribution = { studioId, gateReason, modality: modality === 'all' ? undefined : modality };
  const request = { hookId, entryId, attribution };
  const checkout = gateReason === 'insufficient_credits' || gate.reason === 'billing_past_due';
  const failed = account.failureHandler('billing');
  const returnTo = currentReturnToPath();
  const resume = gate.onRecovered && (() => {
    if (currentReturnToPath() === returnTo) return gate.onRecovered?.();
  });
  void account.billing.open(checkout ? request : { ...request, mode: 'upgrade', returnTo }, resume).catch(failed);
}

export function handleMonetizationGateError(error: unknown, context?: MonetizationGateContext, options?: { openModal?: boolean }) {
  const gate = detectMonetizationGateFromError(error, context);
  if (gate && (gate.kind === 'plan' || gate.kind === 'balance')) {
    const account = gameAccount();
    if (account.owner()) {
      void account.billing.refresh();
      account.notify();
    }
  }
  if (gate && options?.openModal !== false) openGate(gate);
  return gate;
}

type GateOptions = Omit<MonetizationGateRequest, 'kind'>;
export const openBalanceGate = (options: GateOptions = {}) => openGate({ kind: 'balance', ...options });
export const openConcurrencyGate = (options: GateOptions = {}) => openGate({ kind: 'concurrency', ...options });

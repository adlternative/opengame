/**
 * OPEND-6604 / OPEND-6792 v1.2: paid media approval reconciliation loop over Pilot SDK 0.8.0.
 *
 * Bridges Pilot's durable `pilot_media_approvals` state machine (`getTurnApprovals`, `decideApproval`)
 * to OpenGame's `SuperAgentApproval` cards and persistent `paid_media_approval` tool receipts.
 */
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ApprovalDecisionInput,
  ApprovalDecisionReceipt,
  MediaApprovalRecord,
  MediaApprovalStatus,
  TurnApprovalsSnapshot,
  WatchApprovalsEvent,
} from '@powerformer-internal/pilot-sdk';
import {
  APPROVAL_CONNECTION_MESSAGE,
  type SuperAgentApproval,
  type SuperAgentMessage,
  type SuperAgentPilotInput,
} from '../../../shared/super-agent.ts';
import { CloudTurnError } from './models.ts';
import type { PilotInputClient } from './run.ts';

type Scope = Pick<SuperAgentPilotInput, 'sessionId' | 'requestId'>;

export interface PilotApprovalSdk {
  getTurnApprovals(
    scope: Scope,
    options: { sinceRevision?: number; signal: AbortSignal },
  ): Promise<WatchApprovalsEvent>;
  decideApproval(
    scope: Scope,
    approvalId: string,
    decision: ApprovalDecisionInput,
    signal: AbortSignal,
  ): Promise<ApprovalDecisionReceipt>;
}

const VALID_STATUSES = new Set<MediaApprovalStatus>([
  'pending',
  'approved',
  'declined',
  'expired',
  'cancelled',
  'superseded',
  'executing',
  'consumed',
  'failed_before_submit',
]);

const CONFLICT_CODES = new Set([
  'approval_conflict',
  'approval_terminal',
  'approval_revision_conflict',
]);

export function pilotApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OPENGAME_PILOT_MEDIA_APPROVALS?.trim().toLowerCase();
  return raw !== '0' && raw !== 'false';
}

export function createPilotApprovalSdk(client: PilotInputClient): PilotApprovalSdk | undefined {
  if (typeof client.getTurnApprovals !== 'function' || typeof client.decideApproval !== 'function') {
    return undefined;
  }
  const getTurnApprovals = client.getTurnApprovals.bind(client);
  const decideApproval = client.decideApproval.bind(client);
  return {
    getTurnApprovals(scope, options) {
      return getTurnApprovals(scope.sessionId, scope.requestId, options);
    },
    decideApproval(scope, approvalId, decision, signal) {
      return decideApproval(scope.sessionId, approvalId, decision, signal);
    },
  };
}

export { APPROVAL_CONNECTION_MESSAGE };
export const PILOT_APPROVAL_REQUEST_TIMEOUT_MS = 5_000;
const unavailable = () => new CloudTurnError(503, 'PILOT_APPROVAL_UNAVAILABLE', APPROVAL_CONNECTION_MESSAGE);
const noLongerPending = () => new CloudTurnError(409, 'APPROVAL_NOT_PENDING', 'Approval is no longer pending');
const forbidden = () => new CloudTurnError(403, 'APPROVAL_FORBIDDEN', 'Only the turn owner can decide this approval');

const CARD_PREFIX = 'pilot-approval:';
export const isPilotApprovalCardId = (id: unknown): id is string => typeof id === 'string' && id.startsWith(CARD_PREFIX);
const decisionSummary = (accepted: boolean) => (accepted ? 'Paid media approved.' : 'Paid media declined.');

export const hasPilotApprovalReceipt = (messages: SuperAgentMessage[], id: string, accepted: boolean): boolean =>
  messages.some(message => message.id === id && message.toolEvent?.tool === 'paid_media_approval'
    && message.toolEvent.summary === decisionSummary(accepted));

function isApprovedStatus(status: MediaApprovalStatus): boolean {
  return status === 'approved' || status === 'executing' || status === 'consumed';
}

function matchesDecision(status: MediaApprovalStatus, accepted: boolean): boolean {
  return accepted ? isApprovedStatus(status) : status === 'declined';
}

function parseExpiresAtMs(value: string): number {
  if (typeof value !== 'string' || !value) return Number.NaN;
  return Date.parse(value);
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isApprovalConflictError(error: unknown): boolean {
  if (error instanceof CloudTurnError && error.status === 409) return true;
  const code = errorCode(error);
  return code !== undefined && CONFLICT_CODES.has(code);
}

function approvalTitle(mediaKind: unknown): string {
  if (typeof mediaKind !== 'string') return 'Generate media';
  const normalized = mediaKind.trim().toLowerCase();
  if (normalized === 'image') return 'Generate image';
  if (normalized === 'video') return 'Generate video';
  if (normalized === 'audio') return 'Generate audio';
  return 'Generate media';
}

function cardId(scope: Scope, item: MediaApprovalRecord): string {
  // Bind the click to the quote displayed on the card, not merely an operation ID.
  const binding = [scope.sessionId, scope.requestId, item.approvalId, item.model, item.quote.credits, item.expiresAt];
  return CARD_PREFIX + createHash('sha256').update(JSON.stringify(binding)).digest('hex');
}

function toCard(scope: Scope, item: MediaApprovalRecord): SuperAgentApproval {
  return {
    id: cardId(scope, item),
    kind: 'generation',
    title: approvalTitle(item.mediaKind),
    detail: '',
    estimatedCredits: item.quote.credits,
    target: item.model,
    singleUse: true,
  };
}

function validateRecord(item: MediaApprovalRecord): MediaApprovalRecord {
  if (
    !item
    || typeof item.approvalId !== 'string' || !item.approvalId
    || !Number.isSafeInteger(item.revision) || item.revision < 1
    || !VALID_STATUSES.has(item.status)
    || typeof item.model !== 'string' || !item.model || item.model.length > 200
    || !Number.isFinite(item.quote?.credits) || item.quote.credits < 0
    || !Number.isFinite(parseExpiresAtMs(item.expiresAt))
  ) {
    throw unavailable();
  }
  return item;
}

function validateEvent(value: WatchApprovalsEvent): WatchApprovalsEvent {
  if (!value || typeof value !== 'object') throw unavailable();
  if (!Number.isSafeInteger(value.approvalsRevision) || value.approvalsRevision < 0) throw unavailable();
  if ('unchanged' in value && value.unchanged === true) return value;
  const snapshot = value as TurnApprovalsSnapshot;
  if (!Array.isArray(snapshot.approvals)) throw unavailable();
  const ids = new Set<string>();
  for (const item of snapshot.approvals) {
    validateRecord(item);
    if (ids.has(item.approvalId)) throw unavailable();
    ids.add(item.approvalId);
  }
  return snapshot;
}

function validateReceipt(value: ApprovalDecisionReceipt): ApprovalDecisionReceipt {
  if (!value || typeof value !== 'object') throw unavailable();
  if (!Number.isSafeInteger(value.approvalsRevision) || value.approvalsRevision < 0) throw unavailable();
  validateRecord(value.approval);
  return value;
}

/** An abort also bounds SDK calls that fail to observe their signal. */
async function bounded<T>(signal: AbortSignal, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(unavailable());
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([call(signal), cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export type PilotApprovalView = { pending: SuperAgentApproval[]; receipts: SuperAgentMessage[]; unavailable: boolean };

type NormalizedSnapshot = {
  approvalsRevision: number;
  consentRevision: number;
  approvals: MediaApprovalRecord[];
};

/** One input, one independent polling loop; decision and list responses cannot overwrite each other out of order. */
export class PilotApprovalLoop {
  private readonly pollController = new AbortController();
  private readonly pollSignal: AbortSignal;
  private readonly decisionSignal: AbortSignal;
  private closed = false;
  private tail: Promise<unknown> = Promise.resolve();
  private current?: NormalizedSnapshot;
  private readonly polling: Promise<void>;

  private readonly options: {
    sdk: PilotApprovalSdk;
    scope: Scope;
    publish: (view: PilotApprovalView) => Promise<void>;
    mayDecide: (accepted: boolean) => Promise<boolean>;
    parent: AbortSignal;
    intervalMs?: number;
    timeoutMs?: number;
  };

  constructor(options: PilotApprovalLoop['options']) {
    this.options = options;
    this.decisionSignal = options.parent;
    this.pollSignal = AbortSignal.any([options.parent, this.pollController.signal]);
    this.polling = this.watch();
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(run);
    this.tail = pending.catch(() => {});
    return pending;
  }

  private async read(signal: AbortSignal, full = false): Promise<NormalizedSnapshot> {
    const sinceRevision = full ? undefined : this.current?.approvalsRevision;
    const event = validateEvent(await bounded(
      AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs ?? PILOT_APPROVAL_REQUEST_TIMEOUT_MS)]),
      attempt => this.options.sdk.getTurnApprovals(this.options.scope, { sinceRevision, signal: attempt }),
    ));
    if (this.current && event.approvalsRevision < this.current.approvalsRevision) throw unavailable();
    if ('unchanged' in event && event.unchanged === true) {
      if (!this.current) {
        return this.read(signal, true);
      }
      return {
        approvalsRevision: event.approvalsRevision,
        consentRevision: typeof event.consentRevision === 'number' ? event.consentRevision : this.current.consentRevision,
        approvals: this.current.approvals,
      };
    }
    const snapshot = event as TurnApprovalsSnapshot;
    return {
      approvalsRevision: snapshot.approvalsRevision,
      consentRevision: typeof snapshot.consentRevision === 'number' ? snapshot.consentRevision : 0,
      approvals: [...snapshot.approvals],
    };
  }

  private async apply(snapshot: NormalizedSnapshot) {
    this.current = snapshot;
    const now = Date.now();
    await this.options.publish({
      pending: snapshot.approvals
        .filter(item => item.status === 'pending' && parseExpiresAtMs(item.expiresAt) > now)
        .map(item => toCard(this.options.scope, item)),
      receipts: snapshot.approvals.flatMap(item => {
        const approved = isApprovedStatus(item.status);
        const declined = item.status === 'declined';
        if (!approved && !declined) return [];
        const id = cardId(this.options.scope, item);
        const summary = decisionSummary(approved);
        return [{
          id,
          role: 'tool' as const,
          text: summary,
          createdAt: now,
          toolEvent: {
            callId: id,
            tool: 'paid_media_approval',
            label: 'Paid media approval',
            status: 'completed' as const,
            summary,
            startedAt: now,
            finishedAt: now,
          },
        }];
      }),
      unavailable: false,
    });
  }

  private async degraded() {
    await this.options.publish({ pending: [], receipts: [], unavailable: true });
  }

  private async watch() {
    while (!this.pollSignal.aborted) {
      await this.serial(async () => {
        if (this.pollSignal.aborted) return;
        try {
          await this.apply(await this.read(this.pollSignal));
        } catch {
          if (!this.pollSignal.aborted) await this.degraded();
        }
      }).catch(() => {});
      await delay(this.options.intervalMs ?? 1_000, undefined, { signal: this.pollSignal }).catch(() => {});
    }
  }

  private async canDecide(accepted: boolean): Promise<boolean> {
    try {
      return !this.decisionSignal.aborted && await this.options.mayDecide(accepted) && !this.decisionSignal.aborted;
    } catch {
      throw unavailable();
    }
  }

  async answer(id: string, accepted: boolean) {
    if (this.closed) throw noLongerPending();
    return this.serial(async () => {
      if (!await this.canDecide(accepted)) throw noLongerPending();
      try {
        await this.apply(await this.read(this.decisionSignal, true));
      } catch {
        if (!this.decisionSignal.aborted) await this.degraded();
        throw unavailable();
      }
      const snapshot = this.current!;
      const item = snapshot.approvals.find(record => cardId(this.options.scope, record) === id);
      if (item && matchesDecision(item.status, accepted)) return; // Canonical receipt, including retry after lost response.
      if (!item || item.status !== 'pending' || parseExpiresAtMs(item.expiresAt) <= Date.now()) throw noLongerPending();
      if (!await this.canDecide(accepted)) throw noLongerPending();
      try {
        const receipt = validateReceipt(await bounded(
          AbortSignal.any([this.decisionSignal, AbortSignal.timeout(this.options.timeoutMs ?? PILOT_APPROVAL_REQUEST_TIMEOUT_MS)]),
          signal => this.options.sdk.decideApproval(
            this.options.scope,
            item.approvalId,
            { decision: accepted ? 'approve' : 'decline', expectedRevision: item.revision },
            signal,
          ),
        ));
        if (
          receipt.approval.approvalId !== item.approvalId
          || cardId(this.options.scope, receipt.approval) !== id
          || !matchesDecision(receipt.approval.status, accepted)
        ) {
          throw unavailable();
        }
        // Keep the pre-decision approvalsRevision on the locally merged view because the
        // receipt only carries the decided record; concurrent approvals created, expired,
        // or removed between the full read and the decision would otherwise fall behind
        // the incremental poll cursor and be skipped as `unchanged: true`.
        const merged: NormalizedSnapshot = {
          approvalsRevision: snapshot.approvalsRevision,
          consentRevision: typeof receipt.consentRevision === 'number'
            ? Math.max(snapshot.consentRevision, receipt.consentRevision)
            : snapshot.consentRevision,
          approvals: snapshot.approvals.map(record =>
            record.approvalId === receipt.approval.approvalId ? receipt.approval : record),
        };
        await this.apply(merged);
      } catch (error) {
        if (!this.decisionSignal.aborted && errorCode(error) === 'approval_actor_forbidden') {
          throw forbidden();
        }
        if (!this.decisionSignal.aborted && isApprovalConflictError(error)) {
          // An operation may have expired or another decision won. Reconcile the full
          // snapshot; do not remove independent pending cards on a known conflict.
          try {
            await this.apply(await this.read(this.decisionSignal, true));
          } catch {
            if (!this.decisionSignal.aborted) await this.degraded();
            throw unavailable();
          }
          if (this.current?.approvals.some(record => cardId(this.options.scope, record) === id && matchesDecision(record.status, accepted))) {
            return;
          }
          throw noLongerPending();
        }
        // A failed response does not establish a decision. Only re-reading Pilot can establish what happened.
        if (!this.decisionSignal.aborted) await this.degraded();
        throw unavailable();
      }
    });
  }

  async close(terminal = false) {
    this.closed = true;
    this.pollController.abort();
    await this.polling;
    await this.tail;
    if (terminal && !this.decisionSignal.aborted) {
      // The final decision may have been committed just as the turn completed.
      await this.read(this.decisionSignal, true).then(snapshot => this.apply(snapshot)).catch(() => {});
    }
  }
}

export type MockApprovalSeedItem = Partial<Omit<MediaApprovalRecord, 'quote'>> & {
  approvalId: string;
  status: MediaApprovalStatus;
  model: string;
  quote: Partial<MediaApprovalRecord['quote']> & { credits: number };
  expiresAt: string | number;
};

export type MockApprovalSeed = {
  approvalsRevision?: number;
  revision?: number;
  consentRevision?: number;
  inputState?: TurnApprovalsSnapshot['inputState'];
  approvals: MockApprovalSeedItem[];
};

function normalizeMockRecord(item: MockApprovalSeedItem, nowIso: string): MediaApprovalRecord {
  const expiresAt = typeof item.expiresAt === 'number'
    ? new Date(item.expiresAt).toISOString()
    : item.expiresAt;
  return {
    approvalId: item.approvalId,
    operationId: item.operationId ?? `op-${item.approvalId}`,
    toolRequestId: item.toolRequestId ?? `tool-req-${item.approvalId}`,
    toolCallId: item.toolCallId ?? `call-${item.approvalId}`,
    attempt: item.attempt ?? 1,
    revision: item.revision ?? 1,
    status: item.status,
    submitDispatched: item.submitDispatched ?? false,
    allowBatchApprove: item.allowBatchApprove ?? false,
    capabilityId: item.capabilityId ?? 'media.image.generate',
    mediaKind: item.mediaKind ?? 'image',
    model: item.model,
    summary: item.summary ?? {},
    quote: {
      currency: 'credits',
      credits: item.quote.credits,
      minCredits: item.quote.minCredits ?? item.quote.credits,
      maxCredits: item.quote.maxCredits ?? item.quote.credits,
      exact: item.quote.exact ?? true,
      isEstimate: item.quote.isEstimate ?? false,
      range: item.quote.range ?? false,
      waiverApplied: item.quote.waiverApplied ?? false,
      priceVersion: item.quote.priceVersion ?? 'v1',
      quoteExpiresAt: item.quote.quoteExpiresAt ?? expiresAt,
    },
    expiresAt,
    createdAt: item.createdAt ?? nowIso,
    updatedAt: item.updatedAt ?? nowIso,
  };
}

/** In-memory test SDK matching Pilot SDK 0.8.0's v1.2 approval contract. Never wired in production. */
export class MockPilotApprovalSdk implements PilotApprovalSdk {
  readonly inputs = new Map<string, TurnApprovalsSnapshot>();
  readonly decisions: Array<{ scope: Scope; approvalId: string; body: ApprovalDecisionInput }> = [];

  seed(scope: Scope, seed: MockApprovalSeed) {
    const nowIso = new Date().toISOString();
    const approvalsRevision = seed.approvalsRevision ?? seed.revision ?? 0;
    const snapshot: TurnApprovalsSnapshot = {
      sessionId: scope.sessionId,
      requestId: scope.requestId,
      runId: `run-${scope.requestId}`,
      inputState: seed.inputState ?? 'processing',
      effectiveMediaPolicy: {
        version: 1,
        mode: 'ask',
        failFastOnApproval: false,
        approvalTimeoutMs: 300_000,
      },
      scopeRevisions: { workspace: 0, actor: 0, session: 0 },
      approvalsRevision,
      consentRevision: seed.consentRevision ?? 0,
      approvals: seed.approvals.map(item => normalizeMockRecord(item, nowIso)),
    };
    this.inputs.set(JSON.stringify([scope.sessionId, scope.requestId]), structuredClone(snapshot));
  }

  private empty(scope: Scope): TurnApprovalsSnapshot {
    return {
      sessionId: scope.sessionId,
      requestId: scope.requestId,
      runId: `run-${scope.requestId}`,
      inputState: 'processing',
      effectiveMediaPolicy: {
        version: 1,
        mode: 'ask',
        failFastOnApproval: false,
        approvalTimeoutMs: 300_000,
      },
      scopeRevisions: { workspace: 0, actor: 0, session: 0 },
      approvalsRevision: 0,
      consentRevision: 0,
      approvals: [],
    };
  }

  async getTurnApprovals(
    scope: Scope,
    options: { sinceRevision?: number; signal: AbortSignal },
  ): Promise<WatchApprovalsEvent> {
    options.signal.throwIfAborted();
    const snapshot = structuredClone(this.inputs.get(JSON.stringify([scope.sessionId, scope.requestId])) ?? this.empty(scope));
    if (options.sinceRevision !== undefined && options.sinceRevision === snapshot.approvalsRevision) {
      return {
        unchanged: true,
        inputState: snapshot.inputState,
        approvalsRevision: snapshot.approvalsRevision,
        consentRevision: snapshot.consentRevision,
      };
    }
    return snapshot;
  }

  async decideApproval(
    scope: Scope,
    approvalId: string,
    body: ApprovalDecisionInput,
    signal: AbortSignal,
  ): Promise<ApprovalDecisionReceipt> {
    signal.throwIfAborted();
    const key = JSON.stringify([scope.sessionId, scope.requestId]);
    const snapshot = structuredClone(this.inputs.get(key) ?? this.empty(scope));
    const idx = snapshot.approvals.findIndex(item => item.approvalId === approvalId);
    const record = idx >= 0 ? snapshot.approvals[idx] : undefined;
    const accepted = body.decision === 'approve';
    if (record && matchesDecision(record.status, accepted)) {
      return {
        approval: record,
        idempotentReplay: true,
        approvalsRevision: snapshot.approvalsRevision,
        consentRevision: snapshot.consentRevision,
        alwaysAllowGranted: false,
        batchApprovedIds: [],
      };
    }
    if (!record || record.status !== 'pending') {
      throw Object.assign(new Error('approval_terminal'), { code: 'approval_terminal' });
    }
    if (parseExpiresAtMs(record.expiresAt) <= Date.now()) {
      throw Object.assign(new Error('approval_terminal'), { code: 'approval_terminal' });
    }
    if (record.revision !== body.expectedRevision) {
      throw Object.assign(new Error('approval_revision_conflict'), { code: 'approval_revision_conflict' });
    }
    this.decisions.push({ scope, approvalId, body });
    const updated: MediaApprovalRecord = {
      ...record,
      status: accepted ? 'approved' : 'declined',
      revision: record.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    const nextApprovals = [...snapshot.approvals];
    nextApprovals[idx] = updated;
    const nextSnapshot: TurnApprovalsSnapshot = {
      ...snapshot,
      approvalsRevision: snapshot.approvalsRevision + 1,
      approvals: nextApprovals,
    };
    this.inputs.set(key, nextSnapshot);
    return {
      approval: updated,
      idempotentReplay: false,
      approvalsRevision: nextSnapshot.approvalsRevision,
      consentRevision: nextSnapshot.consentRevision,
      alwaysAllowGranted: false,
      batchApprovedIds: [],
    };
  }
}

import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentDynamicToolDef,
  AgentRunDispatch,
  AgentRunEvent,
  AgentServiceProbeResult,
  AgentToolCallRequest,
  AgentToolCallResponse,
} from '../shared/agent-runtimes.ts';
import type { LocalAgent } from '../shared/local-agents.ts';
import { normalizeAgentModels } from './agent-discovery.ts';
import { fetchService } from './agent-service-network.ts';
import { readCappedText } from './network.ts';
import {
  buildServiceHeaders,
  sanitizeServiceError,
  validateServiceEndpoint,
  type RemoteServiceConnectionConfig,
} from './agent-service-adapter.ts';

export const QODER_CLOUD_PROTOCOL = 'qoder-cloud-v1';

const PROBE_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_PROBE_BYTES = 1024 * 1024;
const MAX_RUN_BYTES = 64 * 1024 * 1024;
const MAX_SSE_RESUMES = 15;
const MAX_TOOL_RESULT_POST_ATTEMPTS = 3;
const MAX_SSE_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_MODEL = 'auto';

class FatalRunError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'FatalRunError';
  }
}

function isRetryableStatus(status: unknown): boolean {
  if (typeof status !== 'number') return true;
  return status === 408 || status === 429 || status >= 500;
}

const SYSTEM_PROMPT_PREFIX = [
  'You are Qoder Cloud Agent operating inside OpenGame Studio.',
  'Always use the provided custom tools (such as opendesign_*) to inspect, create, edit, verify, and present projects.',
  'When finishing a game project, call opendesign_project_write(action="set_status", studio="game", status="ready") and opendesign_present so the Studio preview opens automatically.',
].join('\n');

// Per-process cache keyed by `${endpoint}|${authHash}` so repeated turns reuse
// the same QCA agent & environment without redundant list/create calls, and
// track each session's model/tool signature to reconcile mid-chat changes.
const agentCache = new Map<string, string>();
const envCache = new Map<string, string>();
const sessionConfigCache = new Map<string, string>();

const QODER_CLOUD_HOSTS = new Set(['openapi.qoder.sh', 'openapi.qoder.com.cn']);

export function isQoderCloudEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    const path = url.pathname.replace(/\/+$/, '');
    if (path.endsWith('/api/v1/cloud')) return true;
    return QODER_CLOUD_HOSTS.has(url.hostname.toLowerCase()) && path === '';
  } catch {
    return false;
  }
}

export function resolveQoderCloudEndpoint(endpoint: string): string {
  const clean = validateServiceEndpoint(endpoint);
  const url = new URL(clean);
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '' && QODER_CLOUD_HOSTS.has(url.hostname.toLowerCase())) {
    return `${url.origin}/api/v1/cloud`;
  }
  return clean;
}

function cacheScope(endpoint: string, secret?: string): string {
  const authHash = createHash('sha256').update(secret || '').digest('hex').slice(0, 12);
  return `${endpoint}|${authHash}`;
}

function truncateRunes(text: string, maxRunes: number): string {
  const chars = Array.from(text);
  return chars.length <= maxRunes ? text : chars.slice(0, maxRunes).join('');
}

async function qcaJson<T = any>(
  url: string,
  init: { method?: 'POST'; headers: Record<string, string>; body?: unknown; signal?: AbortSignal },
  maxBytes = MAX_RUN_BYTES,
): Promise<T> {
  const response = await fetchService(url, {
    method: init.method ?? 'GET',
    headers: init.headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`Qoder Cloud API HTTP ${response.status}`), { status: response.status });
  }
  const text = await readCappedText(response, maxBytes);
  return (text ? JSON.parse(text) : {}) as T;
}

export async function probeQoderCloudService(
  config: RemoteServiceConnectionConfig,
): Promise<AgentServiceProbeResult> {
  const endpoint = resolveQoderCloudEndpoint(config.endpoint);
  const headers = buildServiceHeaders(config.authType, config.secret, config.headerName, {
    Accept: 'application/json',
  });

  try {
    const res = await qcaJson<any>(`${endpoint}/models`, {
      headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    }, MAX_PROBE_BYTES);
    const rawModels: any[] = Array.isArray(res?.data)
      ? res.data
      : Array.isArray(res?.models)
        ? res.models
        : [];
    const normalizedInput = rawModels
      .map(m => {
        const id = typeof m?.id === 'string' ? m.id.trim() : '';
        if (!id) return null;
        const label = typeof m?.display_name === 'string' && m.display_name.trim()
          ? m.display_name.trim()
          : typeof m?.name === 'string' && m.name.trim()
            ? m.name.trim()
            : id;
        return { id, label };
      })
      .filter((m): m is { id: string; label: string } => m !== null);

    const agent: LocalAgent = {
      id: 'qoder-cloud',
      label: 'Qoder Cloud Agent',
      bin: 'qoder-cloud',
      icon: 'robot',
      website: endpoint,
      installed: true,
      auth: 'signed-in',
      version: '1.0.0',
      models: normalizeAgentModels(
        normalizedInput.length ? normalizedInput : [{ id: DEFAULT_MODEL, label: 'Auto' }],
        'cli',
      ),
      checkedAt: new Date().toISOString(),
    };

    return {
      ok: true,
      protocol: QODER_CLOUD_PROTOCOL,
      version: '1.0.0',
      agents: [agent],
    };
  } catch (error) {
    return {
      ok: false,
      agents: [],
      error: sanitizeServiceError(error, 'Could not reach Qoder Cloud Agent API'),
    };
  }
}

async function ensureEnvironment(
  endpoint: string,
  scope: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  const cached = envCache.get(scope);
  if (cached) return cached;

  const list = await qcaJson<any>(`${endpoint}/environments?limit=20`, { headers, signal });
  const items: any[] = Array.isArray(list?.data) ? list.data : [];
  if (!items.length) {
    throw new Error('No Qoder Cloud environment available in this workspace');
  }
  const preferred =
    items.find(e => e?.is_default) ||
    items.find(e => e?.status === 'active' || e?.status === 'ready') ||
    items[0];
  const envId = String(preferred?.id || '');
  if (!envId) throw new Error('Invalid Qoder Cloud environment response');
  envCache.set(scope, envId);
  return envId;
}

function filterRegistrableTools(dynamicTools: AgentDynamicToolDef[]): AgentDynamicToolDef[] {
  return (dynamicTools || []).filter(t => Boolean(t?.name) && !t.name.startsWith('mcp__'));
}

function buildQcaTools(dynamicTools: AgentDynamicToolDef[]): any[] {
  const custom = filterRegistrableTools(dynamicTools).map(t => ({
    type: 'custom',
    name: t.name,
    description: truncateRunes(t.description || t.name, 4000),
    input_schema: t.inputSchema && Object.keys(t.inputSchema).length
      ? t.inputSchema
      : { type: 'object', properties: {} },
  }));
  if (custom.length > 0) return custom;
  return [{ type: 'agent_toolset_20260401' }];
}

function computeAgentSpec(
  scope: string,
  model: string,
  dynamicTools: AgentDynamicToolDef[],
): { effectiveModel: string; name: string; signature: string } {
  const effectiveModel = (model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const registrable = filterRegistrableTools(dynamicTools);
  const toolSig = createHash('sha256')
    .update(JSON.stringify(registrable.map(t => [t.name, t.inputSchema])))
    .digest('hex')
    .slice(0, 10);
  const name = `opengame-${effectiveModel.replace(/[^a-z0-9._-]/gi, '-').slice(0, 24)}-${toolSig}`;
  return { effectiveModel, name, signature: `${scope}|${name}` };
}

async function postToolResultsWithRetry(
  endpoint: string,
  sessionId: string,
  headers: Record<string, string>,
  events: any[],
  signal: AbortSignal,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_TOOL_RESULT_POST_ATTEMPTS; attempt += 1) {
    try {
      await qcaJson(`${endpoint}/sessions/${encodeURIComponent(sessionId)}/events`, {
        method: 'POST',
        headers,
        signal,
        body: { events },
      });
      return;
    } catch (error) {
      lastError = error;
      const status = (error as { status?: number })?.status;
      if (signal.aborted || !isRetryableStatus(status) || attempt >= MAX_TOOL_RESULT_POST_ATTEMPTS) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 250 * attempt));
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError || 'unknown error');
  throw new FatalRunError(`Failed to deliver tool results to Qoder Cloud: ${detail}`, { cause: lastError });
}

async function ensureAgent(
  endpoint: string,
  scope: string,
  headers: Record<string, string>,
  model: string,
  dynamicTools: AgentDynamicToolDef[],
  signal: AbortSignal,
): Promise<string> {
  const { effectiveModel, name, signature: cacheKey } = computeAgentSpec(scope, model, dynamicTools);
  const cached = agentCache.get(cacheKey);
  if (cached) return cached;

  try {
    const list = await qcaJson<any>(`${endpoint}/agents?limit=50`, { headers, signal });
    const existing = (Array.isArray(list?.data) ? list.data : []).find((a: any) => a?.name === name);
    if (existing?.id) {
      const id = String(existing.id);
      agentCache.set(cacheKey, id);
      return id;
    }
  } catch {
    // Fall through to creation if listing fails.
  }

  const created = await qcaJson<any>(`${endpoint}/agents`, {
    method: 'POST',
    headers,
    signal,
    body: {
      name,
      model: effectiveModel,
      system: SYSTEM_PROMPT_PREFIX,
      tools: buildQcaTools(dynamicTools),
    },
  });
  const agentId = String(created?.id || '');
  if (!agentId) throw new Error('Failed to create Qoder Cloud agent');
  agentCache.set(cacheKey, agentId);
  return agentId;
}

function truncateTailRunes(text: string, maxRunes: number): string {
  const chars = Array.from(text);
  return chars.length <= maxRunes ? text : chars.slice(chars.length - maxRunes).join('');
}

function extractEventText(ev: any): { priorHistory: string; body: string } {
  if (!Array.isArray(ev?.content)) return { priorHistory: '', body: '' };
  const raw = ev.content
    .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n')
    .replace(/<instructions>[\s\S]*?<\/instructions>\s*/g, '');

  let priorHistory = '';
  const historyMatch = raw.match(/<conversation-history>([\s\S]*?)<\/conversation-history>/);
  if (historyMatch) {
    priorHistory = historyMatch[1]
      .replace(/^\s*This conversation continues in a new Qoder Cloud session[^\n]*\n?/, '')
      .trim();
  }
  const body = raw.replace(/<conversation-history>[\s\S]*?<\/conversation-history>\s*/g, '').trim();
  return { priorHistory, body };
}

async function fetchSessionHistoryDigest(
  endpoint: string,
  previousSessionId: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  try {
    const res = await qcaJson<any>(
      `${endpoint}/sessions/${encodeURIComponent(previousSessionId)}/events?limit=50&order=desc`,
      { headers, signal },
    );
    const items: any[] = Array.isArray(res?.data) ? [...res.data].reverse() : [];
    const chunks: string[] = [];
    for (const ev of items) {
      if (ev?.type === 'user.message') {
        const { priorHistory, body } = extractEventText(ev);
        if (priorHistory) chunks.push(priorHistory);
        if (body) chunks.push(`User: ${truncateRunes(body, 1200)}`);
      } else if (ev?.type === 'agent.message') {
        const { body } = extractEventText(ev);
        if (body) chunks.push(`Assistant: ${truncateRunes(body, 1200)}`);
      }
    }
    if (!chunks.length) return '';
    // Keep the most recent turns when the accumulated history exceeds the budget.
    return truncateTailRunes(chunks.join('\n\n'), 12_000);
  } catch {
    return '';
  }
}

function buildPromptText(dispatch: AgentRunDispatch, isFresh: boolean, historyDigest = ''): string {
  const parts: string[] = [];
  if (isFresh && dispatch.instructions?.trim()) {
    parts.push(`<instructions>\n${dispatch.instructions.trim()}\n</instructions>`);
  }
  if (isFresh && historyDigest.trim()) {
    parts.push(
      `<conversation-history>\nThis conversation continues in a new Qoder Cloud session after a model or tool configuration change. Earlier messages:\n${historyDigest.trim()}\n</conversation-history>`,
    );
  }
  if (dispatch.prompt?.trim()) {
    parts.push(dispatch.prompt.trim());
  }
  return parts.join('\n\n') || 'Continue.';
}

async function consumeResumableQcaSse(
  stream: ReadableStream<Uint8Array>,
  budget: { remaining: number },
  onEvent: (id: string | null, eventType: string, dataText: string) => Promise<boolean> | boolean,
): Promise<{ stop: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let stop = false;

  const dispatchBlock = async (block: string) => {
    const lines = block.split(/\r?\n/);
    let eventId: string | null = null;
    let eventType = 'message';
    const dataParts: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon >= 0 ? line.slice(0, colon) : line;
      const rawValue = colon >= 0 ? line.slice(colon + 1) : '';
      const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
      if (field === 'id') eventId = value;
      else if (field === 'event') eventType = value || 'message';
      else if (field === 'data') dataParts.push(value);
    }
    if (!dataParts.length) return;
    stop = Boolean(await onEvent(eventId, eventType, dataParts.join('\n')));
  };

  try {
    while (!stop) {
      const { value, done } = await reader.read();
      if (done) break;
      budget.remaining -= value.byteLength;
      if (budget.remaining < 0) throw new FatalRunError('Qoder Cloud event stream exceeded response limit');
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        throw new Error('Qoder Cloud event stream exceeded buffer limit');
      }
      for (;;) {
        const match = buffer.match(/\r?\n\r?\n/);
        if (!match || match.index === undefined) break;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (block.trim()) {
          await dispatchBlock(block);
          if (stop) break;
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream cancel errors.
    }
    reader.releaseLock();
  }
  return { stop };
}

export async function executeQoderCloudRun(
  config: RemoteServiceConnectionConfig,
  dispatch: AgentRunDispatch,
  handlers: {
    onEvent: (event: AgentRunEvent) => Promise<void> | void;
    onToolCall: (req: AgentToolCallRequest) => Promise<AgentToolCallResponse>;
    signal: AbortSignal;
  },
): Promise<void> {
  const endpoint = resolveQoderCloudEndpoint(config.endpoint);
  const jsonHeaders = buildServiceHeaders(config.authType, config.secret, config.headerName, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  });
  const sseHeaders = buildServiceHeaders(config.authType, config.secret, config.headerName, {
    Accept: 'text/event-stream',
  });

  const controller = new AbortController();
  let sessionId = dispatch.threadId?.startsWith('sess_') ? dispatch.threadId : '';
  let cancelRequested = false;

  const sendBestEffortCancel = () => {
    if (cancelRequested || !sessionId) return;
    cancelRequested = true;
    void fetchService(`${endpoint}/sessions/${encodeURIComponent(sessionId)}/cancel`, {
      method: 'POST',
      headers: jsonHeaders,
      signal: AbortSignal.timeout(5_000),
    }).then(response => response.body?.cancel()).catch(() => {});
  };

  const onAbort = () => {
    sendBestEffortCancel();
    controller.abort();
  };
  handlers.signal.addEventListener('abort', onAbort, { once: true });
  if (handlers.signal.aborted) {
    onAbort();
    throw new Error('Agent conversation stopped');
  }

  try {
    let isFresh = false;
    let historyDigest = '';
    const scope = cacheScope(endpoint, config.secret);
    const desiredSpec = computeAgentSpec(scope, dispatch.model || DEFAULT_MODEL, dispatch.dynamicTools || []);
    if (sessionId) {
      const existingSig = sessionConfigCache.get(sessionId);
      if (existingSig && existingSig !== desiredSpec.signature) {
        // Model or dynamic tools changed mid-conversation: carry prior turns into
        // a fresh QCA session so the updated agent configuration takes effect
        // without losing conversation context.
        const previousSessionId = sessionId;
        historyDigest = await fetchSessionHistoryDigest(endpoint, previousSessionId, jsonHeaders, controller.signal);
        sessionId = '';
      }
    }
    if (!sessionId) {
      const [envId, agentId] = await Promise.all([
        ensureEnvironment(endpoint, scope, jsonHeaders, controller.signal),
        ensureAgent(endpoint, scope, jsonHeaders, dispatch.model || DEFAULT_MODEL, dispatch.dynamicTools || [], controller.signal),
      ]);
      const title = `OpenGame - ${truncateRunes((dispatch.prompt || 'turn').trim(), 40)}`;
      const created = await qcaJson<any>(`${endpoint}/sessions`, {
        method: 'POST',
        headers: jsonHeaders,
        signal: controller.signal,
        body: {
          agent: { id: agentId, type: 'agent' },
          environment_id: envId,
          title,
          metadata: { source: 'opengame-studio', chatId: dispatch.chatId || '' },
        },
      });
      sessionId = String(created?.id || '');
      if (!sessionId) throw new Error('Failed to create Qoder Cloud session');
      isFresh = true;
    }
    sessionConfigCache.set(sessionId, desiredSpec.signature);

    await handlers.onEvent({ type: 'thread.started', threadId: sessionId });
    await handlers.onEvent({
      type: 'status.update',
      phase: 'thinking',
      label: 'Qoder Cloud Agent is running',
    });

    // Record the latest event id before posting our user message so we only
    // stream events belonging to this turn (even on multi-turn sessions).
    let lastEventId = '';
    if (!isFresh) {
      try {
        const recent = await qcaJson<any>(
          `${endpoint}/sessions/${encodeURIComponent(sessionId)}/events?limit=1&order=desc`,
          { headers: jsonHeaders, signal: controller.signal },
        );
        const top = Array.isArray(recent?.data) ? recent.data[0] : null;
        if (top?.id) lastEventId = String(top.id);
      } catch {
        // Proceed from stream start if lookup fails.
      }
    }

    await qcaJson(`${endpoint}/sessions/${encodeURIComponent(sessionId)}/events`, {
      method: 'POST',
      headers: jsonHeaders,
      signal: controller.signal,
      body: {
        events: [
          {
            type: 'user.message',
            content: [{ type: 'text', text: buildPromptText(dispatch, isFresh, historyDigest) }],
          },
        ],
      },
    });

    const customUses = new Map<string, { name: string; input: Record<string, unknown> }>();
    const processedUseIds = new Set<string>();
    const seenEventIds = new Set<string>();
    const internalTools = new Map<string, { name: string; args: Record<string, unknown>; startedAt: number }>();

    let sawTerminal = false;
    let resumes = 0;
    const budget = { remaining: MAX_RUN_BYTES };

    while (!sawTerminal && !handlers.signal.aborted) {
      const reqHeaders: Record<string, string> = { ...sseHeaders };
      if (lastEventId) reqHeaders['Last-Event-ID'] = lastEventId;

      try {
        const streamRes = await fetchService(
          `${endpoint}/sessions/${encodeURIComponent(sessionId)}/events`,
          {
            method: 'GET',
            headers: reqHeaders,
            signal: controller.signal,
          },
        );
        if (!streamRes.ok || !streamRes.body) {
          await streamRes.body?.cancel().catch(() => {});
          const message = `Qoder Cloud SSE failed (${streamRes.status})`;
          if (!isRetryableStatus(streamRes.status)) {
            throw new FatalRunError(message);
          }
          throw Object.assign(new Error(message), { status: streamRes.status });
        }

        await consumeResumableQcaSse(streamRes.body, budget, async (sseId, _eventType, dataText) => {
          let ev: any;
          try {
            ev = JSON.parse(dataText);
          } catch {
            if (sseId) lastEventId = sseId;
            return false;
          }
          const evId = typeof ev?.id === 'string' ? ev.id : '';
          if (evId && seenEventIds.has(evId)) {
            if (sseId) lastEventId = sseId;
            return false;
          }

          let stopStream = false;
          switch (ev?.type) {
            case 'agent.thinking': {
              const text =
                typeof ev.thinking === 'string' && ev.thinking
                  ? ev.thinking
                  : Array.isArray(ev.content)
                    ? ev.content.map((c: any) => c?.thinking || c?.text || '').join('')
                    : '';
              if (text) {
                await handlers.onEvent({ type: 'reasoning.complete', messageId: evId || undefined, text });
              }
              break;
            }
            case 'agent.message': {
              const text = Array.isArray(ev.content)
                ? ev.content.map((c: any) => c?.text || '').join('')
                : '';
              if (text) {
                await handlers.onEvent({ type: 'message.complete', messageId: evId || undefined, text });
              }
              break;
            }
            case 'span.model_request_end': {
              const u = ev.model_usage;
              if (u && typeof u === 'object') {
                const inputTokens = Number(u.input_tokens || 0);
                const outputTokens = Number(u.output_tokens || 0);
                const cachedInputTokens = Number(u.cache_read_input_tokens || 0);
                await handlers.onEvent({
                  type: 'usage.update',
                  usage: {
                    inputTokens,
                    outputTokens,
                    cachedInputTokens,
                    totalTokens: inputTokens + outputTokens,
                  },
                });
              }
              break;
            }
            case 'agent.tool_use': {
              const callId = evId || `tool_${randomUUID().slice(0, 8)}`;
              const name = String(ev.name || 'tool');
              const args = ev.input && typeof ev.input === 'object' ? ev.input : {};
              internalTools.set(callId, { name, args, startedAt: Date.now() });
              await handlers.onEvent({ type: 'tool.started', callId, tool: name, args });
              break;
            }
            case 'agent.tool_result': {
              const callId = String(ev.tool_use_id || evId || '');
              const prev = internalTools.get(callId);
              internalTools.delete(callId);
              const out = Array.isArray(ev.content)
                ? ev.content.map((c: any) => c?.text || '').filter(Boolean).join('\n')
                : '';
              await handlers.onEvent({
                type: 'tool.finished',
                callId,
                tool: prev?.name || 'tool',
                args: prev?.args,
                ok: !ev.is_error,
                output: truncateRunes(out, 2400),
                durationMs: prev ? Date.now() - prev.startedAt : undefined,
              });
              break;
            }
            case 'agent.custom_tool_use': {
              if (evId) {
                customUses.set(evId, {
                  name: String(ev.name || ''),
                  input: ev.input && typeof ev.input === 'object' ? ev.input : {},
                });
              }
              break;
            }
            case 'session.error': {
              sawTerminal = true;
              const msg = ev?.error?.message || ev?.message || truncateRunes(dataText, 400);
              await handlers.onEvent({ type: 'turn.failed', error: String(msg) });
              stopStream = true;
              break;
            }
            case 'session.status_idle': {
              const stopType = ev?.stop_reason?.type || '';
              if (stopType === 'requires_action') {
                const ids: string[] = Array.isArray(ev?.stop_reason?.event_ids)
                  ? ev.stop_reason.event_ids
                  : [];
                if (!ids.length) {
                  throw new FatalRunError('Qoder Cloud requested action without any tool call event_ids');
                }
                const unprocessed = ids.filter(id => !processedUseIds.has(id));
                if (!unprocessed.length) {
                  break;
                }
                const missing = unprocessed.filter(id => !customUses.has(id));
                if (missing.length) {
                  throw new FatalRunError(
                    `Qoder Cloud requested action for unknown tool call id(s): ${missing.join(', ')}`,
                  );
                }

                const resultEvents: any[] = [];
                for (const useId of unprocessed) {
                  const use = customUses.get(useId)!;
                  const callId = `qca_${randomUUID().slice(0, 8)}`;
                  let res: AgentToolCallResponse;
                  try {
                    res = await handlers.onToolCall({
                      runId: dispatch.runId,
                      callId,
                      tool: use.name,
                      arguments: use.input,
                    });
                  } catch (toolErr) {
                    const msg = toolErr instanceof Error ? toolErr.message : String(toolErr || 'Tool execution failed');
                    throw new FatalRunError(`Tool "${use.name}" execution failed: ${msg}`, { cause: toolErr });
                  }
                  const content: any[] = [];
                  for (const item of res.contentItems || []) {
                    if (item.type === 'inputText' && item.text) {
                      content.push({ type: 'text', text: item.text });
                    } else if (item.type === 'inputImage' && item.imageUrl) {
                      content.push({ type: 'text', text: `[image] ${item.imageUrl}` });
                    }
                  }
                  if (!content.length) {
                    const fallback =
                      res.structuredContent !== undefined
                        ? JSON.stringify(res.structuredContent)
                        : res.ok
                          ? JSON.stringify({ ok: true })
                          : JSON.stringify({ ok: false, error: res.error || 'Tool call failed' });
                    content.push({ type: 'text', text: fallback });
                  }
                  resultEvents.push({
                    type: 'user.custom_tool_result',
                    custom_tool_use_id: useId,
                    content,
                    ...(!res.ok ? { is_error: true } : {}),
                  });
                }

                if (!handlers.signal.aborted && resultEvents.length) {
                  await postToolResultsWithRetry(endpoint, sessionId, jsonHeaders, resultEvents, controller.signal);
                  for (const useId of unprocessed) {
                    processedUseIds.add(useId);
                  }
                  await handlers.onEvent({
                    type: 'status.update',
                    phase: 'thinking',
                    label: 'Qoder Cloud Agent is continuing',
                  });
                }
                break;
              }

              sawTerminal = true;
              await handlers.onEvent({ type: 'turn.completed' });
              stopStream = true;
              break;
            }
            default:
              break;
          }

          // Commit cursor & deduplication only after the event has been fully handled.
          if (evId) seenEventIds.add(evId);
          if (sseId) lastEventId = sseId;
          else if (evId) lastEventId = evId;
          return stopStream;
        });
      } catch (streamErr) {
        if (streamErr instanceof FatalRunError) throw streamErr;
        if (handlers.signal.aborted || sawTerminal) throw streamErr;
        if (resumes >= MAX_SSE_RESUMES) throw streamErr;
      }

      if (!sawTerminal && !handlers.signal.aborted) {
        if (resumes >= MAX_SSE_RESUMES) {
          throw new Error('Qoder Cloud event stream disconnected too many times before completion');
        }
        resumes += 1;
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    }
  } catch (error) {
    if (handlers.signal.aborted) {
      throw new Error('Agent conversation stopped');
    }
    throw new Error(sanitizeServiceError(error), { cause: error });
  } finally {
    handlers.signal.removeEventListener('abort', onAbort);
  }
}

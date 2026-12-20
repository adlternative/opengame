import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  executeRemoteServiceRun,
  probeRemoteAgentService,
} from '../gateway/agent-service-adapter.ts';
import {
  QODER_CLOUD_PROTOCOL,
  isQoderCloudEndpoint,
  resolveQoderCloudEndpoint,
} from '../gateway/qoder-cloud-provider.ts';
import type { AgentRunEvent, AgentToolCallResponse } from '../shared/agent-runtimes.ts';

type MockOptions = {
  oversizedModels?: boolean;
  eventsFailure?: 'http' | 'empty' | 'missing-id';
  secondAgentPage?: boolean;
  assistantReply?: string;
  failToolResultPosts?: number;
  toolResultFailStatus?: number;
  failSseStatuses?: number[];
  emitEmptyRequiresAction?: boolean;
  failUserMessagePosts?: number;
  forceToolUse?: boolean;
  lifecycleEvents?: any[];
};

function startMockQcaServer(options: MockOptions = {}) {
  const postedEvents: Array<{ sessionId: string; event: any }> = [];
  const sessionEvents = new Map<string, any[]>();
  const createdSessions: Array<{ id: string; agentId: string }> = [];
  const createdAgents: Array<{ id: string; model: string; name: string; tools: any[]; system: string }> = [];
  let sessionLookups = 0;
  let sseConnections = 0;
  let toolResultPostAttempts = 0;
  let userMessagePostAttempts = 0;
  let lastEventIdSeen = '';
  let activeRes: http.ServerResponse | null = null;
  let sessionSeq = 0;
  let agentSeq = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = req.headers.authorization;
    if (auth !== 'Bearer pt-test-secret') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : {};

    if (req.method === 'GET' && url.pathname === '/api/v1/cloud/models') {
      if (options.oversizedModels) {
        res.end(JSON.stringify({ data: [], padding: ' '.repeat(1024 * 1024) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'auto', display_name: 'Qoder Auto' },
          { id: 'fast', display_name: 'Qoder Fast' },
        ],
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/cloud/environments') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'env_mock_1', is_default: true }] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/cloud/agents') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const first = options.secondAgentPage && url.searchParams.get('page') !== 'next';
      res.end(JSON.stringify(first ? { data: [], has_more: true, next_page: 'next' } : { data: createdAgents }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/cloud/agents') {
      agentSeq += 1;
      const id = `agent_mock_${agentSeq}`;
      createdAgents.push({ ...body, id });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, name: body.name }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/cloud/sessions') {
      sessionSeq += 1;
      const id = `sess_mock_${sessionSeq}`;
      createdSessions.push({ id, agentId: String(body.agent?.id || '') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, title: body.title }));
      return;
    }

    if (req.method === 'GET' && url.pathname.match(/\/sessions\/sess_mock_\d+$/)) {
      sessionLookups++;
      const session = createdSessions.find(s => url.pathname.endsWith('/' + s.id));
      const agent = createdAgents.find(a => a.id === session?.agentId);
      res.end(JSON.stringify({ id: session?.id, agent }));
      return;
    }
    const eventsMatch = url.pathname.match(/^\/api\/v1\/cloud\/sessions\/(sess_mock_\d+)\/events$/);
    if (req.method === 'POST' && eventsMatch) {
      const targetSessionId = eventsMatch[1];
      const userMessage = (body.events || []).find((e: any) => e.type === 'user.message');
      if (userMessage) {
        userMessagePostAttempts += 1;
        if (userMessagePostAttempts <= (options.failUserMessagePosts ?? 0)) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'simulated initial prompt failure' } }));
          return;
        }
      }
      const toolResult = (body.events || []).find((e: any) => e.type === 'user.custom_tool_result');
      if (toolResult) {
        toolResultPostAttempts += 1;
        if (toolResultPostAttempts <= (options.failToolResultPosts ?? 0)) {
          const status = options.toolResultFailStatus ?? 503;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `simulated post failure ${status}` } }));
          return;
        }
      }

      const list = sessionEvents.get(targetSessionId) || [];
      for (const ev of body.events || []) {
        postedEvents.push({ sessionId: targetSessionId, event: ev });
        list.push(ev);
      }
      sessionEvents.set(targetSessionId, list);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: body.events || [] }));

      if (toolResult && activeRes && !activeRes.writableEnded) {
        const text = toolResult.content?.[0]?.text || '';
        const assistantEv = { id: 'evt_30', type: 'agent.message', content: [{ type: 'text', text: options.assistantReply ?? `GOT:${text}` }] };
        list.push(assistantEv);
        activeRes.write(`id: 30\nevent: agent.message\ndata: ${JSON.stringify(assistantEv)}\n\n`);
        activeRes.write(`id: 31\nevent: session.status_idle\ndata: ${JSON.stringify({ id: 'evt_31', type: 'session.status_idle', stop_reason: { type: 'end_turn' } })}\n\n`);
        activeRes.end();
      }
      return;
    }
    if (req.method === 'GET' && eventsMatch) {
      const targetSessionId = eventsMatch[1];
      if (url.searchParams.get('order') === 'desc') {
        if (options.eventsFailure) {
          if (options.eventsFailure === 'http') res.statusCode = 503;
          res.end(JSON.stringify({ data: options.eventsFailure === 'missing-id' ? [{}] : [] }));
          return;
        }
        const history = [...(sessionEvents.get(targetSessionId) || [])].reverse();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: history }));
        return;
      }
      sseConnections += 1;
      lastEventIdSeen = String(req.headers['last-event-id'] || '');

      const forcedStatus = options.failSseStatuses?.[sseConnections - 1];
      if (forcedStatus) {
        res.writeHead(forcedStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `simulated sse failure ${forcedStatus}` } }));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      if (options.emitEmptyRequiresAction) {
        res.write(`id: 11\nevent: session.status_idle\ndata: ${JSON.stringify({ id: 'evt_11', type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: [] } })}\n\n`);
        res.end();
        return;
      }

      if (options.lifecycleEvents) {
        for (const [index, event] of options.lifecycleEvents.entries()) {
          const id = event.id || `evt_lifecycle_${index + 1}`;
          const payload = { ...event, id };
          res.write(`id: ${index + 1}\nevent: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        res.end();
        return;
      }

      if (sseConnections === 1 && !options.failSseStatuses?.length) {
        // Emit thinking then prematurely close to simulate a gateway cutoff.
        res.write(`id: 10\nevent: agent.thinking\ndata: ${JSON.stringify({ id: 'evt_10', type: 'agent.thinking', thinking: 'planning...' })}\n\n`);
        res.end();
        return;
      }

      const agentId = createdSessions.find(s => s.id === targetSessionId)?.agentId;
      const tools = createdAgents.find(a => a.id === agentId)?.tools;
      if (!tools?.length && !options.forceToolUse) {
        res.end('id: 31\nevent: session.status_idle\ndata: {"id":"evt_31","type":"session.status_idle","stop_reason":{"type":"end_turn"}}\n\n');
        return;
      }
      activeRes = res;
      const use = { id: 'evt_20', type: 'agent.custom_tool_use', name: 'opendesign_project_write', input: { action: 'create', title: 'Neon' } };
      sessionEvents.get(targetSessionId)?.push(use);
      res.write(`id: 20\nevent: agent.custom_tool_use\ndata: ${JSON.stringify(use)}\n\n`);
      res.write(`id: 21\nevent: session.status_idle\ndata: ${JSON.stringify({ id: 'evt_21', type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: ['evt_20'] } })}\n\n`);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const stats = () => ({
    sseConnections, toolResultPostAttempts, userMessagePostAttempts, lastEventIdSeen, postedEvents, createdSessions, createdAgents, sessionLookups,
  });
  return new Promise<{ endpoint: string; close: () => Promise<void>; stats: typeof stats }>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        endpoint: `http://127.0.0.1:${port}/api/v1/cloud`,
        close: () => new Promise(r => server.close(() => r())),
        stats,
      });
    });
  });
}

function sampleDispatch(overrides: Record<string, unknown> = {}) {
  return {
    runId: 'run_native_1',
    chatId: 'chat_1',
    engine: 'qoder-cloud',
    model: 'fast',
    prompt: 'Build a fun neon pinball game',
    instructions: 'Always use opendesign tools.',
    dynamicTools: [
      {
        type: 'function' as const,
        name: 'opendesign_project_write',
        description: 'Create or update a project',
        inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
      },
    ],
    permissionMode: 'auto' as const,
    ...overrides,
  };
}

type MockServer = Awaited<ReturnType<typeof startMockQcaServer>>;

async function runMockTurn(
  mock: MockServer,
  overrides: Record<string, unknown> = {},
  onToolCall: () => Promise<AgentToolCallResponse> = async () => ({ ok: true, structuredContent: { projectId: 'demo-42' } }),
  restart = false,
) {
  const events: AgentRunEvent[] = [];
  // A fresh module instance drops the gateway caches while the mock service keeps its sessions.
  const run = restart
    ? (await import(new URL(`../gateway/qoder-cloud-provider.ts?restart=${crypto.randomUUID()}`, import.meta.url).href)).executeQoderCloudRun
    : executeRemoteServiceRun;
  await run(
    { endpoint: mock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
    sampleDispatch(overrides),
    { onEvent: (event: AgentRunEvent) => { events.push(event); }, onToolCall, signal: AbortSignal.timeout(5000) },
  );
  assert.equal(events.at(-1)?.type, 'turn.completed');
  assert.equal(events.filter(ev => ev.type === 'turn.completed').length, 1);
  const started = events.find(ev => ev.type === 'thread.started');
  assert.ok(started);
  return started.threadId;
}

test('tool results separate images and audio from text and omit invalid binary data', async t => {
  const mock = await startMockQcaServer();
  t.after(mock.close);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  await runMockTurn(mock, {}, async () => ({ ok: true, contentItems: [
    { type: 'inputText', text: 'preview' },
    { type: 'inputImage', imageUrl: `data:image/png;base64,${png}` },
    { type: 'inputAudio', audioUrl: 'data:audio/wav;base64,UklGRg==' },
    { type: 'inputImage', imageUrl: 'https://example.org/preview.png' },
    { type: 'inputImage', imageUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { type: 'inputImage', imageUrl: 'data:image/png;base64,invalid!' },
  ] }));
  const content = mock.stats().postedEvents.at(-1).event.content;
  assert.deepEqual(content.slice(0, 4), [
    { type: 'text', text: 'preview' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
    { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data: 'UklGRg==' } },
    { type: 'image', source: { type: 'url', url: 'https://example.org/preview.png' } },
  ]);
  assert.equal(content.length, 6);
  assert.doesNotMatch(JSON.stringify(content.filter((c: any) => c.type === 'text')), /base64|iVBOR|PHN2|invalid!/);
});

test('oversized and excess media are omitted without echoing binary payloads', async t => {
  const mock = await startMockQcaServer();
  t.after(mock.close);
  await runMockTurn(mock, {}, async () => ({ ok: true, contentItems: [
    { type: 'inputImage', imageUrl: 'data:image/png;base64,' + 'A'.repeat(10 * 1024 * 1024 + 4) },
    ...Array.from({ length: 61 }, () => ({ type: 'inputImage', imageUrl: 'https://example.org/a.png' })),
  ] }));
  const content = mock.stats().postedEvents.at(-1).event.content;
  assert.equal(content[0].text, '[image omitted]');
  assert.equal(content.filter((b: any) => b.type === 'image').length, 60);
  assert.equal(content.at(-1).text, '[image omitted]');
});

test('cold resume checks the bound agent, reuses a match and rotates on a model or tool change', async t => {
  const mock = await startMockQcaServer({ secondAgentPage: true, assistantReply: '操作完成' });
  t.after(mock.close);
  const first = await runMockTurn(mock, { prompt: '创建项目' }, async () => ({
    ok: true, structuredContent: { projectId: 'demo-42', details: 'transient tool output' },
  }));
  assert.equal(await runMockTurn(mock, { threadId: first, prompt: '调整颜色' }, undefined, true), first);
  assert.equal(mock.stats().sessionLookups, 1);
  assert.equal(mock.stats().lastEventIdSeen, 'evt_30');
  const next = await runMockTurn(mock, { threadId: first, model: 'auto', prompt: '检查预览' }, undefined, true);
  assert.notEqual(next, first);
  const tools = sampleDispatch().dynamicTools;
  const changed = [{ ...tools[0], description: 'New tool guidance' }];
  const last = await runMockTurn(mock, { threadId: next, model: 'auto', dynamicTools: changed, prompt: '完成' }, undefined, true);
  assert.notEqual(last, next);
  const { createdAgents, postedEvents } = mock.stats();
  assert.deepEqual(createdAgents.map(a => a.model), ['fast', 'auto', 'auto']);
  assert.equal(createdAgents.at(-1)?.tools[0].description, 'New tool guidance');
  const prompt = postedEvents.find(p => p.sessionId === last).event.content[0].text;
  assert.match(prompt, /创建项目[\s\S]*调整颜色[\s\S]*检查预览[\s\S]*完成/);
  assert.match(prompt, /opendesign_project_write/);
  assert.match(prompt, /tool_result ok projectId=demo-42/);
  assert.doesNotMatch(prompt, /This conversation continues|<instructions>|Continue\./);
  assert.match(prompt, /Assistant: 操作完成/);
  assert.doesNotMatch(prompt, /transient tool output/);
});

test('coding instructions determine agent identity without game tools or a default toolset', async t => {
  const mock = await startMockQcaServer();
  t.after(mock.close);
  const config = { dynamicTools: [], instructions: 'Review code only.', prompt: 'Review the change.' };
  const first = await runMockTurn(mock, config);
  const { createdAgents, postedEvents } = mock.stats();
  assert.deepEqual(createdAgents[0].tools, []);
  assert.equal(createdAgents[0].system, config.instructions);
  assert.equal(postedEvents[0].event.content[0].text, config.prompt);
  const next = await runMockTurn(mock, { ...config, threadId: first, instructions: 'Write tests only.' });
  assert.notEqual(next, first);
  assert.equal(createdAgents[1].system, 'Write tests only.');
});

for (const failure of ['http', 'empty', 'missing-id'] as const) {
  test(`cursor lookup failure (${failure}) prevents replay and posting a new turn`, async t => {
    const mock = await startMockQcaServer({ eventsFailure: failure });
    t.after(mock.close);
    const threadId = await runMockTurn(mock);
    const before = mock.stats().postedEvents.length;
    await assert.rejects(runMockTurn(mock, { threadId }), /cursor|HTTP 503/i);
    assert.equal(mock.stats().postedEvents.length, before);
    assert.equal(mock.stats().sseConnections, 2);
  });
}

test('failed history transfer stops rotation before creating a blank session', async t => {
  const mock = await startMockQcaServer({ eventsFailure: 'http' });
  t.after(mock.close);
  const threadId = await runMockTurn(mock);
  await assert.rejects(runMockTurn(mock, { threadId, model: 'auto' }), /history|HTTP 503/i);
  assert.equal(mock.stats().createdSessions.length, 1);
});

test('a thrown tool handler returns a correlated error without leaking exception details', async t => {
  const mock = await startMockQcaServer();
  t.after(mock.close);
  await runMockTurn(mock, {}, async () => { throw new Error('local failure detail'); });
  const result = mock.stats().postedEvents.at(-1).event;
  assert.equal(result.is_error, true);
  assert.equal(result.custom_tool_use_id, 'evt_20');
  assert.doesNotMatch(JSON.stringify(result), /local failure detail/);
});

test('Qoder Cloud endpoint detection supports both Global and CN origins with or without /api/v1/cloud', () => {
  assert.equal(isQoderCloudEndpoint('https://openapi.qoder.sh'), true);
  assert.equal(isQoderCloudEndpoint('https://openapi.qoder.sh/api/v1/cloud'), true);
  assert.equal(isQoderCloudEndpoint('https://openapi.qoder.com.cn'), true);
  assert.equal(isQoderCloudEndpoint('https://openapi.qoder.com.cn/api/v1/cloud'), true);
  assert.equal(isQoderCloudEndpoint('https://custom.example.com/api/v1/cloud'), true);
  assert.equal(isQoderCloudEndpoint('https://example.com/openmotion'), false);

  assert.equal(resolveQoderCloudEndpoint('https://openapi.qoder.sh'), 'https://openapi.qoder.sh/api/v1/cloud');
  assert.equal(resolveQoderCloudEndpoint('https://openapi.qoder.com.cn/'), 'https://openapi.qoder.com.cn/api/v1/cloud');
  assert.equal(resolveQoderCloudEndpoint('https://openapi.qoder.com.cn/api/v1/cloud'), 'https://openapi.qoder.com.cn/api/v1/cloud');
});

test('Qoder Cloud probes enforce the agent service response limit and suppress remote error bodies', async t => {
  const mock = await startMockQcaServer({ oversizedModels: true });
  t.after(() => mock.close());
  const config = { endpoint: mock.endpoint, authType: 'bearer' as const };
  const denied = await probeRemoteAgentService(config);
  assert.equal(denied.error, 'Qoder Cloud API HTTP 401');
  const large = await probeRemoteAgentService({ ...config, secret: 'pt-test-secret' });
  assert.equal(large.ok, false);
  assert.match(large.error ?? '', /exceeds 1 MB/);
});

test('Qoder Cloud native provider probes models, resumes SSE after disconnect, and executes custom tools', async () => {
  const mock = await startMockQcaServer();
  try {
    const probe = await probeRemoteAgentService({
      endpoint: mock.endpoint,
      authType: 'bearer',
      secret: 'pt-test-secret',
    });
    assert.equal(probe.ok, true);
    assert.equal(probe.protocol, QODER_CLOUD_PROTOCOL);
    assert.equal(probe.agents.length, 1);
    assert.equal(probe.agents[0].id, 'qoder-cloud');
    assert.equal(probe.agents[0].models.length, 2);

    const events: AgentRunEvent[] = [];
    const toolCalls: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
    const ac = new AbortController();

    await executeRemoteServiceRun(
      { endpoint: mock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: probe.protocol },
      sampleDispatch(),
      {
        onEvent: ev => {
          events.push(ev);
        },
        onToolCall: async req => {
          toolCalls.push({ tool: req.tool, arguments: req.arguments });
          return { ok: true, contentItems: [{ type: 'inputText', text: 'PROJECT_CREATED_OK' }] };
        },
        signal: ac.signal,
      },
    );

    const stats = mock.stats();
    assert.equal(stats.sseConnections, 2, 'should automatically reconnect SSE after premature EOF');
    assert.equal(stats.lastEventIdSeen, '10', 'should send Last-Event-ID on SSE reconnect');
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].tool, 'opendesign_project_write');
    assert.ok(events.some(e => e.type === 'thread.started' && e.threadId === 'sess_mock_1'));
    assert.ok(events.some(e => e.type === 'reasoning.complete' && e.text === 'planning...'));
    assert.ok(events.some(e => e.type === 'message.complete' && e.text === 'GOT:PROJECT_CREATED_OK'));
    assert.ok(events.some(e => e.type === 'turn.completed'));
  } finally {
    await mock.close();
  }
});

test('Qoder Cloud provider retries transient tool-result POST failures and fails fast on persistent failures', async () => {
  // Case 1: first tool-result POST returns 503, retry succeeds and completes the turn.
  const transientMock = await startMockQcaServer({ failToolResultPosts: 1, toolResultFailStatus: 503 });
  try {
    const events: AgentRunEvent[] = [];
    await executeRemoteServiceRun(
      { endpoint: transientMock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
      sampleDispatch({ runId: 'run_retry_post' }),
      {
        onEvent: ev => {
          events.push(ev);
        },
        onToolCall: async () => ({ ok: true, contentItems: [{ type: 'inputText', text: 'RETRIED_OK' }] }),
        signal: new AbortController().signal,
      },
    );
    assert.equal(transientMock.stats().toolResultPostAttempts, 2);
    assert.ok(events.some(e => e.type === 'message.complete' && e.text === 'GOT:RETRIED_OK'));
    assert.ok(events.some(e => e.type === 'turn.completed'));
  } finally {
    await transientMock.close();
  }

  // Case 2: persistent 500 on tool-result POST fails with a terminal error instead of hanging.
  const fatalMock = await startMockQcaServer({ failToolResultPosts: 10, toolResultFailStatus: 500 });
  try {
    await assert.rejects(
      () =>
        executeRemoteServiceRun(
          { endpoint: fatalMock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
          sampleDispatch({ runId: 'run_fatal_post' }),
          {
            onEvent: () => {},
            onToolCall: async () => ({ ok: true, contentItems: [{ type: 'inputText', text: 'WONT_DELIVER' }] }),
            signal: new AbortController().signal,
          },
        ),
      /Failed to deliver tool results to Qoder Cloud/,
    );
    assert.equal(fatalMock.stats().toolResultPostAttempts, 3);
  } finally {
    await fatalMock.close();
  }

  // Case 3: requires_action with no pending tool call ids raises a descriptive error.
  const emptyActionMock = await startMockQcaServer({ emitEmptyRequiresAction: true });
  try {
    await assert.rejects(
      () =>
        executeRemoteServiceRun(
          { endpoint: emptyActionMock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
          sampleDispatch({ runId: 'run_empty_action' }),
          {
            onEvent: () => {},
            onToolCall: async () => ({ ok: true, contentItems: [] }),
            signal: new AbortController().signal,
          },
        ),
      /without any tool call event_ids/,
    );
  } finally {
    await emptyActionMock.close();
  }
});

test('Qoder Cloud provider retries transient 503 SSE connection failures and fails fast on 401', async () => {
  const retryableMock = await startMockQcaServer({ failSseStatuses: [503] });
  try {
    const events: AgentRunEvent[] = [];
    await executeRemoteServiceRun(
      { endpoint: retryableMock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
      sampleDispatch({ runId: 'run_sse_503' }),
      {
        onEvent: ev => {
          events.push(ev);
        },
        onToolCall: async () => ({ ok: true, contentItems: [{ type: 'inputText', text: 'AFTER_503' }] }),
        signal: new AbortController().signal,
      },
    );
    assert.equal(retryableMock.stats().sseConnections, 2);
    assert.ok(events.some(e => e.type === 'turn.completed'));
  } finally {
    await retryableMock.close();
  }

  const authFailMock = await startMockQcaServer({ failSseStatuses: [401] });
  try {
    await assert.rejects(
      () =>
        executeRemoteServiceRun(
          { endpoint: authFailMock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
          sampleDispatch({ runId: 'run_sse_401' }),
          {
            onEvent: () => {},
            onToolCall: async () => ({ ok: true, contentItems: [] }),
            signal: new AbortController().signal,
          },
        ),
      /Qoder Cloud SSE failed \(401\)/,
    );
    assert.equal(authFailMock.stats().sseConnections, 1, 'should not retry non-retryable 401');
  } finally {
    await authFailMock.close();
  }
});

test('Qoder Cloud provider carries conversation history on model switch and ignores mcp__ tools in signature', async () => {
  const mock = await startMockQcaServer({ failSseStatuses: [] });
  try {
    const threads: string[] = [];
    const runTurn = async (overrides: Record<string, unknown>) => {
      await executeRemoteServiceRun(
        { endpoint: mock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
        sampleDispatch(overrides),
        {
          onEvent: ev => {
            if (ev.type === 'thread.started') threads.push(ev.threadId);
          },
          onToolCall: async () => ({ ok: true, contentItems: [{ type: 'inputText', text: 'LEVEL_1_BUILT' }] }),
          signal: new AbortController().signal,
        },
      );
    };

    await runTurn({ runId: 'run_1', model: 'fast', prompt: 'Create level 1 of neon pinball' });
    assert.equal(threads[0], 'sess_mock_1');

    // Adding an unregistered mcp__ tool with the same model should reuse sess_mock_1.
    await runTurn({
      runId: 'run_2',
      model: 'fast',
      threadId: threads[0],
      prompt: 'Tune bumper bounce',
      dynamicTools: [
        ...sampleDispatch().dynamicTools,
        { type: 'function', name: 'mcp__local_ignored', description: 'Ignored MCP tool', inputSchema: {} },
      ],
    });
    assert.equal(threads[1], 'sess_mock_1', 'mcp__ tools should not trigger a session reset');

    // Switching model mid-conversation opens a fresh session and carries prior turns.
    await runTurn({ runId: 'run_3', model: 'auto', threadId: threads[1], prompt: 'Add level 2 boss' });
    assert.equal(threads[2], 'sess_mock_2');
    assert.deepEqual(
      mock.stats().createdAgents.map(a => a.model),
      ['fast', 'auto'],
    );
    const sess2UserMsg = mock.stats().postedEvents.find(
      item => item.sessionId === 'sess_mock_2' && item.event?.type === 'user.message',
    );
    const msgText = sess2UserMsg?.event?.content?.[0]?.text || '';
    assert.match(msgText, /<conversation-history>/);
    assert.match(msgText, /User: Create level 1 of neon pinball/);
    assert.match(msgText, /Assistant: GOT:LEVEL_1_BUILT/);
    assert.match(msgText, /Add level 2 boss/);

    // A second model switch (auto -> fast) must preserve accumulated history from session 1 + session 2.
    await runTurn({ runId: 'run_4', model: 'fast', threadId: threads[2], prompt: 'Polish final victory screen' });
    assert.equal(threads[3], 'sess_mock_3');
    const sess3UserMsg = mock.stats().postedEvents.find(
      item => item.sessionId === 'sess_mock_3' && item.event?.type === 'user.message',
    );
    const msg3Text = sess3UserMsg?.event?.content?.[0]?.text || '';
    assert.match(msg3Text, /User: Create level 1 of neon pinball/);
    assert.match(msg3Text, /User: Add level 2 boss/);
    assert.match(msg3Text, /Polish final victory screen/);
  } finally {
    await mock.close();
  }
});

test('failed initial prompt POST does not persist an empty chat thread', async t => {
  const mock = await startMockQcaServer({ failUserMessagePosts: 1 });
  t.after(mock.close);
  const firstEvents: AgentRunEvent[] = [];
  await assert.rejects(
    executeRemoteServiceRun(
      { endpoint: mock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
      sampleDispatch({ runId: 'run_initial_prompt_failure' }),
      {
        onEvent: event => firstEvents.push(event),
        onToolCall: async () => ({ ok: true, contentItems: [{ type: 'inputText', text: 'OK' }] }),
        signal: new AbortController().signal,
      },
    ),
    /503|initial prompt failure/i,
  );
  assert.equal(firstEvents.some(event => event.type === 'thread.started'), false);

  const retryEvents: AgentRunEvent[] = [];
  await executeRemoteServiceRun(
    { endpoint: mock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
    sampleDispatch({ runId: 'run_initial_prompt_retry' }),
    {
      onEvent: event => retryEvents.push(event),
      onToolCall: async () => ({ ok: true, contentItems: [{ type: 'inputText', text: 'OK' }] }),
      signal: new AbortController().signal,
    },
  );
  assert.equal(retryEvents.find(event => event.type === 'thread.started')?.threadId, 'sess_mock_2');
  assert.equal(retryEvents.at(-1)?.type, 'turn.completed');
});

test('session retrying errors wait for a final reply and non-success stop reasons fail the turn', async t => {
  const recovering = await startMockQcaServer({ lifecycleEvents: [
    { type: 'session.error', error: { message: 'temporary model outage', retry_status: { type: 'retrying' } } },
    { type: 'agent.message', content: [{ type: 'text', text: 'Recovered reply' }] },
    { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
  ] });
  t.after(recovering.close);
  const recoveredEvents: AgentRunEvent[] = [];
  await executeRemoteServiceRun(
    { endpoint: recovering.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
    sampleDispatch({ runId: 'run_retrying_lifecycle' }),
    {
      onEvent: event => recoveredEvents.push(event),
      onToolCall: async () => ({ ok: true, contentItems: [] }),
      signal: new AbortController().signal,
    },
  );
  assert.ok(recoveredEvents.some(event => event.type === 'message.complete' && event.text === 'Recovered reply'));
  assert.equal(recoveredEvents.at(-1)?.type, 'turn.completed');
  assert.equal(recoveredEvents.some(event => event.type === 'turn.failed'), false);

  const budget = await startMockQcaServer({ lifecycleEvents: [
    { type: 'session.status_idle', stop_reason: { type: 'budget_reached' } },
  ] });
  t.after(budget.close);
  const budgetEvents: AgentRunEvent[] = [];
  await executeRemoteServiceRun(
    { endpoint: budget.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
    sampleDispatch({ runId: 'run_budget_stop' }),
    {
      onEvent: event => budgetEvents.push(event),
      onToolCall: async () => ({ ok: true, contentItems: [] }),
      signal: new AbortController().signal,
    },
  );
  assert.deepEqual(budgetEvents.filter(event => event.type === 'turn.completed'), []);
  assert.match(budgetEvents.find(event => event.type === 'turn.failed')?.error || '', /budget_reached/);
});

test('custom tool calls must belong to the current agent tool list', async t => {
  const mock = await startMockQcaServer({ forceToolUse: true });
  t.after(mock.close);
  let callbacks = 0;
  await executeRemoteServiceRun(
    { endpoint: mock.endpoint, authType: 'bearer', secret: 'pt-test-secret', protocol: QODER_CLOUD_PROTOCOL },
    sampleDispatch({ runId: 'run_unregistered_tool', dynamicTools: [] }),
    {
      onEvent: () => {},
      onToolCall: async () => {
        callbacks += 1;
        return { ok: true, contentItems: [{ type: 'inputText', text: 'SHOULD_NOT_RUN' }] };
      },
      signal: new AbortController().signal,
    },
  );
  assert.equal(callbacks, 0);
  const result = mock.stats().postedEvents.at(-1).event;
  assert.equal(result.custom_tool_use_id, 'evt_20');
  assert.equal(result.is_error, true);
  assert.doesNotMatch(JSON.stringify(result), /SHOULD_NOT_RUN/);
});

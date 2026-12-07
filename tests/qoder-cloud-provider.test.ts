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
import type { AgentRunEvent } from '../shared/agent-runtimes.ts';

function startMockQcaServer() {
  const postedEvents: any[] = [];
  let sseConnections = 0;
  let lastEventIdSeen = '';
  let activeRes: http.ServerResponse | null = null;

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
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/cloud/agents') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'agent_mock_1', name: body.name }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/cloud/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'sess_mock_1', title: body.title }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/cloud/sessions/sess_mock_1/events') {
      for (const ev of body.events || []) postedEvents.push(ev);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: body.events || [] }));

      // When custom_tool_result arrives, emit final message + end_turn on the resumed SSE stream.
      const toolResult = (body.events || []).find((e: any) => e.type === 'user.custom_tool_result');
      if (toolResult && activeRes && !activeRes.writableEnded) {
        const text = toolResult.content?.[0]?.text || '';
        activeRes.write(`id: 30\nevent: agent.message\ndata: ${JSON.stringify({ id: 'evt_30', type: 'agent.message', content: [{ type: 'text', text: `GOT:${text}` }] })}\n\n`);
        activeRes.write(`id: 31\nevent: session.status_idle\ndata: ${JSON.stringify({ id: 'evt_31', type: 'session.status_idle', stop_reason: { type: 'end_turn' } })}\n\n`);
        activeRes.end();
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/cloud/sessions/sess_mock_1/events') {
      sseConnections += 1;
      lastEventIdSeen = String(req.headers['last-event-id'] || '');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (sseConnections === 1) {
        // Emit thinking then prematurely close to simulate a gateway cutoff!
        res.write(`id: 10\nevent: agent.thinking\ndata: ${JSON.stringify({ id: 'evt_10', type: 'agent.thinking', thinking: 'planning...' })}\n\n`);
        res.end();
        return;
      }
      // On reconnect #2, keep stream open, emit custom_tool_use + requires_action, and wait for tool_result.
      activeRes = res;
      res.write(`id: 20\nevent: agent.custom_tool_use\ndata: ${JSON.stringify({ id: 'evt_20', type: 'agent.custom_tool_use', name: 'opendesign_project_write', input: { action: 'create', title: 'Neon' } })}\n\n`);
      res.write(`id: 21\nevent: session.status_idle\ndata: ${JSON.stringify({ id: 'evt_21', type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: ['evt_20'] } })}\n\n`);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise<{
    endpoint: string;
    close: () => Promise<void>;
    stats: () => { sseConnections: number; lastEventIdSeen: string; postedEvents: any[] };
  }>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        endpoint: `http://127.0.0.1:${port}/api/v1/cloud`,
        close: () => new Promise(r => server.close(() => r())),
        stats: () => ({ sseConnections, lastEventIdSeen, postedEvents }),
      });
    });
  });
}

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
      {
        endpoint: mock.endpoint,
        authType: 'bearer',
        secret: 'pt-test-secret',
        protocol: probe.protocol,
      },
      {
        runId: 'run_native_1',
        chatId: 'chat_1',
        engine: 'qoder-cloud',
        model: 'fast',
        prompt: 'Build a fun neon pinball game',
        instructions: 'Always use opendesign tools.',
        dynamicTools: [
          {
            type: 'function',
            name: 'opendesign_project_write',
            description: 'Create or update a project',
            inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
          },
        ],
        permissionMode: 'auto',
      },
      {
        onEvent: ev => {
          events.push(ev);
        },
        onToolCall: async req => {
          toolCalls.push({ tool: req.tool, arguments: req.arguments });
          return {
            ok: true,
            contentItems: [{ type: 'inputText', text: 'PROJECT_CREATED_OK' }],
          };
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

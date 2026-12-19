import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import type { Redis } from 'ioredis';
import { listGrantedCloudModels, listPublicCloudModels } from '../../gateway/cloud/pilot/models.ts';
import { InMemoryAuthCache, InMemoryAuthStore } from '../../src/auth/index.ts';
import { issuePilotTurnTokens, refreshPilotTurnTokens } from '../../src/auth/pilot-turn-grants.ts';
import { createDbHandle } from '../../src/db/client.ts';
import type { Database } from '../../src/db/client.ts';
import type { StoragePort } from '../../src/contracts/storage.ts';
import { createApiApp, type ApiEventBusPort, type ApiQueuesPort } from '../../src/entrypoints/api.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { HotTextCache, RateLimiter, RedisEventBus } from '../../src/infra/redis.ts';
import { StorageService } from '../../src/infra/storage.ts';
import { McpToolDispatcher } from '../../src/mcp/tool-dispatcher.ts';
import { createPerRequestMcpServer } from '../../src/mcp/server.ts';
import {
  METRICS_CONTENT_TYPE,
  beginHttpInFlight,
  collectBullMqQueueMetrics,
  instrumentBullMqWorker,
  isMetricsScrapeAuthorized,
  metricsRegistry,
  normalizeHttpRouteLabel,
  normalizeMcpToolLabel,
  observePilotRequest,
  bullMqJobWaitSeconds,
  normalizeBullMqQueueLabel,
  recordMcpToolCall,
  recordSuperAgentTurn,
  renderPrometheusMetrics,
  resetMetricsForTests,
  runWithBullMqJobDuration,
  trackPilotSseStream,
  type BullMqQueueCollectorTarget,
} from '../../src/observability/metrics.ts';
import { observeBullMqJobWait } from '../../src/observability/bullmq-job-wait.ts';
import { InMemoryMcpSessionStore } from '../../src/mcp/http-transport.ts';
import { startWorkerMetricsServer } from '../../src/workers/worker.ts';
import { QUEUE_NAMES } from '../../src/contracts/jobs.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';
import type { PilotTurnClaims } from '../../src/auth/pilot-turn-token.ts';
import type { PilotClient } from '@powerformer-internal/pilot-sdk';

function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'development',
    WORKER_ROLE: 'api',
    APP_PRODUCT: 'opengame',
    AUTH_MODE: 'dev',
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    S3_ENDPOINT: 'http://127.0.0.1:9000',
    S3_BUCKET: 'openmotion',
    ...overrides,
  };
}

async function allocateFreeTcpPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close();
        reject(new Error('Failed to allocate free TCP port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function getMetricValue(
  name: string,
  expectedLabels: Record<string, string> = {},
): Promise<number | undefined> {
  const families = await metricsRegistry.getMetricsAsJSON();
  const family = families.find((f) => f.name === name);
  if (!family) return undefined;
  const match = family.values.find((entry) =>
    Object.entries(expectedLabels).every(([k, v]) => entry.labels[k] === v),
  );
  return match?.value;
}

describe('OPEND-6492 Prometheus observability metrics', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    resetMetricsForTests();
  });

  after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('exposes a zero baseline and bounds all Super Agent turn labels even for unexpected codes', async () => {
    const name = 'opengame_super_agent_turns_total';
    const before = await renderPrometheusMetrics();
    assert.ok(before.includes(`${name}{studio="game",outcome="timeout",reason="timeout"} 0\n`));
    const marker = 'synthetic-private-marker';
    const text = `Cookie: ${marker}\n/private/${'x'.repeat(50_000)}`;
    for (const value of [text, 'constructor', '__proto__']) recordSuperAgentTurn(value, value);
    for (const studio of ['game', 'design', 'motion', 'super_agent']) recordSuperAgentTurn(studio, 'COMPLETED');
    const after = await renderPrometheusMetrics();
    assert.ok(!after.includes(marker));
    const series = (body: string) => body.split('\n').filter(line => line.startsWith(name + '{'));
    assert.equal(series(after).length, series(before).length);
    assert.ok(after.includes(`${name}{studio="none",outcome="failed",reason="other"} 3\n`));
    for (const studio of ['game', 'design', 'motion', 'super_agent']) {
      assert.ok(after.includes(`${name}{studio="${studio}",outcome="completed",reason="none"} 1\n`));
    }
  });

  it('validates WORKER_METRICS_PORT config defaulting to 9090 and allowing 0 to disable', () => {
    const def = parseConfig(baseEnv());
    assert.equal(def.WORKER_METRICS_PORT, 9090);

    const disabled = parseConfig(baseEnv({ WORKER_METRICS_PORT: '0' }));
    assert.equal(disabled.WORKER_METRICS_PORT, 0);

    const custom = parseConfig(baseEnv({ WORKER_METRICS_PORT: '9191' }));
    assert.equal(custom.WORKER_METRICS_PORT, 9191);

    assert.throws(() => parseConfig(baseEnv({ WORKER_METRICS_PORT: '-1' })));
    assert.throws(() => parseConfig(baseEnv({ WORKER_METRICS_PORT: '70000' })));
  });

  it('restricts GET /metrics to internal/loopback scrapes (or METRICS_AUTH_TOKEN) and records HTTP RED metrics', async () => {
    const runtimeRoot = await mkdtemp(path.join(tmpdir(), 'og-metrics-api-'));
    tempDirs.push(runtimeRoot);

    const config = parseConfig(
      baseEnv({
        AUTH_MODE: 'oidc',
        APP_PUBLIC_ORIGIN: 'https://opengame.example.com',
        OIDC_ISSUER: 'https://idp.example.com',
        OIDC_CLIENT_ID: 'client-id',
        OIDC_CLIENT_SECRET: 'client-secret',
        OIDC_REDIRECT_URI: 'https://opengame.example.com/auth/callback',
        SESSION_SECRET: 's'.repeat(64),
      }),
    );

    const { app } = createApiApp({
      config,
      db: {} as unknown as Database,
      storage: {} as unknown as StoragePort,
      queues: {} as unknown as ApiQueuesPort,
      eventBus: {
        publish: async () => 0,
        subscribe: async () => async () => {},
        checkHealth: async () => true,
      } as unknown as ApiEventBusPort,
      authStore: new InMemoryAuthStore(),
      authCache: new InMemoryAuthCache(),
      mcpSessionStore: new InMemoryMcpSessionStore(),
      runtimeRoot,
      disableWelcomeBootstrap: true,
    });

    const liveRes = await app.request('http://opengame.example.com/api/health/live');
    assert.equal(liveRes.status, 200);

    const unknownApiRes = await app.request(
      'http://opengame.example.com/api/projects/00000000-0000-0000-0000-000000000099/unknown-subresource',
    );
    assert.equal(unknownApiRes.status, 401);

    // Public-origin and proxy-forwarded requests to /metrics must be rejected.
    const publicHostRes = await app.request('http://opengame.example.com/metrics');
    assert.equal(publicHostRes.status, 403);

    for (const [headerName, headerValue] of [
      ['x-forwarded-for', '203.0.113.10'],
      ['x-forwarded-for', '127.0.0.1'],
      ['x-forwarded-host', 'opengame.example.com'],
      ['x-real-ip', '203.0.113.10'],
      ['forwarded', 'for=203.0.113.10;proto=https'],
    ] as const) {
      const forwardedRes = await app.request('http://127.0.0.1:4173/metrics', {
        headers: { [headerName]: headerValue },
      });
      assert.equal(forwardedRes.status, 403, `expected 403 when ${headerName} is present`);
    }

    // Direct cluster pod IP and cluster-internal Service DNS scrapes succeed out of the box.
    const podIpRes = await app.request('http://10.244.1.5:4173/metrics');
    assert.equal(podIpRes.status, 200);

    const svcRes = await app.request('http://openmotion-api.openmotion.svc.cluster.local/metrics');
    assert.equal(svcRes.status, 200);

    const loopbackMetricsRes = await app.request('http://127.0.0.1:4173/metrics');
    assert.equal(loopbackMetricsRes.status, 200);
    assert.equal(loopbackMetricsRes.headers.get('content-type'), METRICS_CONTENT_TYPE);
    assert.equal(loopbackMetricsRes.headers.get('cache-control'), 'no-store');

    const body = await loopbackMetricsRes.text();
    assert.ok(body.includes('process_cpu_'), 'expected default Node.js process metrics');
    assert.ok(body.includes('opengame_http_requests_total'));
    assert.ok(body.includes('opengame_http_request_duration_seconds'));
    assert.ok(body.includes('opengame_http_in_flight'));

    // In-flight gauge should be back to 0 (no leaked requests) except the current scrape already running or completed:
    // Re-check via registry directly after await.
    assert.equal(await getMetricValue('opengame_http_in_flight'), 0);
    assert.equal(
      await getMetricValue('opengame_http_requests_total', {
        method: 'GET',
        route: '/api/health/live',
        status: '200',
      }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_http_requests_total', {
        method: 'GET',
        route: '/api/projects/*',
        status: '401',
      }),
      1,
    );
    // Arbitrary UUIDs must never leak into route labels.
    assert.ok(!body.includes('00000000-0000-0000-0000-000000000099'));

    // Route normalizer bounds arbitrary unmatched paths.
    assert.equal(normalizeHttpRouteLabel('/*', '/some/random/id/12345', 404), 'unmatched');
    assert.equal(normalizeHttpRouteLabel('/*', '/share/game/xyz', 200), '/share/*');
    assert.equal(normalizeHttpRouteLabel('/api/projects/:id', '/api/projects/abc', 200), '/api/projects/:id');

    const end1 = beginHttpInFlight();
    assert.equal(await getMetricValue('opengame_http_in_flight'), 1);
    end1();
    end1(); // idempotent
    assert.equal(await getMetricValue('opengame_http_in_flight'), 0);

    // Direct socket remoteAddress check rejects public sockets even with spoofed Host header.
    assert.equal(
      isMetricsScrapeAuthorized({
        headers: new Headers({ host: '127.0.0.1:4173' }),
        requestUrl: 'http://127.0.0.1:4173/metrics',
        remoteAddress: '198.51.100.42',
      }),
      false,
    );
    assert.equal(
      isMetricsScrapeAuthorized({
        headers: new Headers({ host: '10.244.1.5:4173' }),
        requestUrl: 'http://10.244.1.5:4173/metrics',
        remoteAddress: '::ffff:10.244.0.9',
      }),
      true,
    );
  });

  it('allows authenticated GET /metrics via METRICS_AUTH_TOKEN even through public proxy headers', async () => {
    const runtimeRoot = await mkdtemp(path.join(tmpdir(), 'og-metrics-token-'));
    tempDirs.push(runtimeRoot);

    const config = parseConfig(
      baseEnv({
        METRICS_AUTH_TOKEN: 'metrics-secret-token-value',
      }),
    );
    const { app } = createApiApp({
      config,
      db: {} as unknown as Database,
      storage: {} as unknown as StoragePort,
      queues: {} as unknown as ApiQueuesPort,
      eventBus: {
        publish: async () => 0,
        subscribe: async () => async () => {},
        checkHealth: async () => true,
      } as unknown as ApiEventBusPort,
      authStore: new InMemoryAuthStore(),
      authCache: new InMemoryAuthCache(),
      mcpSessionStore: new InMemoryMcpSessionStore(),
      runtimeRoot,
      disableWelcomeBootstrap: true,
    });

    const denied = await app.request('http://opengame.example.com/metrics', {
      headers: {
        'x-forwarded-for': '203.0.113.10',
        authorization: 'Bearer wrong-token',
      },
    });
    assert.equal(denied.status, 403);

    const allowed = await app.request('http://opengame.example.com/metrics', {
      headers: {
        'x-forwarded-for': '203.0.113.10',
        'x-forwarded-host': 'opengame.example.com',
        authorization: 'Bearer metrics-secret-token-value',
      },
    });
    assert.equal(allowed.status, 200);
  });

  it('tracks Pilot grant token issue & refresh metrics plus OAuth client error cases', async () => {
    const store = new InMemoryAuthStore();
    const secret = 'grant-secret-' + 'a'.repeat(48);
    const claims: PilotTurnClaims = {
      workspaceId: '00000000-0000-4000-8000-000000000001',
      userId: '00000000-0000-4000-8000-000000000002',
      chatId: 'chat-1',
      turnId: 'og-turn:chat-1:req-1',
    };

    const issued = await issuePilotTurnTokens(store, secret, claims, 600);
    assert.ok(issued.accessToken);
    assert.ok(issued.refreshToken);
    assert.equal(
      await getMetricValue('opengame_pilot_grant_tokens_total', { op: 'issue', outcome: 'ok' }),
      1,
    );

    const refreshed = await refreshPilotTurnTokens(store, secret, issued.refreshToken, async () => true);
    assert.notEqual(refreshed.refreshToken, issued.refreshToken);
    assert.equal(
      await getMetricValue('opengame_pilot_grant_tokens_total', { op: 'refresh', outcome: 'ok' }),
      1,
    );

    await assert.rejects(() =>
      refreshPilotTurnTokens(store, secret, 'not-a-valid-token', async () => true),
    );
    assert.equal(
      await getMetricValue('opengame_pilot_grant_tokens_total', { op: 'refresh', outcome: 'error' }),
      1,
    );

    // Verify POST /oauth/token Pilot client secret mismatch records refresh error too
    const runtimeRoot = await mkdtemp(path.join(tmpdir(), 'og-metrics-oauth-'));
    tempDirs.push(runtimeRoot);
    const config = parseConfig(
      baseEnv({
        SESSION_SECRET: 'z'.repeat(64),
        PILOT_OAUTH_CLIENT_ID: 'pilot-client',
        PILOT_OAUTH_CLIENT_SECRET: 'pilot-secret-' + 'x'.repeat(32),
      }),
    );
    const { app } = createApiApp({
      config,
      db: {} as unknown as Database,
      storage: {} as unknown as StoragePort,
      queues: {} as unknown as ApiQueuesPort,
      eventBus: {
        publish: async () => 0,
        subscribe: async () => async () => {},
        checkHealth: async () => true,
      } as unknown as ApiEventBusPort,
      authStore: store,
      authCache: new InMemoryAuthCache(),
      mcpSessionStore: new InMemoryMcpSessionStore(),
      runtimeRoot,
      disableWelcomeBootstrap: true,
    });

    const badAuthRes = await app.request('http://127.0.0.1:3000/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'pilot-client',
        client_secret: 'wrong-secret',
        refresh_token: refreshed.refreshToken,
      }),
    });
    assert.equal(badAuthRes.status, 401);
    assert.equal(
      await getMetricValue('opengame_pilot_grant_tokens_total', { op: 'refresh', outcome: 'error' }),
      2,
    );
  });

  it('tracks Pilot SSE helper outcomes and Pilot model/request metrics', async () => {
    const s1 = trackPilotSseStream();
    assert.equal(await getMetricValue('opengame_pilot_sse_active_streams'), 1);
    s1('completed');
    s1('error'); // idempotent
    assert.equal(await getMetricValue('opengame_pilot_sse_active_streams'), 0);
    assert.equal(await getMetricValue('opengame_pilot_sse_streams_total', { outcome: 'completed' }), 1);

    const s2 = trackPilotSseStream();
    s2('aborted');
    assert.equal(await getMetricValue('opengame_pilot_sse_active_streams'), 0);
    assert.equal(await getMetricValue('opengame_pilot_sse_streams_total', { outcome: 'aborted' }), 1);

    await observePilotRequest('send_input', async () => 'sent');
    await assert.rejects(() =>
      observePilotRequest('send_input', async () => {
        throw new Error('timeout');
      }),
    );
    assert.equal(await getMetricValue('opengame_pilot_requests_total', { op: 'send_input', outcome: 'ok' }), 1);
    assert.equal(await getMetricValue('opengame_pilot_requests_total', { op: 'send_input', outcome: 'error' }), 1);

    const grantedModels = await listGrantedCloudModels({
      listModels: async () => ({
        models: [{ provider: 'openai', id: 'gpt-5', label: 'GPT-5', default: true }],
      }),
    } as unknown as PilotClient);
    assert.equal(grantedModels.length, 1);
    assert.equal(
      await getMetricValue('opengame_pilot_requests_total', { op: 'list_models', outcome: 'ok' }),
      1,
    );

    // Public listPublicCloudModels error path with mocked fetch
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
    try {
      await listPublicCloudModels({
        retryOnColdStart: false,
        env: { PILOT_URLS: 'http://127.0.0.1:19999' },
      });
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.equal(
      await getMetricValue('opengame_pilot_requests_total', { op: 'list_models', outcome: 'error' }),
      1,
    );
  });

  it('records MCP tool callback count & duration with bounded tool labels and honors skipMcpToolTracking', async () => {
    assert.equal(normalizeMcpToolLabel('totally_arbitrary_user_tool_12345'), 'unknown');
    assert.equal(normalizeMcpToolLabel('openmotion_get_project'), 'openmotion_get_project');

    const config = parseConfig(baseEnv());
    const dispatcher = new McpToolDispatcher(config, {
      projects: {
        getProject: async () => ({ projects: [], nextOffset: null, total: 0 }),
      } as unknown as ConstructorParameters<typeof McpToolDispatcher>[1]['projects'],
    });

    const auth: AuthContext = {
      userId: '00000000-0000-4000-8000-000000000010',
      workspaceId: '00000000-0000-4000-8000-000000000020',
      role: 'owner',
      authMethod: 'pat',
      authMode: 'dev',
      scopes: ['mcp:tools', 'projects:read'],
    };

    const okResult = await dispatcher.dispatch('openmotion_get_project', {}, {
      auth,
      supportsMcpAppsUi: false,
    });
    assert.notEqual(okResult.isError, true);
    assert.equal(
      await getMetricValue('opengame_mcp_tool_calls_total', {
        tool: 'openmotion_get_project',
        outcome: 'ok',
      }),
      1,
    );

    // skipMcpToolTracking (used by /motion-api/phase1/call) must NOT pollute /mcp metrics
    await dispatcher.dispatch('openmotion_get_project', {}, {
      auth,
      supportsMcpAppsUi: false,
      skipMcpToolTracking: true,
    });
    assert.equal(
      await getMetricValue('opengame_mcp_tool_calls_total', {
        tool: 'openmotion_get_project',
        outcome: 'ok',
      }),
      1,
    );

    // Unknown tool returns NOT_FOUND error and normalizes label to 'unknown'
    const errResult = await dispatcher.dispatch('nonexistent_evil_tool_xyz', {}, {
      auth,
      supportsMcpAppsUi: false,
    });
    assert.equal(errResult.isError, true);
    assert.equal(
      await getMetricValue('opengame_mcp_tool_calls_total', {
        tool: 'unknown',
        outcome: 'error',
      }),
      1,
    );

    // createPerRequestMcpServer hostedOpenGame constructs cleanly with instrumented handlers
    const mcpServer = createPerRequestMcpServer({
      dispatcher,
      auth,
      sessionState: null,
      publicOrigin: 'https://opengame.example.com',
      hostedOpenGame: true,
    });
    assert.ok(mcpServer);

    recordMcpToolCall({ tool: 'opendesign_verify', outcome: 'ok', durationSeconds: 0.12 });
    const text = await renderPrometheusMetrics();
    assert.ok(text.includes('opengame_mcp_tool_call_duration_seconds_count{tool="opendesign_verify",outcome="ok"} 1'));
  });

  it('exposes worker-media HTTP /metrics + /healthz server and records BullMQ queue & job metrics', async () => {
    // Port 0 disables worker metrics HTTP server cleanly in tests
    const disabled = await startWorkerMetricsServer({
      host: '127.0.0.1',
      port: 0,
      role: 'media',
      workerId: 'media-disabled',
    });
    assert.equal(disabled, null);

    const nowMs = Date.now();
    const fakeQueue: BullMqQueueCollectorTarget = {
      name: QUEUE_NAMES.mediaIngest,
      async getJobCounts() {
        return { waiting: 3, active: 2, delayed: 1, failed: 4 };
      },
      async getWaiting() {
        return [{ timestamp: nowMs - 15_000 }];
      },
    };
    const stallingQueue: BullMqQueueCollectorTarget = {
      name: QUEUE_NAMES.blobGc,
      async getJobCounts() {
        throw new Error('Redis blip');
      },
      async getWaiting() {
        return [];
      },
    };

    const port = await allocateFreeTcpPort();
    const handle = await startWorkerMetricsServer({
      host: '127.0.0.1',
      port,
      role: 'media',
      workerId: 'media-test-1',
      queues: [fakeQueue, stallingQueue],
    });
    assert.ok(handle);

    try {
      const healthRes = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { ok: boolean; role: string; workerId: string };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.role, 'media');
      assert.equal(healthJson.workerId, 'media-test-1');

      const notFoundRes = await fetch(`http://127.0.0.1:${handle.port}/other`);
      assert.equal(notFoundRes.status, 404);

      // Worker event & duration instrumentation
      const emitter = new EventEmitter();
      instrumentBullMqWorker(
        QUEUE_NAMES.mediaIngest,
        emitter as unknown as Parameters<typeof instrumentBullMqWorker>[1],
      );
      emitter.emit('completed');
      emitter.emit('failed');
      emitter.emit('stalled');

      await runWithBullMqJobDuration(QUEUE_NAMES.mediaIngest, async () => 'done');
      await assert.rejects(() =>
        runWithBullMqJobDuration(QUEUE_NAMES.mediaIngest, async () => {
          throw new Error('boom');
        }),
      );
      // Cooperative BullMQ DelayedError must NOT increment failed duration bucket
      await assert.rejects(() =>
        runWithBullMqJobDuration(QUEUE_NAMES.renderExport, async () => {
          const err = new Error('yielded');
          err.name = 'DelayedError';
          throw err;
        }),
      );

      const forwardedWorkerMetricsRes = await fetch(`http://127.0.0.1:${handle.port}/metrics`, {
        headers: { 'x-forwarded-for': '203.0.113.10' },
      });
      assert.equal(forwardedWorkerMetricsRes.status, 403);

      const metricsRes = await fetch(`http://127.0.0.1:${handle.port}/metrics`);
      assert.equal(metricsRes.status, 200);
      assert.equal(metricsRes.headers.get('content-type'), METRICS_CONTENT_TYPE);
      const metricsText = await metricsRes.text();

      assert.ok(metricsText.includes('opengame_bullmq_queue_jobs{queue="media-ingest",state="waiting"} 3'));
      assert.ok(metricsText.includes('opengame_bullmq_queue_jobs{queue="media-ingest",state="active"} 2'));
      assert.ok(metricsText.includes('opengame_bullmq_queue_jobs{queue="media-ingest",state="delayed"} 1'));
      assert.ok(metricsText.includes('opengame_bullmq_queue_jobs{queue="media-ingest",state="failed"} 4'));
      assert.ok(metricsText.includes('opengame_bullmq_oldest_waiting_seconds{queue="media-ingest"}'));
      assert.ok(metricsText.includes('opengame_bullmq_jobs_completed_total{queue="media-ingest"} 1'));
      assert.ok(metricsText.includes('opengame_bullmq_jobs_failed_total{queue="media-ingest"} 1'));
      assert.ok(metricsText.includes('opengame_bullmq_jobs_stalled_total{queue="media-ingest"} 1'));
      assert.ok(metricsText.includes('opengame_bullmq_job_duration_seconds_count{queue="media-ingest",outcome="completed"} 1'));
      assert.ok(metricsText.includes('opengame_bullmq_job_duration_seconds_count{queue="media-ingest",outcome="failed"} 1'));
      assert.ok(!metricsText.includes('opengame_bullmq_job_duration_seconds_count{queue="render-export",outcome="failed"}'));

      // Deterministic oldest waiting calculation + timeout resilience
      await collectBullMqQueueMetrics([
        {
          name: QUEUE_NAMES.mediaGenerate,
          getJobCounts: async () => ({ waiting: 1, active: 0, delayed: 0, failed: 0 }),
          getWaiting: async () => [{ timestamp: 1_000_000 }],
        },
        {
          name: QUEUE_NAMES.blobGc,
          getJobCounts: () => new Promise(() => {}),
          getWaiting: () => new Promise(() => {}),
        },
      ], { nowMs: 1_042_000, timeoutMs: 20 });
      assert.equal(
        await getMetricValue('opengame_bullmq_oldest_waiting_seconds', { queue: 'media-generate' }),
        42,
      );
    } finally {
      await handle.close();
    }
  });

  it('records a per-queue BullMQ job wait histogram from enqueue (+delay) to first worker claim', async () => {
    const enqueuedAt = 1_700_000_000_000;
    const recordBullMqJobWait = (queue: string, job: Parameters<typeof observeBullMqJobWait>[2]) =>
      observeBullMqJobWait(bullMqJobWaitSeconds, normalizeBullMqQueueLabel(queue), job);
    // Immediate job claimed 1.5s after enqueue.
    assert.equal(
      recordBullMqJobWait(QUEUE_NAMES.mediaGenerate, {
        timestamp: enqueuedAt,
        delay: 0,
        processedOn: enqueuedAt + 1_500,
        attemptsStarted: 1,
        attemptsMade: 0,
      }),
      1.5,
    );
    // Promoted delayed job: BullMQ zeroes job.delay, so opts.delay is subtracted (wait 4s, not 64s).
    assert.equal(
      recordBullMqJobWait(QUEUE_NAMES.blobGc, {
        timestamp: enqueuedAt,
        delay: 0,
        opts: { delay: 60_000 },
        processedOn: enqueuedAt + 64_000,
        attemptsStarted: 1,
      }),
      4,
    );
    // Saturated render queue: 8 minutes of waiting lands below the 450s+ buckets.
    assert.equal(
      recordBullMqJobWait(QUEUE_NAMES.renderExport, {
        timestamp: enqueuedAt,
        processedOn: enqueuedAt + 480_000,
        attemptsStarted: 1,
      }),
      480,
    );
    // Producer clock ahead of the worker clamps to zero rather than going negative.
    assert.equal(
      recordBullMqJobWait(QUEUE_NAMES.mediaIngest, {
        timestamp: enqueuedAt + 2_000,
        processedOn: enqueuedAt,
        attemptsStarted: 1,
      }),
      0,
    );
    // Retries, stalled re-claims and cooperative yields are excluded.
    assert.equal(
      recordBullMqJobWait(QUEUE_NAMES.mediaIngest, {
        timestamp: enqueuedAt,
        processedOn: enqueuedAt + 30_000,
        attemptsStarted: 2,
        attemptsMade: 1,
      }),
      null,
    );
    assert.equal(
      recordBullMqJobWait(QUEUE_NAMES.mediaIngest, { timestamp: enqueuedAt, processedOn: enqueuedAt + 1, attemptsMade: 1 }),
      null,
    );
    assert.equal(recordBullMqJobWait(QUEUE_NAMES.mediaIngest, {}), null);
    // Unknown queue names collapse to a bounded label; processedOn falls back to the supplied clock.
    // Workers record the wait from BullMQ's `active` event; unknown queue names collapse to a bounded label.
    const emitter = new EventEmitter();
    instrumentBullMqWorker('job-id-123', emitter as unknown as Parameters<typeof instrumentBullMqWorker>[1]);
    emitter.emit('active', { timestamp: Date.now() - 250, processedOn: Date.now(), attemptsStarted: 1 });

    const text = await renderPrometheusMetrics();
    assert.match(text, /# TYPE opengame_bullmq_job_wait_seconds histogram/);
    assert.ok(text.includes('opengame_bullmq_job_wait_seconds_bucket{le="1",queue="media-generate"} 0'));
    assert.ok(text.includes('opengame_bullmq_job_wait_seconds_bucket{le="2.5",queue="media-generate"} 1'));
    assert.ok(text.includes('opengame_bullmq_job_wait_seconds_bucket{le="5",queue="blob-gc"} 1'));
    assert.ok(text.includes('opengame_bullmq_job_wait_seconds_bucket{le="300",queue="render-export"} 0'));
    assert.ok(text.includes('opengame_bullmq_job_wait_seconds_bucket{le="600",queue="render-export"} 1'));
    assert.ok(text.includes('opengame_bullmq_job_wait_seconds_count{queue="media-ingest"} 1'));
    assert.ok(text.includes('opengame_bullmq_job_wait_seconds_count{queue="unknown"} 1'));
    const labelSets = new Set(
      [...text.matchAll(/^opengame_bullmq_job_wait_seconds_count\{([^}]*)\}/gm)].map((match) => match[1]),
    );
    for (const labels of labelSets) assert.match(labels, /^queue="[a-z-]+"$/);
    assert.equal(labelSets.size, 5);
  });

  it('records PG, Redis, and S3 dependency operation counts and durations without double-counting', async () => {
    // 1) Redis helpers (HotTextCache, RateLimiter, RedisEventBus)
    const kv = new Map<string, string>();
    const fakeRedis = {
      get: async (key: string) => kv.get(key) ?? null,
      set: async (key: string, val: string) => {
        kv.set(key, val);
        return 'OK';
      },
      eval: async () => [1, 9, Date.now() + 1000, 0],
      ping: async () => {
        throw new Error('redis down');
      },
    } as unknown as Redis;

    const hotCache = new HotTextCache(fakeRedis);
    const sha = 'a'.repeat(64);
    await hotCache.setText(sha, 'hello');
    assert.equal(await hotCache.getText(sha), 'hello');
    // Invalid sha throws before touching Redis metrics
    await assert.rejects(() => hotCache.getText('bad-sha'));

    const rl = new RateLimiter(fakeRedis);
    await rl.consume('bucket-1', 10, 1000, 1);

    // EventBus subscribe/publish/checkHealth using prototype without connecting to real Redis
    const fakeSub = Object.assign(new EventEmitter(), {
      subscribe: async () => 1,
      unsubscribe: async () => 0,
      quit: async () => 'OK',
    });
    const fakePub = {
      publish: async () => 1,
      ping: async () => 'PONG',
      quit: async () => 'OK',
    };
    const fakeBus = Object.create(RedisEventBus.prototype) as RedisEventBus;
    Object.assign(fakeBus, {
      pub: fakePub,
      sub: fakeSub,
      channels: new Map(),
    });
    const unsub = await fakeBus.subscribe('om:job:00000000-0000-4000-8000-000000000001', () => {});
    await fakeBus.publish('om:job:00000000-0000-4000-8000-000000000001', { ok: true });
    assert.equal(await fakeBus.checkHealth(), true);
    await unsub();

    // Also verify error metric on Redis failure
    await assert.rejects(() => fakeRedis.ping());
    const rlError = new RateLimiter({
      eval: async () => {
        throw new Error('eval failed');
      },
    } as unknown as Redis);
    await assert.rejects(() => rlError.consume('b', 5, 1000, 1));

    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 'redis', op: 'set_text', outcome: 'ok' }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 'redis', op: 'get_text', outcome: 'ok' }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', {
        dep: 'redis',
        op: 'rate_limit_consume',
        outcome: 'ok',
      }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', {
        dep: 'redis',
        op: 'rate_limit_consume',
        outcome: 'error',
      }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 'redis', op: 'publish', outcome: 'ok' }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 'redis', op: 'subscribe', outcome: 'ok' }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 'redis', op: 'unsubscribe', outcome: 'ok' }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 'redis', op: 'ping', outcome: 'ok' }),
      1,
    );

    // 2) S3 StorageService (including normal 404 headObject and 412 putBlobIfAbsent as outcome='ok')
    const storage = new StorageService({
      bucket: 'test-bucket',
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:9000',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
    });
    let s3Mode: 'ok' | '404' | '412' | '500' = 'ok';
    (storage.internalClient as unknown as { send: (cmd: unknown) => Promise<unknown> }).send = async () => {
      if (s3Mode === '404') {
        throw Object.assign(new Error('Not Found'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
      }
      if (s3Mode === '412') {
        throw Object.assign(new Error('Precondition Failed'), { $metadata: { httpStatusCode: 412 } });
      }
      if (s3Mode === '500') {
        throw new Error('S3 outage');
      }
      return { ETag: '"abc"' };
    };

    await storage.putObject('catalog/blobs/' + sha, Buffer.from('abc'), 'text/plain', 3);
    s3Mode = '404';
    assert.equal(await storage.headObject('catalog/blobs/' + sha), null);
    assert.equal(await storage.getObjectStreamIfExists('catalog/blobs/' + sha), null);
    s3Mode = '412';
    assert.deepEqual(await storage.putBlobIfAbsent('catalog/blobs/' + sha, Buffer.from('abc'), 'text/plain', '*'), {
      uploaded: false,
    });
    s3Mode = '500';
    await assert.rejects(() => storage.deleteObject('catalog/blobs/' + sha));
    storage.close();

    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 's3', op: 'put_object', outcome: 'ok' }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 's3', op: 'head_object', outcome: 'ok' }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', {
        dep: 's3',
        op: 'get_object_stream',
        outcome: 'ok',
      }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', {
        dep: 's3',
        op: 'get_object_stream',
        outcome: 'error',
      }),
      undefined,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', {
        dep: 's3',
        op: 'put_blob_if_absent',
        outcome: 'ok',
      }),
      1,
    );
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', {
        dep: 's3',
        op: 'delete_object',
        outcome: 'error',
      }),
      1,
    );

    // 3) PG createDbHandle pool instrumentation + healthcheck without double-count
    const dbHandle = createDbHandle({ connectionString: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion' });
    const fakePgClient = {
      query: async (_sql: string) => ({ rows: [{ '?column?': 1 }] }),
      release: () => {},
    };
    (dbHandle.pool as unknown as { connect: () => Promise<typeof fakePgClient> }).connect = async () => {
      (dbHandle.pool as unknown as EventEmitter).emit('connect', fakePgClient);
      return fakePgClient;
    };

    assert.equal(await dbHandle.checkHealth(), true);
    const connected = await dbHandle.pool.connect();
    await connected.query('SELECT * FROM projects');
    connected.release();

    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', {
        dep: 'pg',
        op: 'healthcheck',
        outcome: 'ok',
      }),
      1,
    );
    // Must not double-count 'select' on checkHealth()
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', { dep: 'pg', op: 'select', outcome: 'ok' }),
      1,
    );

    // Test failed pool.connect() records healthcheck error
    (dbHandle.pool as unknown as { connect: () => Promise<never> }).connect = async () => {
      throw new Error('pg connection refused');
    };
    await assert.rejects(() => dbHandle.checkHealth());
    assert.equal(
      await getMetricValue('opengame_dependency_operations_total', {
        dep: 'pg',
        op: 'healthcheck',
        outcome: 'error',
      }),
      1,
    );
    await dbHandle.close().catch(() => {});
  });

  it('wires k8s NetworkPolicy and worker manifests for refly-observability scraping on port 9090', async () => {
    const [netPol, mediaDeploy, renderDeploy, workerServices, kustomization] = await Promise.all([
      readFile(path.resolve('deploy/k8s/networkpolicy.yaml'), 'utf8'),
      readFile(path.resolve('deploy/k8s/worker-media-deployment.yaml'), 'utf8'),
      readFile(path.resolve('deploy/k8s/worker-render-deployment.yaml'), 'utf8'),
      readFile(path.resolve('deploy/k8s/worker-metrics-services.yaml'), 'utf8'),
      readFile(path.resolve('deploy/k8s/kustomization.yaml'), 'utf8'),
    ]);

    assert.match(netPol, /name:\s*openmotion-api[\s\S]*?kubernetes\.io\/metadata\.name:\s*refly-observability[\s\S]*?port:\s*4173/);
    assert.match(netPol, /name:\s*openmotion-worker-media[\s\S]*?kubernetes\.io\/metadata\.name:\s*refly-observability[\s\S]*?port:\s*9090/);
    assert.match(netPol, /name:\s*openmotion-worker-render[\s\S]*?kubernetes\.io\/metadata\.name:\s*refly-observability[\s\S]*?port:\s*9090/);

    for (const yaml of [mediaDeploy, renderDeploy, workerServices]) {
      assert.match(yaml, /prometheus\.io\/scrape:\s*"true"/);
      assert.match(yaml, /prometheus\.io\/port:\s*"9090"/);
      assert.match(yaml, /prometheus\.io\/path:\s*"\/metrics"/);
      assert.match(yaml, /9090/);
    }
    assert.match(kustomization, /worker-metrics-services\.yaml/);
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractPilotMediaGenerationEvents,
  recordPilotMediaJobModels,
} from '../../gateway/cloud/pilot/media-tracking.ts';
import type { CloudBridgeGenerationFinishedEvent } from '../../shared/cloud-tracking-bridge.ts';
import { createCloudTracking } from '../../src/cloud-tracking.ts';
import { validateV2Event } from '../../tracking/v2/contract.ts';

test('Pilot conversation outputs do not inherit an earlier game card', () => {
  const [event] = extractPilotMediaGenerationEvents({
    chatId: 'chat-1',
    turnId: 'turn-image',
    callId: 'generate-tree',
    tool: 'generate_media',
    output: {
      kind: 'image',
      path: '/workspace/projects/_outputs/assets/tree.png',
      projectPath: 'assets/tree.png',
    },
    ok: true,
    durationMs: 300,
    boundProjects: [{ projectId: 'game-1', studio: 'game', access: 'ro' }],
    activeArtifacts: [{ kind: 'game-project', projectId: 'game-1' }],
  });
  assert.ok(event);
  assert.equal(event.workId, undefined);
  assert.equal(event.workType, 'none');
  assert.equal(event.studio, 'super_agent');
  assert.equal(event.turnId, 'turn-image');
});

test('Pilot wait_all preserves per-job mount attribution across project switches and repeated polls', () => {
  const model = { id: 'model', modality: '3d', state: 'completed', path: '/workspace/projects/old-game/assets/tree.glb' };
  const poll = (callId: string) => extractPilotMediaGenerationEvents({
    chatId: 'chat-1',
    callId,
    tool: 'opendesign_job_read',
    args: { action: 'wait_all', jobIds: ['model', 'poster', 'slide'] },
    output: {
      jobs: [
        model,
        { id: 'poster', modality: 'image', state: 'completed', path: '/workspace/projects/_outputs/assets/poster.png' },
        { id: 'slide', modality: 'image', state: 'completed', path: '/workspace/projects/deck-1/assets/slide.png' },
      ],
      job: model,
    },
    ok: true,
    durationMs: 100,
    boundProjects: [
      { projectId: 'deck-1', studio: 'design', scenario: 'deck', access: 'ro' },
      { projectId: 'game-2', studio: 'game', access: 'rw' },
    ],
    activeArtifacts: [],
    touchedGameIds: new Set(['game-2']),
  });
  const events = poll('wait-1');
  assert.deepEqual(events.map(event => [event.generationId, event.workType, event.workId]), [
    ['pilot:job:model', 'none', undefined],
    ['pilot:job:poster', 'none', undefined],
    ['pilot:job:slide', 'ppt', 'deck-1'],
  ]);
  assert.deepEqual(poll('wait-2').map(event => event.generationId), events.map(event => event.generationId));
});

test('an unbound explicit project ID cannot inherit the currently writable game', () => {
  const [event] = extractPilotMediaGenerationEvents({
    chatId: 'chat-1', turnId: 'turn-3', callId: 'poll-3', tool: 'opendesign_job_read',
    output: { job: { id: 'poster', projectId: 'deck-7', modality: 'image', state: 'completed', path: 'assets/hero.png' } },
    ok: true, durationMs: 300,
    boundProjects: [{ projectId: 'game-42', studio: 'game', access: 'rw' }],
    activeArtifacts: [], touchedGameIds: new Set(['game-42']),
  });
  assert.equal(event?.workType, 'none');
  assert.equal(event.workId, undefined);
});

test('Pilot counts each terminal attempt once and never infers retries from polls or tool arguments', () => {
  const first = { id: 'poster', modality: 'image', state: 'failed', errorCode: 'media_save_failed' };
  const retry = { ...first, state: 'completed', attemptNo: 2 };
  const events = extractPilotMediaGenerationEvents({
    chatId: 'chat', callId: 'batch', tool: 'opendesign_job_read',
    args: { action: 'wait_all', attemptNo: 7 },
    output: { jobs: [
      first, { ...retry, state: 'running' }, retry, first,
      ...[0, -1, 1.1, '3', null, Number.MAX_SAFE_INTEGER + 1].map(attemptNo => ({ ...first, attemptNo })),
      { ...first, id: 'sprite', errorCode: 'project_write_failed' },
    ], job: retry },
    ok: true, durationMs: 100, boundProjects: [], activeArtifacts: [],
  });
  assert.deepEqual(events.map(e => [e.generationId, e.attemptNo, e.outcome]), [
    ['pilot:job:poster', 1, 'failure'],
    ['pilot:job:poster', 2, 'success'],
    ['pilot:job:sprite', 1, 'failure'],
  ]);
  for (const event of [events[0], events[2]]) {
    assert.equal(event.failureStage, 'save');
    assert.equal(event.failureCode, 'storage_failed');
    assert.equal(event.upstreamErrorCode, undefined);
  }
});

test('OPEND-7004: Pilot preserves model_id across capability_run -> job_read and classifies reference_image_not_found / invalid_filename', () => {
  const knownModels = new Map<string, string>();
  recordPilotMediaJobModels({
    tool: 'opendesign_capability_run',
    args: { requestId: 'req-img-1', capabilityId: 'image-edit', model: 'opendesign:seedream-5.0' },
    output: { job: { id: 'job-img-1', state: 'queued' } },
    map: knownModels,
  });

  const [settledPoll] = extractPilotMediaGenerationEvents({
    chatId: 'chat-1',
    callId: 'poll-img-1',
    tool: 'opendesign_job_read',
    args: { action: 'wait_all', jobIds: ['job-img-1'] },
    output: {
      jobs: [{
        id: 'job-img-1',
        modality: 'image',
        capabilityId: 'image-edit',
        state: 'failed',
        errorCode: 'reference_image_not_found',
        error: 'Reference image assets/missing.png does not exist',
      }],
    },
    ok: true,
    durationMs: 250,
    boundProjects: [],
    activeArtifacts: [],
    knownModelsByJobId: knownModels,
  });

  assert.ok(settledPoll);
  assert.equal(settledPoll.modelId, 'seedream-5.0');
  assert.equal(settledPoll.failureStage, 'validation');
  assert.equal(settledPoll.failureCode, 'invalid_input');
  assert.equal(settledPoll.upstreamErrorCode, 'reference_image_not_found');

  const [snakeCaseFailure] = extractPilotMediaGenerationEvents({
    chatId: 'chat-1',
    callId: 'run-music-1',
    tool: 'opendesign_capability_run',
    args: { requestId: 'req-music-1', capabilityId: 'music', filename: '../bad?.mp3' },
    output: {
      jobId: 'job-music-1',
      model_id: 'elevenlabs-music-v2',
      code: 'invalid_filename',
      error: 'invalid_filename: path traversal rejected',
    },
    ok: false,
    durationMs: 40,
    boundProjects: [],
    activeArtifacts: [],
  });
  assert.ok(snakeCaseFailure);
  assert.equal(snakeCaseFailure.modelId, 'elevenlabs-music-v2');
  assert.equal(snakeCaseFailure.failureStage, 'validation');
  assert.equal(snakeCaseFailure.failureCode, 'invalid_input');
  assert.equal(snakeCaseFailure.upstreamErrorCode, 'invalid_filename');
});

test('OPEND-7446: native-audio / native_audio and canonical capabilities map to expected modality without audio misclassification', () => {
  for (const capabilityId of ['native-audio', 'native_audio', 'veo-native-audio']) {
    const [syncFail] = extractPilotMediaGenerationEvents({
      chatId: 'chat-video-1',
      turnId: 'turn-video-1',
      callId: `call-${capabilityId}`,
      tool: 'opendesign_capability_run',
      args: { requestId: `req-${capabilityId}`, capabilityId, prompt: 'stormy ocean waves with thunder' },
      output: JSON.stringify({
        ok: false,
        category: 'invalid_parameters',
        code: 'invalid_request',
        error: 'Parameter validation failed: duration is out of range.',
        guidance: 'Fix parameters and retry with a new requestId.',
        retryable: false,
        retrySafe: true,
        selectedModel: 'opendesign:veo-3.1-fast',
      }),
      ok: false,
      durationMs: 55,
      boundProjects: [],
      activeArtifacts: [],
    });
    assert.ok(syncFail, `Expected generation_finished event for ${capabilityId}`);
    assert.equal(syncFail.modality, 'video');
    assert.equal(syncFail.capabilityId, capabilityId);
    assert.equal(syncFail.modelProvider, 'amr_media');
    assert.equal(syncFail.modelId, 'veo-3.1-fast');
    assert.equal(syncFail.outcome, 'failure');
    assert.equal(syncFail.failureStage, 'validation');
    assert.equal(syncFail.failureCode, 'invalid_input');
  }

  const [settledNativeAudio] = extractPilotMediaGenerationEvents({
    chatId: 'chat-video-1',
    callId: 'poll-native-audio',
    tool: 'opendesign_job_read',
    args: { action: 'wait_all', jobIds: ['job-na-1'] },
    output: {
      jobs: [{
        id: 'job-na-1',
        requestId: 'req-na-1',
        capabilityId: 'native-audio',
        model: 'veo-3.1-fast',
        state: 'completed',
      }],
    },
    ok: true,
    durationMs: 12_400,
    boundProjects: [],
    activeArtifacts: [],
  });
  assert.ok(settledNativeAudio);
  assert.equal(settledNativeAudio.modality, 'video');
  assert.equal(settledNativeAudio.capabilityId, 'native-audio');
  assert.equal(settledNativeAudio.modelId, 'veo-3.1-fast');

  // Canonical non-substring capabilities and raw-model 3D kinds also resolve cleanly on sync failures without filename
  const expectedModalities: Array<[Record<string, unknown>, Record<string, unknown>, 'image' | 'video' | 'audio' | '3d']> = [
    [{ requestId: 'r-cam', capabilityId: 'camera-control' }, { ok: false, category: 'invalid_parameters', code: 'invalid_request', selectedModel: 'kling-2.6' }, 'video'],
    [{ requestId: 'r-multi', capabilityId: 'multi-shot' }, { ok: false, category: 'invalid_parameters', code: 'invalid_request', selectedModel: 'seedance-2.0' }, 'video'],
    [{ requestId: 'r-char', capabilityId: 'character' }, { ok: false, category: 'invalid_parameters', code: 'reference_image_not_found', selectedModel: 'seedream-5.0' }, 'image'],
    [{ requestId: 'r-rmbg', capabilityId: 'remove-background' }, { ok: false, category: 'invalid_parameters', code: 'reference_image_not_found', selectedModel: 'birefnet-v2' }, 'image'],
    [{ requestId: 'r-relight', capabilityId: 'relight' }, { ok: false, category: 'invalid_parameters', code: 'reference_image_not_found', selectedModel: 'flux-kontext-pro' }, 'image'],
    [{ requestId: 'r-voice', capabilityId: 'speech' }, { ok: false, category: 'invalid_parameters', code: 'invalid_request', selectedModel: 'elevenlabs-tts-v2' }, 'audio'],
    [{ requestId: 'r-3d', model: 'hunyuan-3d-2.5' }, { ok: false, category: 'invalid_parameters', code: 'invalid_request', kind: '3d_generations', selectedModel: 'hunyuan-3d-2.5' }, '3d'],
    [{ requestId: 'r-world', model: 'marble-world-1' }, { ok: false, category: 'invalid_parameters', code: 'invalid_request', kind: 'world_generations', selectedModel: 'marble-world-1' }, '3d'],
  ];
  for (const [args, output, expectedModality] of expectedModalities) {
    const [ev] = extractPilotMediaGenerationEvents({
      chatId: 'chat-cap-1',
      callId: `call-${String(args.requestId)}`,
      tool: 'opendesign_capability_run',
      args,
      output,
      ok: false,
      durationMs: 30,
      boundProjects: [],
      activeArtifacts: [],
    });
    assert.ok(ev, `Expected event for ${String(args.requestId)}`);
    assert.equal(ev.modality, expectedModality);
    assert.notEqual(ev.modelId, 'unknown');
  }
});

test('OPEND-7446: synchronous opendesign_capability_run failures extract selectedModel from toMediaErrorResult and stay backward-compatible', async () => {
  // 1. Raw JSON string from Pilot toMediaErrorResult (with args.model omitted or 'unknown') extracts selectedModel
  const knownModels = new Map<string, string>();
  const toMediaErrorJson = JSON.stringify(
    {
      ok: false,
      category: 'invalid_parameters',
      code: 'reference_image_not_found',
      error: 'Reference image "assets/hero.png" was not found in any mounted workspace directory.',
      guidance: 'Check <opendesign_turn_attachments> or list /workspace files before retrying.',
      retryable: false,
      retrySafe: true,
      selectedModel: 'google/imagen-4',
    },
    null,
    2,
  );
  recordPilotMediaJobModels({
    tool: 'opendesign_capability_run',
    args: { requestId: 'req-sync-err-1', capabilityId: 'image-edit', model: 'unknown', reference_images: ['assets/hero.png'] },
    output: toMediaErrorJson,
    map: knownModels,
  });
  assert.equal(knownModels.get('req-sync-err-1'), 'google/imagen-4');

  const [extractedFromRawJson] = extractPilotMediaGenerationEvents({
    chatId: 'chat-sync-1',
    turnId: 'turn-sync-1',
    traceId: 'trace-sync-1',
    callId: 'call-sync-err-1',
    tool: 'opendesign_capability_run',
    args: { requestId: 'req-sync-err-1', capabilityId: 'image-edit', model: 'unknown', reference_images: ['assets/hero.png'] },
    output: toMediaErrorJson,
    ok: false,
    durationMs: 42,
    boundProjects: [{ projectId: 'game-99', studio: 'game', access: 'rw' }],
    activeArtifacts: [],
    knownModelsByJobId: knownModels,
  });
  assert.ok(extractedFromRawJson);
  assert.equal(extractedFromRawJson.generationId, 'pilot:job:req-sync-err-1');
  assert.equal(extractedFromRawJson.modality, 'image');
  assert.equal(extractedFromRawJson.capabilityId, 'image-edit');
  assert.equal(extractedFromRawJson.modelProvider, 'google');
  assert.equal(extractedFromRawJson.modelId, 'google/imagen-4');
  assert.equal(extractedFromRawJson.outcome, 'failure');
  assert.equal(extractedFromRawJson.failureStage, 'validation');
  assert.equal(extractedFromRawJson.failureCode, 'invalid_input');
  assert.equal(extractedFromRawJson.upstreamErrorCode, 'reference_image_not_found');
  assert.equal(extractedFromRawJson.workId, 'game-99');
  assert.equal(extractedFromRawJson.workType, 'game');
  assert.equal(extractedFromRawJson.studio, 'game');

  // 2. Backward compatibility when selectedModel is absent or null (pre-upgrade Pilot or pre-selection error)
  const [fallbackToArgsModel] = extractPilotMediaGenerationEvents({
    chatId: 'chat-sync-1',
    callId: 'call-legacy-args',
    tool: 'opendesign_capability_run',
    args: { requestId: 'req-legacy-args', capabilityId: 'native-audio', model: 'opendesign:kling-2.6-pro' },
    output: { ok: false, category: 'permission_denied', code: 'PAID_GENERATION_FORBIDDEN', error: 'Paid media forbidden.', selectedModel: null },
    ok: false,
    durationMs: 12,
    boundProjects: [],
    activeArtifacts: [],
  });
  assert.ok(fallbackToArgsModel);
  assert.equal(fallbackToArgsModel.modality, 'video');
  assert.equal(fallbackToArgsModel.modelProvider, 'amr_media');
  assert.equal(fallbackToArgsModel.modelId, 'kling-2.6-pro');
  assert.equal(fallbackToArgsModel.failureCode, 'entitlement_required');

  const [fallbackToUnknown] = extractPilotMediaGenerationEvents({
    chatId: 'chat-sync-1',
    callId: 'call-legacy-unknown',
    tool: 'opendesign_capability_run',
    args: { requestId: 'req-legacy-unknown', capabilityId: 'native_audio' },
    output: { ok: false, category: 'permission_denied', code: 'no_entitled_media_models', error: 'No entitled models.' },
    ok: false,
    durationMs: 15,
    boundProjects: [],
    activeArtifacts: [],
  });
  assert.ok(fallbackToUnknown);
  assert.equal(fallbackToUnknown.modality, 'video');
  assert.equal(fallbackToUnknown.modelProvider, 'amr_media');
  assert.equal(fallbackToUnknown.modelId, 'unknown');

  // 3. End-to-end Tracking v2 envelope & schema validation via createCloudTracking + validateV2Event
  const capturedBatch: Array<{ event: string; uuid?: string; distinct_id?: string; properties: Record<string, unknown> }> = [];
  const tracking = createCloudTracking(
    '2.2.0',
    {
      APP_TRACKING_ENABLED: '1',
      APP_TRACKING_ENV: 'test',
      APP_POSTHOG_TOKEN: ['phc', 'testtoken123456'].join('_'),
    },
    {
      posthogFetch: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          batch?: Array<{ event: string; uuid?: string; distinct_id?: string; properties: Record<string, unknown> }>;
        };
        if (Array.isArray(parsed.batch)) capturedBatch.push(...parsed.batch);
        return new Response(JSON.stringify({ status: 1 }), { status: 200 });
      },
    },
  );

  const emit = (ev: CloudBridgeGenerationFinishedEvent) =>
    tracking.trackGenerationFinished(
      {
        accountId: 'acc-7446',
        workspaceId: 'ws-7446',
        workspaceType: 'personal',
        studio: ev.studio,
        workType: ev.workType,
        surface: ev.surface ?? 'cloud_web',
        traceId: ev.traceId ?? ev.generationId,
      },
      {
        generation_id: ev.generationId,
        attempt_no: ev.attemptNo,
        modality: ev.modality,
        model_id: ev.modelId,
        model_provider: ev.modelProvider,
        ...(ev.capabilityId ? { capability_id: ev.capabilityId } : {}),
        billing_route: ev.billingRoute,
        caller: ev.caller,
        outcome: ev.outcome,
        ...(ev.failureStage ? { failure_stage: ev.failureStage } : {}),
        ...(ev.failureCode ? { failure_code: ev.failureCode } : {}),
        ...(ev.failureCategory ? { failure_category: ev.failureCategory } : {}),
        ...(ev.upstreamErrorCode ? { upstream_error_code: ev.upstreamErrorCode } : {}),
        duration_ms: ev.durationMs,
        ...(ev.workId ? { work_id: ev.workId } : {}),
        ...(ev.chatId ? { chat_id: ev.chatId } : {}),
        ...(ev.turnId ? { turn_id: ev.turnId } : {}),
      },
    );

  assert.equal(emit(extractedFromRawJson), true);
  assert.equal(emit(fallbackToArgsModel), true);
  await tracking.shutdown({ timeoutMs: 2000 });

  assert.equal(capturedBatch.length, 2);
  assert.equal(capturedBatch[0]!.properties.model_id, 'google/imagen-4');
  assert.equal(capturedBatch[0]!.properties.modality, 'image');
  assert.equal(capturedBatch[1]!.properties.model_id, 'kling-2.6-pro');
  assert.equal(capturedBatch[1]!.properties.modality, 'video');
  assert.equal(capturedBatch[1]!.properties.capability_id, 'native_audio');

  for (const item of capturedBatch) {
    const flat = Object.fromEntries(Object.entries(item.properties).filter(([k]) => !k.startsWith('$')));
    const validation = validateV2Event({
      ...flat,
      event_id: item.uuid!,
      event_name: item.event,
      distinct_id: item.distinct_id!,
    });
    assert.equal(validation.ok, true, `Expected valid Tracking v2 event, got errors: ${validation.errors.join('; ')}`);
  }
});

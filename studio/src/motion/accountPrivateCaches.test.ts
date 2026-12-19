// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  peekCachedAssetHistory, peekCachedAssetList, runCachedAssetHistory, runCachedAssetList, saveCachedAssetHistory,
} from './assetCache';
import {
  clearPrivateSwrCache, getPrivateCacheEpoch, getPrivateSwrIdentity, readSwrCache, setPrivateSwrIdentity, setSwrCacheEnabledForTests, writeSwrCache,
} from './swrCache';
import { getHostedAccountState, signOutHostedAccount } from './AccountSettings';
import { motionApi } from './useWorkspace';
import { loadGateway, peekCachedGateway } from './gatewayClient';
import {
  acquireSharedPreviewGrant, bindPreviewLease, preparePreviewLease,
} from '../player/lib/previewLease';
import {
  listSuperAgentChats, peekCachedSuperAgentChatList, peekCachedSuperAgentExternalTasks, seedCachedSuperAgentChat,
  peekCachedSuperAgentChat,
} from '../super-agent/superAgentClient';
import { setCachedCloudDisklessMode, setCloudAuthHint, isKnownCloudGuest } from '../utils/cloudRuntime';
import * as platformHost from '../utils/platformHost';
import { setClientCacheOverrideForTest } from '../utils/clientCacheMode';
import type { GenerationJob } from '../../../shared/gateway';
import type { SuperAgentChat, SuperAgentChatSummary } from '../../../shared/super-agent';

const origin = 'https://preview.example.test';
const list = { assets: [], total: 1, nextOffset: null };
const history = { jobs: [{ id: 'job-a' } as GenerationJob], conversations: [] };
const chat = { id: 'chat-a', updatedAt: 1, title: 'Sample', state: 'idle', messages: [] } as unknown as SuperAgentChat;
const summary = { id: chat.id, updatedAt: 1, state: 'idle', title: 'Sample' } as SuperAgentChatSummary;
const newSignal = () => new AbortController().signal;
const fetchMock = vi.fn();
let grants = 0;

function fetchResponse(input: RequestInfo | URL) {
  if (String(input).includes('/preview-token')) {
    grants++;
    return Response.json({
      previewOrigin: origin, expiresAt: new Date(Date.now() + 120_000).toISOString(),
      token: `fake-preview-${grants}`, assetLease: `fake-lease-${grants}`,
    });
  }
  if (String(input).endsWith('/chats')) return Response.json({ conversations: [summary], externalTasks: [] });
  return Response.json({});
}

async function populate() {
  await runCachedAssetList({}, async () => list);
  saveCachedAssetHistory(history);
  await listSuperAgentChats();
  seedCachedSuperAgentChat(chat);
  writeSwrCache('private', 'sample', { value: 'private' });
  writeSwrCache('public', 'sample', { value: 'public' });
  return acquireSharedPreviewGrant('project-a', origin, newSignal());
}

function expectRetired() {
  expect(peekCachedAssetList({})).toBeUndefined();
  expect(peekCachedAssetHistory()).toBeUndefined();
  expect(peekCachedSuperAgentChatList()).toBeUndefined();
  expect(peekCachedSuperAgentExternalTasks()).toBeUndefined();
  expect(peekCachedSuperAgentChat(chat.id)).toBeUndefined();
  expect(readSwrCache('private', 'sample')).toBeNull();
  expect(readSwrCache('public', 'sample')).toEqual({ value: 'public' });
}

describe('private account cache invalidation', () => {
  beforeEach(() => {
    localStorage.clear();
    clearPrivateSwrCache();
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('authenticated');
    setPrivateSwrIdentity({ userId: 'user-a', workspaceId: 'workspace-a' });
    setClientCacheOverrideForTest(true);
    setSwrCacheEnabledForTests(true);
    grants = 0;
    fetchMock.mockReset().mockImplementation(async input => fetchResponse(input));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    clearPrivateSwrCache();
    localStorage.clear();
    setClientCacheOverrideForTest(null);
    setSwrCacheEnabledForTests(null);
    setCachedCloudDisklessMode(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['account event', 'owner change', 'confirmed logout'])('clears private caches on %s without reusing a preview grant', async transition => {
    const initial = await populate();
    expect(peekCachedAssetList({})).toEqual(list);
    expect(peekCachedAssetHistory()).toEqual(history);
    expect(peekCachedSuperAgentChatList()).toEqual([summary]);
    expect(peekCachedSuperAgentExternalTasks()).toEqual([]);
    expect(await acquireSharedPreviewGrant('project-a', origin, newSignal())).toEqual(initial);

    if (transition === 'account event') window.dispatchEvent(new Event('motion:account-changed'));
    else if (transition === 'owner change') setPrivateSwrIdentity({ userId: 'user-b', workspaceId: 'workspace-b' });
    else await signOutHostedAccount({ skipProviderRefresh: true });
    expectRetired();

    const next = await acquireSharedPreviewGrant('project-a', origin, newSignal());
    expect(next.token).not.toBe(initial.token);
    expect(next.assetLease).not.toBe(initial.assetLease);
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body)).toEqual({ assetLease: true });
  });

  it('retires private data even when a cold authenticated session has no verified scope yet', async () => {
    setPrivateSwrIdentity(null);
    await populate();
    expect(peekCachedAssetList({})).toBeDefined();
    expect(peekCachedSuperAgentChatList()).toBeDefined();
    clearPrivateSwrCache();
    expectRetired();
    await acquireSharedPreviewGrant('project-a', origin, newSignal());
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body)).toEqual({ assetLease: true });
  });

  it('checks the external task cache owner even when it is the first cache read', async () => {
    setCachedCloudDisklessMode(false);
    const externalTask = { studio: 'game', projectId: 'fixture-project' };
    fetchMock.mockResolvedValueOnce(Response.json({ conversations: [], externalTasks: [externalTask] }));
    await listSuperAgentChats();
    expect(peekCachedSuperAgentExternalTasks()).toEqual([externalTask]);

    setCachedCloudDisklessMode(true);
    expect(peekCachedSuperAgentExternalTasks()).toBeUndefined();
  });

  it('rejects late workspace failures and mutations without clearing or writing the new owner', async () => {
    let finishRead!: (response: Response) => void;
    let finishWrite!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishWrite = resolve; }));
    const read = expect(motionApi('/projects')).rejects.toMatchObject({ name: 'AbortError' });
    const write = expect(motionApi('/projects/fixture', { method: 'PATCH' })).rejects.toMatchObject({ name: 'AbortError' });
    setPrivateSwrIdentity({ userId: 'user-b', workspaceId: 'workspace-b' });
    writeSwrCache('private', 'sample', { owner: 'new' });
    finishRead(Response.json({}, { status: 401 }));
    finishWrite(Response.json({ projects: [{ id: 'old' }] }));
    await read;
    await write;
    expect(getPrivateSwrIdentity()).toBe('user-b:workspace-b');
    expect(readSwrCache('private', 'sample')).toEqual({ owner: 'new' });
    expect(isKnownCloudGuest()).toBe(false);
  });

  it('preserves typed auth errors for concurrent denied guest reads without clearing the account twice', async () => {
    let finishFirst!: (response: Response) => void;
    let finishSecond!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
    const first = expect(motionApi('/projects')).rejects.toMatchObject({ status: 401 });
    const second = expect(motionApi('/preview/open', { method: 'POST', suppressAuthRecovery: true })).rejects.toMatchObject({ status: 401 });
    finishFirst(Response.json({ error: 'Authentication required', errorCode: 'auth_required' }, { status: 401 }));
    await first;
    const guestEpoch = getPrivateCacheEpoch();
    finishSecond(Response.json({ error: 'Authentication required', errorCode: 'auth_required' }, { status: 401 }));
    await second;
    expect(isKnownCloudGuest()).toBe(true);
    expect(getPrivateCacheEpoch()).toBe(guestEpoch);
  });

  it('retires pending gateway catalog requests on account change', async () => {
    let finishStatus!: (response: Response) => void;
    let finishCatalog!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishStatus = resolve; }));
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishCatalog = resolve; }));
    const rejected = expect(loadGateway()).rejects.toMatchObject({ name: 'AbortError' });
    setPrivateSwrIdentity({ userId: 'user-b', workspaceId: 'workspace-b' });
    finishStatus(Response.json({ providers: [], agents: [], routes: {} }));
    finishCatalog(Response.json({ models: [] }));
    await rejected;
    expect(peekCachedGateway()).toBeUndefined();
  });

  it('expires list, history and task peek values without refreshing the TTL', async () => {
    vi.useFakeTimers();
    await populate();
    vi.advanceTimersByTime(10_000);
    expect(peekCachedAssetHistory()).toBeUndefined();
    expect(peekCachedAssetList({})).toEqual(list);
    vi.advanceTimersByTime(5_000);
    expect(peekCachedSuperAgentChatList()).toBeUndefined();
    expect(peekCachedSuperAgentExternalTasks()).toBeUndefined();
    vi.advanceTimersByTime(5_000);
    expect(peekCachedAssetList({})).toBeUndefined();
    vi.advanceTimersByTime(10_000);
    expect(peekCachedSuperAgentChat(chat.id)).toBeUndefined();
  });

  it('rejects pending account reads and prepared preview grants after invalidation', async () => {
    let resolveList!: (value: typeof list) => void;
    let resolveHistory!: (value: typeof history) => void;
    let resolveGrant!: (value: Response) => void;
    let resolveTasks!: (value: Response) => void;
    const assetRequest = runCachedAssetList({}, () => new Promise(resolve => { resolveList = resolve; }));
    runCachedAssetHistory(() => new Promise(resolve => { resolveHistory = resolve; }));
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveGrant = resolve; }));
    const prepared = preparePreviewLease('project-a', origin, newSignal());
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveTasks = resolve; }));
    const tasks = listSuperAgentChats();
    const rejectedAsset = expect(assetRequest).rejects.toMatchObject({ name: 'AbortError' });
    const rejectedTasks = expect(tasks).rejects.toMatchObject({ name: 'AbortError' });
    window.dispatchEvent(new Event('motion:account-changed'));
    resolveList(list);
    resolveHistory(history);
    resolveGrant(fetchResponse('/preview-token'));
    resolveTasks(fetchResponse('/chats'));
    await rejectedAsset;
    await rejectedTasks;
    expect(prepared.takeInitial()).toBeUndefined();
    expect(peekCachedAssetList({})).toBeUndefined();
    expect(peekCachedAssetHistory()).toBeUndefined();
    expect(peekCachedSuperAgentChatList()).toBeUndefined();
    await acquireSharedPreviewGrant('project-a', origin, newSignal());
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body)).toEqual({ assetLease: true });
  });

  it('retires a live preview binding and prevents its renewal after an account change', async () => {
    vi.useFakeTimers();
    const navigate = vi.fn();
    const retired = vi.fn();
    const binding = bindPreviewLease(new URL('https://studio.example.test/api/projects/project-a/preview/index.html'), origin,
      navigate, vi.fn(), undefined, retired);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(navigate).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event('motion:account-changed'));
      expect(retired).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      await binding.retry();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      binding.dispose();
    }
  });

  it('keeps the desktop-hosted route in place on confirmed local and remote sign-out', async () => {
    const desktop = vi.spyOn(platformHost, 'isDesktopApp').mockReturnValue(true);
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
    try {
      await signOutHostedAccount({ skipProviderRefresh: true });
      expect(replace).not.toHaveBeenCalled();
      const changeKey = 'om:account-change';
      localStorage.setItem(changeKey, JSON.stringify({ revision: 'desktop-remote-logout', signedOut: true }));
      window.dispatchEvent(new StorageEvent('storage', { key: changeKey, storageArea: localStorage }));
      await Promise.resolve();
      expect(replace).not.toHaveBeenCalled();
    } finally {
      replace.mockRestore();
      desktop.mockRestore();
    }
  });

  it('adopts a remote identity and clears in-memory caches on remote account events without echoing', async () => {
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
    await populate();
    const scopeKey = 'om:swr:v1:private-scope';
    const changeKey = 'om:account-change';
    const sendStorage = (key: string, value: string | null) => {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: value, storageArea: localStorage }));
    };
    sendStorage(scopeKey, 'user-b:workspace-b');
    expect(getPrivateSwrIdentity()).toBe('user-b:workspace-b');
    expectRetired();
    await populate();
    sendStorage(scopeKey, null);
    expect(isKnownCloudGuest()).toBe(true);
    expect(getHostedAccountState()).toBe('signed-out');
    expectRetired();
    await Promise.resolve();
    expect(replace).not.toHaveBeenCalled();
    const logout = JSON.stringify({ revision: 'remote-logout', signedOut: true });
    sendStorage(changeKey, logout);
    expect(getPrivateSwrIdentity()).toBeNull();
    expect(isKnownCloudGuest()).toBe(true);
    expectRetired();
    expect(localStorage.getItem(changeKey)).toBe(logout);
    await Promise.resolve();
    expect(replace).toHaveBeenCalledExactlyOnceWith('/');
    replace.mockRestore();
  });
});

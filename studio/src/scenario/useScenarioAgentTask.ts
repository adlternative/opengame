import { useEffect, useRef, useState } from 'react';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation } from '../motion/swrCache';
import { safeLocalStorage } from '../utils/safeStorage';
import { readScenarioAgentChat } from './scenarioClient';

export type AgentTask = { chatId: string; runId: string | null; state: 'idle' | 'running' | 'waiting' | 'failed' | 'cancelled' };
const KEY = 'om-studio-agent-task:';
const STATES = ['idle', 'running', 'waiting', 'failed', 'cancelled'];
const POLL_INTERVAL_MS = 4000;
const MAX_BACKOFF_MS = 30_000;
const MAX_TRANSIENT_ERRORS = 5;

class PermanentTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentTaskError';
  }
}

function isPermanentTaskError(error: unknown): boolean {
  if (error instanceof PermanentTaskError) return true;
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404 || status === 410;
}

export function readAgentTask(runId: string | null | undefined): AgentTask | null {
  if (!runId) return null;
  const storage = safeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(KEY + runId);
    if (!raw) return null;
    const value = JSON.parse(raw);
    if (value && typeof value.chatId === 'string' && value.chatId.trim() && STATES.includes(value.state)
      && (!value.runId || value.runId === runId)) {
      return { chatId: value.chatId, runId, state: value.state };
    }
    storage.removeItem(KEY + runId);
  } catch {
    // fail-open: Treat invalid or unavailable storage as no association.
  }
  return null;
}

function writeAgentTask(task: AgentTask): void {
  if (!task.runId) return;
  try {
    safeLocalStorage()?.setItem(KEY + task.runId, JSON.stringify(task));
  } catch {
    // fail-open: Persisting the task locator is optional when storage is full or restricted.
  }
}

function removeAgentTask(runId: string): void {
  try {
    safeLocalStorage()?.removeItem(KEY + runId);
  } catch {
    // fail-open: Clearing a stale task locator is optional when storage is restricted.
  }
}

/** Cached task state is a locator, never evidence that generation is still running. */
export function useScenarioAgentTask(runId: string | null, refresh: (options?: { throwOnError?: boolean }) => Promise<void>) {
  const [task, setTask] = useState<AgentTask | null>(() => readAgentTask(runId));
  const [sync, setSync] = useState<'checking' | 'verified' | 'error'>('checking');
  const [attempt, setAttempt] = useState(0);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const current = task?.runId === runId ? task : null;
  const chatId = current?.chatId;

  useEffect(() => {
    setTask(readAgentTask(runId));
    setSync('checking');
  }, [runId]);

  useEffect(() => subscribePrivateStorageInvalidation(() => {
    setTask(null);
    setSync('checking');
  }), []);

  useEffect(() => {
    if (!runId || !chatId) return;
    let cancelled = false;
    let stopped = false;
    let terminal = false;
    let transientErrors = 0;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const epoch = getPrivateStorageEpoch();
    const active = () => !cancelled && isCurrentPrivateStorageEpoch(epoch);
    const hidden = () => typeof document !== 'undefined' && document.hidden;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const scheduleNext = () => {
      clearTimer();
      if (!active() || stopped || terminal || hidden()) return;
      const delay = transientErrors <= 0
        ? POLL_INTERVAL_MS
        : Math.min(POLL_INTERVAL_MS * (2 ** Math.min(transientErrors - 1, 3)), MAX_BACKOFF_MS);
      timer = setTimeout(() => void poll(), delay);
    };
    const poll = async () => {
      if (!active() || stopped || terminal || inFlight || hidden()) return;
      inFlight = true;
      try {
        const { conversation } = await readScenarioAgentChat(chatId);
        if (!active()) return;
        if (conversation.id !== chatId || !STATES.includes(conversation.state)) {
          throw new PermanentTaskError('Invalid task snapshot');
        }
        const messages = conversation.messages ?? [];
        const hasBoundWorkflow = messages.some(message => message.attachments?.some(item => item.kind === 'workflow' && item.runId));
        if (hasBoundWorkflow && !messages.some(message => message.attachments?.some(item => item.kind === 'workflow' && item.runId === runId))) {
          throw new PermanentTaskError('Workflow task association mismatch');
        }
        const next = { chatId, runId, state: conversation.state };
        writeAgentTask(next);
        setTask(next);
        terminal = next.state !== 'running' && next.state !== 'waiting';
        // A finished conversation is not a finished kit: only workflow outputs establish delivery.
        await refreshRef.current({ throwOnError: true });
        if (!active()) return;
        transientErrors = 0;
        setSync('verified');
      } catch (error) {
        if (!active()) return;
        setSync('error');
        if (isPermanentTaskError(error)) {
          removeAgentTask(runId);
          setTask(null);
          stopped = true;
        } else if (!terminal) {
          transientErrors += 1;
          if (transientErrors >= MAX_TRANSIENT_ERRORS) stopped = true;
        }
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };
    const onVisibilityChange = () => {
      if (!active() || stopped || terminal) return;
      if (hidden()) clearTimer();
      else {
        clearTimer();
        void poll();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    setSync('checking');
    if (!hidden()) void poll();
    return () => {
      cancelled = true;
      clearTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [runId, chatId, attempt]);

  return {
    task: current,
    sync,
    working: sync === 'verified' && (current?.state === 'running' || current?.state === 'waiting'),
    pending: Boolean(current && sync !== 'verified'),
    retry: () => setAttempt(value => value + 1),
    start: (next: AgentTask) => { writeAgentTask(next); setSync('checking'); setTask(next); },
  };
}

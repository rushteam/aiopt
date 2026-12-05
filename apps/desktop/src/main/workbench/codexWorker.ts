// One local Codex task over the official App Server stdio protocol.
import { createJsonlDecoder, encodeJsonl } from './jsonl';
import type { PiChild } from './piRpc';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type WorkerEvent = { kind: 'text'; text: string; final: boolean } | { kind: 'settled'; failed: boolean };

export function createCodexWorker(child: PiChild, onEvent: (event: WorkerEvent) => void, onExit: () => void) {
  let seq = 0;
  let threadId: string | null = null;
  let turnId: string | null = null;
  let workdir: string | null = null;
  let lastCompletedId: string | null = null;
  let closed = false;
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  function send(message: Record<string, unknown>): void {
    if (closed || !child.stdin) throw new Error('Codex worker is closed');
    child.stdin.write(encodeJsonl(message));
  }

  function request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Codex request timed out'));
      }, 30_000);
      pending.set(id, { resolve, reject, timer });
      try {
        send({ id, method, params });
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error('Could not send Codex request'));
      }
    });
  }

  const decoder = createJsonlDecoder((message) => {
    if (typeof message.method === 'string' && (typeof message.id === 'number' || typeof message.id === 'string')) {
      // This integration never grants elevated sandbox permissions or exposes arbitrary client tools.
      try {
        send({ id: message.id, error: { code: -32601, message: 'Client request not supported' } });
      } catch {
        finish();
      }
      return;
    }
    if (typeof message.id === 'number') {
      const callback = pending.get(message.id);
      if (!callback) return;
      pending.delete(message.id);
      clearTimeout(callback.timer);
      if (message.error) callback.reject(new Error('Codex rejected the request'));
      else callback.resolve(record(message.result));
      return;
    }
    const params = record(message.params);
    if (!threadId || params.threadId !== threadId) return;
    const turn = record(params.turn);
    if (message.method === 'turn/started' && typeof turn.id === 'string') turnId = turn.id;
    if (message.method === 'turn/completed' && typeof turn.id === 'string') {
      lastCompletedId = turn.id;
      turnId = null;
      onEvent({ kind: 'settled', failed: turn.status !== 'completed' });
    }
    if (message.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      onEvent({ kind: 'text', text: params.delta, final: false });
    }
    if (message.method === 'item/completed') {
      const item = record(params.item);
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        onEvent({ kind: 'text', text: item.text, final: true });
      }
    }
  });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => decoder.push(chunk));

  function finish(): void {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Codex worker exited'));
    }
    pending.clear();
    onExit();
  }
  child.on('exit', finish);
  child.on('error', finish);

  return {
    async start(cwd: string): Promise<void> {
      await request('initialize', { clientInfo: { name: 'aiopt', title: 'AiOpt', version: '1' } });
      send({ method: 'initialized', params: {} });
      const thread = record((await request('thread/start', {
        cwd,
        sandbox: 'workspace-write',
        approvalPolicy: 'never',
        config: { sandbox_workspace_write: { writable_roots: [], network_access: false } },
      })).thread);
      if (typeof thread.id !== 'string' || thread.id === '') throw new Error('Codex did not open a thread');
      threadId = thread.id;
      workdir = cwd;
    },
    async prompt(text: string): Promise<void> {
      if (!threadId || !workdir) throw new Error('Codex thread is not ready');
      const input = [{ type: 'text', text }];
      if (turnId) {
        await request('turn/steer', { threadId, expectedTurnId: turnId, input });
        return;
      }
      const turn = record((await request('turn/start', {
        threadId, input, cwd: workdir, approvalPolicy: 'never',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [workdir], networkAccess: false },
      })).turn);
      if (typeof turn.id !== 'string') throw new Error('Codex did not accept the turn');
      if (turn.id !== lastCompletedId) turnId = turn.id;
    },
    dispose(): void {
      finish();
      try { child.stdin?.end(); } catch { /* The process already exited. */ }
      try { child.kill('SIGTERM'); } catch { /* The process group is gone. */ }
    },
  };
}

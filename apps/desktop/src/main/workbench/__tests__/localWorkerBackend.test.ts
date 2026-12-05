import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createLocalWorkerBackend } from '../localWorkerBackend';
import type { PiChild } from '../piRpc';
import { WORKER_PANE_ENV } from '../writeGate';

function transport() {
  const events = new EventEmitter();
  const stdout = new EventEmitter();
  const sent: Record<string, unknown>[] = [];
  const emit = (value: unknown) => stdout.emit('data', `${JSON.stringify(value)}\n`);
  const child = {
    stdin: {
      write: (line: string) => {
        const cmd = JSON.parse(line) as Record<string, unknown>;
        sent.push(cmd);
        if (!cmd.method && typeof cmd.id === 'string' && cmd.type) {
          queueMicrotask(() => emit({ type: 'response', id: cmd.id, success: true }));
        } else if (cmd.method && typeof cmd.id === 'number') {
          const result = cmd.method === 'thread/start' ? { thread: { id: 'thread-a' } }
            : cmd.method === 'turn/start' ? { turn: { id: 'turn-a' } } : {};
          queueMicrotask(() => emit({ id: cmd.id, result }));
        }
      },
      end: vi.fn(),
    },
    stdout: { setEncoding: vi.fn(), on: stdout.on.bind(stdout) },
    on: events.on.bind(events),
    kill: vi.fn(),
  } satisfies PiChild;
  return { child, sent, emit };
}

it('runs Pi and Codex side by side, narrows Codex permissions and stops both children', async () => {
  const pi = transport();
  const codex = transport();
  const spawn = vi.fn((command: string) => command.endsWith('codex') ? codex.child : pi.child);
  const exec = vi.fn(async () => ({ code: 0 }));
  const backend = createLocalWorkerBackend({
    pi: '/bin/pi', codex: '/bin/codex', git: '/bin/git', worktrees: '/private/synthetic-worktrees',
    piEnv: { AIOPT_WB_KEY: 'placeholder' }, codexEnv: { HOME: '/user' },
    mkdirp: vi.fn(), spawn, exec,
  });
  const first = await backend.workspaceCreate('/project', 'Pi');
  const second = await backend.worktreeCreate('/project', 'wb/task-1');
  expect(exec).toHaveBeenCalledWith('/bin/git', expect.arrayContaining(['worktree', 'add', '-b', 'wb/task-1']), expect.any(Number), expect.any(Object));
  await backend.agentStart('pi-task', first.paneId, ['--extension', '/approved-extension']);
  await backend.agentStart('codex-task', second.paneId, [], 'codex');
  expect(spawn).toHaveBeenNthCalledWith(1, '/bin/pi', expect.arrayContaining(['rpc', '--no-extensions']), expect.objectContaining({ [WORKER_PANE_ENV]: first.paneId }), '/project');
  expect(spawn).toHaveBeenNthCalledWith(2, '/bin/codex', ['app-server', '--listen', 'stdio://'], { HOME: '/user' }, second.path);
  await backend.agentPrompt('pi-task', '!echo should stay text');
  expect(pi.sent.at(-1)?.message).toBe('Message: !echo should stay text');
  await backend.agentPrompt('codex-task', 'Inspect the checkout');
  expect(codex.sent.at(-1)).toMatchObject({ method: 'turn/start', params: {
    cwd: second.path, approvalPolicy: 'never', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [second.path], networkAccess: false },
  } });
  await backend.agentPrompt('codex-task', 'Follow up');
  expect(codex.sent.at(-1)).toMatchObject({ method: 'turn/steer', params: { expectedTurnId: 'turn-a' } });
  codex.emit({ id: 19, method: 'item/commandExecution/requestApproval' });
  expect(codex.sent.at(-1)).toMatchObject({ id: 19, error: { code: -32601 } });
  codex.emit({ method: 'item/agentMessage/delta', params: { threadId: 'different-thread', delta: 'ignored' } });
  codex.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thread-a', delta: 'Result' } });
  expect(backend.chat('codex-task')?.at(-1)).toMatchObject({ kind: 'assistant', text: 'Result', streaming: true });
  codex.emit({ method: 'item/completed', params: { threadId: 'thread-a', item: { type: 'agentMessage', text: 'Result' } } });
  codex.emit({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'completed' } } });
  expect(await backend.agentRead('codex-task', 1)).toBe('Result');
  expect(await backend.agentList()).toContainEqual({ name: 'codex-task', status: 'done', workspaceId: second.workspaceId });
  await backend.stopServer();
  expect(pi.child.kill).toHaveBeenCalledWith('SIGTERM');
  expect(codex.child.kill).toHaveBeenCalledWith('SIGTERM');
  expect(await backend.agentList()).toEqual([]);
});

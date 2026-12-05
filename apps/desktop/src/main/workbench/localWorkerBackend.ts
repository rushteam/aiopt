// Local tasks own child processes and use ordinary Git worktrees.
import path from 'node:path';
import { WORKBENCH_LIMITS, isValidWorkbenchBranch, sanitizeWorkbenchText, type ChatItem, type WorkbenchAgent } from '../../shared/workbench';
import { stripSessionContext } from '../../shared/sessionMention';
import { createCodexWorker } from './codexWorker';
import { promptText, type HerdrClient } from './herdrCli';
import { createPiRpcClient, type PiChild } from './piRpc';
import { GIT_SAFE_CONFIG, GIT_SAFE_ENV } from './taskChanges';
import type { HerdrAgentStatus } from './taskModel';
import { WORKER_PANE_ENV } from './writeGate';

export interface WorkerBackend extends Pick<HerdrClient, 'stopServer' | 'workspaceCreate' | 'worktreeCreate' | 'workspaceList' | 'workspaceClose' | 'agentPrompt' | 'agentList' | 'agentRead'> {
  agentStart(name: string, paneId: string, args: readonly string[], agent?: WorkbenchAgent): Promise<void>;
}

interface LocalWorkerOptions {
  pi: string;
  codex: string | null;
  git: string | null;
  worktrees: string;
  piEnv: Record<string, string>;
  codexEnv: Record<string, string>;
  spawn: (file: string, args: readonly string[], env: Record<string, string>, cwd: string) => PiChild;
  exec: (file: string, args: readonly string[], timeout: number, env: Record<string, string>) => Promise<{ code: number | null }>;
  mkdirp: (dir: string) => void;
}

interface Worker {
  workspaceId: string;
  status: HerdrAgentStatus;
  exited: boolean;
  dispose: () => void;
  prompt: (text: string, streaming: boolean) => Promise<void>;
  sending: boolean;
  output: string;
  items: ChatItem[];
  partial: string;
  itemId: number;
}

export function createLocalWorkerBackend(opts: LocalWorkerOptions) {
  const workspaces = new Map<string, { cwd: string; paneId: string }>();
  const agents = new Map<string, Worker>();
  let serial = 0;
  let stopped = false;

  function reserve(cwd: string) {
    if (stopped) throw new Error('Local worker backend stopped');
    const workspaceId = `w${(++serial).toString(36)}`;
    const paneId = `${workspaceId}:p1`;
    workspaces.set(workspaceId, { cwd, paneId });
    return { workspaceId, paneId, tabId: `${workspaceId}:t1` };
  }

  function close(workspaceId: string) {
    workspaces.delete(workspaceId);
    for (const [name, worker] of agents) {
      if (worker.workspaceId !== workspaceId) continue;
      agents.delete(name);
      worker.dispose();
    }
  }

  function addItem(worker: Worker, kind: 'user' | 'assistant', text: string) {
    const clean = sanitizeWorkbenchText(text).slice(0, WORKBENCH_LIMITS.itemText);
    if (clean === '') return;
    worker.items.push(kind === 'user'
      ? { kind, text: clean, id: `local-${++worker.itemId}` }
      : { kind, text: clean, id: `local-${++worker.itemId}`, thinking: '', streaming: false });
    worker.items = worker.items.slice(-WORKBENCH_LIMITS.chatWindow);
  }

  const backend: WorkerBackend = {
    async stopServer() {
      stopped = true;
      for (const id of workspaces.keys()) close(id);
    },
    async workspaceCreate(cwd) {
      return reserve(cwd);
    },
    async worktreeCreate(repo, branch) {
      if (stopped || !opts.git || !isValidWorkbenchBranch(branch)) throw new Error('Cannot create the worktree');
      opts.mkdirp(opts.worktrees);
      const checkout = path.join(opts.worktrees, branch.replaceAll('/', '-'));
      // Reserve the handle before Git starts so cancellation can close it without losing
      // the path to a checkout Git finishes creating in the meantime.
      const reserved = reserve(checkout);
      let result;
      try {
        result = await opts.exec(opts.git, [
          ...GIT_SAFE_CONFIG, '-c', 'core.hooksPath=/dev/null', '-C', repo, 'worktree', 'add', '-b', branch, '--', checkout,
        ], 45_000, { ...opts.codexEnv, ...GIT_SAFE_ENV });
        if (result.code !== 0) throw new Error('Git could not create the worktree');
      } catch (error) {
        close(reserved.workspaceId);
        throw error;
      }
      return { ...reserved, path: checkout, repoKey: null };
    },
    async workspaceList() {
      return [...workspaces.keys()].map((workspaceId) => ({ workspaceId, repoKey: null, isLinkedWorktree: false }));
    },
    async workspaceClose(workspaceId) {
      close(workspaceId);
    },
    async agentStart(name, paneId, args, agent) {
      const workspaceId = paneId.split(':')[0]!;
      const workspace = workspaces.get(workspaceId);
      if (stopped || !workspace || workspace.paneId !== paneId || agents.has(name)) throw new Error('Invalid local worker');
      const worker: Worker = {
        workspaceId, status: 'idle', exited: false, output: '', items: [], partial: '', itemId: 0, sending: false,
        dispose: () => {}, prompt: async () => { throw new Error('Worker not ready'); },
      };
      agents.set(name, worker);
      const exited = () => { worker.exited = true; };
      try {
        if (agent === 'codex') {
          if (!opts.codex) throw new Error('Codex CLI missing');
          const child = opts.spawn(opts.codex, ['app-server', '--listen', 'stdio://'], opts.codexEnv, workspace.cwd);
          const client = createCodexWorker(child, (event) => {
            if (event.kind === 'settled') {
              if (event.failed) {
                worker.exited = true;
              } else worker.status = 'done';
              worker.partial = '';
            } else if (event.final) {
              addItem(worker, 'assistant', event.text);
              worker.output = sanitizeWorkbenchText(event.text).slice(-WORKBENCH_LIMITS.taskOutputTail);
              worker.partial = '';
            } else {
              worker.partial = (worker.partial + sanitizeWorkbenchText(event.text)).slice(0, WORKBENCH_LIMITS.itemText);
            }
          }, exited);
          worker.dispose = client.dispose;
          worker.prompt = async (text) => {
            const before = worker.items.length;
            addItem(worker, 'user', stripSessionContext(text));
            try {
              await client.prompt(text);
            } catch (error) {
              if (worker.items.length === before + 1 && worker.items.at(-1)?.kind === 'user') worker.items.pop();
              throw error;
            }
          };
          await client.start(workspace.cwd);
        } else {
          const child = opts.spawn(opts.pi, ['--mode', 'rpc', '--no-extensions', ...args], { ...opts.piEnv, [WORKER_PANE_ENV]: paneId }, workspace.cwd);
          const client = createPiRpcClient(child, {
            onEvent: (event) => {
              if (event.type === 'agent_start') worker.status = 'working';
              if (event.type === 'agent_settled') worker.status = 'done';
              const msg = event.message;
              if (event.type === 'message_end' && msg && typeof msg === 'object' && 'role' in msg && msg.role === 'assistant' && 'content' in msg && Array.isArray(msg.content)) {
                const content = msg.content.filter((part) => part?.type === 'text' && typeof part.text === 'string');
                worker.output = sanitizeWorkbenchText(content.map((part) => part.text).join('\n')).slice(-WORKBENCH_LIMITS.taskOutputTail);
              }
            },
            onExit: exited,
          });
          worker.dispose = client.dispose;
          worker.prompt = (text, streaming) => client.prompt(promptText(text), streaming);
          await client.ping();
        }
      } catch (error) {
        close(workspaceId);
        throw error;
      }
    },
    async agentPrompt(name, text) {
      const worker = agents.get(name);
      if (!worker || worker.exited || worker.sending) throw new Error('Worker cannot accept a message');
      const previous = worker.status;
      worker.sending = true;
      worker.status = 'working';
      try {
        await worker.prompt(text, previous === 'working' || previous === 'blocked');
      } catch (error) {
        if (worker.status === 'working') worker.status = previous;
        throw error;
      } finally {
        worker.sending = false;
      }
    },
    async agentList() {
      return [...agents.entries()].filter(([, worker]) => !worker.exited)
        .map(([name, worker]) => ({ name, status: worker.status, workspaceId: worker.workspaceId }));
    },
    async agentRead(name) {
      return agents.get(name)?.output ?? '';
    },
  };

  return Object.assign(backend, {
    chat(name: string): ChatItem[] | null {
      const worker = agents.get(name);
      if (!worker || (worker.items.length === 0 && worker.partial === '')) return null;
      return worker.partial ? [...worker.items, { kind: 'assistant', id: `local-${worker.itemId + 1}`, text: worker.partial, thinking: '', streaming: true }] : [...worker.items];
    },
  });
}

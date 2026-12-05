// Workbench manager — the state machine behind the Workbench screen.
//
// It owns three things:
//   - the ORCHESTRATOR: one headless `pi --mode rpc` child the user chats with. Its transcript
//     is folded from pi's events (piEvents.ts); its `propose_tasks` calls become task cards;
//   - local Pi or Codex child processes, or AiOpt's herdr session over SSH, where each approved task
//     runs as an interactive pi WORKER in its own workspace (optionally a fresh git worktree),
//     which the user can attach to from any terminal;
//   - the task board and the granted folders.
//
// What persists in `<dataDir>` (docs/dev-rules/credentials-and-local-storage.md §2):
//   - `folders.json`: the granted folders;
//   - `tasks.json`: the board. It is also the coordinator's view of the board (its `list_tasks`
//     tool and the `/aiopt-task-update` command read it), so it carries a short brief and the
//     tail of a worker's terminal captured when the task stopped for review or input. Tasks that
//     were live come back `stopped` (their workers ended with the old herdr server);
//   - `sessions/`: pi's own session files, one per conversation, so "new conversation" keeps
//     the old one and the last one reopens on start. The renderer names a conversation by the
//     uuid in a file name main listed itself, never by a path;
//   - `settings.json`: the user's workbench preferences, overrides only;
//   - `task-sessions/<taskId>/`: a local worker's own pi session file (its worker chat, read
//     back by `taskOutput`), removed with the task.
//
// Security notes (docs/dev-rules/electron-security-and-process-boundaries.md,
// credentials-and-local-storage.md):
//   - every binary, argv and path is built here from main-side state. The renderer names a
//     task or folder by an opaque id minted here; folders enter only through the main-side
//     picker (`addFolder` is called by the IPC layer with the dialog's result);
//   - the model credential (the proxy route token, or the provider key for a direct binding)
//     reaches the children through their ENVIRONMENT only (`AIOPT_WB_KEY`, which pi's
//     models.json references as `$AIOPT_WB_KEY`). It is never written to disk, never put in an
//     argv (visible in `ps`), never logged, and never part of the snapshot;
//   - the orchestrator gets only read-only tools, confined to the granted folders by its
//     extension (orchestratorExtension.ts). Workers are full coding agents: they run with the
//     user's permissions in the folder the user approved, like running pi by hand there. Local
//     workers' `write` / `edit` outside their folder and the granted folders wait for the
//     user's confirmation in the workbench (workerExtension.ts, writeGate.ts); `bash` is not gated.
//
// Electron-free: every side effect goes through the injected deps, so it unit-tests with fakes.

import path from 'node:path';
import {
  DEFAULT_WORKBENCH_SETTINGS,
  WORKBENCH_HERDR_SESSION,
  WORKBENCH_LIMITS,
  branchSlugFor,
  isLiveTaskStatus,
  isTaskStatus,
  isValidConversationId,
  isValidFolderRelPath,
  isValidFolderSegment,
  isValidWorkbenchBranch,
  isValidWorkbenchId,
  sanitizeWorkbenchText,
  searchExcerpt,
  searchQueryTerms,
  foldSearchText,
  type ConversationMatch,
  type ConversationSearchHit,
  type ConversationSearchResult,
  type ConversationView,
  type FolderEntry,
  type FilePreview,
  type FolderListing,
  type FolderView,
  type TaskChanges,
  type TaskOutput,
  type ChatItem,
  type TaskFailure,
  type TaskOrigin,
  type TaskStatus,
  type TimelineEvent,
  type TurnOutcome,
  type TaskView,
  type HerdrProbeView,
  type WorkbenchIssue,
  type WorkbenchModel,
  type WorkbenchSettings,
  type WorkbenchNotifyPreview,
  type WorkbenchChatPage,
  type WorkbenchSnapshot,
  type WorkbenchStatus,
  isValidHerdrSshTarget,
  isWorkbenchAgent,
  type WorkbenchAgent,
  IMAGE_ONLY_MESSAGE,
  type ChatImage,
} from '../../shared/workbench';
import { expandTaskMentions } from '../../shared/taskMention';
import {
  attachSessionContext,
  parseSessionMentions,
  sessionContextBlock,
  stripSessionContext,
} from '../../shared/sessionMention';
import type { SessionRef, SessionTranscript } from '../../shared/agentSessions';
import { throwIpcError } from '../ipc/validate';
import type { Logger } from '../logger';
import { FOLDER_TREE_HIDDEN } from './folderOps';
import { homeRelativeDisplayPath } from '../displayPath';
import {
  candidateBinDirs,
  createHerdrClient,
  HerdrError,
  type ExecResult,
  type HerdrClient,
  type HerdrClientOptions,
} from './herdrCli';
import { createLocalWorkerBackend, type WorkerBackend } from './localWorkerBackend';
import { createPiRpcClient, type PiChild, type PiRpcClient } from './piRpc';
import { createTranscript, type ProposedTask } from './piEvents';
import {
  dependenciesMet as depsMet,
  normalizeDependsOnIds,
  wouldCreateCycle,
} from './taskDepends';
import { nextTaskStatus, taskAllows, type TaskAction } from './taskModel';
import {
  FOLDERS_FILE_ENV,
  ORCHESTRATOR_EXTENSION_SOURCE,
  ORCHESTRATOR_SYSTEM_PROMPT,
  ORCHESTRATOR_TOOLS,
  TASKS_FILE_ENV,
  TASK_UPDATE_COMMAND,
} from './orchestratorExtension';
import { installManagedHerdr } from './herdrInstall';
import { WORKER_EXTENSION_SOURCE } from './workerExtension';
import { WRITE_GATE_DIR_ENV, createWriteGate, type WriteGate } from './writeGate';
import { createTimeline, parseTimeline } from './timeline';
import { TASK_SESSION_TAIL_BYTES, newestSessionFile, parseTaskSession } from './taskSession';
import {
  EMPTY_SKILL_SCAN,
  skillScanSignature,
  skillViews,
  workerSkillArgs,
  skillCommandLine,
  type SkillLibraryScan,
} from './workbenchSkills';
import { GIT_SAFE_CONFIG, GIT_SAFE_ENV, isCommitId, readHeadCommit, readTaskChanges, type GitExec } from './taskChanges';
import {
  herdrExecForTarget,
  herdrSpawnArgv,
  probeHerdrVersion,
  resolveLocalHerdrBinary,
} from './herdrProbe';

/** The model the workbench agents use, resolved main-side from pi's binding in Providers. */
export interface ResolvedWorkbenchModel {
  view: WorkbenchModel;
  baseUrl: string;
  /** pi's model-adapter id (`openai-completions`, `anthropic-messages`, …). */
  api: string;
  /** The name sent on the wire. */
  modelId: string;
  /** SECRET-CLASS: the route token or provider key. Env only; never disk, argv, log or IPC. */
  key: string;
}

export interface WorkbenchFs {
  mkdirp(dir: string): void;
  /** Atomic write (temp + rename). */
  writeFile(file: string, contents: string): void;
  /** File contents, or null when missing/unreadable. */
  readFile(file: string): string | null;
  isDirectory(p: string): boolean;
  /** Canonical absolute path, or null when it does not exist. */
  realpath(p: string): string | null;
  /** Entry names in a directory ([] when missing). */
  listDir(dir: string): string[];
  /** Entries of a directory with their kind, not following symlinks ('other'); [] when missing. */
  listDirEntries(dir: string): { name: string; kind: 'dir' | 'file' | 'other' }[];
  /** Size and mtime of a regular file (not following a symlink), or null. */
  statFile(file: string): { size: number; mtimeMs: number } | null;
  /** Up to `maxBytes` from the start of a file, or null when unreadable. */
  readFileHead(file: string, maxBytes: number): string | null;
  /**
   * Up to `maxBytes` of a REGULAR file plus its size, checked on the open descriptor (no
   * symlink followed, never blocking on a FIFO/device); null when it is anything else.
   */
  readRegularFileHead(file: string, maxBytes: number): { head: string; size: number } | null;
  /** The last `maxBytes` of a REGULAR file plus its size, checked like `readRegularFileHead`. */
  readRegularFileTail(file: string, maxBytes: number): { tail: string; size: number } | null;
  removeFile(file: string): void;
  /** Remove a directory if it is empty (anything else is left alone, silently). */
  removeEmptyDir(dir: string): void;
}

export interface WorkbenchDeps {
  platform: NodeJS.Platform;
  arch: string;
  /** `<userData>/workbench`. */
  dataDir: string;
  homeDir: string;
  /** The launching environment (only an allowlist of it is passed on). */
  env: Readonly<Record<string, string | undefined>>;
  fs: WorkbenchFs;
  /** Resolve a CLI name to an executable path, or null. */
  findBinary(name: 'pi' | 'herdr' | 'git' | 'codex', dirs: readonly string[]): string | null;
  /** Starts a local worker in its own process group. */
  spawnWorker?: WorkbenchDeps['spawnPi'];
  /** Whether a path is an executable regular file (used to prefer the managed herdr copy). */
  isExecutableFile: (file: string) => boolean;
  resolveModel(): ResolvedWorkbenchModel | null;
  /** execFile (no shell). Resolves on a non-zero exit. */
  exec(file: string, args: readonly string[], timeoutMs: number, env: Record<string, string>): Promise<ExecResult>;
  /** Spawn a detached, unref'd process with stdio ignored (outlives AiOpt if it must). */
  spawnDetached(file: string, args: readonly string[], env: Record<string, string>, cwd: string): void;
  /** Spawn the orchestrator with piped stdio. */
  spawnPi(file: string, args: readonly string[], env: Record<string, string>, cwd: string): PiChild;
  /** Whether a folder is inside a git work tree. */
  isGitRepo(dir: string): Promise<boolean>;
  onChange(): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Run `fn` every `ms`; returns a canceller. */
  every(ms: number, fn: () => void): () => void;
  /** A fresh id matching `[a-z0-9]{10}`. */
  randomId(): string;
  logger: Logger;
  /** Test seam for the legacy herdr transport. Without it, only SSH uses herdr. */
  createHerdr?: (opts: HerdrClientOptions) => HerdrClient;
  /**
   * Read an agent session for an @session mention (the read-only session store). Absent:
   * mentions stay as typed. Its text goes to the coordinator fenced as untrusted data.
   */
  readSession?: (ref: SessionRef) => Promise<SessionTranscript>;
  /**
   * A worker's `write` / `edit` outside the workbench folders is now waiting for the user
   * (writeGate.ts): raise a notification when no AiOpt window has focus.
   */
  onWriteRequest?: (req: { taskTitle: string }) => void;
  /**
   * Scan the Skills library (workbenchSkills.ts). Absent: workers get no skill flags and the
   * `/` picker offers no skills.
   */
  scanSkills?: () => SkillLibraryScan;
}

export interface TaskDraft {
  agent?: WorkbenchAgent;
  title: string;
  prompt: string;
  folderId?: string | null;
  isolated?: boolean;
  dependsOn?: string[] | null;
}


export interface WorkbenchManager {
  getSnapshot(): WorkbenchSnapshot;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Best-effort, non-blocking teardown for app quit. */
  shutdown(): void;
  chatSend(text: string, images?: readonly ChatImage[]): Promise<void>;
  chatAbort(): Promise<void>;
  chatReset(): Promise<void>;
  /** `dir` comes from the main-side folder picker, never from the renderer. */
  addFolder(dir: string): Promise<void>;
  removeFolder(folderId: string): void;
  /**
   * Read-only listing of one directory inside a granted folder. `relPath` is `/`-separated
   * and relative to the folder; anything resolving outside it (`..`, a symlink) is refused.
   */
  listFolder(folderId: string, relPath: string): FolderListing;
  /** Read-only text preview of one regular file inside a granted folder (same confinement). */
  readFolderFile(folderId: string, relPath: string): FilePreview;
  /**
   * The absolute path of a file or directory inside a granted folder, for "reveal in file
   * manager" only. Resolved and confined here; the renderer never supplies or sees it.
   */
  resolveFolderEntry(folderId: string, relPath: string): string;
  /**
   * A granted folder's canonical root and display name, for the explorer's file operations
   * (folderOps.ts confines every path to it). NOT_FOUND for an unknown or missing folder.
   */
  folderRoot(folderId: string): { root: string; name: string };
  createTask(draft: TaskDraft): string;
  updateTask(taskId: string, patch: Partial<TaskDraft>): void;
  launchTask(taskId: string): void;
  messageTask(taskId: string, text: string): Promise<void>;
  completeTask(taskId: string): Promise<void>;
  stopTask(taskId: string): Promise<void>;
  removeTask(taskId: string): Promise<void>;
  taskOutput(taskId: string): Promise<TaskOutput>;
  /** What a task changed in its checkout (read-only git; local herdr only). */
  taskChanges(taskId: string): Promise<TaskChanges>;
  /** Launch every proposed task that has a folder, up to the live limit; returns how many. */
  runAll(): number;
  /** Approve tasks to run; each launches once its dependencies are done and a slot is free. */
  approveTasks(taskIds: readonly string[]): void;
  /** Approve every proposed task of one conversation's plan (runs the DAG to completion). */
  runPlan(conversationId: string): void;
  /**
   * Answer a worker's held write outside the workbench folders, named by the id
   * `getSnapshot().pendingWrites` listed. False when it is not (or no longer) waiting.
   */
  decideWrite(requestId: string, allow: boolean): boolean;
  /** Reopen a past conversation, named by the id `getSnapshot().conversations` listed. */
  openConversation(conversationId: string): Promise<void>;
  /**
   * Full-text search of the listed conversations: titles, then the user's and the assistant's
   * words (never tool calls or their output). Every term must occur; title hits come first.
   */
  searchConversations(query: string): ConversationSearchResult;
  /** Give a listed conversation a title of the user's own; '' goes back to its first message. */
  renameConversation(conversationId: string, title: string): void;
  /** Task status changes, oldest first (capped; display data only). */
  timeline(): TimelineEvent[];
  /** Older transcript items before `beforeId` (an id a snapshot or earlier page carried). */
  chatPage(beforeId: string): WorkbenchChatPage;
  deleteConversation(conversationId: string): void;
  updateSettings(patch: Partial<WorkbenchSettings>): void;
  /** Re-check PATH / managed copy (and remote version when configured). */
  refreshHerdrProbe(): Promise<void>;
  /** Download herdr into the workbench data dir (macOS / Linux). */
  installHerdr(): Promise<void>;
}

/** The provider slug the workbench's own pi config defines. */
export const WORKBENCH_PI_PROVIDER = 'aiopt-wb';
export const WORKBENCH_KEY_ENV = 'AIOPT_WB_KEY';

/** How often herdr is asked for the workers' state. */
export const POLL_MS = 3000;
/** How often an idle session is swept for workspaces no task holds (see sweepOrphanWorkspaces). */
export const SWEEP_EVERY_POLLS = 20;
const SERVER_READY_TRIES = 40;
const SERVER_READY_DELAY_MS = 250;
/** One read-only git call of a task-changes read (a large diff can take a while). */
const GIT_READ_TIMEOUT_MS = 20_000;
/** Task changes that land together reach the coordinator as one update. */
export const NOTIFY_DEBOUNCE_MS = 1500;
/** How much of a session file is read for its title (the first user message is near the top). */
const SESSION_HEAD_BYTES = 32 * 1024;
/** How much of one session file a search reads (the rest of a huge transcript is not searched). */
const SEARCH_READ_BYTES = 4 * 1024 * 1024;
/** Characters of one conversation's words a search keeps (in memory, per listed conversation). */
const SEARCH_TEXT_CHARS = 256 * 1024;
/** A task's brief as the coordinator sees it on the board (the full prompt stays with the task). */
const TASK_BRIEF_CHARS = 600;
/** pi's session file name: `<ISO time with - for :>_<uuid>.jsonl`. */
const SESSION_FILE_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
/** Live-task statuses from polling that need the user or coordinator to act (see queueNotify). */
const NOTIFY_STATUSES: readonly TaskStatus[] = ['review', 'blocked', 'failed'];
const TASK_ORIGINS: readonly TaskOrigin[] = ['orchestrator', 'user'];
const TASK_FAILURES: readonly TaskFailure[] = ['herdr_error', 'folder_missing', 'agent_lost'];

/**
 * Worker pi flags: ignore project-local `.pi` files (a repo must not be able to load code into
 * the worker just by being opened) and skip startup network calls. The model comes from the
 * workbench's own settings.json, so nothing secret or model-specific is on the command line.
 */
export const WORKER_PI_ARGS: readonly string[] = ['--no-approve', '--offline'];
/** How often polling rescans the Skills library for the `/` picker. */
const SKILL_RESCAN_MS = 15_000;

/** Variables carried over from the launching environment. Everything else is dropped. */
const ENV_ALLOWLIST = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TERM',
  'COLORTERM',
  'SSH_AUTH_SOCK',
] as const;

interface FolderRecord {
  id: string;
  name: string;
  path: string;
  isGitRepo: boolean;
}

interface TaskRecord {
  id: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  origin: TaskOrigin;
  agent: WorkbenchAgent;
  folderId: string | null;
  isolated: boolean;
  branch: string | null;
  agentName: string | null;
  failure: TaskFailure | null;
  createdAt: number;
  updatedAt: number;
  /** herdr workspace hosting the worker, while one is open. */
  workspaceId: string | null;
  /** Absolute worktree checkout, when isolated and created. */
  worktreePath: string | null;
  /** The repo the worktree belongs to (the folder's path at launch). */
  worktreeRepo: string | null;
  repoKey: string | null;
  /** The checkout's HEAD when the task last started fresh: what "its changes" are diffed against. */
  baseCommit: string | null;
  /** When the worker was last given a message (for the idle grace window). */
  promptAt: number;
  /** The worker's terminal tail when it last stopped for review or input (for the coordinator). */
  outputTail: string;
  dependsOn: string[];
  thread: { text: string; at: number }[];
  /** The coordinator conversation whose plan this task belongs to (see TaskView). */
  conversationId: string | null;
  /** Approved by the user to run (see TaskView). Never set by the coordinator. */
  approved: boolean;
}

interface TasksDoc {
  version: 1;
  /** The conversation the coordinator is in now: its tools see only that plan's tasks. */
  currentConversationId?: string | null;
  tasks: {
    id: string;
    title: string;
    status: TaskStatus;
    origin: TaskOrigin;
    agent?: WorkbenchAgent;
    folderId: string | null;
    /** The folder's name, for the coordinator. */
    folder: string | null;
    isolated: boolean;
    branch: string | null;
    failure: TaskFailure | null;
    /** The start of the prompt, for the coordinator. */
    brief: string;
    prompt: string;
    output: string;
    worktreePath: string | null;
    worktreeRepo: string | null;
    repoKey: string | null;
    baseCommit?: string | null;
    createdAt: number;
    updatedAt: number;
    dependsOn?: string[];
    thread?: { text: string; at: number }[];
    conversationId?: string | null;
    approved?: boolean;
  }[];
}

interface ConversationRecord {
  id: string;
  file: string;
  title: string;
  updatedAt: number;
}

/** One user or assistant message of a saved conversation, as a search reads it. */
interface SearchMessage {
  role: 'user' | 'assistant';
  text: string;
  folded: string;
}

interface FoldersDoc {
  version: 1;
  folders: { id: string; name: string; path: string; git: boolean }[];
}

/** The conversation uuid in a pi session file name, or null. */
function conversationIdOf(sessionFile: string | null): string | null {
  return sessionFile ? (SESSION_FILE_RE.exec(sessionFile)?.[1] ?? null) : null;
}

function errorCode(err: unknown): string {
  if (err instanceof HerdrError) return err.code;
  return err instanceof Error ? err.name : 'unknown';
}

function parseTaskThread(raw: unknown): { text: string; at: number }[] {
  if (!Array.isArray(raw)) return [];
  const out: { text: string; at: number }[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const text = sanitizeWorkbenchText(String((entry as { text?: unknown }).text ?? '')).slice(
      0,
      WORKBENCH_LIMITS.taskPrompt,
    );
    const at = (entry as { at?: unknown }).at;
    if (text === '' || typeof at !== 'number' || !Number.isFinite(at)) continue;
    out.push({ text, at });
    if (out.length >= WORKBENCH_LIMITS.taskThreadMessages) break;
  }
  return out;
}

export function createWorkbenchManager(deps: WorkbenchDeps): WorkbenchManager {
  const log = deps.logger;
  const piAgentDir = path.join(deps.dataDir, 'pi-agent');
  const orchestratorCwd = path.join(deps.dataDir, 'orchestrator');
  const extensionFile = path.join(deps.dataDir, 'orchestrator-extension.mjs');
  const foldersFile = path.join(deps.dataDir, 'folders.json');
  /** Local workers' pi extension: the write gate (workerExtension.ts). */
  const workerExtensionFile = path.join(deps.dataDir, 'worker-extension.mjs');
  /** Where workers hold writes outside the workbench folders for the user (writeGate.ts). */
  const writeGateDir = path.join(deps.dataDir, 'write-gate');
  const tasksFile = path.join(deps.dataDir, 'tasks.json');
  const settingsFile = path.join(deps.dataDir, 'settings.json');
  /** Titles the user gave conversations, by session uuid (main-owned; pi never reads it). */
  const conversationsFile = path.join(deps.dataDir, 'conversations.json');
  /** Task status changes and coordinator turns for the timeline view (display data only). */
  const timelineFile = path.join(deps.dataDir, 'timeline.json');
  const sessionsDir = path.join(deps.dataDir, 'sessions');
  const taskSessionsDir = path.join(deps.dataDir, 'task-sessions');
  /** The last parse of each task's session file, reused while the file is unchanged. */
  const taskChatCache = new Map<string, { file: string; size: number; mtimeMs: number; items: ChatItem[] }>();

  let status: WorkbenchStatus = 'stopped';
  let issue: WorkbenchIssue | null = null;
  let model: WorkbenchModel | null = null;
  let rpc: PiRpcClient | null = null;
  let workerBackend: WorkerBackend | null = null;
  let localWorkers: ReturnType<typeof createLocalWorkerBackend> | null = null;
  let codexBinary = deps.findBinary('codex', candidateBinDirs(deps.env.PATH, deps.homeDir));
  /** The active worker transport; preference changes take effect on the next start. */
  let remoteWorkers = false;
  let herdrBinary: string | null = null;
  let gitBinary: string | null = null;
  let cliEnv: Record<string, string> = {};
  /** Whether THIS process started the aiopt herdr server (so a restart may reuse it). */
  let ownsServer = false;
  let cancelPoll: (() => void) | null = null;
  /** Set while local workers run with the write gate (not over SSH: the files would be remote). */
  let writeGate: WriteGate | null = null;
  /** Each launched task's herdr pane (memory only), naming who asks through the write gate. */
  const paneOfTask = new Map<string, string>();
  let polling = false;
  let pollsSinceSweep = 0;
  let startSeq = 0;
  const launching = new Set<string>();
  const transcript = createTranscript();
  /** The uuid of the conversation the coordinator is in now; its tasks are the plan in view. */
  let currentConversationId: string | null = null;
  let folders: FolderRecord[] = loadFolders();
  const tasks = new Map<string, TaskRecord>(loadTasks().map((t) => [t.id, t]));
  let tasksSignature = signatureOf();
  const timeline = createTimeline(parseTimeline(deps.fs.readFile(timelineFile)), tasks.values(), deps.now);
  let settingsDoc: Record<string, unknown> = readJson(settingsFile);
  let settings: WorkbenchSettings = settingsFrom(settingsDoc);
  /** The Skills library as last scanned; refreshed on start, before a launch, and while polling. */
  let skillScan: SkillLibraryScan = EMPTY_SKILL_SCAN;
  let skillScanAt = Number.NEGATIVE_INFINITY;
  const customTitles: Map<string, string> = loadCustomTitles();
  /** What a search reads of each session file, kept while the file stays the same. */
  const searchCache = new Map<string, { size: number; mtimeMs: number; messages: SearchMessage[] }>();
  let conversations: ConversationRecord[] = listConversations();
  /** Basename of the session file the coordinator is in now. */
  let currentSession: string | null = null;
  /** Whether the coordinator's current turn answers the user (auto-run applies only then). */
  let userTurn = false;
  /** How the coordinator's open turn is ending, from its last reply (null: it replied). */
  let turnOutcome: 'error' | 'aborted' | null = null;
  const pendingNotify = new Set<string>();
  let notifyScheduled = false;
  let lastNotify: WorkbenchNotifyPreview | null = null;
  let herdrInstalling = false;
  let herdrProbeVersion: string | null = null;
  let herdrProbeSource: HerdrProbeView['source'] = null;
  let herdrProbeBinary: string | null = null;

  function herdrSshTarget(): string | null {
    const t = settings.herdrSshTarget;
    return t && isValidHerdrSshTarget(t) ? t : null;
  }

  function resolveHerdrLocal(): { binary: string | null; source: HerdrProbeView['source'] } {
    return resolveLocalHerdrBinary({
      workbenchDataDir: deps.dataDir,
      pathEnv: deps.env.PATH,
      homeDir: deps.homeDir,
      isExecutable: deps.isExecutableFile,
    });
  }

  function herdrDisplayPath(binary: string | null, source: HerdrProbeView['source']): string | null {
    if (!binary) return null;
    if (source === 'managed') return homeRelativeDisplayPath(binary, deps.homeDir);
    return homeRelativeDisplayPath(binary, deps.homeDir);
  }

  function buildHerdrProbeView(): HerdrProbeView {
    const remote = herdrSshTarget() !== null;
    const installed = remote ? herdrProbeVersion !== null : herdrProbeBinary !== null;
    return {
      installed,
      source: remote ? null : herdrProbeSource,
      displayPath: remote ? herdrSshTarget() : herdrDisplayPath(herdrProbeBinary, herdrProbeSource),
      version: herdrProbeVersion,
      installing: herdrInstalling,
      remote,
    };
  }

  async function refreshHerdrProbe(): Promise<void> {
    const ssh = herdrSshTarget();
    if (!ssh) {
      const resolved = resolveHerdrLocal();
      herdrProbeBinary = resolved.binary;
      herdrProbeSource = resolved.source;
    } else {
      herdrProbeBinary = null;
      herdrProbeSource = null;
    }
    const local = resolveHerdrLocal();
    const binary = local.binary ?? 'herdr';
    const probeEnv =
      cliEnv.PATH !== undefined ? cliEnv : baseEnv(candidateBinDirs(deps.env.PATH, deps.homeDir));
    try {
      herdrProbeVersion = await probeHerdrVersion(
        (file, args, timeoutMs) => deps.exec(file, args, timeoutMs, probeEnv),
        binary,
        ssh,
      );
    } catch {
      herdrProbeVersion = null;
    }
    if (ssh && !herdrProbeVersion) {
      // Remote probe failed — treat as not installed for tasks.
    } else if (!ssh && !local.binary) {
      herdrProbeVersion = null;
    }
    changed();
  }

  async function installHerdr(): Promise<void> {
    if (deps.platform === 'win32') throwIpcError('INVALID_PARAMS', 'unsupported platform');
    if (herdrInstalling) return;
    herdrInstalling = true;
    changed();
    try {
      await installManagedHerdr(deps.dataDir, deps.platform, deps.arch);
      const resolved = resolveHerdrLocal();
      herdrProbeBinary = resolved.binary;
      herdrProbeSource = resolved.source;
      await refreshHerdrProbe();
    } catch (err) {
      log.error('workbench.herdr_install_failed', { code: errorCode(err) });
      throwIpcError('INTERNAL', 'herdr install failed');
    } finally {
      herdrInstalling = false;
      changed();
    }
  }

  /** Every change goes through here; the board is written whenever it actually moved. */
  function changed(): void {
    const next = signatureOf();
    if (next !== tasksSignature) {
      tasksSignature = next;
      saveTasks();
      if (timeline.observe(tasks.values())) saveTimeline();
    }
    deps.onChange();
  }

  function saveTimeline(): void {
    try {
      deps.fs.mkdirp(deps.dataDir);
      deps.fs.writeFile(timelineFile, timeline.toJson());
    } catch (err) {
      // The timeline keeps the events in memory; the next one tries again.
      log.error('workbench.timeline_write_failed', { code: errorCode(err) });
    }
  }

  // --- folders --------------------------------------------------------------------------

  function loadFolders(): FolderRecord[] {
    const text = deps.fs.readFile(foldersFile);
    if (!text) return [];
    try {
      const doc = JSON.parse(text) as Partial<FoldersDoc>;
      if (!Array.isArray(doc.folders)) return [];
      const out: FolderRecord[] = [];
      for (const raw of doc.folders) {
        // Records on disk are re-validated, not trusted: a bad one is dropped.
        if (
          !raw ||
          typeof raw.id !== 'string' ||
          !/^[a-z0-9]{1,32}$/.test(raw.id) ||
          typeof raw.path !== 'string' ||
          !path.isAbsolute(raw.path) ||
          out.some((f) => f.id === raw.id || f.path === raw.path)
        ) {
          continue;
        }
        out.push({ id: raw.id, name: path.basename(raw.path) || raw.path, path: raw.path, isGitRepo: raw.git === true });
        if (out.length >= WORKBENCH_LIMITS.folders) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  function saveFolders(): void {
    try {
      deps.fs.mkdirp(deps.dataDir);
      deps.fs.writeFile(foldersFile, `${JSON.stringify(foldersDoc(), null, 2)}\n`);
      saveTasks();
    } catch (err) {
      log.error('workbench.folders_write_failed', { code: errorCode(err) });
      throwIpcError('INTERNAL', 'could not save folders');
    }
  }

  /** Also the orchestrator extension's grant list (it re-reads the file on every tool call). */
  function foldersDoc(): FoldersDoc {
    return {
      version: 1,
      folders: folders.map((f) => ({ id: f.id, name: f.name, path: f.path, git: f.isGitRepo })),
    };
  }

  function folderById(id: string | null): FolderRecord | null {
    return id ? (folders.find((f) => f.id === id) ?? null) : null;
  }

  /** Pi worker flags with the write gate and the Skills library loaded for local tasks. */
  function workerArgs(taskId: string): string[] {
    return [
      ...WORKER_PI_ARGS,
      '--extension',
      workerExtensionFile,
      '--session-dir',
      taskSessionDir(taskId),
      ...workerSkillArgs(skillScan, settings.taskSkills),
    ];
  }

  /** A local worker's pi session directory (main-built: the task id is one main minted). */
  function taskSessionDir(taskId: string): string {
    return path.join(taskSessionsDir, taskId);
  }

  /** Rescan the Skills library at most every SKILL_RESCAN_MS unless `force`d. */
  function refreshSkills(force: boolean): void {
    if (!deps.scanSkills) return;
    const now = deps.now();
    if (!force && now - skillScanAt < SKILL_RESCAN_MS) return;
    skillScanAt = now;
    let next: SkillLibraryScan;
    try {
      next = deps.scanSkills();
    } catch (err) {
      log.warn('workbench.skills_scan_failed', { code: errorCode(err) });
      next = EMPTY_SKILL_SCAN;
    }
    const before = skillScanSignature(skillScan);
    skillScan = next;
    if (skillScanSignature(next) !== before) changed();
  }

  /**
   * The live task whose worker runs in `cwd` (its worktree, or its folder when in
   * place), or null. A write-gate request names its `cwd`; one that matches no live task is
   * refused without asking the user.
   */
  function liveTaskIn(cwd: string, pane: string | null): { id: string; title: string } | null {
    const want = deps.fs.realpath(cwd);
    if (!want) return null;
    const hits: TaskRecord[] = [];
    for (const t of tasks.values()) {
      if (!isLiveTaskStatus(t.status)) continue;
      // A task whose pane we know is not the one asking from another pane.
      const known = paneOfTask.get(t.id);
      if (t.agent !== 'pi' || (pane && known !== pane) || (localWorkers && !pane)) continue;
      const dir = t.worktreePath ?? folderById(t.folderId)?.path ?? null;
      if (dir && deps.fs.realpath(dir) === want) hits.push(t);
    }
    // Several in-place tasks in one folder, and the pane does not say which: ask on nobody's behalf.
    const [t] = hits;
    return hits.length === 1 && t ? { id: t.id, title: t.title } : null;
  }

  /** Map the orchestrator's folder hint to a granted folder. */
  function folderForHint(hint: string | null): string | null {
    if (hint) {
      const lower = hint.toLowerCase();
      const hit = folders.find((f) => f.name.toLowerCase() === lower || f.path === hint);
      if (hit) return hit.id;
    }
    return folders.length === 1 ? folders[0]!.id : null;
  }

  // --- task board file ------------------------------------------------------------------

  function signatureOf(): string {
    // Cheap to compute on every change (streamed chat events included); covers every field
    // a mutation touches.
    // The current conversation is in the board file too (it scopes the coordinator's tools).
    let sig = `${currentConversationId};`;
    for (const t of tasks.values()) {
      sig += `${t.id}|${t.status}|${t.updatedAt}|${t.folderId}|${t.isolated}|${t.branch}|${t.failure}|`;
      sig += `${t.worktreePath}|${t.title}|${t.prompt.length}|${t.outputTail.length}|${t.dependsOn.join(',')}|${t.approved}|${t.conversationId};`;
    }
    return sig;
  }

  function absOrNull(value: unknown): string | null {
    return typeof value === 'string' && path.isAbsolute(value) ? value : null;
  }

  function loadTasks(): TaskRecord[] {
    const text = deps.fs.readFile(tasksFile);
    if (!text) return [];
    try {
      const doc = JSON.parse(text) as Partial<TasksDoc>;
      if (!Array.isArray(doc.tasks)) return [];
      const out: TaskRecord[] = [];
      const dependsRaw = new Map<string, unknown>();
      for (const raw of doc.tasks as unknown[]) {
        // Re-validated like folders.json: a record that does not fit is dropped or narrowed.
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        if (!isValidWorkbenchId(r.id) || out.some((t) => t.id === r.id)) continue;
        if (typeof r.title !== 'string' || typeof r.prompt !== 'string' || !isTaskStatus(r.status)) continue;
        const title = cleanTitle(r.title);
        const prompt = cleanPrompt(r.prompt);
        if (title === '' || prompt === '') continue;
        const folderId = typeof r.folderId === 'string' && folderById(r.folderId) ? r.folderId : null;
        const worktreePath = absOrNull(r.worktreePath);
        const worktreeRepo = worktreePath ? absOrNull(r.worktreeRepo) : null;
        const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : deps.now();
        const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt;
        out.push({
          id: r.id,
          title,
          prompt,
          // A worker does not survive the app: whatever was live is stopped now.
          status: isLiveTaskStatus(r.status) ? 'stopped' : r.status,
          origin: TASK_ORIGINS.includes(r.origin as TaskOrigin) ? (r.origin as TaskOrigin) : 'user',
          folderId,
          agent: isWorkbenchAgent(r.agent) ? r.agent : 'pi',
          isolated: r.isolated === true,
          branch: isValidWorkbenchBranch(r.branch) ? r.branch : null,
          agentName: null,
          failure: TASK_FAILURES.includes(r.failure as TaskFailure) ? (r.failure as TaskFailure) : null,
          createdAt,
          updatedAt,
          workspaceId: null,
          worktreePath,
          worktreeRepo,
          repoKey: worktreePath && typeof r.repoKey === 'string' ? r.repoKey : null,
          baseCommit: isCommitId(r.baseCommit) ? r.baseCommit : null,
          promptAt: 0,
          outputTail:
            typeof r.output === 'string' ? sanitizeWorkbenchText(r.output).slice(-WORKBENCH_LIMITS.taskOutputTail) : '',
          dependsOn: [],
          thread: parseTaskThread(r.thread),
          conversationId: isValidConversationId(r.conversationId) ? r.conversationId : null,
          approved: r.approved === true,
        });
        dependsRaw.set(r.id as string, r.dependsOn);
        if (out.length >= WORKBENCH_LIMITS.tasks) break;
      }
      const ids = new Set(out.map((x) => x.id));
      for (const t of out) {
        t.dependsOn = normalizeDependsOnIds(dependsRaw.get(t.id), ids, t.id);
      }
      return out;
    } catch {
      return [];
    }
  }

  function tasksDoc(): TasksDoc {
    return {
      version: 1,
      currentConversationId,
      tasks: [...tasks.values()].map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        origin: t.origin,
        ...(t.agent === 'codex' ? { agent: t.agent } : {}),
        folderId: t.folderId,
        folder: folderById(t.folderId)?.name ?? null,
        isolated: t.isolated,
        branch: t.branch,
        failure: t.failure,
        brief: t.prompt.replace(/\s+/g, ' ').slice(0, TASK_BRIEF_CHARS),
        prompt: t.prompt,
        output: t.outputTail,
        worktreePath: t.worktreePath,
        worktreeRepo: t.worktreeRepo,
        repoKey: t.repoKey,
        baseCommit: t.baseCommit,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
        dependsOn: t.dependsOn,
        thread: t.thread,
        conversationId: t.conversationId,
        approved: t.approved,
      })),
    };
  }

  function taskStatusMap(): Map<string, { status: TaskStatus }> {
    return new Map([...tasks.entries()].map(([id, t]) => [id, { status: t.status }]));
  }

  function dependencyEdges(excludeId?: string): Map<string, readonly string[]> {
    const edges = new Map<string, readonly string[]>();
    for (const t of tasks.values()) {
      if (t.id !== excludeId) edges.set(t.id, t.dependsOn);
    }
    return edges;
  }

  function assignDependsOn(taskId: string, raw: string[]): void {
    const known = new Set(tasks.keys());
    const dependsOn = normalizeDependsOnIds(raw, known, taskId);
    if (wouldCreateCycle(taskId, dependsOn, dependencyEdges(taskId))) {
      throwIpcError('INVALID_PARAMS', 'task dependencies would cycle');
    }
    tasks.get(taskId)!.dependsOn = dependsOn;
  }

  function resolveProposalDepends(p: ProposedTask, batch: readonly { id: string; title: string }[]): string[] {
    const ids: string[] = [...p.dependsOnIds.filter((id) => tasks.has(id))];
    const titleToId = new Map(batch.map((b) => [b.title.toLowerCase(), b.id]));
    for (const title of p.dependsOnTitles) {
      const hit = titleToId.get(title.toLowerCase());
      if (hit && !ids.includes(hit)) ids.push(hit);
    }
    return ids;
  }

  /**
   * Launch every approved task that is ready: its dependencies are done and a worker slot is
   * free. This is what runs an approved plan to the end, layer by layer. Called whenever that
   * could change (an approval, a task done, a slot freed, the workbench ready).
   */
  function advance(): void {
    for (const t of [...tasks.values()].sort((a, b) => a.createdAt - b.createdAt)) {
      if (t.approved && t.status === 'proposed' && canLaunch(t)) launchTask(t.id);
    }
  }

  /** Approve tasks to run (the user's call only; the coordinator cannot approve). */
  function approveTasks(taskIds: readonly string[]): void {
    for (const id of taskIds) {
      const t = requireTask(id, 'launch');
      t.approved = true;
      t.updatedAt = deps.now();
    }
    changed();
    advance();
  }

  /** Approve every proposed task of one conversation's plan, then start what is ready. */
  function runPlan(conversationId: string): void {
    if (!isValidConversationId(conversationId)) throwIpcError('INVALID_PARAMS', 'invalid conversation id');
    let any = false;
    for (const t of tasks.values()) {
      if (t.conversationId !== conversationId || t.status !== 'proposed') continue;
      t.approved = true;
      t.updatedAt = deps.now();
      any = true;
    }
    if (!any) throwIpcError('PRECONDITION_FAILED', 'nothing in this plan is waiting to run');
    changed();
    advance();
  }

  /**
   * The coordinator's \`complete_tasks\`: it reviewed these tasks and judged them done. Allowed
   * in any turn, including one started by a task update, because that review is the plan's
   * main loop. Bounded: only tasks of the current plan, only in \`review\`, and completing one
   * can only start dependents the user already approved.
   */
  function applyCompleteRequests(ids: readonly string[]): void {
    for (const id of ids) {
      const t = tasks.get(id);
      if (!t || t.conversationId === null || t.conversationId !== currentConversationId) continue;
      if (t.status !== 'review' || launching.has(id)) continue;
      void endTask(id, 'complete').catch((err: unknown) => {
        log.debug('workbench.complete_failed', { code: errorCode(err) });
      });
    }
  }


  function saveTasks(): void {
    try {
      deps.fs.mkdirp(deps.dataDir);
      deps.fs.writeFile(tasksFile, `${JSON.stringify(tasksDoc(), null, 2)}\n`);
    } catch (err) {
      // The board keeps working in memory; the next change tries again.
      log.error('workbench.tasks_write_failed', { code: errorCode(err) });
      tasksSignature = '';
    }
  }

  // --- settings -------------------------------------------------------------------------

  function settingsFrom(doc: Record<string, unknown>): WorkbenchSettings {
    // Validated on load; anything else falls back to the default.
    return {
      ...(doc.defaultAgent === 'codex' ? { defaultAgent: 'codex' as const } : {}),
      autoRun: typeof doc.autoRun === 'boolean' ? doc.autoRun : DEFAULT_WORKBENCH_SETTINGS.autoRun,
      notifyCoordinator:
        typeof doc.notifyCoordinator === 'boolean' ? doc.notifyCoordinator : DEFAULT_WORKBENCH_SETTINGS.notifyCoordinator,
      autoLaunchDependents:
        typeof doc.autoLaunchDependents === 'boolean'
          ? doc.autoLaunchDependents
          : DEFAULT_WORKBENCH_SETTINGS.autoLaunchDependents,
      herdrSshTarget:
        typeof doc.herdrSshTarget === 'string' && isValidHerdrSshTarget(doc.herdrSshTarget)
          ? doc.herdrSshTarget
          : DEFAULT_WORKBENCH_SETTINGS.herdrSshTarget,
      taskSkills: typeof doc.taskSkills === 'boolean' ? doc.taskSkills : DEFAULT_WORKBENCH_SETTINGS.taskSkills,
    };
  }

  function updateSettings(patch: Partial<WorkbenchSettings>): void {
    // Only overrides are stored: a value equal to the default removes its key. Keys this build
    // does not know are kept.
    const next: Record<string, unknown> = { ...readJson(settingsFile) };
    for (const key of ['autoRun', 'notifyCoordinator', 'autoLaunchDependents', 'taskSkills'] as const) {
      const value = patch[key];
      if (value === undefined) continue;
      if (value === DEFAULT_WORKBENCH_SETTINGS[key]) delete next[key];
      else next[key] = value;
    }
    if (patch.defaultAgent !== undefined) {
      if (!isWorkbenchAgent(patch.defaultAgent)) throwIpcError('INVALID_PARAMS', 'invalid worker agent');
      if (patch.defaultAgent === 'pi') delete next.defaultAgent;
      else next.defaultAgent = patch.defaultAgent;
    }
    if (patch.herdrSshTarget !== undefined) {
      const value = patch.herdrSshTarget;
      if (value === null || value === '') delete next.herdrSshTarget;
      else if (isValidHerdrSshTarget(value)) next.herdrSshTarget = value;
      else throwIpcError('INVALID_PARAMS', 'invalid herdrSshTarget');
    }
    try {
      deps.fs.mkdirp(deps.dataDir);
      deps.fs.writeFile(settingsFile, `${JSON.stringify(next, null, 2)}\n`);
    } catch (err) {
      log.error('workbench.settings_write_failed', { code: errorCode(err) });
      throwIpcError('INTERNAL', 'could not save settings');
    }
    settingsDoc = next;
    settings = settingsFrom(settingsDoc);
    if (!settings.notifyCoordinator) pendingNotify.clear();
    void refreshHerdrProbe();
    changed();
  }

  // --- conversations --------------------------------------------------------------------

  /**
   * The user's or the assistant's words in one session-file line, or null for any other entry
   * (tool results, model changes, a line cut off by the byte cap). Only text blocks count:
   * thinking and tool calls are not what the user remembers a conversation by.
   */
  function messageOf(line: string): { role: 'user' | 'assistant'; text: string } | null {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return null;
    }
    const record = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } } | null;
    if (record?.type !== 'message') return null;
    const role = record.message?.role;
    if (role !== 'user' && role !== 'assistant') return null;
    const content = record.message?.content;
    const raw =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((block: { type?: unknown; text?: unknown } | null) =>
                block?.type === 'text' && typeof block.text === 'string' ? block.text : '',
              )
              .join(' ')
          : '';
    const text = sanitizeWorkbenchText(role === 'user' ? stripSessionContext(raw) : raw);
    return text === '' ? null : { role, text };
  }

  function titleOf(file: string): string {
    const head = deps.fs.readFileHead(file, SESSION_HEAD_BYTES);
    if (!head) return '';
    for (const line of head.split('\n')) {
      const message = messageOf(line);
      if (message?.role !== 'user') continue;
      const title = message.text.replace(/\s+/g, ' ').trim();
      if (title !== '') return title.slice(0, WORKBENCH_LIMITS.conversationTitle);
    }
    return '';
  }

  // --- custom titles (conversations.json) -------------------------------------------------

  function loadCustomTitles(): Map<string, string> {
    const raw = readJson(conversationsFile).titles;
    const out = new Map<string, string>();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [id, title] of Object.entries(raw as Record<string, unknown>)) {
      if (!isValidConversationId(id) || typeof title !== 'string') continue;
      const clean = cleanConversationTitle(title);
      if (clean !== '') out.set(id, clean);
    }
    return out;
  }

  function saveCustomTitles(): void {
    try {
      deps.fs.mkdirp(deps.dataDir);
      const doc = { version: 1, titles: Object.fromEntries(customTitles) };
      deps.fs.writeFile(conversationsFile, `${JSON.stringify(doc, null, 2)}\n`);
    } catch (err) {
      log.error('workbench.conversations_write_failed', { code: errorCode(err) });
      throwIpcError('INTERNAL', 'could not save the conversation title');
    }
  }

  /** One line of printable text, capped like a derived title. */
  function cleanConversationTitle(value: string): string {
    return sanitizeWorkbenchText(value).replace(/\s+/g, ' ').trim().slice(0, WORKBENCH_LIMITS.conversationTitle);
  }

  /** The session files pi wrote, newest first. Only names pi itself produces are accepted. */
  function listConversations(): ConversationRecord[] {
    const out: ConversationRecord[] = [];
    for (const name of deps.fs.listDir(sessionsDir)) {
      const match = SESSION_FILE_RE.exec(name);
      if (!match) continue;
      const file = path.join(sessionsDir, name);
      const stat = deps.fs.statFile(file);
      if (!stat) continue;
      out.push({ id: match[1]!, file, title: '', updatedAt: stat.mtimeMs });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    const listed = out.slice(0, WORKBENCH_LIMITS.conversations);
    for (const c of listed) c.title = customTitles.get(c.id) ?? titleOf(c.file);
    // Only listed conversations are searched, so the cache never outgrows the list.
    const files = new Set(listed.map((c) => c.file));
    for (const file of searchCache.keys()) if (!files.has(file)) searchCache.delete(file);
    return listed;
  }

  // --- search ---------------------------------------------------------------------------

  /** The user / assistant messages of a session file, read once per (size, mtime). */
  function searchMessagesOf(file: string): SearchMessage[] {
    const stat = deps.fs.statFile(file);
    if (!stat) return [];
    const cached = searchCache.get(file);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.messages;
    const messages: SearchMessage[] = [];
    const contents = deps.fs.readFileHead(file, SEARCH_READ_BYTES) ?? '';
    let budget = SEARCH_TEXT_CHARS;
    for (const line of contents.split('\n')) {
      if (budget <= 0) break;
      const message = messageOf(line);
      if (!message) continue;
      const text = message.text.slice(0, budget);
      budget -= text.length;
      messages.push({ role: message.role, text, folded: foldSearchText(text) });
    }
    searchCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, messages });
    return messages;
  }

  function searchConversations(query: string): ConversationSearchResult {
    const terms = searchQueryTerms(query.slice(0, WORKBENCH_LIMITS.searchQuery));
    if (terms.length === 0) return { query, hits: [] };
    refreshConversations();
    const titleHits: ConversationSearchHit[] = [];
    const bodyHits: ConversationSearchHit[] = [];
    for (const c of conversations) {
      const title = foldSearchText(c.title);
      const base = { id: c.id, title: c.title, updatedAt: c.updatedAt };
      if (terms.every((term) => title.includes(term))) {
        titleHits.push({ ...base, match: 'title', snippet: '' });
        continue;
      }
      if (titleHits.length >= WORKBENCH_LIMITS.searchHits) continue; // No room for a body hit.
      const messages = searchMessagesOf(c.file);
      const found = terms.every(
        (term) => title.includes(term) || messages.some((m) => m.folded.includes(term)),
      );
      if (!found) continue;
      // The excerpt shows the message that holds the most terms (the earliest on a tie).
      let best: SearchMessage | null = null;
      let bestCount = 0;
      for (const m of messages) {
        const count = terms.filter((term) => m.folded.includes(term)).length;
        if (count > bestCount) {
          best = m;
          bestCount = count;
        }
      }
      if (!best) continue;
      const term = terms.find((x) => best.folded.includes(x))!;
      const match: ConversationMatch = best.role;
      bodyHits.push({ ...base, match, snippet: searchExcerpt(best.text, term) });
    }
    return { query, hits: [...titleHits, ...bodyHits].slice(0, WORKBENCH_LIMITS.searchHits) };
  }

  function refreshConversations(): void {
    conversations = listConversations();
  }

  function requireConversation(conversationId: string): ConversationRecord {
    if (!isValidConversationId(conversationId)) throwIpcError('INVALID_PARAMS', 'invalid conversation id');
    refreshConversations();
    const hit = conversations.find((c) => c.id === conversationId);
    if (!hit) throwIpcError('NOT_FOUND', 'conversation not found');
    return hit;
  }

  async function trackSession(client: PiRpcClient): Promise<void> {
    try {
      const state = await client.getState();
      currentSession = state.sessionFile ? path.basename(state.sessionFile) : null;
    } catch (err) {
      log.debug('workbench.state_failed', { code: errorCode(err) });
      currentSession = null;
    }
    currentConversationId = conversationIdOf(currentSession);
  }

  /** Rebuild the transcript from the session pi is in now. */
  async function loadTranscript(client: PiRpcClient): Promise<void> {
    try {
      transcript.load(await client.getMessages());
    } catch (err) {
      log.warn('workbench.messages_failed', { code: errorCode(err) });
      transcript.clear();
    }
  }

  // --- snapshot -------------------------------------------------------------------------

  function taskView(t: TaskRecord): TaskView {
    return {
      id: t.id,
      title: t.title,
      prompt: t.prompt,
      status: t.status,
      origin: t.origin,
      ...(t.agent === 'codex' ? { agent: t.agent } : {}),
      folderId: t.folderId,
      isolated: t.isolated,
      branch: t.branch,
      worktreeDisplay: t.worktreePath ? homeRelativeDisplayPath(t.worktreePath, deps.homeDir) : null,
      agentName: t.agentName,
      failure: t.failure,
      dependsOn: [...t.dependsOn],
      conversationId: t.conversationId,
      approved: t.approved,
      thread: [...t.thread],
      workerOutput: t.outputTail ? t.outputTail : null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  }

  function folderView(f: FolderRecord): FolderView {
    return { id: f.id, name: f.name, displayPath: homeRelativeDisplayPath(f.path, deps.homeDir), isGitRepo: f.isGitRepo };
  }

  function conversationView(c: ConversationRecord): ConversationView {
    return { id: c.id, title: c.title, updatedAt: c.updatedAt, current: path.basename(c.file) === currentSession };
  }

  function chatWindow(): Pick<WorkbenchSnapshot, 'chat' | 'chatHasMore' | 'chatEpoch'> {
    const w = transcript.window(WORKBENCH_LIMITS.chatWindow);
    return { chat: w.items, chatHasMore: w.hasMore, chatEpoch: transcript.epoch() };
  }

  function chatPage(beforeId: string): WorkbenchChatPage {
    const page = transcript.page(beforeId, WORKBENCH_LIMITS.chatPage);
    return { ...page, epoch: transcript.epoch() };
  }

  function getSnapshot(): WorkbenchSnapshot {
    return {
      status,
      issue,
      model,
      lastNotify,
      streaming: transcript.streaming(),
      ...chatWindow(),
      tasks: [...tasks.values()].map(taskView),
      folders: folders.map(folderView),
      herdrSession: WORKBENCH_HERDR_SESSION,
      herdrAvailable: workerBackend !== null && localWorkers === null,
      ...(localWorkers || (status === 'stopped' && deps.platform !== 'win32' && !herdrSshTarget() && !deps.createHerdr)
        ? { localWorkers: { codexAvailable: codexBinary !== null } }
        : {}),
      herdrProbe: buildHerdrProbeView(),
      conversations: conversations.map(conversationView),
      timelineRevision: timeline.revision(),
      currentConversationId,
      pendingWrites: writeGate?.pending() ?? [],
      // Only local workers load the library (an SSH worker's skills are on the remote host).
      skills: writeGate && settings.taskSkills ? skillViews(skillScan) : [],
      settings: { ...settings },
    };
  }

  // --- environment + files --------------------------------------------------------------

  function baseEnv(binDirs: readonly string[]): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of ENV_ALLOWLIST) {
      const value = deps.env[name];
      if (typeof value === 'string' && value !== '') env[name] = value;
    }
    env.PATH = binDirs.join(':');
    env.PI_CODING_AGENT_DIR = piAgentDir;
    env.PI_OFFLINE = '1';
    env.PI_SKIP_VERSION_CHECK = '1';
    env.PI_TELEMETRY = '0';
    return env;
  }

  function readJson(file: string): Record<string, unknown> {
    const text = deps.fs.readFile(file);
    if (!text) return {};
    try {
      const doc = JSON.parse(text) as unknown;
      return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  /** The workbench's own pi config dir — never the user's `~/.pi/agent`. */
  function writePiConfig(resolved: ResolvedWorkbenchModel): void {
    deps.fs.mkdirp(path.join(piAgentDir, 'extensions'));
    deps.fs.mkdirp(orchestratorCwd);
    deps.fs.mkdirp(sessionsDir);
    const models = {
      providers: {
        [WORKBENCH_PI_PROVIDER]: {
          baseUrl: resolved.baseUrl,
          api: resolved.api,
          // An env reference, resolved by pi at request time: the credential is not on disk.
          apiKey: `$${WORKBENCH_KEY_ENV}`,
          // Image input is declared so a pasted screenshot reaches the model (pi would drop it
          // for a text-only model); a model that cannot see images answers with an error.
          models: [{ id: resolved.modelId, input: ['text', 'image'] }],
        },
      },
    };
    deps.fs.writeFile(path.join(piAgentDir, 'models.json'), `${JSON.stringify(models, null, 2)}\n`);
    // pi writes its own keys here too (e.g. lastChangelogVersion); only ours are replaced.
    const piSettingsFile = path.join(piAgentDir, 'settings.json');
    const piSettings = {
      ...readJson(piSettingsFile),
      defaultProvider: WORKBENCH_PI_PROVIDER,
      defaultModel: resolved.modelId,
      quietStartup: true,
      collapseChangelog: true,
    };
    deps.fs.writeFile(piSettingsFile, `${JSON.stringify(piSettings, null, 2)}\n`);
    deps.fs.writeFile(extensionFile, ORCHESTRATOR_EXTENSION_SOURCE);
    deps.fs.writeFile(workerExtensionFile, WORKER_EXTENSION_SOURCE);
    deps.fs.mkdirp(writeGateDir);
  }

  // --- lifecycle ------------------------------------------------------------------------

  function setStatus(next: WorkbenchStatus, nextIssue: WorkbenchIssue | null): void {
    status = next;
    issue = nextIssue;
    changed();
  }

  function stopPolling(): void {
    cancelPoll?.();
    cancelPoll = null;
    // A waiting worker gets its "no" now rather than at its timeout.
    writeGate?.denyAll();
    writeGate = null;
  }

  function disposeOrchestrator(): void {
    const client = rpc;
    rpc = null;
    client?.dispose();
  }

  /** Every live task is ended (its worker is gone with the server). */
  function endLiveTasks(): void {
    for (const t of tasks.values()) {
      if (isLiveTaskStatus(t.status)) {
        t.status = 'stopped';
        t.workspaceId = null;
        t.updatedAt = deps.now();
      }
    }
    launching.clear();
  }

  async function startServer(
    client: HerdrClient,
    binary: string,
    env: Record<string, string>,
    sshTarget: string | null,
  ): Promise<void> {
    if (await client.isRunning()) {
      if (ownsServer) return;
      // Left over from a previous run that did not shut down cleanly: its environment
      // (and credential) may be stale, and none of its workers belong to a task here.
      log.warn('workbench.stale_server');
      await client.stopServer();
    }
    const spawn = herdrSpawnArgv(sshTarget, binary, ['--session', WORKBENCH_HERDR_SESSION, 'server']);
    deps.spawnDetached(spawn.file, spawn.argv, env, deps.homeDir);
    for (let i = 0; i < SERVER_READY_TRIES; i += 1) {
      if (await client.isRunning()) {
        ownsServer = true;
        return;
      }
      await deps.sleep(SERVER_READY_DELAY_MS);
    }
    throw new HerdrError('timeout', 'herdr server did not start');
  }

  async function start(): Promise<void> {
    if (status === 'starting' || status === 'ready') return;
    const seq = (startSeq += 1);
    transcript.clear();
    model = null;
    currentSession = null;
    currentConversationId = null;
    userTurn = false;
    if (deps.platform === 'win32') {
      setStatus('error', 'unsupported_platform');
      return;
    }
    setStatus('starting', null);

    const dirs = candidateBinDirs(deps.env.PATH, deps.homeDir);
    const piBinary = deps.findBinary('pi', dirs);
    if (!piBinary) {
      setStatus('error', 'pi_missing');
      return;
    }
    const resolved = deps.resolveModel();
    if (!resolved) {
      setStatus('error', 'no_binding');
      return;
    }
    model = resolved.view;
    const sshTarget = herdrSshTarget();
    const useLocalWorkers = !sshTarget && !deps.createHerdr;
    const resolvedHerdr = useLocalWorkers ? { binary: null } : resolveHerdrLocal();
    herdrBinary = sshTarget ? (resolvedHerdr.binary ?? 'herdr') : resolvedHerdr.binary;
    if (useLocalWorkers) codexBinary = deps.findBinary('codex', dirs);
    remoteWorkers = Boolean(sshTarget);
    gitBinary = deps.findBinary('git', dirs);

    // pi is a node script (`#!/usr/bin/env node`): its own dir goes first so the node it was
    // installed with is found even from a Finder launch's minimal PATH.
    const binDirs = [
      ...new Set([
        path.dirname(piBinary),
        ...(resolvedHerdr.binary ? [path.dirname(resolvedHerdr.binary)] : []),
        ...dirs,
      ]),
    ];
    cliEnv = baseEnv(binDirs);
    const agentEnv = { ...cliEnv, [WORKBENCH_KEY_ENV]: resolved.key || 'none' };

    try {
      writePiConfig(resolved);
      deps.fs.writeFile(foldersFile, `${JSON.stringify(foldersDoc(), null, 2)}\n`);

      const child = deps.spawnPi(
        piBinary,
        [
          '--mode',
          'rpc',
          '--session-dir',
          sessionsDir,
          '--no-extensions',
          '--extension',
          extensionFile,
          '--no-skills',
          '--no-prompt-templates',
          '--no-themes',
          '--no-context-files',
          '--no-approve',
          '--offline',
          '--tools',
          ORCHESTRATOR_TOOLS.join(','),
          '--append-system-prompt',
          ORCHESTRATOR_SYSTEM_PROMPT,
        ],
        { ...agentEnv, [FOLDERS_FILE_ENV]: foldersFile, [TASKS_FILE_ENV]: tasksFile },
        orchestratorCwd,
      );
      const client = createPiRpcClient(child, {
        onEvent: (event) => onOrchestratorEvent(event),
        onExit: (code) => onOrchestratorExit(client, code),
      });
      rpc = client;
      await client.ping();
      if (seq !== startSeq) return;
      await resumeLatest(client);
      if (seq !== startSeq) return;

      if (useLocalWorkers) {
        const codexEnv = { ...cliEnv };
        delete codexEnv.SSH_AUTH_SOCK;
        if (typeof deps.env.CODEX_HOME === 'string' && path.isAbsolute(deps.env.CODEX_HOME)) codexEnv.CODEX_HOME = deps.env.CODEX_HOME;
        for (const key of ['PI_CODING_AGENT_DIR', 'PI_OFFLINE', 'PI_SKIP_VERSION_CHECK', 'PI_TELEMETRY']) delete codexEnv[key];
        localWorkers = createLocalWorkerBackend({
          pi: piBinary,
          codex: codexBinary,
          git: gitBinary,
          worktrees: path.join(deps.dataDir, 'worktrees'),
          piEnv: { ...agentEnv, [FOLDERS_FILE_ENV]: foldersFile, [WRITE_GATE_DIR_ENV]: writeGateDir },
          codexEnv,
          spawn: deps.spawnWorker ?? deps.spawnPi,
          exec: deps.exec,
          mkdirp: deps.fs.mkdirp,
        });
        workerBackend = localWorkers;
      } else if (sshTarget || herdrBinary) {
        const binary = herdrBinary ?? 'herdr';
        const execBase = (file: string, args: readonly string[], timeoutMs: number) =>
          deps.exec(file, args, timeoutMs, cliEnv);
        const hc = (deps.createHerdr ?? createHerdrClient)({
          binary,
          session: WORKBENCH_HERDR_SESSION,
          exec: herdrExecForTarget(execBase, sshTarget),
          sleep: deps.sleep,
        });
        try {
          // Workers inherit the server's env: a local one tells them where the folder list and
          // the write gate are. Over SSH the worker runs remotely and gets neither.
          const serverEnv = sshTarget
            ? agentEnv
            : { ...agentEnv, [FOLDERS_FILE_ENV]: foldersFile, [WRITE_GATE_DIR_ENV]: writeGateDir };
          await startServer(hc, binary, serverEnv, sshTarget);
          // The pi integration lets herdr see each worker's state; it installs into the
          // workbench's own pi agent dir (created above), not the user's.
          await hc.installPiIntegration();
          workerBackend = hc;
        } catch (err) {
          // Chat still works without herdr; tasks just can't launch.
          log.warn('workbench.herdr_unavailable', { code: errorCode(err) });
          workerBackend = null;
        }
      }
      if (seq !== startSeq) {
        // Stop ran while a worker backend was coming up.
        if (workerBackend) await workerBackend.stopServer();
        workerBackend = null;
        localWorkers = null;
        ownsServer = false;
        return;
      }
      if (workerBackend && !sshTarget) {
        writeGate = createWriteGate({
          fs: deps.fs,
          dir: writeGateDir,
          now: deps.now,
          taskFor: liveTaskIn,
          onChange: () => deps.onChange(),
          onRequest: deps.onWriteRequest,
          logger: log,
        });
        refreshSkills(true);
      }
      setStatus('ready', null);
      if (workerBackend) await sweepOrphanWorkspaces(workerBackend);
      cancelPoll = deps.every(POLL_MS, () => {
        writeGate?.pump();
        void poll();
      });
      advance();
      log.info('workbench.started', { localWorkers: localWorkers !== null, proxied: resolved.view.proxied });
    } catch (err) {
      log.error('workbench.start_failed', { code: errorCode(err) });
      disposeOrchestrator();
      if (seq === startSeq) setStatus('error', 'start_failed');
    }
  }

  /**
   * Reopen the most recent conversation. pi starts fresh and switches over RPC, so a damaged
   * session file costs only the reopen, never the start.
   */
  async function resumeLatest(client: PiRpcClient): Promise<void> {
    refreshConversations();
    const latest = conversations[0];
    if (latest) {
      try {
        await client.switchSession(latest.file);
        await loadTranscript(client);
      } catch (err) {
        log.warn('workbench.resume_failed', { code: errorCode(err) });
        transcript.clear();
      }
    }
    await trackSession(client);
  }

  function onOrchestratorExit(client: PiRpcClient, code: number | null): void {
    if (rpc !== client) return; // A deliberate dispose.
    rpc = null;
    log.warn('workbench.orchestrator_exited', { code: code ?? undefined });
    stopPolling();
    if (localWorkers) {
      void localWorkers.stopServer();
      localWorkers = null;
      workerBackend = null;
      endLiveTasks();
    }
    endTurn('interrupted');
    transcript.apply({ type: 'agent_settled' });
    setStatus('error', 'orchestrator_exited');
  }

  function onOrchestratorEvent(event: Record<string, unknown>): void {
    if (event.type === 'agent_start' && !timeline.inTurn()) {
      turnOutcome = null;
      timeline.turnStarted(userTurn ? 'user' : 'taskUpdate');
    }
    if (event.type === 'message_start') {
      // A turn started by a user message may auto-run; one started by a task update may not
      // (its input includes worker output, which is untrusted).
      const role = (event.message as { role?: unknown } | null)?.role;
      if (role === 'user') userTurn = true;
      else if (role === 'custom') userTurn = false;
      if (role === 'user' || role === 'custom') timeline.turnTrigger(role === 'user' ? 'user' : 'taskUpdate');
    }
    if (event.type === 'message_end') {
      const message = event.message as { role?: unknown; stopReason?: unknown } | null;
      if (message?.role === 'assistant') {
        turnOutcome = message.stopReason === 'error' || message.stopReason === 'aborted' ? message.stopReason : null;
      }
    }
    const effects = transcript.apply(event);
    if (effects.proposed.length > 0) addProposals(effects.proposed);
    if (effects.launchTaskIds.length > 0) applyLaunchRequests(effects.launchTaskIds);
    if (effects.completeTaskIds.length > 0) applyCompleteRequests(effects.completeTaskIds);
    // pi saves the session as the turn ends: that is when a new conversation appears.
    if (event.type === 'agent_end') refreshConversations();
    // The same end the transcript uses: not one pi is about to retry.
    if ((event.type === 'agent_end' && event.willRetry !== true) || event.type === 'agent_settled') {
      endTurn(turnOutcome ?? 'done');
    }
    changed();
  }

  /** Record the coordinator's open turn on the timeline (no-op when none is open). */
  function endTurn(outcome: TurnOutcome): void {
    if (timeline.turnEnded(outcome, currentConversationId)) saveTimeline();
  }

  function addProposals(proposed: readonly ProposedTask[]): void {
    let dropped = false;
    const added: string[] = [];
    const batch: { id: string; title: string }[] = [];
    for (const p of proposed) {
      if (tasks.size >= WORKBENCH_LIMITS.tasks) {
        dropped = true;
        break;
      }
      const id = insertTask(p.title, p.prompt, 'orchestrator', folderForHint(p.folder), false);
      batch.push({ id, title: p.title });
      added.push(id);
    }
    for (let i = 0; i < proposed.length && i < batch.length; i += 1) {
      const ids = resolveProposalDepends(proposed[i]!, batch.slice(0, i));
      try {
        assignDependsOn(batch[i]!.id, ids);
      } catch {
        tasks.get(batch[i]!.id)!.dependsOn = [];
      }
    }
    // The approval card goes below the coordinator's reply (the transcript holds it to turn end).
    transcript.pushProposal(added);
    if (dropped) transcript.pushNotice('board_full');
    if (settings.autoRun && userTurn) {
      for (const id of added) tasks.get(id)!.approved = true;
      advance();
    }
  }

  /** Launch tasks the coordinator asked for via `launch_tasks` (user-initiated turns only). */
  function applyLaunchRequests(ids: readonly string[]): void {
    if (!userTurn) return;
    for (const id of ids) {
      const t = tasks.get(id);
      if (t && canLaunch(t)) launchTask(id);
    }
  }

  async function stop(): Promise<void> {
    startSeq += 1;
    stopPolling();
    disposeOrchestrator();
    endTurn('interrupted');
    transcript.apply({ type: 'agent_settled' });
    const client = workerBackend;
    workerBackend = null;
    localWorkers = null;
    // Close what our tasks opened before dropping the ids: the server stop below ends the
    // workers either way, but a workspace closed here never outlives a failed stop.
    if (client) await closeTaskWorkspaces(client);
    endLiveTasks();
    if (client) await client.stopServer();
    ownsServer = false;
    setStatus('stopped', null);
    log.info('workbench.stopped');
  }

  function shutdown(): void {
    stopPolling();
    disposeOrchestrator();
    endTurn('interrupted');
    if (localWorkers) void localWorkers.stopServer();
    if (herdrBinary && (workerBackend || ownsServer)) {
      // Detached so the stop completes even as AiOpt exits; it ends every worker.
      try {
        deps.spawnDetached(herdrBinary, ['--session', WORKBENCH_HERDR_SESSION, 'server', 'stop'], cliEnv, deps.homeDir);
      } catch (err) {
        log.warn('workbench.shutdown_failed', { code: errorCode(err) });
      }
    }
    workerBackend = null;
    localWorkers = null;
    ownsServer = false;
  }

  // --- chat -----------------------------------------------------------------------------

  function requireOrchestrator(): PiRpcClient {
    if (status !== 'ready' || !rpc) throwIpcError('PRECONDITION_FAILED', 'workbench is not running');
    return rpc;
  }

  async function chatSend(text: string, images: readonly ChatImage[] = []): Promise<void> {
    const client = requireOrchestrator();
    let message = sanitizeWorkbenchText(text).slice(0, WORKBENCH_LIMITS.chatText);
    if (message === '' && images.length === 0) throwIpcError('INVALID_PARAMS', 'message is empty');
    if (images.length > WORKBENCH_LIMITS.chatImages) throwIpcError('INVALID_PARAMS', 'too many images');
    // An image-only message still needs words for the model (and a conversation title).
    if (message === '') message = IMAGE_ONLY_MESSAGE;
    let promptText = expandTaskMentions(
      message,
      [...tasks.values()].map((t) => ({ id: t.id, title: t.title, status: t.status })),
    );
    promptText = await withSessionContext(promptText);
    try {
      await client.prompt(promptText, transcript.streaming(), images);
      // Counts only: image data is never logged.
      if (images.length > 0) log.info('workbench.chat_images', { count: images.length });
    } catch (err) {
      transcript.pushError(err instanceof Error ? err.message : 'prompt failed');
      changed();
    }
  }

  /** Attach an excerpt of each @session the message names (see shared/sessionMention.ts). */
  async function withSessionContext(text: string): Promise<string> {
    const read = deps.readSession;
    const refs = read ? parseSessionMentions(text) : [];
    if (!read || refs.length === 0) return text;
    const blocks: string[] = [];
    const missing: SessionRef[] = [];
    for (const ref of refs) {
      try {
        blocks.push(sessionContextBlock(await read(ref)));
      } catch {
        missing.push(ref);
      }
    }
    // Counts only: session text is never logged.
    log.info('workbench.session_context', { attached: blocks.length, missing: missing.length });
    return attachSessionContext(text, blocks, missing);
  }

  async function chatAbort(): Promise<void> {
    const client = requireOrchestrator();
    try {
      await client.abort();
    } catch (err) {
      log.warn('workbench.abort_failed', { code: errorCode(err) });
    }
  }

  async function chatReset(): Promise<void> {
    const client = requireOrchestrator();
    if (transcript.streaming()) throwIpcError('PRECONDITION_FAILED', 'wait for the reply to finish');
    try {
      // The old conversation stays in `sessions/`; pi starts a new file.
      await client.newSession();
    } catch (err) {
      log.warn('workbench.reset_failed', { code: errorCode(err) });
      throwIpcError('UPSTREAM_ERROR', 'could not reset the conversation');
    }
    await trackSession(client);
    refreshConversations();
    transcript.clear();
    transcript.pushNotice('session_reset');
    changed();
  }

  async function openConversation(conversationId: string): Promise<void> {
    const client = requireOrchestrator();
    if (transcript.streaming()) throwIpcError('PRECONDITION_FAILED', 'wait for the reply to finish');
    // The path is the one main listed, never one the renderer sent (pi would open any path).
    const conversation = requireConversation(conversationId);
    if (path.basename(conversation.file) === currentSession) return;
    try {
      await client.switchSession(conversation.file);
    } catch (err) {
      log.warn('workbench.open_conversation_failed', { code: errorCode(err) });
      throwIpcError('UPSTREAM_ERROR', 'could not open the conversation');
    }
    await loadTranscript(client);
    await trackSession(client);
    transcript.pushNotice('session_opened');
    changed();
  }

  function renameConversation(conversationId: string, title: string): void {
    const conversation = requireConversation(conversationId);
    const clean = cleanConversationTitle(title);
    if (clean === '') customTitles.delete(conversation.id);
    else customTitles.set(conversation.id, clean);
    saveCustomTitles();
    refreshConversations();
    changed();
  }

  function deleteConversation(conversationId: string): void {
    const conversation = requireConversation(conversationId);
    if (path.basename(conversation.file) === currentSession) {
      throwIpcError('PRECONDITION_FAILED', 'cannot delete the open conversation');
    }
    try {
      deps.fs.removeFile(conversation.file);
    } catch (err) {
      log.warn('workbench.delete_conversation_failed', { code: errorCode(err) });
      throwIpcError('INTERNAL', 'could not delete the conversation');
    }
    if (customTitles.delete(conversation.id)) {
      try {
        saveCustomTitles();
      } catch {
        // The file is gone already; a stale title for a missing uuid is never shown.
      }
    }
    refreshConversations();
    changed();
  }

  // --- folders (public) -----------------------------------------------------------------

  async function addFolder(dir: string): Promise<void> {
    const real = deps.fs.realpath(dir);
    if (!real || !path.isAbsolute(real) || !deps.fs.isDirectory(real)) {
      throwIpcError('NOT_FOUND', 'folder not found');
    }
    if (folders.some((f) => f.path === real)) return;
    if (folders.length >= WORKBENCH_LIMITS.folders) throwIpcError('PRECONDITION_FAILED', 'too many folders');
    const isGitRepo = await deps.isGitRepo(real);
    folders = [...folders, { id: deps.randomId(), name: path.basename(real) || real, path: real, isGitRepo }];
    saveFolders();
    changed();
  }

  function removeFolder(folderId: string): void {
    const folder = folderById(folderId);
    if (!folder) throwIpcError('NOT_FOUND', 'folder not found');
    for (const t of tasks.values()) {
      if (t.folderId === folderId && (isLiveTaskStatus(t.status) || launching.has(t.id))) {
        throwIpcError('PRECONDITION_FAILED', 'a running task uses this folder');
      }
    }
    folders = folders.filter((f) => f.id !== folderId);
    for (const t of tasks.values()) if (t.folderId === folderId && t.status === 'proposed') t.folderId = null;
    saveFolders();
    changed();
  }

  /**
   * `relPath` inside the granted folder, resolved through symlinks and then confined to it:
   * `..`, a link out of the folder, and the hidden entries the tree never lists all refuse.
   */
  function resolveInFolder(folderId: string, relPath: string): string {
    const folder = folderById(folderId);
    if (!folder) throwIpcError('NOT_FOUND', 'folder not found');
    if (!isValidFolderRelPath(relPath)) throwIpcError('INVALID_PARAMS', 'invalid relPath');
    if (relPath !== '' && relPath.split('/').some((seg) => FOLDER_TREE_HIDDEN.has(seg))) {
      throwIpcError('NOT_FOUND', 'entry not found');
    }
    const root = deps.fs.realpath(folder.path);
    if (!root) throwIpcError('NOT_FOUND', 'folder not found');
    const target = relPath === '' ? root : deps.fs.realpath(path.join(root, ...relPath.split('/')));
    const rel = target === null ? null : path.relative(root, target);
    const outside = rel === null || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    if (target === null || outside) throwIpcError('NOT_FOUND', 'entry not found');
    return target;
  }

  function listFolder(folderId: string, relPath: string): FolderListing {
    const target = resolveInFolder(folderId, relPath);
    if (!deps.fs.isDirectory(target)) throwIpcError('NOT_FOUND', 'directory not found');
    const all = deps.fs
      .listDirEntries(target)
      .filter((e): e is FolderEntry => e.kind !== 'other' && !FOLDER_TREE_HIDDEN.has(e.name) && isValidFolderSegment(e.name))
      .map((e) => ({ name: e.name, kind: e.kind }));
    all.sort((a, b) => (a.kind === b.kind ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.kind === 'dir' ? -1 : 1));
    const max = WORKBENCH_LIMITS.folderEntries;
    return { entries: all.slice(0, max), truncated: all.length > max };
  }

  function readFolderFile(folderId: string, relPath: string): FilePreview {
    if (relPath === '') throwIpcError('INVALID_PARAMS', 'invalid relPath');
    const target = resolveInFolder(folderId, relPath);
    // Only a regular file is read (no directory, device, FIFO or socket), checked on the fd.
    const max = WORKBENCH_LIMITS.filePreviewBytes;
    const read = deps.fs.readRegularFileHead(target, max);
    if (!read) throwIpcError('NOT_FOUND', 'file not found');
    const truncated = read.size > max;
    if (read.head.includes('\u0000')) return { text: '', truncated, binary: true, size: read.size };
    // A cut can split a multi-byte character; drop the replacement char it decodes to.
    const text = truncated ? read.head.replace(/\uFFFD$/, '') : read.head;
    return { text, truncated, binary: false, size: read.size };
  }

  function resolveFolderEntry(folderId: string, relPath: string): string {
    return resolveInFolder(folderId, relPath);
  }

  function folderRoot(folderId: string): { root: string; name: string } {
    const folder = folderById(folderId);
    if (!folder) throwIpcError('NOT_FOUND', 'folder not found');
    const root = deps.fs.realpath(folder.path);
    if (!root || !deps.fs.isDirectory(root)) throwIpcError('NOT_FOUND', 'folder not found');
    return { root, name: folder.name };
  }

  // --- tasks ----------------------------------------------------------------------------

  function requireTask(taskId: string, action: TaskAction): TaskRecord {
    const t = tasks.get(taskId);
    if (!t) throwIpcError('NOT_FOUND', 'task not found');
    if (!taskAllows(action, t.status) || launching.has(taskId)) {
      throwIpcError('PRECONDITION_FAILED', `cannot ${action} a ${t.status} task`);
    }
    return t;
  }

  function cleanTitle(title: string): string {
    return sanitizeWorkbenchText(title).replace(/\s+/g, ' ').slice(0, WORKBENCH_LIMITS.taskTitle);
  }

  function cleanPrompt(prompt: string): string {
    return sanitizeWorkbenchText(prompt).slice(0, WORKBENCH_LIMITS.taskPrompt);
  }

  function insertTask(title: string, prompt: string, origin: TaskOrigin, folderId: string | null, isolated: boolean, agent = settings.defaultAgent ?? 'pi'): string {
    let id = deps.randomId();
    while (tasks.has(id)) id = deps.randomId();
    const now = deps.now();
    tasks.set(id, {
      id,
      title,
      prompt,
      status: 'proposed',
      origin,
      agent,
      folderId,
      isolated,
      branch: null,
      agentName: null,
      failure: null,
      createdAt: now,
      updatedAt: now,
      workspaceId: null,
      worktreePath: null,
      worktreeRepo: null,
      repoKey: null,
      baseCommit: null,
      promptAt: 0,
      outputTail: '',
      dependsOn: [],
      thread: [],
      conversationId: currentConversationId,
      approved: false,
    });
    return id;
  }

  function createTask(draft: TaskDraft): string {
    if (tasks.size >= WORKBENCH_LIMITS.tasks) throwIpcError('PRECONDITION_FAILED', 'the board is full');
    const title = cleanTitle(draft.title);
    const prompt = cleanPrompt(draft.prompt);
    if (title === '' || prompt === '') throwIpcError('INVALID_PARAMS', 'title and prompt are required');
    const folderId = draft.folderId ?? null;
    if (folderId !== null && !folderById(folderId)) throwIpcError('NOT_FOUND', 'folder not found');
    const id = insertTask(title, prompt, 'user', folderId, draft.isolated === true, draft.agent);
    if (draft.dependsOn !== undefined && draft.dependsOn !== null) {
      assignDependsOn(id, draft.dependsOn);
    }
    changed();
    return id;
  }

  function updateTask(taskId: string, patch: Partial<TaskDraft>): void {
    const t = requireTask(taskId, 'edit');
    if (patch.agent !== undefined && patch.agent !== t.agent && t.status !== 'proposed') {
      throwIpcError('PRECONDITION_FAILED', 'the worker agent cannot change after launch');
    }
    if (patch.title !== undefined) {
      const title = cleanTitle(patch.title);
      if (title === '') throwIpcError('INVALID_PARAMS', 'title is required');
      t.title = title;
    }
    if (patch.prompt !== undefined) {
      const prompt = cleanPrompt(patch.prompt);
      if (prompt === '') throwIpcError('INVALID_PARAMS', 'prompt is required');
      t.prompt = prompt;
    }
    // Where it runs is fixed once a worktree exists for it (relaunch reuses the checkout).
    if (patch.folderId !== undefined || patch.isolated !== undefined) {
      if (t.worktreePath) throwIpcError('PRECONDITION_FAILED', 'the task already has a worktree');
      if (patch.folderId !== undefined) {
        if (patch.folderId !== null && !folderById(patch.folderId)) throwIpcError('NOT_FOUND', 'folder not found');
        t.folderId = patch.folderId;
      }
      if (patch.isolated !== undefined) t.isolated = patch.isolated;
      t.baseCommit = null;
    }
    if (patch.dependsOn !== undefined) {
      if (patch.dependsOn === null) t.dependsOn = [];
      else assignDependsOn(taskId, patch.dependsOn);
    }
    if (patch.agent !== undefined) t.agent = patch.agent;
    t.updatedAt = deps.now();
    changed();
    advance();
  }

  function liveCount(): number {
    let n = 0;
    for (const t of tasks.values()) if (isLiveTaskStatus(t.status)) n += 1;
    return n;
  }

  function workerSupports(agent: WorkbenchAgent): boolean {
    return agent === 'pi' || (localWorkers !== null && codexBinary !== null);
  }

  /** Whether a launch would pass its preconditions (for batch and auto runs, which skip, not fail). */
  function canLaunch(t: TaskRecord): boolean {
    const folder = folderById(t.folderId);
    return (
      status === 'ready' &&
      workerBackend !== null &&
      workerSupports(t.agent) &&
      taskAllows('launch', t.status) &&
      !launching.has(t.id) &&
      folder !== null &&
      (!t.isolated || folder.isGitRepo || t.worktreePath !== null) &&
      liveCount() < WORKBENCH_LIMITS.liveTasks &&
      depsMet(t.dependsOn, taskStatusMap())
    );
  }

  function runAll(): number {
    if (status !== 'ready') throwIpcError('PRECONDITION_FAILED', 'workbench is not running');
    if (!workerBackend) throwIpcError('PRECONDITION_FAILED', 'worker backend is not available');
    let n = 0;
    for (const t of [...tasks.values()].sort((a, b) => a.createdAt - b.createdAt)) {
      if (t.status !== 'proposed' || !canLaunch(t)) continue;
      launchTask(t.id);
      n += 1;
    }
    return n;
  }

  function launchTask(taskId: string): void {
    const t = requireTask(taskId, 'launch');
    if (status !== 'ready') throwIpcError('PRECONDITION_FAILED', 'workbench is not running');
    const client = workerBackend;
    if (!client || !workerSupports(t.agent)) throwIpcError('PRECONDITION_FAILED', 'the selected worker is not available');
    const folder = folderById(t.folderId);
    if (!folder) throwIpcError('PRECONDITION_FAILED', 'pick a folder first');
    if (t.isolated && !folder.isGitRepo && !t.worktreePath) {
      throwIpcError('PRECONDITION_FAILED', 'the folder is not a git repository');
    }
    if (liveCount() >= WORKBENCH_LIMITS.liveTasks) throwIpcError('PRECONDITION_FAILED', 'too many running tasks');
    if (!depsMet(t.dependsOn, taskStatusMap())) throwIpcError('PRECONDITION_FAILED', 'task dependencies are not done');

    // Every caller is the user's say-so (their click, a launch they asked the coordinator
    // for, or a plan they approved), so a launched task counts as approved.
    t.approved = true;
    t.status = 'starting';
    t.failure = null;
    t.outputTail = '';
    t.updatedAt = deps.now();
    launching.add(taskId);
    changed();
    // Starting a worker takes seconds (pi's TUI comes up in a fresh pane); the board shows
    // `starting` meanwhile and the call returns at once.
    void runLaunch(client, t, folder).finally(() => {
      launching.delete(taskId);
      changed();
    });
  }

  async function runLaunch(client: WorkerBackend, t: TaskRecord, folder: FolderRecord): Promise<void> {
    const seq = startSeq;
    try {
      if (!deps.fs.isDirectory(folder.path) || (localWorkers && deps.fs.realpath(folder.path) !== folder.path)) {
        fail(t, 'folder_missing');
        return;
      }
      let workspaceId: string;
      let paneId: string;
      if (t.isolated) {
        if (t.worktreePath && deps.fs.isDirectory(t.worktreePath)) {
          // Relaunch only into a checkout Git still registers for the granted repository.
          if (localWorkers && (t.worktreeRepo !== folder.path || !(await isRegisteredCheckout(folder.path, t.worktreePath)))) {
            fail(t, 'folder_missing');
            return;
          }
          const ref = await client.workspaceCreate(t.worktreePath, t.title);
          workspaceId = ref.workspaceId;
          paneId = ref.paneId;
        } else {
          const branch = t.branch ?? `wb/${branchSlugFor(t.title, t.id)}`;
          if (!isValidWorkbenchBranch(branch)) throw new Error('Invalid workbench branch');
          t.branch = branch;
          const ref = await client.worktreeCreate(folder.path, branch);
          workspaceId = ref.workspaceId;
          paneId = ref.paneId;
          t.worktreePath = ref.path;
          t.worktreeRepo = folder.path;
          t.repoKey = ref.repoKey;
          t.baseCommit = await launchBase(ref.path);
          // Record the checkout even when the launch was stopped during Git creation.
          changed();
        }
      } else {
        // In place: the folder's HEAD when the task first ran (a relaunch continues its work).
        if (!t.baseCommit && folder.isGitRepo) t.baseCommit = await launchBase(folder.path);
        const ref = await client.workspaceCreate(folder.path, t.title);
        workspaceId = ref.workspaceId;
        paneId = ref.paneId;
      }
      if (seq !== startSeq || t.status !== 'starting') {
        await client.workspaceClose(workspaceId);
        return;
      }
      t.workspaceId = workspaceId;
      paneOfTask.set(t.id, paneId);
      const agentName = `wb-${t.id}`;
      t.agentName = agentName;
      if (writeGate && t.agent === 'pi') {
        refreshSkills(true);
        deps.fs.mkdirp(taskSessionDir(t.id));
      }
      const args = writeGate && t.agent === 'pi' ? workerArgs(t.id) : WORKER_PI_ARGS;
      if (t.agent === 'codex') await client.agentStart(agentName, paneId, args, 'codex');
      else await client.agentStart(agentName, paneId, args);
      // The board keeps the prompt as written; @session excerpts are attached only on the way
      // to the worker (same as the coordinator chat), so the snapshot and list_tasks stay small.
      const prompt = await withSessionContext(t.prompt);
      await client.agentPrompt(agentName, t.agent === 'pi' ? skillCommandLine(prompt) : prompt);
      if (seq !== startSeq || t.status !== 'starting') {
        // Stopped (or the workbench restarted) while the worker came up: nothing will ever
        // close this workspace if we don't, since stop already ran past it.
        await closeWorkspace(client, t);
        return;
      }
      t.status = 'working';
      t.promptAt = deps.now();
      t.updatedAt = t.promptAt;
      log.info('workbench.task_launched', { isolated: t.isolated });
    } catch (err) {
      log.warn('workbench.task_launch_failed', { code: errorCode(err) });
      if (t.workspaceId) await closeWorkspace(client, t);
      if (t.status === 'starting') fail(t, 'herdr_error');
    }
    if (t.status === 'failed') queueNotify([t.id]);
  }

  function fail(t: TaskRecord, failure: TaskFailure): void {
    t.status = 'failed';
    t.failure = failure;
    t.updatedAt = deps.now();
  }

  /** Close the worker's workspace (ending pi), plus herdr's repo workspace once unused. */
  async function closeWorkspace(client: WorkerBackend, t: TaskRecord): Promise<void> {
    const workspaceId = t.workspaceId;
    t.workspaceId = null;
    if (!workspaceId) return;
    try {
      await client.workspaceClose(workspaceId);
    } catch (err) {
      if (!(err instanceof HerdrError && err.code === 'workspace_not_found')) {
        log.warn('workbench.workspace_close_failed', { code: errorCode(err) });
      }
    }
    // `worktree create` also opens the source repo as a workspace when it is not open yet.
    if (!t.repoKey) return;
    const stillUsed = [...tasks.values()].some((o) => o !== t && o.workspaceId !== null && o.repoKey === t.repoKey);
    if (stillUsed) return;
    try {
      const rows = await client.workspaceList();
      const busy = new Set([...tasks.values()].map((o) => o.workspaceId).filter((id): id is string => id !== null));
      for (const row of rows) {
        if (row.repoKey === t.repoKey && !row.isLinkedWorktree && !busy.has(row.workspaceId)) {
          await client.workspaceClose(row.workspaceId);
        }
      }
    } catch (err) {
      log.warn('workbench.repo_workspace_close_failed', { code: errorCode(err) });
    }
  }

  async function closeTaskWorkspaces(client: WorkerBackend): Promise<void> {
    for (const t of tasks.values()) {
      if (t.workspaceId) await closeWorkspace(client, t);
    }
  }

  /**
   * Close every workspace in AiOpt's own herdr session that no task holds. The session is
   * AiOpt's alone (WORKBENCH_HERDR_SESSION, never the user's `default`), so anything open there
   * that no task claims is a leftover: a launch that died half-way, a crash, a pane the user
   * closed by hand. Bounds what the session can accumulate over a long run.
   */
  async function sweepOrphanWorkspaces(client: WorkerBackend): Promise<void> {
    const held = new Set([...tasks.values()].map((t) => t.workspaceId).filter((id): id is string => id !== null));
    let rows: Awaited<ReturnType<HerdrClient['workspaceList']>>;
    try {
      rows = await client.workspaceList();
    } catch (err) {
      log.debug('workbench.sweep_list_failed', { code: errorCode(err) });
      return;
    }
    let closed = 0;
    for (const row of rows) {
      // Closing a workspace leaves a worktree's checkout on disk (a relaunch reuses it).
      if (held.has(row.workspaceId)) continue;
      try {
        await client.workspaceClose(row.workspaceId);
        closed += 1;
      } catch (err) {
        if (!(err instanceof HerdrError && err.code === 'workspace_not_found')) {
          log.debug('workbench.sweep_close_failed', { code: errorCode(err) });
        }
      }
    }
    if (closed > 0) log.info('workbench.swept_workspaces', { closed });
  }

  function requireWorkerBackend(): WorkerBackend {
    if (!workerBackend) throwIpcError('PRECONDITION_FAILED', 'worker backend is not available');
    return workerBackend;
  }

  async function messageTask(taskId: string, text: string): Promise<void> {
    const t = requireTask(taskId, 'message');
    const client = requireWorkerBackend();
    const message = sanitizeWorkbenchText(text).slice(0, WORKBENCH_LIMITS.taskPrompt);
    if (message === '' || !t.agentName) throwIpcError('INVALID_PARAMS', 'message is empty');
    try {
      const prompt = await withSessionContext(message);
      await client.agentPrompt(t.agentName, t.agent === 'pi' ? skillCommandLine(prompt) : prompt);
    } catch (err) {
      log.warn('workbench.task_message_failed', { code: errorCode(err) });
      throwIpcError('UPSTREAM_ERROR', 'could not reach the worker');
    }
    const at = deps.now();
    t.thread = [...t.thread, { text: message, at }].slice(-WORKBENCH_LIMITS.taskThreadMessages);
    t.status = 'working';
    t.promptAt = at;
    t.updatedAt = at;
    changed();
  }

  async function endTask(taskId: string, action: 'complete' | 'stop'): Promise<void> {
    const t = requireTask(taskId, action);
    const client = workerBackend;
    if (client && t.agentName && isLiveTaskStatus(t.status)) {
      t.outputTail = await readTail(client, t.agentName);
    }
    t.status = action === 'complete' ? 'done' : 'stopped';
    t.updatedAt = deps.now();
    changed();
    if (client) await closeWorkspace(client, t);
    else t.workspaceId = null;
    changed();
    queueNotify([taskId]);
    advance();
  }

  async function removeTask(taskId: string): Promise<void> {
    const t = requireTask(taskId, 'remove');
    if (t.worktreePath && t.worktreeRepo && deps.fs.isDirectory(t.worktreePath)) {
      // Remove the checkout, never forced: uncommitted changes keep it (and the task) in
      // place. The branch is left alone — its commits are the task's result.
      if (!gitBinary) throwIpcError('PRECONDITION_FAILED', 'git is not available');
      const out = await deps.exec(gitBinary, ['-C', t.worktreeRepo, 'worktree', 'remove', '--', t.worktreePath], 20_000, cliEnv);
      if (out.code !== 0) {
        log.warn('workbench.worktree_remove_failed', { code: out.code ?? undefined });
        throwIpcError('PRECONDITION_FAILED', 'the worktree has uncommitted changes');
      }
    }
    tasks.delete(taskId);
    paneOfTask.delete(taskId);
    removeTaskSession(taskId);
    for (const other of tasks.values()) {
      if (other.dependsOn.includes(taskId)) {
        other.dependsOn = other.dependsOn.filter((id) => id !== taskId);
        other.updatedAt = deps.now();
      }
    }
    changed();
    advance();
  }

  async function readTail(client: WorkerBackend, agentName: string): Promise<string> {
    try {
      const text = await client.agentRead(agentName, WORKBENCH_LIMITS.outputLines);
      return sanitizeWorkbenchText(text).trim().slice(-WORKBENCH_LIMITS.taskOutputTail);
    } catch (err) {
      log.debug('workbench.task_output_failed', { code: errorCode(err) });
      return '';
    }
  }

  // --- coordinator updates --------------------------------------------------------------

  // With reporting off the coordinator does not hear of reviews, so a plan does not move past
  // `review` on its own: the user marks tasks done instead. That is the user's call.
  function queueNotify(ids: readonly string[]): void {
    if (!settings.notifyCoordinator) return;
    for (const id of ids) pendingNotify.add(id);
    if (notifyScheduled) return;
    notifyScheduled = true;
    void deps.sleep(NOTIFY_DEBOUNCE_MS).then(flushNotify);
  }

  async function flushNotify(): Promise<void> {
    notifyScheduled = false;
    // Ids are main-minted `[a-z0-9]` (the extension re-checks); the board file is current.
    const ids = [...pendingNotify].filter((id) => tasks.has(id) && isValidWorkbenchId(id));
    pendingNotify.clear();
    const client = rpc;
    if (ids.length === 0 || !client || status !== 'ready' || !settings.notifyCoordinator) return;
    lastNotify = {
      titles: ids.map((id) => tasks.get(id)?.title ?? id).filter((t) => t !== ''),
      at: deps.now(),
    };
    saveTasks();
    try {
      await client.command(`/${TASK_UPDATE_COMMAND} ${ids.join(' ')}`);
    } catch (err) {
      log.warn('workbench.notify_failed', { code: errorCode(err) });
    }
  }

  async function taskOutput(taskId: string): Promise<TaskOutput> {
    const t = tasks.get(taskId);
    if (!t) throwIpcError('NOT_FOUND', 'task not found');
    const items = t.agent === 'codex' && t.agentName ? localWorkers?.chat(t.agentName) ?? null : taskChatItems(taskId);
    if (!t.agentName || !isLiveTaskStatus(t.status) || launching.has(taskId)) return { text: '', items };
    const client = requireWorkerBackend();
    try {
      const text = await client.agentRead(t.agentName, WORKBENCH_LIMITS.outputLines);
      // Terminal text is shown as plain text: strip control characters (escape sequences).
      return { text: sanitizeWorkbenchText(text).slice(-WORKBENCH_LIMITS.itemText), items };
    } catch (err) {
      log.debug('workbench.task_output_failed', { code: errorCode(err) });
      return { text: '', items };
    }
  }

  /**
   * The worker chat from the task's newest session file, or null when it has none (an SSH
   * worker, or a task that ran before session directories). Only regular files of a no-follow
   * listing are read, and only their capped tail.
   */
  function taskChatItems(taskId: string): ChatItem[] | null {
    const dir = taskSessionDir(taskId);
    const entries = deps.fs
      .listDirEntries(dir)
      .filter((e) => e.kind === 'file')
      .map((e) => ({ ...e, mtimeMs: deps.fs.statFile(path.join(dir, e.name))?.mtimeMs ?? 0 }));
    const name = newestSessionFile(entries);
    if (!name) {
      taskChatCache.delete(taskId);
      return null;
    }
    const file = path.join(dir, name);
    const stat = deps.fs.statFile(file);
    if (!stat) return null;
    const cached = taskChatCache.get(taskId);
    if (cached && cached.file === file && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached.items;
    }
    const read = deps.fs.readRegularFileTail(file, TASK_SESSION_TAIL_BYTES);
    if (!read) return null;
    const items = parseTaskSession(read.tail, read.size > TASK_SESSION_TAIL_BYTES);
    taskChatCache.set(taskId, { file, size: stat.size, mtimeMs: stat.mtimeMs, items });
    return items;
  }

  /** Delete a removed task's session files (only regular files; then the empty directory). */
  function removeTaskSession(taskId: string): void {
    taskChatCache.delete(taskId);
    const dir = taskSessionDir(taskId);
    for (const e of deps.fs.listDirEntries(dir)) {
      if (e.kind !== 'file') continue;
      try {
        deps.fs.removeFile(path.join(dir, e.name));
      } catch (err) {
        log.debug('workbench.task_session_remove_failed', { code: errorCode(err) });
      }
    }
    deps.fs.removeEmptyDir(dir);
  }

  // --- task changes (read-only git) -----------------------------------------------------

  /** git on this machine, run with the hardened config (see taskChanges.ts); null without git. */
  function localGit(): GitExec | null {
    const binary = gitBinary ?? deps.findBinary('git', candidateBinDirs(deps.env.PATH, deps.homeDir));
    if (!binary) return null;
    const env = {
      ...(cliEnv.PATH !== undefined ? cliEnv : baseEnv(candidateBinDirs(deps.env.PATH, deps.homeDir))),
      ...GIT_SAFE_ENV,
    };
    return (args) => deps.exec(binary, args, GIT_READ_TIMEOUT_MS, env);
  }

  /** HEAD of a checkout this machine can read, for a task's base; null when remote or unknown. */
  async function launchBase(dir: string): Promise<string | null> {
    if (remoteWorkers) return null;
    const exec = localGit();
    return exec ? readHeadCommit(exec, dir) : null;
  }

  async function isRegisteredCheckout(repo: string, checkout: string): Promise<boolean> {
    const git = localGit();
    if (!git || checkout === repo || deps.fs.realpath(checkout) !== checkout) return false;
    const result = await git([...GIT_SAFE_CONFIG, '-C', repo, 'worktree', 'list', '--porcelain', '-z']);
    return result.code === 0 && result.stdout.split('\0').includes(`worktree ${checkout}`);
  }

  async function taskChanges(taskId: string): Promise<TaskChanges> {
    const t = tasks.get(taskId);
    if (!t) throwIpcError('NOT_FOUND', 'task not found');
    // A remote herdr's checkouts live on the other machine: nothing here to read.
    if (remoteWorkers || (!workerBackend && herdrSshTarget())) throwIpcError('PRECONDITION_FAILED', 'changes are not available for a remote herdr');
    let dir: string | null = null;
    if (t.isolated) dir = t.worktreePath;
    else {
      const folder = folderById(t.folderId);
      dir = folder?.isGitRepo ? folder.path : null;
    }
    if (!dir || !deps.fs.isDirectory(dir)) throwIpcError('PRECONDITION_FAILED', 'the task has no git checkout');
    const exec = localGit();
    if (!exec) throwIpcError('PRECONDITION_FAILED', 'git is not available');
    try {
      return await readTaskChanges(exec, dir, t.baseCommit);
    } catch (err) {
      log.warn('workbench.task_changes_failed', { code: errorCode(err) });
      throwIpcError('INTERNAL', 'could not read the changes');
    }
  }

  // --- polling --------------------------------------------------------------------------

  async function poll(): Promise<void> {
    const client = workerBackend;
    if (polling || !client || status !== 'ready') return;
    refreshSkills(false);
    // Sweep only between launches: a launch opens its workspace before the task records it.
    pollsSinceSweep += 1;
    if (pollsSinceSweep >= SWEEP_EVERY_POLLS && launching.size === 0) {
      pollsSinceSweep = 0;
      polling = true;
      try {
        await sweepOrphanWorkspaces(client);
      } finally {
        polling = false;
      }
    }
    const watched = [...tasks.values()].filter((t) => isLiveTaskStatus(t.status) && !launching.has(t.id) && t.agentName);
    if (watched.length === 0) return;
    polling = true;
    try {
      const rows = await client.agentList();
      const byName = new Map(rows.map((r) => [r.name, r]));
      const now = deps.now();
      let dirty = false;
      const notable: TaskRecord[] = [];
      for (const t of watched) {
        if (!isLiveTaskStatus(t.status) || launching.has(t.id)) continue;
        const row = byName.get(t.agentName!);
        const workerStatus = row && writeGate?.pending().some((req) => req.taskId === t.id) ? 'blocked' : row?.status;
        const next: TaskStatus = workerStatus ? nextTaskStatus(t.status, workerStatus, now - t.promptAt) : 'failed';
        if (next === t.status) continue;
        t.status = next;
        if (next === 'failed') {
          // The worker went away (pi exited, or its pane was closed from herdr).
          // Its workspace may linger (pi exited, the pane's shell is still open): close it.
          t.failure = 'agent_lost';
          void closeWorkspace(client, t);
        }
        t.updatedAt = now;
        dirty = true;
        if (NOTIFY_STATUSES.includes(next)) notable.push(t);
      }
      if (dirty) changed();
      if (notable.some((t) => t.status === 'failed')) advance();
      if (notable.length > 0) {
        for (const t of notable) {
          // What the worker left on screen, for the coordinator's summary (not for a lost one).
          if (t.status !== 'failed' && t.agentName) t.outputTail = await readTail(client, t.agentName);
        }
        changed();
        queueNotify(notable.map((t) => t.id));
      }
    } catch (err) {
      log.debug('workbench.poll_failed', { code: errorCode(err) });
    } finally {
      polling = false;
    }
  }

  void refreshHerdrProbe();

  return {
    getSnapshot,
    start,
    stop,
    shutdown,
    chatSend,
    chatAbort,
    chatReset,
    addFolder,
    removeFolder,
    listFolder,
    readFolderFile,
    resolveFolderEntry,
    folderRoot,
    createTask,
    updateTask,
    launchTask,
    messageTask,
    completeTask: (id) => endTask(id, 'complete'),
    stopTask: (id) => endTask(id, 'stop'),
    removeTask,
    taskOutput,
    taskChanges,
    runAll,
    approveTasks,
    decideWrite: (requestId, allow) => writeGate?.resolve(requestId, allow) ?? false,
    runPlan,
    openConversation,
    searchConversations,
    renameConversation,
    timeline: () => timeline.events(),
    chatPage,
    deleteConversation,
    updateSettings,
    refreshHerdrProbe,
    installHerdr,
  };
}

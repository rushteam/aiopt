// Workbench — pure types + limits + validation, shared by main and renderer.
//
// The workbench is a multi-agent work assistant built from two external tools the user has
// installed: `pi` (a coding agent CLI) and `herdr` (a terminal multiplexer that hosts agents in
// panes). One pi process runs headless in RPC mode as the ORCHESTRATOR you chat with; it breaks
// work down by calling its `propose_tasks` tool. Each proposed task waits for the user to
// approve it and pick a folder, then runs as its own pi WORKER inside a herdr pane, where the
// user can also watch or take it over from a terminal (`herdr --session aiopt`).
//
// SECURITY (docs/dev-rules/electron-security-and-process-boundaries.md): the renderer never
// supplies a command, a binary, an argv entry, or a path. It names a folder by an opaque id that
// main minted when the user picked it in a main-side dialog, and a task by its id. Free text
// (chat messages, task prompts) is length-capped here and re-validated in main before it is
// handed to a child process. Model credentials never appear in any of these shapes.
//
// No I/O, no Electron here.

/** The herdr session AiOpt owns. Never the user's `default` session. */
export const WORKBENCH_HERDR_SESSION = 'aiopt';

/** Caps shared by the renderer (input maxLength) and main (re-validation). */
export const WORKBENCH_LIMITS = {
  chatText: 8000,
  taskTitle: 120,
  taskPrompt: 8000,
  /** How many tasks one `propose_tasks` call (or the board) may hold. */
  tasksPerProposal: 10,
  tasks: 50,
  /** Workers running at once (each is a pi process with its own model traffic). */
  liveTasks: 6,
  folders: 20,
  /** Transcript items kept in memory (main) and in view (renderer); the oldest drop first. */
  chatItems: 1000,
  /** Newest transcript items each snapshot carries; older ones are paged in on demand. */
  chatWindow: 40,
  /** Items one older-history page returns. */
  chatPage: 40,
  /** Characters kept per transcript text (assistant text, tool args/result). */
  itemText: 32_000,
  /** Lines of a worker's terminal shown in the task panel. */
  outputLines: 80,
  /** Follow-up messages stored per task on the board. */
  taskThreadMessages: 40,
  /** Past conversations listed (newest first); older files stay on disk, unlisted. */
  conversations: 50,
  conversationTitle: 80,
  /** Characters of a sidebar search query. */
  searchQuery: 200,
  /** Conversations one full-text search returns (title hits first, then newest). */
  searchHits: 50,
  /** Characters of a worker's terminal kept with a task for the coordinator. */
  taskOutputTail: 2000,
  /** Entries one folder-tree listing returns (directories first); the rest are cut off. */
  folderEntries: 500,
  /** Characters of a folder-relative path the file tree may name. */
  folderRelPath: 1024,
  /** Segments of a folder-relative path the file tree may name. */
  folderRelDepth: 32,
  /** Bytes of a file the explorer's read-only preview shows; the rest is cut off. */
  filePreviewBytes: 256 * 1024,
  /** Entries one copy (a folder copied recursively, or a Finder drop) may create. */
  copyEntries: 5000,
  /** Bytes one copy may write. */
  copyBytes: 2 * 1024 * 1024 * 1024,
  /** Paths one Finder drop may name. */
  importPaths: 50,
  /** Characters of one dropped absolute path. */
  importPathChars: 4096,
  /** Task timeline events kept (the oldest drop first). */
  timelineEvents: 500,
  /** Images one coordinator message may carry (pasted or dropped into the composer). */
  chatImages: 4,
  /** Base64 characters of one such image (≈ 7.5 MB decoded); the renderer scales larger ones down. */
  chatImageBase64: 10 * 1024 * 1024,
  /** Files one task-changes read lists; the rest are cut off. */
  changedFiles: 300,
  /** Characters of one file's patch in a task-changes read (longer patches are dropped). */
  changePatchChars: 64_000,
  /** Characters of all patches one task-changes read returns. */
  changesChars: 1_000_000,
  /** Untracked files one task-changes read shows the contents of. */
  untrackedPatches: 30,
} as const;

/** Whether the orchestrator + herdr session are running. */
export type WorkbenchStatus = 'stopped' | 'starting' | 'ready' | 'error';

/**
 * Why the workbench can't run (or stopped). A closed set so the renderer maps each one to a
 * localized hint; free-text detail stays in the main log.
 */
export type WorkbenchIssue =
  | 'unsupported_platform'
  | 'pi_missing'
  | 'herdr_missing'
  | 'no_binding'
  | 'start_failed'
  | 'orchestrator_exited';

/** One transcript entry of the orchestrator chat. */
export type ChatItem =
  /** `images`: how many images the message carried (their data stays out of the snapshot). */
  | { kind: 'user'; id: string; text: string; images?: number }
  | { kind: 'assistant'; id: string; text: string; thinking: string; streaming: boolean }
  | {
      kind: 'tool';
      id: string;
      name: string;
      /** Tool arguments as (capped) JSON text. */
      args: string;
      result: string;
      isError: boolean;
      done: boolean;
    }
  | { kind: 'error'; id: string; message: string }
  /** A coded, localized line AiOpt adds itself (e.g. proposals dropped: the board is full). */
  | { kind: 'notice'; id: string; code: WorkbenchNotice }
  /** AiOpt told the coordinator that tasks changed state (it replies with a summary). */
  | { kind: 'taskUpdate'; id: string; tasks: { title: string; status: TaskStatus }[] }
  /**
   * Tasks one `propose_tasks` call put on the board, shown as an approval card in the chat
   * (human in the loop: nothing runs until the user approves). The ids are the ones main
   * minted; the card reads each task's live state from the board.
   */
  | { kind: 'proposal'; id: string; taskIds: string[] };

export type WorkbenchNotice = 'board_full' | 'session_reset' | 'session_opened';

/**
 * A task's lifecycle.
 *
 * proposed ─launch→ starting → working ⇄ blocked
 *                                  └→ review (the worker finished its turn) ─message→ working
 * review/working/blocked ─complete→ done;  any live state ─stop→ stopped;  start error → failed.
 */
export type TaskStatus =
  | 'proposed'
  | 'starting'
  | 'working'
  | 'blocked'
  | 'review'
  | 'done'
  | 'stopped'
  | 'failed';

export const TASK_STATUSES: readonly TaskStatus[] = [
  'proposed',
  'starting',
  'working',
  'blocked',
  'review',
  'done',
  'stopped',
  'failed',
];

/** Statuses in which a worker process is (or should be) alive in herdr. */
export const LIVE_TASK_STATUSES: readonly TaskStatus[] = ['starting', 'working', 'blocked', 'review'];

export function isLiveTaskStatus(status: TaskStatus): boolean {
  return (LIVE_TASK_STATUSES as readonly string[]).includes(status);
}

/** Which user actions a task accepts in a given status. Main enforces this; the renderer mirrors it. */
export const TASK_ACTIONS = {
  // `done` may be edited and run again: re-running one node of a plan. Its finished
  // dependents are not re-run with it.
  edit: ['proposed', 'stopped', 'failed', 'done'],
  launch: ['proposed', 'stopped', 'failed', 'done'],
  message: ['working', 'blocked', 'review'],
  complete: ['working', 'blocked', 'review'],
  stop: ['starting', 'working', 'blocked', 'review'],
  remove: ['proposed', 'done', 'stopped', 'failed'],
} as const satisfies Record<string, readonly TaskStatus[]>;

export type TaskAction = keyof typeof TASK_ACTIONS;

export function taskAllows(action: TaskAction, status: TaskStatus): boolean {
  return (TASK_ACTIONS[action] as readonly TaskStatus[]).includes(status);
}

/** Where a task came from. */
export type TaskOrigin = 'orchestrator' | 'user';

export type WorkbenchAgent = 'pi' | 'codex';

export function isWorkbenchAgent(value: unknown): value is WorkbenchAgent {
  return value === 'pi' || value === 'codex';
}

/** A task as the renderer sees it. */
export interface TaskView {
  id: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  origin: TaskOrigin;
  agent?: WorkbenchAgent;
  /**
   * The granted folder the worker runs (or will run) in. While proposed it is the
   * orchestrator's suggestion or the user's pick; null when neither has chosen one.
   */
  folderId: string | null;
  /** Whether the worker runs in its own git worktree (a new branch) rather than the folder. */
  isolated: boolean;
  /** The worktree branch, when isolated. Display only. */
  branch: string | null;
  /** Home-shortened checkout path of the worktree, when isolated. Display only. */
  worktreeDisplay: string | null;
  /** The herdr agent name (`herdr agent attach <name>`); null until launched. */
  agentName: string | null;
  /** A coded failure reason for `failed` (see {@link TaskFailure}). */
  failure: TaskFailure | null;
  /** Task ids that must reach `done` before this one may launch. */
  dependsOn: string[];
  /**
   * The coordinator conversation whose plan this task belongs to (the pi session uuid); null
   * for tasks made before plans were tracked. Each conversation's tasks form its own DAG.
   */
  conversationId: string | null;
  /**
   * The user approved this task to run. An approved task waiting in `proposed` launches by
   * itself once its dependencies are done and a slot is free. Only the user sets this.
   */
  approved: boolean;
  /** Follow-up instructions sent to the worker after launch (initial prompt is {@link prompt}). */
  thread: readonly TaskThreadMessage[];
  /** Last captured worker terminal tail (for chat display when not live). */
  workerOutput: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A user message in a task's worker chat thread (follow-ups after the initial prompt). */
export interface TaskThreadMessage {
  text: string;
  at: number;
}

export type TaskFailure = 'herdr_error' | 'folder_missing' | 'agent_lost';

/** A folder the user granted via the main-side picker. Display fields only. */
export interface FolderView {
  id: string;
  /** Last path segment, for compact labels. */
  name: string;
  /** Home-shortened path (`~/code/app`). Display only; never fed back to main. */
  displayPath: string;
  /** Whether the folder is a git checkout (so a task can be isolated in a worktree). */
  isGitRepo: boolean;
}

/** The model the workbench agents use — derived from pi's binding in Providers. */
export interface WorkbenchModel {
  providerName: string;
  modelId: string;
  /** Whether the traffic goes through AiOpt's loopback proxy (counted in Usage). */
  proxied: boolean;
}

/**
 * A saved conversation with the coordinator. `id` is opaque (the session's uuid); main maps it
 * back to a file it listed itself, so the renderer never names a path.
 */
export interface ConversationView {
  id: string;
  /** The first thing the user asked, trimmed; '' when there is nothing to show. */
  title: string;
  updatedAt: number;
  /** The conversation the coordinator is in now. */
  current: boolean;
}

/** Where a conversation search hit matched: its title, or a user / assistant message. */
export type ConversationMatch = 'title' | 'user' | 'assistant';

/** One saved conversation a full-text search found (main reads the session files; ids only). */
export interface ConversationSearchHit {
  id: string;
  title: string;
  updatedAt: number;
  match: ConversationMatch;
  /** A short excerpt around the match; '' for a title hit. */
  snippet: string;
}

export interface ConversationSearchResult {
  /** The query as main received it, so a late answer to an older query can be told apart. */
  query: string;
  hits: ConversationSearchHit[];
}

/** Where the resolved herdr binary came from (display only). */
export type HerdrInstallSource = 'managed' | 'path' | null;

/** herdr CLI detection — updated on open, after install, and when workbench starts. */
export interface HerdrProbeView {
  installed: boolean;
  source: HerdrInstallSource;
  /** Home-relative when under the user's home; otherwise a short label (e.g. managed copy). */
  displayPath: string | null;
  version: string | null;
  installing: boolean;
  /** When set, task commands run on the remote host via `ssh target herdr …`. */
  remote: boolean;
}

/** The user's workbench preferences (only changed keys are persisted; see manager). */
export interface WorkbenchSettings {
  /** Approve the coordinator's proposals as they arrive (user-asked turns only); they then run when ready. */
  autoRun: boolean;
  defaultAgent?: WorkbenchAgent;
  /**
   * Tell the coordinator when a task needs review, needs input, fails, or is marked done/stopped.
   * This is what lets it drive a plan from review to done; with it off, the user marks tasks done.
   */
  notifyCoordinator: boolean;
  /**
   * Superseded: approved tasks now launch by themselves once their dependencies are done. Still
   * parsed and saved so an older settings file round-trips; nothing reads it.
   */
  autoLaunchDependents: boolean;
  /**
   * Optional SSH destination (`user@host`) for herdr. Empty means local. This is not herdr's
   * `--remote` TUI attach flag — Workbench drives the socket API over SSH instead.
   */
  herdrSshTarget: string | null;
  /**
   * Local task workers load the Skills library and can run `/skill:<name>`. Off, they start with
   * no skills at all (`--no-skills`). Not applied over SSH.
   */
  taskSkills: boolean;
}

export const DEFAULT_WORKBENCH_SETTINGS: Readonly<WorkbenchSettings> = {
  autoRun: false,
  defaultAgent: 'pi',
  notifyCoordinator: true,
  autoLaunchDependents: false,
  herdrSshTarget: null,
  taskSkills: true,
};

const HERDR_SSH_TARGET_RE = /^[a-zA-Z0-9._@:\-]{1,200}$/;

export function isValidHerdrSshTarget(value: string): boolean {
  return HERDR_SSH_TARGET_RE.test(value);
}

/** Whether every dependency on the board is `done`. */
export function taskDependenciesMet(task: Pick<TaskView, 'dependsOn'>, tasks: readonly TaskView[]): boolean {
  if (task.dependsOn.length === 0) return true;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const id of task.dependsOn) {
    const dep = byId.get(id);
    if (!dep || dep.status !== 'done') return false;
  }
  return true;
}

/** Dependencies that still block launch (missing or not done). */
/** Show the DAG / plan UI when there is more than one task or any dependency edge. */
export function shouldShowTaskPlan(tasks: readonly Pick<TaskView, 'dependsOn'>[]): boolean {
  return tasks.length > 1 || tasks.some((task) => task.dependsOn.length > 0);
}

export function pendingDependencies(task: Pick<TaskView, 'dependsOn'>, tasks: readonly TaskView[]): TaskView[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out: TaskView[] = [];
  for (const id of task.dependsOn) {
    const dep = byId.get(id);
    if (dep && dep.status !== 'done') out.push(dep);
  }
  return out;
}

/** Where one conversation's plan stands, for the plan pane's toolbar. */
export interface PlanProgress {
  total: number;
  done: number;
  live: number;
  /** Proposed and not yet approved. */
  awaitingApproval: number;
  /** Approved, waiting on dependencies or a free slot. */
  queued: number;
  /** stopped or failed: needs the user (re-run, edit, or remove). */
  attention: number;
  /**
   * idle: nothing approved yet; running: work is approved or live; complete: every task is
   * done (the coordinator gives the final verdict); stalled: nothing can move without the user.
   */
  state: 'empty' | 'idle' | 'running' | 'complete' | 'stalled';
}

/** The tasks of one conversation's plan, oldest first. */
export function planTasksOf<T extends Pick<TaskView, 'conversationId' | 'createdAt'>>(
  tasks: readonly T[],
  conversationId: string | null,
): T[] {
  if (conversationId === null) return [];
  return tasks.filter((x) => x.conversationId === conversationId).sort((a, b) => a.createdAt - b.createdAt);
}

export function planProgress(tasks: readonly Pick<TaskView, 'status' | 'approved'>[]): PlanProgress {
  let done = 0;
  let live = 0;
  let awaitingApproval = 0;
  let queued = 0;
  let attention = 0;
  for (const t of tasks) {
    if (t.status === 'done') done += 1;
    else if (isLiveTaskStatus(t.status)) live += 1;
    else if (t.status === 'proposed') {
      if (t.approved) queued += 1;
      else awaitingApproval += 1;
    } else attention += 1;
  }
  const total = tasks.length;
  let state: PlanProgress['state'];
  if (total === 0) state = 'empty';
  else if (done === total) state = 'complete';
  else if (live > 0 || queued > 0) state = 'running';
  else if (done > 0 || attention > 0) state = 'stalled';
  else state = 'idle';
  return { total, done, live, awaitingApproval, queued, attention, state };
}

/**
 * One step in the task timeline: a task moved from `from` (null: it was just created) to
 * `status` at `at`. Display data only — no prompt, no worker output.
 */
export interface TaskTimelineEvent {
  kind: 'task';
  /** Increasing; unique within the timeline. */
  seq: number;
  at: number;
  taskId: string;
  /** The task's title when it happened (the task may be gone since). */
  title: string;
  conversationId: string | null;
  from: TaskStatus | null;
  status: TaskStatus;
  /** How long the run had taken when this happened (since it started); null outside a run. */
  runMs: number | null;
}

/** What set a coordinator turn off: the user's message, or AiOpt reporting task updates. */
export type TurnTrigger = 'user' | 'taskUpdate';

/**
 * How a coordinator turn ended: it replied, the model errored, the user aborted it, or it was
 * cut off (the coordinator exited or the Workbench stopped mid-turn).
 */
export type TurnOutcome = 'done' | 'error' | 'aborted' | 'interrupted';

/**
 * One coordinator turn in the timeline, recorded when it ends: it began at `at - durationMs`.
 * Display data only — no message text; the renderer looks the title up by `conversationId`.
 */
export interface TurnTimelineEvent {
  kind: 'turn';
  seq: number;
  /** When the turn ended. */
  at: number;
  conversationId: string | null;
  trigger: TurnTrigger;
  outcome: TurnOutcome;
  durationMs: number;
}

export type TimelineEvent = TaskTimelineEvent | TurnTimelineEvent;

/** Last batch of tasks reported to the coordinator (tray / status hints). */
export interface WorkbenchNotifyPreview {
  titles: string[];
  at: number;
}

/**
 * A worker's `write` / `edit` outside the workbench folders, held until the user answers
 * (main/workbench/writeGate.ts). Display data only: `path` is what the worker asked for,
 * sanitized; answering names the request by `id` and nothing else.
 */
export interface PendingWriteView {
  /** The request id (a lowercase uuid). */
  id: string;
  taskId: string;
  tool: 'write' | 'edit';
  path: string;
  requestedAt: number;
}

export interface WorkbenchSnapshot {
  status: WorkbenchStatus;
  issue: WorkbenchIssue | null;
  model: WorkbenchModel | null;
  /** Most recent coordinator notify batch, when notify is enabled. */
  lastNotify: WorkbenchNotifyPreview | null;
  /** Whether the orchestrator is currently producing a reply. */
  streaming: boolean;
  /**
   * Main sends only the newest `chatWindow` items; the renderer store keeps what it has seen
   * and pages older items in (`chatPage`), so in the renderer this is the whole loaded view.
   */
  chat: ChatItem[];
  /** Whether older items exist before `chat[0]` (load them with `chatPage`). */
  chatHasMore: boolean;
  /** Bumps whenever the transcript is replaced; a page fetched under another epoch is stale. */
  chatEpoch: number;
  tasks: TaskView[];
  folders: FolderView[];
  /** The herdr session name, for the "attach from a terminal" hint. */
  herdrSession: string;
  /** Whether the herdr binary was found (the tasks side needs it; chat does not). */
  herdrAvailable: boolean;
  localWorkers?: { codexAvailable: boolean };
  /** CLI probe (PATH first, then AiOpt-managed install). Independent of `status`. */
  herdrProbe: HerdrProbeView;
  /** Saved conversations, newest first. The current one is absent until it has a message. */
  conversations: ConversationView[];
  /** Bumps whenever a task timeline event is added (fetch the events with `timeline`). */
  timelineRevision: number;
  /** The conversation the coordinator is in now, whose plan the task pane shows. */
  currentConversationId: string | null;
  /** Workers' writes outside the workbench folders waiting for the user, oldest first. */
  pendingWrites: PendingWriteView[];
  /** Skills a task can run as `/skill:<name>` (empty when task skills are off, or over SSH). */
  skills: WorkbenchSkillView[];
  settings: WorkbenchSettings;
}

/** A Skills-library skill as the `/` picker shows it. No path crosses to the renderer. */
export interface WorkbenchSkillView {
  /** Command name: `/skill:<name>`. */
  name: string;
  /** One line, bounded. */
  description: string;
}

/** One page of older transcript items (oldest first), ending just before the item asked for. */
export interface WorkbenchChatPage {
  items: ChatItem[];
  hasMore: boolean;
  epoch: number;
}

/** A worker's recent terminal text and its chat (from its own pi session file). */
export interface TaskOutput {
  /** The tail of the worker's terminal; '' when it is not running. */
  text: string;
  /**
   * The worker's messages and tool calls, newest last (capped); null when the task has no
   * session file AiOpt can read (an SSH worker, or one launched before task sessions).
   */
  items: ChatItem[] | null;
}

export type TaskChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';

/** One file a task changed (paths relative to the task's folder or worktree). */
export interface TaskChangedFile {
  path: string;
  /** The path before a rename. */
  oldPath: string | null;
  status: TaskChangeStatus;
  /** Lines added / removed; null for a binary file. */
  additions: number | null;
  deletions: number | null;
  /** The unified diff of this file; null when binary, too long, or over the read's budget. */
  patch: string | null;
}

/**
 * What a task changed, read-only: a worktree task against the commit its checkout started
 * from; an in-place task against the folder's HEAD at launch (so the user's own edits there
 * since then show too). `since: 'head'` when that commit is unknown (only uncommitted changes).
 */
export interface TaskChanges {
  since: 'launch' | 'head';
  files: TaskChangedFile[];
  /** Files or patches were cut off by the limits. */
  truncated: boolean;
}

/** One entry of a granted folder, as the file tree lists it. Symlinks are never listed. */
export interface FolderEntry {
  name: string;
  kind: 'dir' | 'file';
}

/** A read-only listing of one directory inside a granted folder. */
export interface FolderListing {
  entries: FolderEntry[];
  /** More entries exist than `WORKBENCH_LIMITS.folderEntries`. */
  truncated: boolean;
}

/** A read-only text preview of one file inside a granted folder. */
export interface FilePreview {
  /** UTF-8 text, at most `WORKBENCH_LIMITS.filePreviewBytes`; '' when `binary`. */
  text: string;
  /** The file is larger than the preview. */
  truncated: boolean;
  /** The head looks binary (a NUL byte), so no text is shown. */
  binary: boolean;
  /** File size in bytes. */
  size: number;
}

/** What a copy / move / create / rename produced: the new entry, relative to its folder. */
export interface FolderEntryResult {
  relPath: string;
}

/** What a Finder drop produced (empty when the user declined the confirmation). */
export interface FolderImportResult {
  relPaths: string[];
}

/**
 * One path segment the file tree may name: no separators, no `.`/`..`, no drive or stream
 * colon, no control characters. Entries whose name fails this are not listed, so every listed
 * name round-trips.
 */
export function isValidFolderSegment(value: string): boolean {
  if (value === '' || value === '.' || value === '..' || value.length > 255) return false;
  // eslint-disable-next-line no-control-regex
  return !/[/\\:\u0000-\u001f\u007f]/.test(value);
}

/**
 * A path RELATIVE to a granted folder, `/`-separated (`''` is the folder itself). Shape only:
 * main still resolves it and confines it to the folder (symlinks included).
 */
export function isValidFolderRelPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (value.length > WORKBENCH_LIMITS.folderRelPath) return false;
  const segments = value.split('/');
  return segments.length <= WORKBENCH_LIMITS.folderRelDepth && segments.every(isValidFolderSegment);
}

/** Opaque ids minted by main for tasks and folders. */
const ID_RE = /^[a-z0-9]{1,32}$/;

export function isValidWorkbenchId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

/** A conversation id: a lowercase uuid. */
const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isValidConversationId(value: unknown): value is string {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

/** A held write's request id: a lowercase uuid. */
export function isValidWriteRequestId(value: unknown): value is string {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

/**
 * herdr agent names must match `[a-z][a-z0-9_-]{0,31}`. Main derives them from the task id, so
 * this is a belt-and-braces guard before one becomes an argv entry.
 */
const AGENT_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export function isValidAgentName(value: unknown): value is string {
  return typeof value === 'string' && AGENT_NAME_RE.test(value);
}

/** A git branch segment we create for an isolated task (`wb/<slug>`). */
const BRANCH_RE = /^wb\/[a-z0-9][a-z0-9-]{0,40}$/;

export function isValidWorkbenchBranch(value: unknown): value is string {
  return typeof value === 'string' && BRANCH_RE.test(value);
}

/** Image types a coordinator message may carry: the ones every model vendor accepts. */
export const CHAT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ChatImageType = (typeof CHAT_IMAGE_TYPES)[number];

/** An image attached to a coordinator message: raw base64 (no `data:` prefix). */
export interface ChatImage {
  mimeType: ChatImageType;
  data: string;
}

/** The words sent with a message that is only images (pi needs text; the chat view hides it). */
export const IMAGE_ONLY_MESSAGE = '(See the attached image.)';

export function isChatImageType(value: unknown): value is ChatImageType {
  return typeof value === 'string' && (CHAT_IMAGE_TYPES as readonly string[]).includes(value);
}

/**
 * Normalize user/model text for a child process: drop C0/C1 control characters other than tab
 * and newline (an ESC sequence typed into a terminal pane is a command to the terminal, not
 * text), normalize CRLF, and trim. Returns '' when nothing printable is left.
 */
export function sanitizeWorkbenchText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
    .trim();
}

/**
 * Search folding shared by the sidebar and main's conversation search: NFKC (full-width and
 * half-width forms, compatibility characters) then lower case, so "ＡＢＣ" finds "abc".
 */
export function foldSearchText(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase();
}

/** Folded, whitespace-separated terms of a search query; empty when there is nothing to find. */
export function searchQueryTerms(query: string): string[] {
  return foldSearchText(query).split(/\s+/).filter(Boolean);
}

const EXCERPT_BEFORE = 24;
const EXCERPT_LENGTH = 90;

/**
 * An excerpt of `text` (NFKC, whitespace collapsed) around the first place `term` (a folded
 * term) occurs, with an ellipsis on each cut side; the start of the text when it does not occur.
 */
export function searchExcerpt(text: string, term: string): string {
  const flat = text.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const at = Math.max(0, foldSearchText(flat).indexOf(term));
  const start = Math.max(0, Math.min(at, flat.length) - EXCERPT_BEFORE);
  const body = flat.slice(start, start + EXCERPT_LENGTH).trim();
  return `${start > 0 ? '…' : ''}${body}${start + EXCERPT_LENGTH < flat.length ? '…' : ''}`;
}

/** A branch-safe slug from a task title (ASCII only; falls back to the task id). */
export function branchSlugFor(title: string, taskId: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
  return slug ? `${slug}-${taskId.slice(0, 6)}` : taskId.slice(0, 12);
}

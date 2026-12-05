// A stand-in `window.aiopt` for the README screenshot harness (see capture.mjs).
//
// DEV-ONLY and outside `src/`, so it is never bundled into the app. It renders the real
// renderer against FIXED DEMO DATA: no IPC, no main process, no user data. Nothing here
// reads the machine it runs on, and the "keys" are only a `hasKey` flag — no secret
// exists anywhere in this file. Typed against AiOptBridge, so a preload change that this
// mock doesn't follow fails typecheck instead of silently drifting.
//
// Query parameters: `theme` (light | dark), `lang` (a LanguagePreference), `tab`
// (providers | usage | skills | workbench), `select` (a skill name to open in the Skills detail
// pane).

import type { AiOptBridge } from '../src/preload/preload';
import type {
  AgentSummary,
  LanguagePreference,
  PreferencesShape,
  ProviderSummary,
  ProvidersSnapshot,
} from '../src/shared/ipc-channels';
import type { UsageBucket, UsageDailyPoint, UsageSnapshot, UsageTotals } from '../src/shared/usageStats';
import type { LocalUsageSnapshot, SessionsSnapshot } from '../src/shared/agentSessions';
import type { McpSnapshot } from '../src/shared/mcp';
import type { SkillEntry, SkillMatrixRow, SkillsSnapshot } from '../src/shared/skills';
import type { FolderEntry, WorkbenchSnapshot } from '../src/shared/workbench';
import { AGENT_SPECS, type AgentId, type AgentSpec } from '../src/shared/aiProviders';
import { MENU_COMMANDS, type MenuCommand } from '../src/shared/menuCommands';
import { shiftDayKey } from '../src/shared/usageStats';

const params = new URLSearchParams(location.search);
const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
const lang = (params.get('lang') ?? 'en') as LanguagePreference;
const tab = params.get('tab');
const select = params.get('select');

// Fixed "now" so every capture shows the same dates.
const NOW = Date.UTC(2026, 8, 24, 12);
const DAY = 86_400_000;

const providers: ProviderSummary[] = [
  {
    id: 'p-anthropic',
    name: 'Anthropic',
    apiFormats: ['anthropic'],
    baseUrl: 'https://api.anthropic.com',
    models: [{ id: 'claude-opus-4-5' }, { id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }],
    createdAt: NOW - 30 * DAY,
    hasKey: true,
  },
  {
    id: 'p-openai',
    name: 'OpenAI',
    apiFormats: ['openai', 'openai-responses'],
    baseUrl: 'https://api.openai.com/v1',
    models: [{ id: 'gpt-5' }, { id: 'gpt-5-mini' }],
    createdAt: NOW - 28 * DAY,
    hasKey: true,
  },
  {
    id: 'p-deepseek',
    name: 'DeepSeek',
    apiFormats: ['openai'],
    baseUrl: 'https://api.deepseek.com',
    models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
    createdAt: NOW - 20 * DAY,
    hasKey: true,
  },
  {
    id: 'p-kimi',
    name: 'Moonshot (Kimi)',
    apiFormats: ['anthropic'],
    baseUrl: 'https://api.moonshot.cn/anthropic',
    models: [{ id: 'kimi-k2-turbo-preview' }],
    createdAt: NOW - 12 * DAY,
    hasKey: true,
  },
  {
    id: 'p-gemini',
    name: 'Google Gemini',
    apiFormats: ['gemini'],
    baseUrl: 'https://generativelanguage.googleapis.com',
    models: [{ id: 'gemini-2.5-pro' }, { id: 'gemini-2.5-flash' }],
    createdAt: NOW - 6 * DAY,
    hasKey: true,
  },
];

// Codex on a Claude model is the cross-format showcase, so it is the proxied route.
const bindings: Partial<Record<AgentId, { providerId: string; modelId: string; proxied: boolean }>> = {
  claude: { providerId: 'p-anthropic', modelId: 'claude-sonnet-4-5', proxied: false },
  codex: { providerId: 'p-anthropic', modelId: 'claude-opus-4-5', proxied: true },
  dsh: { providerId: 'p-deepseek', modelId: 'deepseek-reasoner', proxied: false },
  gemini: { providerId: 'p-gemini', modelId: 'gemini-2.5-pro', proxied: false },
  hermes: { providerId: 'p-kimi', modelId: 'kimi-k2-turbo-preview', proxied: false },
  opencode: { providerId: 'p-deepseek', modelId: 'deepseek-chat', proxied: false },
};
const notInstalled: ReadonlySet<AgentId> = new Set(['pi']);

const specs = Object.entries(AGENT_SPECS) as [AgentId, AgentSpec][];

const agents: AgentSummary[] = specs.flatMap(([id, spec]) => {
  if (!spec.binding) return [];
  const b = bindings[id];
  return [
    {
      id,
      name: spec.name,
      acceptedFormats: [...spec.binding.acceptedFormats],
      mode: spec.binding.mode,
      installed: !notInstalled.has(id),
      binding: b ? { providerId: b.providerId, modelId: b.modelId } : null,
      proxied: b?.proxied ?? false,
      installDirDisplay: `~/${spec.binding.installDir}`,
      configFiles: Object.entries(spec.binding.files).map(([role, rel]) => ({
        role,
        displayPath: `~/${rel}`,
        exists: b !== undefined,
      })),
    },
  ];
});

const providersSnapshot: ProvidersSnapshot = { providers, agents, proxyPort: 47821 };

// --- Usage: two weeks of proxied traffic, deterministic -------------------------------

function totalsOf(requests: number, errors: number, input: number, output: number): UsageTotals {
  return {
    requests,
    okRequests: requests - errors,
    errorRequests: errors,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: input + output,
  };
}

const DAILY_SHAPE = [0.42, 0.55, 0.38, 0.71, 0.8, 0.33, 0.29, 0.64, 0.77, 0.69, 0.92, 1, 0.58, 0.86];
const daily: UsageDailyPoint[] = DAILY_SHAPE.map((f, i) => {
  const requests = Math.round(420 * f);
  const input = Math.round(3_900_000 * f);
  const output = Math.round(610_000 * f);
  const day = shiftDayKey(NOW, -(DAILY_SHAPE.length - 1 - i));
  return { day, ...totalsOf(requests, i % 5 === 3 ? 3 : 1, input, output) };
});

function sum(points: readonly UsageTotals[]): UsageTotals {
  return points.reduce(
    (acc, p) =>
      totalsOf(
        acc.requests + p.requests,
        acc.errorRequests + p.errorRequests,
        acc.inputTokens + p.inputTokens,
        acc.outputTokens + p.outputTokens,
      ),
    totalsOf(0, 0, 0, 0),
  );
}

const totals = sum(daily);

// Split the totals by fixed shares so every breakdown adds up to the same grand total.
function split(shares: readonly (readonly [string, number])[]): UsageBucket[] {
  return shares.map(([key, f]) => ({
    key,
    ...totalsOf(
      Math.round(totals.requests * f),
      Math.round(totals.errorRequests * f),
      Math.round(totals.inputTokens * f),
      Math.round(totals.outputTokens * f),
    ),
  }));
}

const usageSnapshot: UsageSnapshot = {
  totals,
  daily,
  byProvider: split([
    ['p-anthropic', 0.64],
    ['p-deepseek', 0.27],
    ['p-kimi', 0.09],
  ]),
  byAgent: split([
    ['codex', 0.58],
    ['claude', 0.23],
    ['opencode', 0.19],
  ]),
  byModel: split([
    ['claude-opus-4-5', 0.58],
    ['deepseek-chat', 0.19],
    ['claude-sonnet-4-5', 0.14],
    ['kimi-k2-turbo-preview', 0.09],
  ]),
  since: NOW - 13 * DAY,
  until: NOW,
  retentionDays: 90,
  eventCount: totals.requests,
};

function localTotals(responses: number, input: number, output: number, cacheRead: number, cacheWrite: number) {
  return {
    responses,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
  };
}

const localUsageSnapshot: LocalUsageSnapshot = {
  totals: localTotals(1_840, 412_000, 268_000, 9_600_000, 730_000),
  byAgent: [
    { key: 'claude', ...localTotals(1_210, 98_000, 181_000, 7_900_000, 690_000) },
    { key: 'codex', ...localTotals(630, 314_000, 87_000, 1_700_000, 40_000) },
  ],
  byModel: [
    { key: 'claude-sonnet-4-5', ...localTotals(1_010, 81_000, 152_000, 6_500_000, 560_000) },
    { key: 'gpt-5-codex', ...localTotals(630, 314_000, 87_000, 1_700_000, 40_000) },
    { key: 'claude-haiku-4-5', ...localTotals(200, 17_000, 29_000, 1_400_000, 130_000) },
  ],
  daily: daily.map((d, i) => ({ day: d.day, ...localTotals(100 + i * 9, 20_000 + i * 900, 15_000, 600_000 + i * 20_000, 40_000) })),
  scannedAt: NOW,
  retentionDays: 90,
  sessionCount: 41,
};

// Demo MCP library: one stdio server in sync with two agents, one remote server whose
// Gemini copy differs (and Codex cannot take), one server only Codex has.
const fsView = {
  name: 'filesystem',
  transport: 'stdio' as const,
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '~/Projects'],
  env: [],
  headers: [],
  gateway: 'on' as const,
};
const fsEntry = { transport: fsView.transport, command: fsView.command, args: fsView.args, envKeys: [], headerKeys: [] };
const mcpSnapshot: McpSnapshot = {
  rows: [
    {
      name: 'docs-search',
      library: { name: 'docs-search', transport: 'http', url: 'https://mcp.example.com/mcp', env: [], headers: [{ key: 'Authorization', set: true }], gateway: 'off' },
      agents: {
        claude: { state: 'same', supported: true, entry: { transport: 'http', url: 'https://mcp.example.com/mcp', envKeys: [], headerKeys: ['Authorization'] } },
        codex: { state: 'library-only', supported: true, entry: null },
        gemini: { state: 'differs', supported: true, entry: { transport: 'http', url: 'https://mcp.example.com/v2/mcp', envKeys: [], headerKeys: ['Authorization'] } },
      },
    },
    {
      name: 'filesystem',
      library: fsView,
      agents: {
        claude: { state: 'same', supported: true, entry: fsEntry },
        codex: { state: 'same', supported: true, entry: fsEntry },
        gemini: { state: 'library-only', supported: true, entry: null },
      },
    },
    {
      name: 'github',
      library: null,
      agents: {
        codex: { state: 'agent-only', supported: true, entry: { transport: 'stdio', command: 'github-mcp-server', args: ['stdio'], envKeys: ['GITHUB_TOKEN'], headerKeys: [] } },
      },
    },
  ],
  agents: [
    { agentId: 'claude', installed: true, configDisplayPath: '~/.claude.json', unreadable: false },
    { agentId: 'codex', installed: true, configDisplayPath: '~/.codex/config.toml', unreadable: false },
    { agentId: 'gemini', installed: true, configDisplayPath: '~/.gemini/settings.json', unreadable: false },
    { agentId: 'cursor', installed: false, configDisplayPath: '~/.cursor/mcp.json', unreadable: false },
    { agentId: 'opencode', installed: false, configDisplayPath: '~/.config/opencode/opencode.json', unreadable: false },
    { agentId: 'pi', installed: false, configDisplayPath: '~/.pi/agent/mcp.json', unreadable: false },
    { agentId: 'hermes', installed: false, configDisplayPath: '~/.hermes/config.yaml', unreadable: false },
  ],
  secretsAvailable: true,
  gateway: {
    enabled: true,
    agents: { claude: 'same', codex: 'absent', gemini: 'absent' },
    upstreams: { filesystem: { status: 'running', tools: 14 } },
  },
};

const sessionsSnapshot: SessionsSnapshot = {
  sessions: [
    {
      agentId: 'claude',
      sessionId: '6f1c2a90-1d2e-4c55-9a51-0f7d3e2b8a11',
      title: 'Add retry with backoff to the upload client',
      cwd: '~/work/uploader',
      startedAt: NOW - 3 * 60 * 60 * 1000,
      updatedAt: NOW - 2 * 60 * 60 * 1000,
      model: 'claude-sonnet-4-5',
      gitBranch: 'feat/retry',
      messageCount: 24,
    },
    {
      agentId: 'codex',
      sessionId: '0198a3c4-77e2-7b10-9c3d-5e6f7a8b9c0d',
      title: 'Why does the nightly build fail on Windows?',
      cwd: '~/work/build-tools',
      startedAt: NOW - DAY - 60 * 60 * 1000,
      updatedAt: NOW - DAY,
      model: 'gpt-5-codex',
      gitBranch: 'main',
      messageCount: 9,
    },
  ],
  scannedAt: NOW,
  truncated: false,
};

// --- Skills ----------------------------------------------------------------------------

function entry(name: string, description: string, fileCount: number, ageDays: number): SkillEntry {
  return {
    name,
    meta: { name, description },
    fileCount,
    totalBytes: fileCount * 2_300,
    modifiedAt: NOW - ageDays * DAY,
  };
}

const SKILLS: readonly (readonly [name: string, description: string, files: number])[] = [
  ['code-review', 'Review a diff for correctness, security and style before it is merged.', 4],
  ['commit-message', 'Write a conventional commit message from the staged changes.', 2],
  ['release-notes', 'Draft release notes from the merged pull requests since the last tag.', 3],
  ['sql-explain', 'Explain a slow SQL query plan and suggest an index.', 2],
  ['test-writer', 'Add focused unit tests for the function under the cursor.', 5],
];

// Which agents hold each skill, and in what state relative to the library.
const SKILL_CELLS: Record<string, Partial<Record<AgentId, 'same' | 'differs' | 'agent-only'>>> = {
  'code-review': { claude: 'same', codex: 'same', cursor: 'same', opencode: 'differs', gemini: 'same' },
  'commit-message': { claude: 'same', codex: 'same', dsh: 'same', hermes: 'same' },
  'release-notes': { claude: 'differs', cursor: 'same' },
  'sql-explain': { codex: 'agent-only' },
  'test-writer': { claude: 'same', codex: 'same', cursor: 'same', gemini: 'same', opencode: 'same', pi: 'same' },
};

const skillRows: SkillMatrixRow[] = SKILLS.map(([name, description, files], i) => {
  const cells = SKILL_CELLS[name] ?? {};
  const agentOnly = Object.values(cells).every((s) => s === 'agent-only');
  const central = agentOnly ? null : entry(name, description, files, 3 + i);
  const row: SkillMatrixRow = { name, central, agents: {} };
  for (const [id, state] of Object.entries(cells) as [AgentId, 'same' | 'differs' | 'agent-only'][]) {
    // A differing agent copy is the newer one, so the matrix suggests a pull.
    const age = state === 'differs' ? 1 : 3 + i;
    row.agents[id] = { entry: entry(name, description, files, age), state };
  }
  return row;
});

const skillsSnapshot: SkillsSnapshot = {
  libraryLocation: 'home',
  centralPath: '~/.aiopt/skills',
  agents: specs.map(([id, spec]) => ({
    id,
    name: spec.name,
    dir: spec.skillsDir ? `~/${spec.skillsDir}` : null,
    available: spec.skillsDir !== null,
  })),
  rows: skillRows,
  scannedAt: NOW,
};

// --- The bridge ------------------------------------------------------------------------

const prefs: PreferencesShape = {
  theme,
  language: lang,
  skillsLibrary: 'home',
  proxyMode: false,
  mcpGateway: true,
  warnOnQuitWithProxy: true,
  promptCache: true,
  experimentalMode: params.get('experimental') === '1',
};

// The workbench is shown mid-session. It is fixed data: the harness never runs an agent.
// The explorer's demo file tree, keyed `${folderId}:${relPath}` (dirs first, like main).
const DEMO_TREE: Record<string, FolderEntry[]> = {
  'f1:': [
    { name: 'public', kind: 'dir' },
    { name: 'src', kind: 'dir' },
    { name: 'CHANGELOG.md', kind: 'file' },
    { name: 'package.json', kind: 'file' },
    { name: 'README.md', kind: 'file' },
  ],
  'f1:src': [
    { name: 'components', kind: 'dir' },
    { name: 'theme.css', kind: 'file' },
    { name: 'main.ts', kind: 'file' },
  ],
  'f1:src/components': [
    { name: 'Header.tsx', kind: 'file' },
    { name: 'ThemeToggle.tsx', kind: 'file' },
  ],
  'f1:public': [{ name: 'favicon.svg', kind: 'file' }],
  'f2:': [{ name: 'support-tickets.md', kind: 'file' }],
};

const DEMO_FILES: Record<string, string> = {
  'src/components/ThemeToggle.tsx': [
    "import { useEffect, useState } from 'react';",
    '',
    "type Theme = 'light' | 'dark';",
    '',
    'export function ThemeToggle() {',
    "  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem('theme') as Theme) ?? 'light');",
    '  useEffect(() => {',
    '    document.documentElement.dataset.theme = theme;',
    "    localStorage.setItem('theme', theme);",
    '  }, [theme]);',
    '  return (',
    "    <button type=\"button\" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>",
    "      {theme === 'light' ? 'Dark mode' : 'Light mode'}",
    '    </button>',
    '  );',
    '}',
    '',
  ].join('\n'),
  'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n- Dark-mode toggle in the header.\n',
};

const workbenchSnapshot: WorkbenchSnapshot = {
  lastNotify: null,
  pendingWrites: [],
  skills: [],
  timelineRevision: 0,
  status: 'ready',
  issue: null,
  model: { providerName: 'Anthropic', modelId: 'claude-sonnet-4-5', proxied: true },
  streaming: false,
  chatHasMore: false,
  chatEpoch: 1,
  chat: [
    { kind: 'user', id: 'c1', text: 'Add a dark-mode toggle to the docs site, and write a changelog entry for it.' },
    {
      kind: 'assistant',
      id: 'c2',
      text: 'That splits cleanly into two independent pieces. I proposed one task for each on the board — the toggle runs in its own worktree so it stays off your main branch.',
      thinking: 'The toggle touches the site theme; the changelog is a single file. No shared edits, so they can run in parallel.',
      streaming: false,
    },
    {
      kind: 'tool',
      id: 'c3',
      name: 'propose_tasks',
      args: '{"tasks":[{"title":"Dark-mode toggle"},{"title":"Changelog entry"}]}',
      result: 'Proposed 2 tasks.',
      isError: false,
      done: true,
    },
    { kind: 'user', id: 'c4', text: 'Also check the broken links report.' },
    {
      kind: 'assistant',
      id: 'c5',
      text: 'Added a third task for the link report. It only reads files, so it runs in the folder itself.',
      thinking: '',
      streaming: false,
    },
  ],
  tasks: [
    {
      id: 't1',
      title: 'Dark-mode toggle',
      prompt: 'Add a light/dark toggle to the docs site header. Persist the choice, respect prefers-color-scheme by default, and add a test.',
      status: 'working',
      origin: 'orchestrator',
      folderId: 'f1',
      isolated: true,
      branch: 'wb/dark-mode-toggle-t1',
      worktreeDisplay: '~/.herdr/worktrees/docs-site-k2fq',
      agentName: 'wb-t1',
      failure: null,
      dependsOn: [],
      conversationId: '0a1b2c3d-0000-4000-8000-000000000001',
      approved: false,
      thread: [],
      workerOutput: null,
      createdAt: NOW - 40 * 60_000,
      updatedAt: NOW - 2 * 60_000,
    },
    {
      id: 't2',
      title: 'Changelog entry',
      prompt: 'Write a CHANGELOG.md entry for the dark-mode toggle under Unreleased.',
      status: 'review',
      origin: 'orchestrator',
      folderId: 'f1',
      isolated: false,
      branch: null,
      worktreeDisplay: null,
      agentName: 'wb-t2',
      failure: null,
      dependsOn: [],
      conversationId: '0a1b2c3d-0000-4000-8000-000000000001',
      approved: false,
      thread: [],
      workerOutput: 'Updated CHANGELOG.md under Unreleased.',
      createdAt: NOW - 40 * 60_000,
      updatedAt: NOW - 5 * 60_000,
    },
    {
      id: 't3',
      title: 'Broken links report',
      prompt: 'Read reports/links.txt and list which docs pages link to missing targets.',
      status: 'proposed',
      origin: 'orchestrator',
      folderId: 'f1',
      isolated: false,
      branch: null,
      worktreeDisplay: null,
      agentName: null,
      failure: null,
      dependsOn: ['t2'],
      conversationId: '0a1b2c3d-0000-4000-8000-000000000001',
      approved: false,
      thread: [],
      workerOutput: null,
      createdAt: NOW - 10 * 60_000,
      updatedAt: NOW - 10 * 60_000,
    },
  ],
  folders: [
    { id: 'f1', name: 'docs-site', displayPath: '~/code/docs-site', isGitRepo: true },
    { id: 'f2', name: 'notes', displayPath: '~/notes', isGitRepo: false },
  ],
  herdrSession: 'aiopt',
  herdrAvailable: false,
  localWorkers: { codexAvailable: true },
  herdrProbe: {
    installed: true,
    source: 'path',
    displayPath: '/opt/bin/herdr',
    version: '0.8.0',
    installing: false,
    remote: false,
  },
  conversations: [
    { id: '0a1b2c3d-0000-4000-8000-000000000001', title: 'Add a dark-mode toggle to the docs site, and write a changelog entry for it.', updatedAt: NOW - 2 * 60_000, current: true },
    { id: '0a1b2c3d-0000-4000-8000-000000000002', title: 'Summarize last week’s support tickets', updatedAt: NOW - 26 * 60 * 60_000, current: false },
  ],
  currentConversationId: '0a1b2c3d-0000-4000-8000-000000000001',
  settings: { autoRun: false, notifyCoordinator: true, autoLaunchDependents: false, herdrSshTarget: null, taskSkills: true },
};

const noop = (): void => {};
const unsubscribe = (): (() => void) => noop;
const refused = (): Promise<never> => Promise.reject(new Error('screenshot harness is read-only'));

const bridge: AiOptBridge = {
  platform: 'darwin',
  versions: { electron: '41.2.0', chrome: '', node: '' },
  config: {
    getAll: async () => prefs,
    set: async () => prefs,
    reset: async () => prefs,
    onChanged: unsubscribe,
  },
  secret: { set: refused, has: async () => ({ present: false }), delete: refused },
  theme: { getInitial: () => theme },
  auth: {
    getState: async () => ({ status: 'signed-out', user: null }),
    login: refused,
    logout: refused,
    onStateChanged: unsubscribe,
  },
  update: {
    getStatus: async () => ({ state: 'idle', currentVersion: '1.0.0' }),
    check: refused,
    onStatusChanged: unsubscribe,
  },
  appShortcuts: {
    getState: () => ({ overrides: {}, platform: 'darwin' }),
    setOverride: refused,
    clearOverride: refused,
    resetAll: refused,
    setRecording: noop,
    onChanged: unsubscribe,
  },
  providers: {
    list: async () => providersSnapshot,
    add: refused,
    update: refused,
    remove: refused,
    setBinding: refused,
    clearBinding: refused,
    restoreDefault: refused,
    fetchModels: refused,
    detectFormats: refused,
    test: async () => ({ ok: true, latencyMs: 42, format: 'openai', error: null }),
    oauthStart: async () => providersSnapshot,
    oauthDisconnect: async () => providersSnapshot,
    agentImportScan: async () => ({ candidates: [] }),
    agentImportAdd: async () => providersSnapshot,
    bindingProfilesList: async () => ({ profiles: [] }),
    bindingProfileSave: async () => ({ profiles: [] }),
    bindingProfileApply: async () => ({ snapshot: providersSnapshot, applied: true, mcpSkipped: 0 }),
    bindingProfileDelete: async () => ({ profiles: [] }),
    resyncBinding: async () => providersSnapshot,
    refreshModelsDev: async () => ({ fetchedAt: null, stale: false }),
    revealKey: refused,
    copyProxyConfig: async () => ({ copied: false }),
    refreshProxyPort: async () => ({ port: 47821 }),
    revealConfig: refused,
    routingGroupAdd: async () => providersSnapshot,
    routingGroupUpdate: async () => providersSnapshot,
    routingGroupRemove: async () => providersSnapshot,
    routingStatus: async () => ({ at: 0, groups: [], recent: [] }),
    routingRetryNow: async () => ({ at: 0, groups: [], recent: [] }),
    onRoutingStatusChanged: unsubscribe,
    onChanged: unsubscribe,
  },
  usage: { get: async () => usageSnapshot, clear: refused, onChanged: unsubscribe },
  sessions: {
    list: async () => sessionsSnapshot,
    localUsage: async () => localUsageSnapshot,
    transcript: refused,
    copyResume: refused,
    export: refused,
    copyPack: refused,
    exportPack: refused,
  },
  mcp: {
    get: async () => mcpSnapshot,
    save: refused,
    pull: refused,
    push: refused,
    delete: refused,
    deleteAgent: refused,
    diff: refused,
    merge: refused,
    revealValue: async () => ({ value: 'demo-value' }),
    setGatewayServer: refused,
    setGatewayAgents: refused,
    copyGatewayEndpoint: async () => ({ copied: true }),
  },
  skills: {
    get: async () => skillsSnapshot,
    pull: refused,
    push: refused,
    import: refused,
    delete: refused,
    deleteAgent: refused,
    diff: refused,
    fileContent: refused,
    merge: refused,
    reveal: refused,
    onChanged: unsubscribe,
  },
  workbench: {
    get: async () => workbenchSnapshot,
    start: refused,
    stop: refused,
    send: refused,
    abort: refused,
    reset: refused,
    addFolder: refused,
    removeFolder: refused,
    listFolder: async (folderId: string, relPath: string) => ({
      entries: DEMO_TREE[`${folderId}:${relPath}`] ?? [],
      truncated: false,
    }),
    readFolderFile: async (_folderId: string, relPath: string) => {
      const text = DEMO_FILES[relPath] ?? `// ${relPath}\n`;
      return { text, truncated: false, binary: false, size: text.length };
    },
    revealFolderEntry: async () => {},
    createFolderEntry: refused,
    renameFolderEntry: refused,
    trashFolderEntry: refused,
    transferFolderEntry: refused,
    importDroppedFiles: refused,
    copyFolderEntryPath: async () => {},
    createTask: refused,
    updateTask: refused,
    launchTask: refused,
    messageTask: refused,
    completeTask: refused,
    stopTask: refused,
    removeTask: refused,
    taskOutput: async () => ({ text: '', items: null }),
    taskChanges: async () => ({ since: 'launch' as const, files: [], truncated: false }),
    runAll: refused,
    approveTasks: refused,
    decideWrite: refused,
    runPlan: refused,
    openConversation: refused,
    chatPage: async () => ({ items: [], hasMore: false, epoch: 1 }),
    deleteConversation: refused,
    searchConversations: async (query: string) => ({ query, hits: [] }),
    renameConversation: refused,
    timeline: async () => [],
    updateSettings: refused,
    refreshHerdrProbe: async () => workbenchSnapshot,
    installHerdr: refused,
    onChanged: unsubscribe,
  },
  getVersions: async () => ({ app: '1.0.0', electron: '41.2.0', chrome: '', node: '' }),
  quit: noop,
  // The tab is picked through the same menu command a user's menu click sends.
  onMenuCommand: (callback: (command: MenuCommand) => void) => {
    const command =
      tab === 'usage' ? MENU_COMMANDS.showUsage : tab === 'skills' ? MENU_COMMANDS.showSkills : null;
    if (command) queueMicrotask(() => callback(command));
    return noop;
  },
};

window.aiopt = bridge;

// Open a skill's detail pane by clicking its matrix row, once the rows have rendered.
if (select) {
  const timer = setInterval(() => {
    const row = [...document.querySelectorAll('button')].find(
      (b) => b.firstElementChild?.textContent === select,
    );
    if (row) {
      clearInterval(timer);
      row.click();
    }
  }, 50);
}

// These screenshot destinations open through the visible navigation.
const CLICK_TABS: Record<string, readonly string[]> = {
  workbench: ['Workbench'],
  sessions: prefs.experimentalMode ? ['Workbench', 'Agent sessions'] : ['Sessions'],
  mcp: ['MCP'],
};
const clickTabs = tab ? CLICK_TABS[tab] : undefined;
if (clickTabs) {
  let index = 0;
  const timer = setInterval(() => {
    const button = [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === clickTabs[index]);
    if (!button) return;
    button.click();
    index += 1;
    if (index === clickTabs.length) clearInterval(timer);
  }, 50);
}

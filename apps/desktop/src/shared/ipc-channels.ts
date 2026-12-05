// IPC channel allowlist + payload/result types.
//
// Every channel is declared here, once, as the single source of truth shared by
// the preload bridge, the main handlers, and the tests. The preload never lets
// the renderer choose an arbitrary channel (see the security rule §4); it may
// only call the named bridge methods that map to these channels.

import type {
  AppShortcutCombo,
  AppShortcutId,
  AppShortcutOverrides,
} from './appShortcuts';
import type { AgentId, ApiFormat, AgentBinding, ProviderModel } from './aiProviders';
import type { AgentImportConfig } from './agentImport';
import type { OAuthProviderConfig, ProviderCredentialMode } from './oauthProviders';
import type {
  RoutingAffinity,
  RoutingGroupMember,
  RoutingGroupSummary,
  RoutingStrategy,
} from './routingGroups';
import type { RoutingStatusSnapshot } from './routingStatus';
import type { UsageSnapshot } from './usageStats';
import type {
  LocalUsageSnapshot,
  SessionRef,
  SessionsExportResult,
  SessionsSnapshot,
  SessionTranscript,
  SessionPackRequest,
  SessionPackResult,
} from './agentSessions';
import type {
  McpAgentRequest,
  McpDiffResult,
  McpCopyGatewayEndpointRequest,
  McpCopyGatewayEndpointResult,
  McpGatewayAgentsRequest,
  McpGatewayServerRequest,
  McpMergeRequest,
  McpNameRequest,
  McpPushRequest,
  McpRevealValueRequest,
  McpRevealValueResult,
  McpSaveRequest,
  McpSnapshot,
  McpWriteResult,
} from './mcp';
import type {
  SkillDiffResult,
  SkillFileContent,
  SkillRevealRef,
  SkillScope,
  SkillsLibraryLocation,
  SkillsSnapshot,
} from './skills';
import type {
  ChatImage,
  ConversationSearchResult,
  TimelineEvent,
  FilePreview,
  FolderEntryResult,
  FolderImportResult,
  FolderListing,
  TaskOutput,
  TaskChanges,
  WorkbenchChatPage,
  WorkbenchSnapshot,
  WorkbenchAgent,
} from './workbench';

/** The exhaustive set of invoke channels the app exposes (renderer → main). */
export const IPC_CHANNELS = {
  /** Diagnostics round-trip that exercises the full authorization path. */
  ping: 'app:ping',

  // Preferences (layered config store). Reads return the *effective* snapshot
  // (defaults merged with the user's overrides); writes persist only overrides.
  configGetAll: 'config:get-all',
  configSet: 'config:set',
  configReset: 'config:reset',

  // Secret store (OS-encrypted). The renderer may store / check / clear a
  // secret, but there is NO channel that returns a secret's plaintext to the
  // renderer — decryption is main-only. See credentials-and-local-storage.md.
  secretSet: 'secret:set',
  secretHas: 'secret:has',
  secretDelete: 'secret:delete',

  // App info. Version strings for the About page / diagnostics footer.
  appGetVersions: 'app:get-versions',

  // Auth. The renderer drives login/logout and reads the SAFE session state
  // (status + non-secret user identity). The session TOKEN is minted and stored
  // in main only — no channel ever returns it to the renderer. See
  // credentials-and-local-storage.md.
  authGetState: 'auth:get-state',
  authLogin: 'auth:login',
  authLogout: 'auth:logout',

  // Updates. The renderer can read the current status and request a check; the
  // framework ships a local stub that always reports up-to-date. A REAL update
  // feed is a high-risk change gated by docs/dev-rules/updater.md.
  updateGetStatus: 'update:get-status',
  updateCheck: 'update:check',

  // App shortcuts. Write path for user rebinds. The renderer pre-validates, but
  // main re-validates every write (bindable / system-reserved / conflict) before
  // it touches disk — the effective binding is resolved on BOTH sides by the same
  // shared/appShortcuts code (see shortcuts get below), so they never drift.
  appShortcutsSetOverride: 'app-shortcuts:set-override',
  appShortcutsClearOverride: 'app-shortcuts:clear-override',
  appShortcutsResetAll: 'app-shortcuts:reset-all',

  // AI providers. The renderer manages the global provider pool and binds each
  // agent to a provider+model. An API key may be SENT here to be stored (encrypted,
  // main-only), but NO channel ever returns key plaintext — reads carry only the
  // derived `hasKey` flag. See credentials-and-local-storage.md.
  providersList: 'providers:list',
  providersAdd: 'providers:add',
  providersUpdate: 'providers:update',
  providersRemove: 'providers:remove',
  providersSetBinding: 'providers:set-binding',
  providersClearBinding: 'providers:clear-binding',
  // Undo AiOpt's takeover of one agent: restore its native config file(s) to the
  // pre-AiOpt state and clear the binding. Touches config files on disk (guarded by
  // the agent-config allowlist) — never the stored key.
  providersRestoreDefault: 'providers:restore-default',
  // Fetch the model catalog from a provider's own API (main-side outbound call).
  // A key may be SENT (or resolved main-side from an existing provider), but the
  // result carries ONLY the model list — never the key. See modelCatalog.ts.
  providersFetchModels: 'providers:fetch-models',
  // Probe which wire formats a base URL serves (main-side outbound calls, one per
  // format). Same key handling as fetch-models: a key may be SENT or resolved main-side,
  // and the result carries ONLY the detected format list. See formatProbe.ts.
  providersDetectFormats: 'providers:detect-formats',
  /** Minimal live request per format; returns latency only — never the key. See providerTest.ts. */
  providersTest: 'providers:test',
  /** Start OAuth login in the system browser (main-only flow). See oauth-providers.md. */
  providersOAuthStart: 'providers:oauth-start',
  /** Clear stored OAuth tokens for a provider. */
  providersOAuthDisconnect: 'providers:oauth-disconnect',
  /** List agent sessions available to import (metadata only). */
  providersAgentImportScan: 'providers:agent-import-scan',
  /** Create a pool provider from an installed agent sign-in. */
  providersAgentImportAdd: 'providers:agent-import-add',
  providersBindingProfilesList: 'providers:binding-profiles-list',
  providersBindingProfileSave: 'providers:binding-profile-save',
  providersBindingProfileApply: 'providers:binding-profile-apply',
  providersBindingProfileDelete: 'providers:binding-profile-delete',
  /** Re-apply the stored binding to one agent's on-disk config. */
  providersResyncBinding: 'providers:resync-binding',
  /** Force-refresh the models.dev catalog cache (main-side). */
  providersRefreshModelsDev: 'providers:refresh-models-dev',
  // GATED EXCEPTION to the "no plaintext" rule above: on an explicit user gesture
  // this returns a provider's stored key IN PLAINTEXT to the renderer so it can be
  // viewed. This deliberately crosses the boundary that credentials-and-local-storage.md
  // §1 otherwise forbids; it exists only because the user asked to view saved keys.
  // The renderer must hold the returned value transiently and never persist/log it.
  providersRevealKey: 'providers:reveal-key',
  // Copy a proxied binding's loopback endpoint (base URL + token as an OpenAI-compatible
  // config) to the clipboard so another tool can reuse the local proxy. Deliberately MORE
  // conservative than revealKey: main assembles the snippet and writes the clipboard itself,
  // so the token NEVER crosses IPC back to the renderer — the result carries only a flag.
  providersCopyProxyConfig: 'providers:copy-proxy-config',
  // Move the loopback proxy to a fresh OS-assigned port and re-sync every proxied agent's
  // on-disk config to it. The user's manual escape hatch when the persisted port collides
  // with another process. The port is not a secret (it already sits in each agent's config);
  // the result carries only the new port, and the fresh snapshot arrives via providersChanged.
  providersRefreshProxyPort: 'providers:refresh-proxy-port',
  // Open one of an agent's managed config files in the OS file manager, so the user can
  // read the RAW file in their own editor. The renderer names it by SYMBOLIC coordinates
  // (agentId + role) only — never a path: main resolves the path from the agent-config
  // allowlist itself and re-checks it before revealing, so a hostile renderer cannot point
  // this at an arbitrary file. Deliberately the ONLY way to see raw config content: those
  // files hold plaintext secrets (codex/auth.json, gemini/.env, dsh/.credentials.yaml) and
  // credentials-and-local-storage.md §1 forbids them transiting the preload or the renderer,
  // so AiOpt shows STRUCTURE over IPC and hands raw viewing to the OS.
  providersRevealConfig: 'providers:reveal-config',
  /** Create a routing group (failover pool). */
  providersRoutingGroupAdd: 'providers:routing-group-add',
  /** Replace a routing group's name / members / strategy / affinity. */
  providersRoutingGroupUpdate: 'providers:routing-group-update',
  /** Delete a routing group and clear bindings that pointed at it. */
  providersRoutingGroupRemove: 'providers:routing-group-remove',
  /**
   * Read the live routing status (member cooldown / counts, recent decisions). Read-only;
   * ids, status codes and times only — never content, keys or conversation keys.
   */
  providersRoutingStatus: 'providers:routing-status',
  /** End one routing-group member's cooldown now (in-memory only; no files, no secrets). */
  providersRoutingRetryNow: 'providers:routing-retry-now',

  // Usage statistics. Read the aggregated snapshot of proxied traffic, or clear the
  // history. The recorded events carry only counts + identifiers (never content, keys,
  // or token plaintext) — see shared/usageStats.ts.
  usageGet: 'usage:get',
  usageClear: 'usage:clear',

  // Agent session logs (read-only). Main scans the agents' own JSONL transcripts; the
  // renderer names a session only by (agentId, sessionId), never a path. Local usage
  // carries counts + identifiers only; a transcript is returned only on explicit request.
  // Copy-resume and export run main-side (clipboard / save dialog) — see
  // shared/agentSessions.ts.
  sessionsList: 'sessions:list',
  sessionsLocalUsage: 'sessions:local-usage',
  sessionsTranscript: 'sessions:transcript',
  sessionsCopyResume: 'sessions:copy-resume',
  sessionsExport: 'sessions:export',
  // Context pack: the renderer names picked entries by index; main rebuilds them from its own
  // read of the transcript, then copies (clipboard) or exports (save dialog) the Markdown.
  sessionsCopyPack: 'sessions:copy-pack',
  sessionsExportPack: 'sessions:export-pack',

  // MCP servers. One library in AiOpt, compared live with each agent's MCP config and synced
  // only on an explicit pull / push / merge / delete. Env/header VALUES never cross to the
  // renderer (names + set flag only). A push puts a command/URL into an agent config, so
  // main confirms it in a native dialog first — see docs/dev-rules/mcp-servers.md.
  mcpGet: 'mcp:get',
  mcpSave: 'mcp:save',
  mcpPull: 'mcp:pull',
  mcpPush: 'mcp:push',
  mcpDelete: 'mcp:delete',
  mcpDeleteAgent: 'mcp:delete-agent',
  mcpDiff: 'mcp:diff',
  mcpMerge: 'mcp:merge',
  // GATED: returns one stored env/header value in plaintext (edit form's eye button).
  mcpRevealValue: 'mcp:reveal-value',
  // MCP gateway: serve one library server through it (native confirmation on add), and
  // add / remove its single `aiopt` entry in agent files (a loopback URL; runs nothing).
  mcpGatewayServer: 'mcp:gateway-server',
  mcpGatewayAgents: 'mcp:gateway-agents',
  // Copy the gateway endpoint to the clipboard main-side (token never returns over IPC).
  mcpCopyGatewayEndpoint: 'mcp:copy-gateway-endpoint',

  // Skills. AiOpt is the central library; these channels discover skills across each
  // agent's global skills dir and sync them. The renderer refers to a skill only by
  // SYMBOLIC coordinates (agentId + validated name) — NEVER an absolute path; main
  // resolves the real path from base dirs it holds (see main/skills/skillsPaths.ts).
  // `import` opens a folder picker in MAIN (the source path never comes from the
  // renderer); `reveal` opens a strictly-allowlisted dir in the OS file manager.
  skillsGet: 'skills:get',
  skillsPull: 'skills:pull',
  skillsPush: 'skills:push',
  skillsImport: 'skills:import',
  skillsDelete: 'skills:delete',
  skillsDeleteAgent: 'skills:delete-agent',
  skillsDiff: 'skills:diff',
  skillsFileContent: 'skills:file-content',
  skillsMerge: 'skills:merge',
  skillsReveal: 'skills:reveal',

  // Workbench (multi-agent work assistant). The renderer names folders and tasks by opaque
  // ids minted in main — never a path, command line, or agent name. A folder enters only
  // through a main-side picker (`folderAdd`). Mutations return the fresh snapshot; the
  // `workbenchChanged` push keeps the view live as agents stream and workers change state.
  workbenchGet: 'workbench:get',
  workbenchStart: 'workbench:start',
  workbenchStop: 'workbench:stop',
  workbenchChatSend: 'workbench:chat-send',
  workbenchChatAbort: 'workbench:chat-abort',
  workbenchChatReset: 'workbench:chat-reset',
  workbenchFolderAdd: 'workbench:folder-add',
  workbenchFolderRemove: 'workbench:folder-remove',
  workbenchFolderList: 'workbench:folder-list',
  workbenchFolderRead: 'workbench:folder-read',
  workbenchFolderReveal: 'workbench:folder-reveal',
  workbenchFolderCreate: 'workbench:folder-create',
  workbenchFolderRename: 'workbench:folder-rename',
  workbenchFolderTrash: 'workbench:folder-trash',
  workbenchFolderTransfer: 'workbench:folder-transfer',
  workbenchFolderImport: 'workbench:folder-import',
  workbenchFolderCopyPath: 'workbench:folder-copy-path',
  workbenchTaskCreate: 'workbench:task-create',
  workbenchTaskUpdate: 'workbench:task-update',
  workbenchTaskLaunch: 'workbench:task-launch',
  workbenchTaskMessage: 'workbench:task-message',
  workbenchTaskComplete: 'workbench:task-complete',
  workbenchTaskStop: 'workbench:task-stop',
  workbenchTaskRemove: 'workbench:task-remove',
  workbenchTaskOutput: 'workbench:task-output',
  workbenchTaskChanges: 'workbench:task-changes',
  workbenchTaskRunAll: 'workbench:task-run-all',
  workbenchTaskApprove: 'workbench:task-approve',
  workbenchWriteDecide: 'workbench:write-decide',
  workbenchPlanRun: 'workbench:plan-run',
  workbenchConversationOpen: 'workbench:conversation-open',
  workbenchChatPage: 'workbench:chat-page',
  workbenchConversationDelete: 'workbench:conversation-delete',
  workbenchConversationSearch: 'workbench:conversation-search',
  workbenchConversationRename: 'workbench:conversation-rename',
  workbenchTimeline: 'workbench:timeline',
  workbenchSettingsUpdate: 'workbench:settings-update',
  workbenchHerdrProbe: 'workbench:herdr-probe',
  workbenchHerdrInstall: 'workbench:herdr-install',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

/**
 * Synchronous channels (renderer → main, blocking `sendSync`). Used ONLY for the
 * tiny, must-happen-before-first-paint theme read — a blocking round-trip is the
 * price of preventing a wrong-theme flash. Everything else is async `invoke`.
 */
export const IPC_SYNC_CHANNELS = {
  /** Read the stored theme preference synchronously for the first paint. */
  themeGet: 'config:get-theme-sync',
  /**
   * Read the app-shortcut overrides + platform synchronously, so the renderer's
   * shortcut store is populated on its first render (no flash of default combos
   * before an async round-trip resolves). Returns overrides + platform only —
   * never anything secret.
   */
  appShortcutsGet: 'app-shortcuts:get',
} as const;

/**
 * One-way renderer → main sends (no reply). Distinct from `invoke` (which returns
 * a value) and from push events (main → renderer). Used for the shortcut-recording
 * gate: while the settings page is capturing a keystroke, main must NOT let a
 * menu accelerator fire for that same keystroke.
 */
export const IPC_SEND_CHANNELS = {
  /**
   * Tell main the settings page started / stopped recording a new binding.
   * While active, main rebuilds the native menu with accelerators unregistered so
   * a captured keystroke never triggers a menu command. Reset automatically if the
   * sending window is destroyed mid-record.
   */
  appShortcutsSetRecording: 'app-shortcuts:set-recording',
  /**
   * Quit the whole app on the user's explicit request from the in-app menu.
   *
   * Quit is an ACTION main performs, not a `MenuCommand` (those are main → renderer
   * for the UI to react to) — so it needs its own renderer → main send. On macOS the
   * red close button only HIDES the window to the tray; this is the in-app path to a
   * real exit (`app.quit()`, which flips the quit flag via before-quit so the window
   * actually closes). Main asserts the trusted sender before acting; a clean exit is
   * the whole effect — no data is destroyed, no secret exposed, no privilege gained.
   */
  appQuit: 'app:quit',
} as const;

/**
 * Push channels (main → renderer). These are one-way notifications; the renderer
 * subscribes via a named preload method and never invokes them. Payloads must
 * carry NO secret material — they may reach any window.
 */
export const IPC_EVENTS = {
  /** The effective preferences changed; payload is the new snapshot. */
  configChanged: 'config:changed',
  /**
   * A native application-menu item was activated; payload is a `MenuCommand`
   * string (see shared/menuCommands.ts). One-way main → renderer so the UI
   * (e.g. open Settings) reacts to the OS menu. The renderer re-validates the
   * command against the allowlist before acting.
   */
  menuCommand: 'app:menu-command',
  /**
   * The auth session changed; payload is the SAFE `AuthState` (status + user
   * identity, never a token). Pushed after login / logout / startup restore so
   * every window mirrors the current session.
   */
  authStateChanged: 'auth:state-changed',
  /** The update status changed (idle → checking → result); payload is `UpdateStatus`. */
  updateStatusChanged: 'update:status-changed',
  /**
   * The app-shortcut overrides changed (a rebind / reset in this or another
   * window); payload is `AppShortcutsChangedEvent`. Every window re-resolves its
   * effective combos from the same shared/appShortcuts code so they stay in step
   * with the native menu.
   */
  appShortcutsChanged: 'app-shortcuts:changed',
  /**
   * The provider pool or an agent binding changed; payload is `ProvidersSnapshot`
   * (safe — providers carry only `hasKey`, never the key plaintext). Pushed after
   * any add/update/remove/bind so every window mirrors the pool.
   */
  providersChanged: 'providers:changed',
  /**
   * The usage-statistics snapshot changed; payload is `UsageSnapshot` (counts +
   * identifiers only, no content/keys/tokens). Pushed (throttled) after usage is
   * recorded or cleared so an open statistics view stays live.
   */
  usageChanged: 'usage:changed',
  /**
   * The live routing status changed; payload is `RoutingStatusSnapshot` (ids, status
   * codes, times — never content, keys or conversation keys). Pushed (throttled) after a
   * routing-group request finishes or a member's cooldown changes.
   */
  routingStatusChanged: 'providers:routing-status-changed',
  /**
   * The skills sync matrix changed; payload is `SkillsSnapshot` (skill names, sizes,
   * and sync states — no file contents). Pushed (throttled) after any pull/push/
   * import/delete so an open Skills view rescans without polling.
   */
  skillsChanged: 'skills:changed',
  /**
   * The workbench changed; payload is `WorkbenchSnapshot` (chat transcript, task board,
   * home-shortened folder paths — never a credential or an absolute path). Pushed
   * (throttled) as the orchestrator streams and as workers change state.
   */
  workbenchChanged: 'workbench:changed',
} as const;

export type IpcEvent = (typeof IPC_EVENTS)[keyof typeof IPC_EVENTS];

// ---------------------------------------------------------------------------
// Shared wire-contract types (used by both preload and main).
// ---------------------------------------------------------------------------

/** The theme the user prefers; `system` follows the OS. */
export type ThemePreference = 'system' | 'light' | 'dark';

/**
 * The UI language the user prefers; `system` follows the OS locale (`navigator.language`).
 * Each non-`system` value is a locale with a complete `common.json` under
 * renderer/i18n/locales — adding a language means adding both here and that file.
 */
export type LanguagePreference =
  | 'system'
  | 'en'
  | 'zh-CN'
  | 'ja'
  | 'ko'
  | 'fr'
  | 'de'
  | 'es';

/**
 * The typed set of user preferences. This is the wire contract; the runtime
 * defaults + validators live in main/config/configStore.ts (validation is the
 * privileged process's job — TS types are not runtime validation).
 */
export interface PreferencesShape {
  theme: ThemePreference;
  /**
   * UI language. `system` (default) follows the OS locale via `navigator.language`;
   * otherwise the chosen locale is used verbatim. The renderer applies changes live
   * (no restart) by resubscribing to the `config:changed` push, mirroring `theme`.
   */
  language: LanguagePreference;
  /**
   * Where the central Skills library lives. `'app'` = inside userData; `'agents'` =
   * `~/.agents/skills`, the cross-client user skills directory. `'home'`
   * (`~/.aiopt/skills`) is still accepted for a choice already stored. This is an
   * ENUM, not a path: the renderer never supplies an absolute path — main resolves
   * it (see main/paths.ts). On first use, main may record `'agents'` when that
   * directory already exists and the in-app library is empty.
   */
  skillsLibrary: SkillsLibraryLocation;
  /**
   * Proxy mode. When `false` (default) a same-format binding is written to talk to
   * the provider DIRECTLY (real key on disk, one less hop, lower latency) — so it
   * keeps working even when AiOpt is not running, at the cost of NOT being counted.
   * When `true`, EVERY translatable binding — including a same-format one — is routed
   * through the loopback translation proxy, so its token usage is counted and its real
   * key stays off disk (the agent config holds a loopback token; the key is resolved
   * main-side per request). A cross-format binding always routes through the proxy
   * regardless — it cannot be expressed as a direct config. Gemini is never proxy-able
   * and stays direct in either mode.
   */
  proxyMode: boolean;
  /**
   * The opt-in MCP gateway (docs/dev-rules/mcp-gateway.md). When `true`, AiOpt serves one
   * MCP endpoint on the loopback proxy and itself runs the library servers the user
   * confirmed for it. When `false` (default) that endpoint does not exist and every
   * gateway child is stopped.
   */
  mcpGateway: boolean;
  /**
   * Warn before a REAL quit while proxied bindings are live. A proxied agent's config
   * points at the loopback proxy (127.0.0.1:port); quitting stops that listener, so the
   * agent can't connect until AiOpt runs again (the port+tokens persist, so a relaunch
   * self-heals the routes). When `true` (default) the quit path shows a confirmation
   * naming that consequence; the dialog's "don't ask again" flips this to `false`. It
   * gates only the warning — it never changes a config or writes a key.
   */
  warnOnQuitWithProxy: boolean;
  /**
   * When `false` (default), experimental surfaces (e.g. Workbench) stay hidden in the
   * tab bar, tray, and menu-driven navigation. When `true`, those surfaces are shown.
   */
  experimentalMode: boolean;
  /**
   * Prompt-cache breakpoints. When `true` (default) the proxy adds up to four
   * `cache_control` breakpoints to a request bound for an Anthropic-format provider when
   * the request carries none (a translated request never does). Adds markers only — the
   * prompt text is unchanged. Read per request, so a flip needs no rebind.
   */
  promptCache: boolean;
}

// Per-channel request/result contracts. Adding a channel means adding its entry
// to IPC_CHANNELS and its request/result types here, then wiring the handler and
// the preload method together.

export interface PingRequest {
  message: string;
}

export interface PingResult {
  reply: string;
  at: number;
}

export interface ConfigSetRequest {
  key: keyof PreferencesShape;
  value: unknown;
}

export interface ConfigResetRequest {
  key: keyof PreferencesShape;
}

export interface SecretSetRequest {
  key: string;
  value: string;
}

export interface SecretKeyRequest {
  key: string;
}

export interface SecretHasResult {
  present: boolean;
}

/** Version strings surfaced on the About page. `app` is the framework app version. */
export interface AppVersionsResult {
  app: string;
  electron: string;
  chrome: string;
  node: string;
}

// --- Auth wire contract ---------------------------------------------------
//
// The renderer only ever sees these SAFE shapes. The session token is a secret
// that lives in the main-side secret store and never crosses IPC.

export type AuthStatus = 'signed-out' | 'signed-in';

/** Non-secret identity safe to show in the UI and broadcast to every window. */
export interface AuthUser {
  id: string;
  displayName: string;
}

/** The renderer-visible session state. Deliberately carries NO token. */
export interface AuthState {
  status: AuthStatus;
  user: AuthUser | null;
}

/** Login credentials collected by the renderer and handed to main to exchange. */
export interface AuthLoginRequest {
  username: string;
  password: string;
}

// --- Update wire contract -------------------------------------------------

export type UpdateState =
  | 'idle' // no check has run yet
  | 'checking' // a check is in flight
  | 'up-to-date'
  | 'update-available'
  | 'error';

/** The renderer-visible update status. `nextVersion` is set only when available. */
export interface UpdateStatus {
  state: UpdateState;
  currentVersion: string;
  nextVersion?: string;
}

// --- App-shortcut wire contract -------------------------------------------
//
// The renderer only ever sends/receives the OVERRIDE diff (see appShortcuts.ts):
// defaults live in the shared registry, resolved identically on both sides, so
// the wire never carries the effective table — only the user's changes.

/** Initial sync read: the persisted overrides + this platform (for combo resolution). */
export interface AppShortcutsGetResult {
  overrides: AppShortcutOverrides;
  platform: string;
}

/** Every write returns the new override set so the renderer store can replace its copy. */
export interface AppShortcutsMutationResult {
  overrides: AppShortcutOverrides;
}

/** Rebind (or `combo: null` to disable) one shortcut. Main re-validates before persisting. */
export interface AppShortcutsSetOverrideRequest {
  id: AppShortcutId;
  combo: AppShortcutCombo | null;
}

/** Reset one shortcut to its registry default (delete its override). */
export interface AppShortcutsClearOverrideRequest {
  id: AppShortcutId;
}

/** One-way send: settings page toggling the recording gate. */
export interface AppShortcutsSetRecordingRequest {
  recording: boolean;
}

/** Push payload when overrides change in any window. */
export interface AppShortcutsChangedEvent {
  overrides: AppShortcutOverrides;
}

// --- AI provider wire contract --------------------------------------------
//
// The renderer never sees a key's plaintext. A Provider is surfaced as a
// `ProviderSummary` that swaps the (absent) key for a derived `hasKey` flag; keys
// are only SENT (add/update) to be stored encrypted main-side.

/** A pool provider as the renderer sees it: no key, just whether one is stored. */
export interface ProviderSummary {
  id: string;
  /** Synthetic aggregate of all pool providers — not editable on disk. */
  virtual?: boolean;
  name: string;
  /** The formats served at `baseUrl` — see `Provider.apiFormats`. Non-empty, canonical order. */
  apiFormats: ApiFormat[];
  baseUrl: string;
  models: ProviderModel[];
  notes?: string;
  createdAt: number;
  hasKey: boolean;
  credentialMode?: ProviderCredentialMode;
  /** Public OAuth endpoints (no tokens) when `credentialMode` is `oauth`. */
  oauth?: OAuthProviderConfig;
  /** Display-only account label when `credentialMode` is `oauth` or `agent_import`. */
  oauthAccountLabel?: string | null;
  /** Source agent when `credentialMode` is `agent_import`. */
  agentImportAgentId?: import('./agentImport').AgentImportAgentId;
  /**
   * Id of the built-in upstream driver that serves this provider (main/upstreams/), when
   * one does. Such a provider has a fixed endpoint and speaks OpenAI Chat only, so the
   * edit form locks its base URL and formats. Not secret.
   */
  upstreamDriver?: string;
  /**
   * Request fields the proxy strips before forwarding to this upstream (see
   * `Provider.dropRequestFields`). Not secret — it is a list of well-known API parameter
   * NAMES from a fixed allowlist, carrying no values — so it round-trips to the form like
   * any other editable field. Absent/empty means strip nothing.
   */
  dropRequestFields?: string[];
  /** JSON merged into the outbound body (`Provider.extraBody`). Not secret. */
  extraBody?: Record<string, unknown>;
}

/**
 * One managed config file of an agent, as the renderer sees it: METADATA ONLY.
 *
 * Deliberately no content field, not even a redacted one. Several of these files hold a
 * plaintext secret (`codex/auth.json`, `gemini/.env`, `dsh/.credentials.yaml`), and
 * credentials-and-local-storage.md §1 forbids a secret transiting the preload or the
 * renderer — a redactor that misses one field leaks a key, so the content simply never
 * crosses. Raw viewing goes through `providersRevealConfig`, where the OS opens the file.
 */
export interface AgentConfigFile {
  /** The file's role in the agent's spec (`settings`, `auth`, `config`, `credentials`, …). */
  role: string;
  /**
   * Home-shortened path for DISPLAY (`~/.codex/auth.json`). Never sent back to main —
   * reveal names the file by (agentId, role), so this string is not a capability.
   */
  displayPath: string;
  /** Whether the file exists on disk right now. */
  exists: boolean;
}

/** A target agent as the renderer sees it: its definition plus live status. */
export interface AgentSummary {
  id: AgentId;
  name: string;
  acceptedFormats: ApiFormat[];
  mode: 'exclusive' | 'additive';
  installed: boolean;
  binding: AgentBinding | null;
  /**
   * Whether this agent's binding is currently served through the loopback proxy (vs. a
   * direct config). True only when a live route exists — the renderer uses it to offer
   * "copy proxy config". Never carries the token itself.
   */
  proxied: boolean;
  /**
   * The directory whose existence signals the agent is installed, home-shortened for
   * display (`~/.claude`). Display only, like {@link AgentConfigFile.displayPath}.
   */
  installDirDisplay: string;
  /**
   * The agent's managed config files — metadata only (see {@link AgentConfigFile}). This
   * is exactly the agent's slice of the write allowlist, so the config view shows the same
   * files AiOpt is willing to touch, and nothing else.
   */
  configFiles: AgentConfigFile[];
  /** True when on-disk config no longer matches the last binding AiOpt applied. */
  bindingDrift?: boolean;
}

/** The full renderer-visible view of the pool + agents. */
export interface ProvidersSnapshot {
  providers: ProviderSummary[];
  agents: AgentSummary[];
  /** User-defined failover pools (also mirrored as virtual rows in `providers`). */
  routingGroups?: RoutingGroupSummary[];
  /**
   * The live loopback port the translation proxy is bound to, or null before it has bound.
   * NOT a secret — it already sits plaintext in each proxied agent's on-disk baseUrl. The
   * renderer displays it and offers "refresh port"; the per-binding token is never included.
   */
  proxyPort: number | null;
  /**
   * True when the startup loopback self-test (Windows only) found connections to
   * 127.0.0.1 being dropped — typically the firewall blocking AiOpt's inbound traffic,
   * which breaks every proxied agent. Diagnostic only: AiOpt never changes the firewall.
   */
  loopbackBlocked?: boolean;
  /**
   * True when AiOpt's environment sets an HTTP(S)_PROXY / ALL_PROXY without exempting
   * 127.0.0.1 in NO_PROXY — agents inheriting it would send their local-proxy traffic to the
   * outside proxy. Diagnostic only: the environment is never changed, values never sent.
   */
  proxyEnvNoLoopbackBypass?: boolean;
}

/** Create a provider. `apiKey` (if present) is stored encrypted main-side, never echoed back. */
export interface ProviderAddRequest {
  name: string;
  /** At least one format; main normalizes to canonical order and de-duplicates. */
  apiFormats: ApiFormat[];
  baseUrl: string;
  models: ProviderModel[];
  notes?: string;
  apiKey?: string;
  credentialMode?: ProviderCredentialMode;
  oauth?: OAuthProviderConfig;
  agentImport?: AgentImportConfig;
  /** Fields the proxy should strip for this upstream; validated against the allowlist. */
  dropRequestFields?: string[];
  /** JSON merged into the outbound body; validated by `checkExtraBody`. */
  extraBody?: Record<string, unknown>;
}

/**
 * Update a provider. Omitted fields are unchanged. `apiKey`: a string replaces the
 * stored key, `null` clears it, `undefined` (omitted) leaves it as-is.
 */
export interface ProviderUpdateRequest {
  id: string;
  name?: string;
  /** Replaces the whole set when present (a checkbox group); must stay non-empty. */
  apiFormats?: ApiFormat[];
  baseUrl?: string;
  models?: ProviderModel[];
  notes?: string;
  apiKey?: string | null;
  credentialMode?: ProviderCredentialMode;
  oauth?: OAuthProviderConfig;
  agentImport?: AgentImportConfig;
  /**
   * Replaces the whole set when present (it is a checkbox group, not a patch); omitted
   * leaves it untouched. An empty array clears it.
   */
  dropRequestFields?: string[];
  /** Replaces the whole object when present; omitted leaves it; `{}` clears it. */
  extraBody?: Record<string, unknown>;
}

export interface ProviderAgentImportScanResult {
  candidates: import('./agentImport').AgentImportCandidate[];
}

export interface ProviderAgentImportAddRequest {
  agentId: import('./agentImport').AgentImportAgentId;
}

export interface ProviderBindingProfileSaveRequest {
  name: string;
}

export interface ProviderBindingProfileApplyRequest {
  profileId: string;
}

export interface ProviderBindingProfileDeleteRequest {
  profileId: string;
}

export interface ProviderBindingProfilesListResult {
  profiles: import('./bindingProfiles').BindingProfileSummary[];
}

export interface ProviderResyncBindingRequest {
  agentId: AgentId;
}

export interface ProviderRefreshModelsDevResult {
  fetchedAt: number | null;
  stale: boolean;
}

export interface ProviderOAuthStartRequest {
  providerId: string;
}

export interface ProviderRemoveRequest {
  id: string;
}

/** Create / replace a routing group (failover pool). Members must be real providers. */
export interface ProviderRoutingGroupUpsertRequest {
  name: string;
  members: RoutingGroupMember[];
  strategy?: RoutingStrategy;
  affinity?: RoutingAffinity;
}

export interface ProviderRoutingGroupUpdateRequest extends ProviderRoutingGroupUpsertRequest {
  id: string;
}

export interface ProviderRoutingRetryNowRequest {
  groupId: string;
  providerId: string;
  modelId: string;
}

export interface ProviderRoutingGroupRemoveRequest {
  id: string;
}

/** Point an agent at a provider+model. Rejected (UNSUPPORTED_CAPABILITY) when the translation proxy cannot carry the agent's format to the provider's. */
export interface ProviderSetBindingRequest {
  agentId: AgentId;
  providerId: string;
  modelId: string;
}

export interface ProviderClearBindingRequest {
  agentId: AgentId;
}

/** Restore one agent's native config to its pre-AiOpt state and clear its binding. */
export interface ProviderRestoreDefaultRequest {
  agentId: AgentId;
}

/**
 * Fetch a provider's available models from its own API. The key is resolved
 * main-side: a non-empty `apiKey` (freshly typed) takes priority; otherwise, if
 * `providerId` names an existing provider, its stored key is used. The key is
 * never echoed back — only the discovered models are returned.
 */
export interface ProviderFetchModelsRequest {
  /**
   * The formats the provider is believed to serve. Main asks each distinct catalog
   * endpoint in turn and returns the first non-empty list, so a multi-format provider
   * needs no "which one to ask" choice from the renderer.
   */
  apiFormats: ApiFormat[];
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
}

export interface ProviderFetchModelsResult {
  models: ProviderModel[];
  /** Whether models came from the vendor API or models.dev fallback. */
  catalogSource?: 'vendor' | 'models_dev';
  modelsDev?: { fetchedAt: number | null; stale: boolean };
}

/**
 * Probe a base URL for the wire formats it serves. Key handling matches
 * {@link ProviderFetchModelsRequest}: a typed key wins, else the stored key of
 * `providerId`. The result is only the detected format list — never the key, never a
 * response body.
 */
export interface ProviderDetectFormatsRequest {
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
}

export interface ProviderDetectFormatsResult {
  /** The formats whose endpoint answered, in canonical order. Empty when none did. */
  formats: ApiFormat[];
}

/** Run a minimal live request on one stored provider (main-side only). */
export interface ProviderTestRequest {
  providerId: string;
}

export interface ProviderTestResult {
  ok: boolean;
  /** Round-trip ms for the first format that responded usefully; null when none did. */
  latencyMs: number | null;
  /** Which wire format succeeded, when `ok`. */
  format: ApiFormat | null;
  /** Coded failure reason safe for UI mapping (never carries the key). */
  error: 'not_found' | 'no_key' | 'no_models' | 'unauthorized' | 'unreachable' | 'upstream' | null;
}

/**
 * GATED: reveal a provider's stored key in plaintext to the renderer. Unlike every
 * other provider channel, the result DOES carry the key — this is the whole point,
 * and it knowingly crosses the boundary credentials-and-local-storage.md §1 forbids.
 * `key` is null when the provider has none stored.
 */
export interface ProviderRevealKeyRequest {
  providerId: string;
}

export interface ProviderRevealKeyResult {
  key: string | null;
}

/** Copy a proxied agent's loopback endpoint config to the clipboard (token stays main-side). */
export interface ProviderCopyProxyConfigRequest {
  agentId: AgentId;
}

/**
 * Result of the copy: `copied` is true when a live proxy route existed and the snippet was
 * written to the clipboard. Deliberately carries NO endpoint data — the token never returns
 * to the renderer (main did the clipboard write).
 */
export interface ProviderCopyProxyConfigResult {
  copied: boolean;
}

/**
 * Result of a port refresh: the new loopback port the proxy rebound to. The fresh
 * `ProvidersSnapshot` (with the same port) is broadcast separately via `providersChanged`.
 */
export interface ProviderRefreshProxyPortResult {
  port: number;
}

/**
 * Reveal one of an agent's managed config files in the OS file manager. SYMBOLIC
 * coordinates only: main maps (agentId, role) to a path through the agent-config
 * allowlist, so the renderer never supplies — and cannot forge — a path.
 */
export interface ProviderRevealConfigRequest {
  agentId: AgentId;
  /** A role key from the agent's spec `files` map (see `AgentConfigFile.role`). */
  role: string;
}

// --- Workbench wire contract ----------------------------------------------
//
// Ids only (validated by `isValidWorkbenchId`); every text field is length-capped and
// stripped of control characters in main before it reaches an agent.

/** Older coordinator chat items, before an item id a snapshot or an earlier page carried. */
export interface WorkbenchChatPageRequest {
  beforeId: string;
}

export interface WorkbenchChatSendRequest {
  text: string;
  /** Pasted or dropped images; main re-checks type, encoding, size and file signature. */
  images?: ChatImage[];
}

export interface WorkbenchFolderRef {
  folderId: string;
}

/** An entry of a granted folder: the folder's opaque id plus a `/`-separated relative path. */
export interface WorkbenchFolderListRequest {
  folderId: string;
  relPath: string;
}

/** A new empty file or directory named `name` inside the directory `relPath`. */
export interface WorkbenchFolderCreateRequest extends WorkbenchFolderListRequest {
  name: string;
  kind: 'file' | 'dir';
}

/** Rename the entry `relPath` to `name` in the same directory. */
export interface WorkbenchFolderRenameRequest extends WorkbenchFolderListRequest {
  name: string;
}

/** Copy or move an entry into the directory `to` (folders may differ). Never overwrites. */
export interface WorkbenchFolderTransferRequest {
  op: 'copy' | 'move';
  from: WorkbenchFolderListRequest;
  to: WorkbenchFolderListRequest;
}

/**
 * Copy files dropped from the OS file manager into the directory `relPath`. The paths are
 * the only renderer-supplied absolute paths main accepts, and only behind a native confirm.
 */
export interface WorkbenchFolderImportRequest extends WorkbenchFolderListRequest {
  paths: string[];
}

/** Put an entry's absolute path (or its folder-relative path) on the system clipboard. */
export interface WorkbenchFolderCopyPathRequest extends WorkbenchFolderListRequest {
  relative: boolean;
}

/** Answer a worker's held write outside the workbench folders (by request id only). */
export interface WorkbenchWriteDecideRequest {
  requestId: string;
  allow: boolean;
}

export interface WorkbenchTaskRef {
  taskId: string;
}

export interface WorkbenchTaskCreateRequest {
  agent?: WorkbenchAgent;
  title: string;
  prompt: string;
  folderId: string | null;
  isolated: boolean;
}

/** Omitted fields are left as they are. */
export interface WorkbenchTaskUpdateRequest {
  agent?: WorkbenchAgent;
  taskId: string;
  title?: string;
  prompt?: string;
  folderId?: string | null;
  isolated?: boolean;
  /** Replace dependency edges (`null` clears). Ids must be other board tasks. */
  dependsOn?: string[] | null;
}

export interface WorkbenchTaskMessageRequest {
  taskId: string;
  text: string;
}

/** Approve tasks to run; each launches once its dependencies are done and a slot is free. */
export interface WorkbenchTaskApproveRequest {
  taskIds: string[];
}

/** A conversation, by the id (a uuid) the snapshot listed — never a path. */
export interface WorkbenchConversationRef {
  conversationId: string;
}

/** A full-text search of the saved conversations; main caps the query and the hits. */
export interface WorkbenchConversationSearchRequest {
  query: string;
}

/** A title of the user's own for a listed conversation; '' restores the derived one. */
export interface WorkbenchConversationRenameRequest {
  conversationId: string;
  title: string;
}

/** Omitted fields are left as they are. */
export interface WorkbenchSettingsUpdateRequest {
  defaultAgent?: WorkbenchAgent;
  autoRun?: boolean;
  notifyCoordinator?: boolean;
  autoLaunchDependents?: boolean;
  /** Empty string clears the target. */
  herdrSshTarget?: string | null;
  taskSkills?: boolean;
}

// --- Skills wire contract -------------------------------------------------
//
// The renderer names a skill by (agentId, name) only — never a path. Mutations
// return the fresh `SkillsSnapshot` so the caller updates in one round-trip (the
// throttled `skillsChanged` push keeps OTHER windows in step).

/** Pull an agent's copy of a skill into the central library (agent → central). */
export interface SkillsPullRequest {
  agentId: AgentId;
  name: string;
}

/** Push the central copy of a skill out to one or more agents (central → agents). */
export interface SkillsPushRequest {
  name: string;
  agentIds: AgentId[];
}

export interface SkillsDeleteRequest {
  name: string;
}

/** Delete an agent's own copy of a skill (destructive; the caller confirms first). */
export interface SkillsDeleteAgentRequest {
  agentId: AgentId;
  name: string;
}

export interface SkillsDiffRequest {
  agentId: AgentId;
  name: string;
}

/** Read one differing file's content (from `side`) for the diff preview. */
export interface SkillsFileContentRequest {
  agentId: AgentId;
  name: string;
  side: SkillScope;
  relPath: string;
}

/** Merge a differing skill back into the central library, taking `agentPicks` from the agent. */
export interface SkillsMergeRequest {
  agentId: AgentId;
  name: string;
  agentPicks: string[];
}

/** Result of an import: the fresh snapshot plus the imported skill name (null if cancelled). */
export interface SkillsImportResult {
  snapshot: SkillsSnapshot;
  imported: string | null;
}

export interface IpcContract {
  [IPC_CHANNELS.ping]: { request: PingRequest; result: PingResult };
  [IPC_CHANNELS.configGetAll]: { request: void; result: PreferencesShape };
  [IPC_CHANNELS.configSet]: { request: ConfigSetRequest; result: PreferencesShape };
  [IPC_CHANNELS.configReset]: { request: ConfigResetRequest; result: PreferencesShape };
  [IPC_CHANNELS.secretSet]: { request: SecretSetRequest; result: Record<string, never> };
  [IPC_CHANNELS.secretHas]: { request: SecretKeyRequest; result: SecretHasResult };
  [IPC_CHANNELS.secretDelete]: { request: SecretKeyRequest; result: Record<string, never> };
  [IPC_CHANNELS.appGetVersions]: { request: void; result: AppVersionsResult };
  [IPC_CHANNELS.authGetState]: { request: void; result: AuthState };
  [IPC_CHANNELS.authLogin]: { request: AuthLoginRequest; result: AuthState };
  [IPC_CHANNELS.authLogout]: { request: void; result: AuthState };
  [IPC_CHANNELS.updateGetStatus]: { request: void; result: UpdateStatus };
  [IPC_CHANNELS.updateCheck]: { request: void; result: UpdateStatus };
  [IPC_CHANNELS.appShortcutsSetOverride]: {
    request: AppShortcutsSetOverrideRequest;
    result: AppShortcutsMutationResult;
  };
  [IPC_CHANNELS.appShortcutsClearOverride]: {
    request: AppShortcutsClearOverrideRequest;
    result: AppShortcutsMutationResult;
  };
  [IPC_CHANNELS.appShortcutsResetAll]: {
    request: void;
    result: AppShortcutsMutationResult;
  };
  [IPC_CHANNELS.providersList]: { request: void; result: ProvidersSnapshot };
  [IPC_CHANNELS.providersAdd]: { request: ProviderAddRequest; result: ProvidersSnapshot };
  [IPC_CHANNELS.providersUpdate]: { request: ProviderUpdateRequest; result: ProvidersSnapshot };
  [IPC_CHANNELS.providersRemove]: { request: ProviderRemoveRequest; result: ProvidersSnapshot };
  [IPC_CHANNELS.providersSetBinding]: {
    request: ProviderSetBindingRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersClearBinding]: {
    request: ProviderClearBindingRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersRestoreDefault]: {
    request: ProviderRestoreDefaultRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersFetchModels]: {
    request: ProviderFetchModelsRequest;
    result: ProviderFetchModelsResult;
  };
  [IPC_CHANNELS.providersDetectFormats]: {
    request: ProviderDetectFormatsRequest;
    result: ProviderDetectFormatsResult;
  };
  [IPC_CHANNELS.providersTest]: {
    request: ProviderTestRequest;
    result: ProviderTestResult;
  };
  [IPC_CHANNELS.providersOAuthStart]: {
    request: ProviderOAuthStartRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersOAuthDisconnect]: {
    request: ProviderOAuthStartRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersAgentImportScan]: {
    request: void;
    result: ProviderAgentImportScanResult;
  };
  [IPC_CHANNELS.providersAgentImportAdd]: {
    request: ProviderAgentImportAddRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersBindingProfilesList]: {
    request: void;
    result: ProviderBindingProfilesListResult;
  };
  [IPC_CHANNELS.providersBindingProfileSave]: {
    request: ProviderBindingProfileSaveRequest;
    result: ProviderBindingProfilesListResult;
  };
  [IPC_CHANNELS.providersBindingProfileApply]: {
    request: ProviderBindingProfileApplyRequest;
    result: import('./bindingProfiles').BindingProfileApplyResult;
  };
  [IPC_CHANNELS.providersBindingProfileDelete]: {
    request: ProviderBindingProfileDeleteRequest;
    result: ProviderBindingProfilesListResult;
  };
  [IPC_CHANNELS.providersResyncBinding]: {
    request: ProviderResyncBindingRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersRefreshModelsDev]: {
    request: void;
    result: ProviderRefreshModelsDevResult;
  };
  [IPC_CHANNELS.providersRevealKey]: {
    request: ProviderRevealKeyRequest;
    result: ProviderRevealKeyResult;
  };
  [IPC_CHANNELS.providersCopyProxyConfig]: {
    request: ProviderCopyProxyConfigRequest;
    result: ProviderCopyProxyConfigResult;
  };
  [IPC_CHANNELS.providersRefreshProxyPort]: {
    request: void;
    result: ProviderRefreshProxyPortResult;
  };
  [IPC_CHANNELS.providersRevealConfig]: {
    request: ProviderRevealConfigRequest;
    result: Record<string, never>;
  };
  [IPC_CHANNELS.providersRoutingGroupAdd]: {
    request: ProviderRoutingGroupUpsertRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersRoutingGroupUpdate]: {
    request: ProviderRoutingGroupUpdateRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersRoutingGroupRemove]: {
    request: ProviderRoutingGroupRemoveRequest;
    result: ProvidersSnapshot;
  };
  [IPC_CHANNELS.providersRoutingStatus]: { request: void; result: RoutingStatusSnapshot };
  [IPC_CHANNELS.providersRoutingRetryNow]: {
    request: ProviderRoutingRetryNowRequest;
    result: RoutingStatusSnapshot;
  };
  [IPC_CHANNELS.usageGet]: { request: void; result: UsageSnapshot };
  [IPC_CHANNELS.usageClear]: { request: void; result: UsageSnapshot };
  [IPC_CHANNELS.sessionsList]: { request: { refresh?: boolean } | void; result: SessionsSnapshot };
  [IPC_CHANNELS.sessionsLocalUsage]: { request: { refresh?: boolean } | void; result: LocalUsageSnapshot };
  [IPC_CHANNELS.sessionsTranscript]: { request: SessionRef; result: SessionTranscript };
  [IPC_CHANNELS.sessionsCopyResume]: { request: SessionRef; result: Record<string, never> };
  [IPC_CHANNELS.sessionsExport]: { request: SessionRef; result: SessionsExportResult };
  [IPC_CHANNELS.sessionsCopyPack]: { request: SessionPackRequest; result: SessionPackResult };
  [IPC_CHANNELS.sessionsExportPack]: { request: SessionPackRequest; result: SessionPackResult };
  [IPC_CHANNELS.mcpGet]: { request: void; result: McpSnapshot };
  [IPC_CHANNELS.mcpSave]: { request: McpSaveRequest; result: McpSnapshot };
  [IPC_CHANNELS.mcpPull]: { request: McpAgentRequest; result: McpSnapshot };
  [IPC_CHANNELS.mcpPush]: { request: McpPushRequest; result: McpWriteResult };
  [IPC_CHANNELS.mcpDelete]: { request: McpNameRequest; result: McpSnapshot };
  [IPC_CHANNELS.mcpDeleteAgent]: { request: McpAgentRequest; result: McpSnapshot };
  [IPC_CHANNELS.mcpDiff]: { request: McpAgentRequest; result: McpDiffResult };
  [IPC_CHANNELS.mcpMerge]: { request: McpMergeRequest; result: McpSnapshot };
  [IPC_CHANNELS.mcpRevealValue]: { request: McpRevealValueRequest; result: McpRevealValueResult };
  [IPC_CHANNELS.mcpGatewayServer]: { request: McpGatewayServerRequest; result: McpWriteResult };
  [IPC_CHANNELS.mcpGatewayAgents]: { request: McpGatewayAgentsRequest; result: McpSnapshot };
  [IPC_CHANNELS.mcpCopyGatewayEndpoint]: {
    request: McpCopyGatewayEndpointRequest;
    result: McpCopyGatewayEndpointResult;
  };
  [IPC_CHANNELS.skillsGet]: { request: void; result: SkillsSnapshot };
  [IPC_CHANNELS.skillsPull]: { request: SkillsPullRequest; result: SkillsSnapshot };
  [IPC_CHANNELS.skillsPush]: { request: SkillsPushRequest; result: SkillsSnapshot };
  [IPC_CHANNELS.skillsImport]: { request: void; result: SkillsImportResult };
  [IPC_CHANNELS.skillsDelete]: { request: SkillsDeleteRequest; result: SkillsSnapshot };
  [IPC_CHANNELS.skillsDeleteAgent]: { request: SkillsDeleteAgentRequest; result: SkillsSnapshot };
  [IPC_CHANNELS.skillsDiff]: { request: SkillsDiffRequest; result: SkillDiffResult };
  [IPC_CHANNELS.skillsFileContent]: { request: SkillsFileContentRequest; result: SkillFileContent };
  [IPC_CHANNELS.skillsMerge]: { request: SkillsMergeRequest; result: SkillsSnapshot };
  [IPC_CHANNELS.skillsReveal]: { request: SkillRevealRef; result: Record<string, never> };
  [IPC_CHANNELS.workbenchGet]: { request: void; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchStart]: { request: void; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchStop]: { request: void; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchChatSend]: { request: WorkbenchChatSendRequest; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchChatAbort]: { request: void; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchChatReset]: { request: void; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchFolderAdd]: { request: void; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchFolderRemove]: { request: WorkbenchFolderRef; result: WorkbenchSnapshot };
  /** Read-only listing of a directory inside a granted folder (the file tree). */
  [IPC_CHANNELS.workbenchFolderList]: { request: WorkbenchFolderListRequest; result: FolderListing };
  /** Read-only text preview of one file inside a granted folder. */
  [IPC_CHANNELS.workbenchFolderRead]: { request: WorkbenchFolderListRequest; result: FilePreview };
  /** Show a file/directory inside a granted folder in the OS file manager. */
  [IPC_CHANNELS.workbenchFolderReveal]: { request: WorkbenchFolderListRequest; result: void };
  [IPC_CHANNELS.workbenchFolderCreate]: { request: WorkbenchFolderCreateRequest; result: FolderEntryResult };
  [IPC_CHANNELS.workbenchFolderRename]: { request: WorkbenchFolderRenameRequest; result: FolderEntryResult };
  [IPC_CHANNELS.workbenchFolderTrash]: { request: WorkbenchFolderListRequest; result: void };
  [IPC_CHANNELS.workbenchFolderTransfer]: { request: WorkbenchFolderTransferRequest; result: FolderEntryResult };
  [IPC_CHANNELS.workbenchFolderImport]: { request: WorkbenchFolderImportRequest; result: FolderImportResult };
  [IPC_CHANNELS.workbenchFolderCopyPath]: { request: WorkbenchFolderCopyPathRequest; result: void };
  [IPC_CHANNELS.workbenchTaskCreate]: { request: WorkbenchTaskCreateRequest; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchTaskUpdate]: { request: WorkbenchTaskUpdateRequest; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchTaskLaunch]: { request: WorkbenchTaskRef; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchTaskMessage]: { request: WorkbenchTaskMessageRequest; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchTaskComplete]: { request: WorkbenchTaskRef; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchTaskStop]: { request: WorkbenchTaskRef; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchTaskRemove]: { request: WorkbenchTaskRef; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchTaskOutput]: { request: WorkbenchTaskRef; result: TaskOutput };
  [IPC_CHANNELS.workbenchTaskChanges]: { request: WorkbenchTaskRef; result: TaskChanges };
  [IPC_CHANNELS.workbenchTaskRunAll]: { request: void; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchTaskApprove]: { request: WorkbenchTaskApproveRequest; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchWriteDecide]: { request: WorkbenchWriteDecideRequest; result: WorkbenchSnapshot };
  /** Approve every proposed task of one conversation's plan (the DAG runs to completion). */
  [IPC_CHANNELS.workbenchPlanRun]: { request: WorkbenchConversationRef; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchConversationOpen]: { request: WorkbenchConversationRef; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchChatPage]: { request: WorkbenchChatPageRequest; result: WorkbenchChatPage };
  [IPC_CHANNELS.workbenchConversationDelete]: { request: WorkbenchConversationRef; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchConversationSearch]: {
    request: WorkbenchConversationSearchRequest;
    result: ConversationSearchResult;
  };
  [IPC_CHANNELS.workbenchConversationRename]: { request: WorkbenchConversationRenameRequest; result: WorkbenchSnapshot };
  /** The Workbench timeline (task changes and coordinator turns), oldest first (read-only). */
  [IPC_CHANNELS.workbenchTimeline]: { request: void; result: TimelineEvent[] };
  [IPC_CHANNELS.workbenchSettingsUpdate]: { request: WorkbenchSettingsUpdateRequest; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchHerdrProbe]: { request: void; result: WorkbenchSnapshot };
  [IPC_CHANNELS.workbenchHerdrInstall]: { request: void; result: WorkbenchSnapshot };
}

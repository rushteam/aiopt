# Repository map

> **Status:** orientation aid
> **Read when:** first touching this repo, locating where code belongs, or deciding which
> module a change lands in.

AiOpt is a pnpm monorepo. One app (`apps/desktop`) plus shared workspace tooling. The security
boundary in `docs/dev-rules/electron-security-and-process-boundaries.md` is the organizing
principle — the directory split *is* the trust split.

## Top level

| Path | What it holds |
| --- | --- |
| `AGENTS.md` | The rule index: "read rule Y before touching area X." Start here. `CLAUDE.md` only re-exports it. |
| `docs/dev-rules/` | Engineering & security rules. |
| `docs/design-rules/DESIGN.md` | Visual system: semantic tokens, dual light/dark delivery gate. |
| `i18n/` | `glossary.json` (source) + generated `GLOSSARY.md` for the product-term gate. |
| `scripts/` | Gate implementations: DCO, glossary, workspace test runner. |
| `packaging/homebrew/` | Source of the Homebrew cask. `rushteam/homebrew-tap`'s sync workflow copies it and fills in the version. |
| `.githooks/`, `.github/` | DCO commit hook; PR template and DCO app config. |
| `apps/desktop/` | The Electron application. |
| `apps/desktop/scripts/` | Packaged-build gates: `check-fuses.mjs` reads the hardening fuses back from `out/` (run by `release.yml`). |
| `apps/desktop/screenshots/` | Dev-only README screenshot harness: the renderer against a mock bridge with demo data (`pnpm --filter desktop screenshots` → `docs/images/screenshots/`). Never bundled. |

## `apps/desktop/src` — the trust split

```
main/        privileged process — the trust boundary
  index.ts               app lifecycle entry
  bootstrap-electron.ts  dev userData isolation + custom protocol registration
  userDataDir.ts         where an unpackaged run keeps userData (Electron-free)
  storeFile.ts           atomic write + BOM-tolerant read for userData stores
  window/mainWindow.ts   hardened BrowserWindow
  security/csp.ts        single-point CSP injection (dev vs prod)
  security/navigation.ts will-navigate + setWindowOpenHandler + openExternal allowlist (fail-closed)
  security/trustedSender.ts  identity from event.sender only
  ipc/registry.ts        IpcHandlerRegistry (Electron-free, unit-testable) + adapter
  ipc/validate.ts        throwIpcError + runtime validators
  logger.ts              structured, PII-masked logging
  localDb/*              SQLite client + schema + migration runner        [later stage]
  config/configStore.ts  layered default → override config                [later stage]
  secrets/secretStore.ts safeStorage wrapper                              [later stage]
  demo/*                 the vertical-slice's main side                   [later stage]
  workbench/*            Pi RPC coordinator + local Pi/Codex workers and optional SSH herdr workers
  proxy/*                loopback translation proxy (agent ⇄ provider wire formats)
  upstreams/*            built-in drivers for providers with a private protocol (e.g. cursor/)

preload/preload.ts   minimal contextBridge; strips IpcRendererEvent

renderer/            untrusted UI context — no Node/Electron at runtime
  index.html / index.tsx / App.tsx
  i18n/locales/<locale>/common.json
  themes/*             semantic tokens, light + dark                      [later stage]
  features/demo/*      the vertical-slice's renderer side                 [later stage]
  features/workbench/* Workbench tab: coordinator chat + task board

shared/              cross-process protocol only — no side effects
  ipc-errors.ts        generic error codes + isIpcError
  ipc-channels.ts      channel allowlist + payload types
  workbench.ts         workbench snapshot types + the task action table
```

Entries marked `[later stage]` are planned by the scaffold's roadmap and may not exist yet;
the current pass builds the repo skeleton/gates, the Electron shell + security baseline, and the
IPC authorization primitives.

## Where does my change go?

- Needs OS permission, persistence, credentials, controlled network, or a security decision →
  `main/` (behind an audited IPC handler).
- Pure UI, interaction, or display transform → `renderer/`.
- A cross-process type, constant, or protocol → `shared/`.
- Reusable domain logic with no host coupling → a `packages/*` workspace (inject host
  capability; never import renderer or main).

When unsure, re-read the security rule's §2 "Code responsibilities" — the question is *"is the
capability privileged, is the input trusted,"* not *"is this business logic."*

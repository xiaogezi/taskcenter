# Dead-code analysis

## Commands

Run the full source and test graph:

```bash
npm run analyze:dead-code
```

Run the production-only graph (excluding test-only files):

```bash
npm run analyze:dead-code:production
```

The commands use Knip `6.52.0` through a version-pinned `npx` invocation. Knip is an on-demand development diagnostic, not a runtime dependency; the first run requires access to the configured npm registry. No package-lock or production dependency changes are required.

## Entry-point coverage

`knip.json` explicitly records application file routes, package/CLI entry points, child processes started by the service supervisor, generated integration commands, and test suites. Do not replace these with `scripts/**/*.mjs` as entry points: treating every script as an entry hides genuinely unreachable files.

When adding an entry point, update `knip.json` in the same change. The configuration includes package scripts, service child processes, generated integration commands, documented operator CLIs for event migration/retention, recovery preview, backlog, gate-denial reports, scheduled probes and Kimi adapters, plus the runtime logger loaded dynamically by URL. Common non-static entry points include commands emitted by `print-integrations.mjs`, scripts started by `dev-live.mjs`, and runtime entry files selected by `vinext-cli.mjs`.

## How to act on findings

Knip findings are evidence for review, not automatic deletion instructions.

1. Inspect unused files first; a missing entry point can make every imported file below it appear unused.
2. Resolve entry-point and dynamic-import gaps before deleting anything.
3. Check generated routes, shell integration output, child-process launch arguments, compatibility exports, and external consumers.
4. Remove only findings whose absence from every supported runtime path is established.
5. After a deletion, run `npm run lint`, `npm run typecheck`, `npm test`, and `npm run verify:production:isolated`.
6. Do not use broad ignore patterns or automatically apply Knip fixes to silence uncertain findings.

The initial configuration intentionally does not enable `includeEntryExports`: CLI and integration entry files may expose intentional external surfaces. Internal module exports remain part of the graph and can be removed after their consumers are checked.

## This reduction

- Task contract and phase enums now have one immutable source shared by persistence normalization, MCP Zod validation, and phase timing.
- Repeated temporary path construction in the ledger and Hook test fixtures now uses the existing runtime-isolation helper.
- The one-off Session-merge repair utility is retained under `archive/`, excluded from runtime scripts, and requires an explicit opt-in plus `TASKCENTER_HISTORICAL_RECOVERY_ROOT` pointing outside the current repository. The target must contain an isolated `data/` copy; repository data and symlinks back into the repository are rejected.
- Changelog: not required. This is developer maintenance and an internal refactor; it does not change public APIs, persisted formats, security boundaries, or release behavior.

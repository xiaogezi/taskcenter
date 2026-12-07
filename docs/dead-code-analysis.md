# Dead-code analysis

## Commands

Run the full source and test graph. This is the strict scan and exits non-zero for confirmed unused files, exports or dependencies:

```bash
npm run analyze:dead-code
```

Run the production-only graph:

```bash
npm run analyze:dead-code:production
```

The production scan uses Knip `--no-exit-code` intentionally: it reports exports that are used only by tests, which are not safe to delete merely because production code does not import them. Review the report; do not treat every production-only finding as dead code.

The commands use Knip `6.52.0` through a version-pinned `npx` invocation. Knip is an on-demand development diagnostic, not a runtime dependency; the first run requires access to the configured npm registry. No package-lock or production dependency changes are required.

## Entry-point coverage

`knip.json` explicitly records application file routes, CSS imports, package/CLI entry points, child processes started by the service supervisor, generated integration commands, operator CLIs, and the manually invoked Playwright browser check. Do not replace these with `scripts/**/*.mjs` as entry points: treating every script as an entry hides genuinely unreachable files.

When adding an entry point, update `knip.json` in the same change. Non-static entry points include commands emitted by `print-integrations.mjs`, scripts started by `dev-live.mjs`, the runtime logger loaded dynamically by URL, and `tests/task-detail-browser.mjs`, which is run manually with an external Playwright installation.

## How to act on findings

Knip findings are evidence for review, not automatic deletion instructions.

1. Inspect unused files first; a missing entry point can make every imported file below it appear unused.
2. Resolve entry-point, CSS-import and dynamic-import gaps before deleting anything.
3. Check generated routes, shell integration output, child-process launch arguments, compatibility exports, manual browser checks and external consumers.
4. Remove only findings whose absence from every supported runtime path is established.
5. After a deletion, run `npm run lint`, `npm run typecheck`, `npm test`, and `npm run verify:production:isolated`.
6. Do not use broad ignore patterns or automatically apply Knip fixes to silence uncertain findings.

The initial scan found 26 exports with no consumer in the full repository graph. These were made module-private; the unreferenced `readTaskEvents` helper was deleted. The production-only scan still reports test-facing exports used by test files; these remain intentionally exported so tests can exercise the same production logic rather than duplicate it.

## This reduction

- Task contract and phase enums now have one immutable source shared by persistence normalization, MCP Zod validation, and phase timing.
- Repeated temporary path construction in the ledger and Hook test fixtures now uses the existing runtime-isolation helper.
- Confirmed unused internal exports were made private; an orphaned event-reader was removed.
- The one-off Session-merge repair utility is retained under `archive/`, excluded from runtime scripts, and requires an explicit opt-in plus `TASKCENTER_HISTORICAL_RECOVERY_ROOT` pointing outside the current repository. The target must contain an isolated `data/` copy; repository data and symlinks back into the repository are rejected.
- Changelog: updated for the historical recovery CLI relocation and its explicit safety requirements. The remaining enum, Knip, SQLite iterator and test-fixture refactors do not change public MCP schemas or persisted task formats.

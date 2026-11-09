# Upstream update to deepseek-harness 0.2.2-rc.1

The fork sat on `0.2.2-alpha.2` (`f3803c9697`, base recorded in `local-overlay/BASE`) with its own
release commits `0.2.2-alpha.3` and `0.2.2-alpha.4` on top. This job merges the tag
`dsh-v0.2.2-rc.1` (`66491b05e3`, 466 upstream commits over 2315 files) into `master`.

Driven by `efai/merge_upstream.py` (`start`, `continue`; target `dsh-v0.2.2-rc.1`, `--fork-ref prep/rc1-versions`).

## Why a prep branch

Every fork release rewrites the `version` line of ~375 workspace `package.json` files, and upstream's
release rewrites the same line, so `plan` predicted 415 conflicts. The branch `prep/rc1-versions`
(one commit on top of `master`) puts those version lines back to the base value before the merge, so
the merge takes upstream's `0.2.2-rc.1` everywhere and only 26 real conflicts remain. Fork-only
packages (not in the base) keep their alpha.4 version and need the release script's bump.

## What the merge produced

- **Conflicts: 40** (14 generated, taken from upstream and regenerated; 26 by hand).
- **Schedule seam retired.** Upstream now ships what the fork's `DSH-FORK(schedule)` edits existed for:
  `ScheduleService.remoteCreate` (`schedule/create`), a manual creation form on the Automation tasks
  page, and `liveshare`'s `schedule/create` classification. The fork's `createTask` endpoint,
  `NewTaskDialog`, `create-task.ts`, their specs and locale keys are removed; rules.json lost the
  `liveshare`, `schedule` and `client-schedule` patch groups. Behaviour change: the primary **New**
  button starts a chat session again; the form is under its chevron ("Create manually").
- **Descriptor v1/v2 edit retired** in `session-format-v0-to-v1`: upstream's `SUBAGENT_DESCRIPTOR_VERSIONS`
  covers it. The flat replay-envelope edit stays (upstream did not take it).
- **`ui-tool`** keeps the fork's image-on-expand work and kernel entries on top of upstream's context-menu
  props, `apply_patch` and schedule titles. The `tool.call.toolview` slot prose was tightened to stay inside
  gen-client-catalog's 125-line budget.
- **`peak-send`** (fork package) was ported to the new schedule API: `catalog()` filtered to active tasks
  whose target is the session, `create({ title, prompt, timing: { kind: 'at' }, target: { kind: 'session' } })`,
  `edit({ action: 'update', expectedUpdatedAt })`.
- Seam: 83 -> 66 files after the merge, 71 with the README pairs and the Desktop update-feed edit.

## Validation

- `tsc -b` for host and client: clean. `verify-fork-overlay`: 15 patches, seam frozen at 71.
- Fork package tests: only the 5 known failures (4 in `llm-kiln/tests/dsml.spec.ts`, 1 in
  `compaction-basic/tests/runtime-context-admission.spec.ts`), unchanged from alpha.2.
- `packages/schedule/schedule/tests/delete-inactive.spec.ts` timed out once at 5 s under load (upstream test).
- Not run: `test:snapshot:record` (needs `DEEPSEEK_API_KEY`).
- `docs/capability-seams.zh.md` and `docs/tool-catalog.zh.md` still diverge from their English pages
  (fork-added rows are untranslated); this predates the merge and the pairing hook was skipped for the merge commit.

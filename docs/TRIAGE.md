# What became of the fork's upstream edits

The source fork patched 71 files that upstream owns (15 patch groups, recorded in its `local-overlay/`). A plugin-only repository cannot patch the harness, so each group was kept as a plugin, dropped, or left as a known gap. Base for the old numbers: upstream `66491b05e3` (0.2.2-rc.1). Target now: `dsh-v0.2.3-alpha.4`.

| Group (files) | What it did | Decision |
| --- | --- | --- |
| `root-meta` (5), `tsconfig` (2), `build` (5), `core` (1), `agent-skills` (2) | Repository metadata, path aliases, doc/tool catalog generators, skill text for the fork's own tree | **Dropped.** They only served the fork's copy of the source tree. `scripts/overlay.mjs` generates the aliases and solution references at build time. |
| `docs` (9) | Hand-written pages in upstream-owned docs | **Dropped.** Plugin documentation lives in each plugin's README. |
| `apps` (6) | Desktop: bundle auto-registration (`fork-bundles.ts`), data paths, unsigned update feed | **Replaced.** One bundle (`dsh-efai`) is installed with `dsh plugin add`, so auto-registration is gone. The update feed is a build-time change made by `scripts/desktop.mjs` to a throwaway clone. |
| `job-kind-augmentation` (3) | Type-only `declare module` fixes in tool-terminal/pwsh/workflow | **Dropped.** Types only; upstream alpha.4 declares them correctly. |
| `client-chat` (2) | Hide empty markdown blocks | **Dropped.** Cosmetic. |
| `client-settings` (1) | Memoize settings decode (perf) | **Dropped.** Perf only; revisit if Settings feels slow. |
| `client-primitives` (5) | Markdown table repair, menu clearance, anchored position | **Partly covered.** `llm-markdown-fidelity` still repairs tables on the stream; the menu and anchor tweaks are dropped. |
| `client-shell` (3) | Hero text, locale strings | **Dropped.** Cosmetic. |
| `session-format-migration` (3) | Admit flat replay envelopes, post-turn replacements and re-dispatched sub-calls in old session logs | **Dropped. Known gap.** Only matters when restoring sessions that older fork builds wrote and that violate the v0 validators. Symptom: a specific old session fails to open. Keep a copy of `~/.dsh/sessions` before the first launch. |
| `compaction` (9) | Summarizer role statement, quoted transcript, operator `compaction.md`, no tool channel | **Dropped. Known gap.** Upstream still sends a bare trailing instruction. On routes with native tool calls this is fine. On text-channel routes (Kiln) the summarizer can answer in the agent's voice; `llm-kiln` keeps its compaction-purpose handling, but the quoted-transcript request shape is gone. A replacement plugin for `compaction-basic` is the follow-up if it bites. |
| `client-tool` (15) | Image previews inside expanded tool cards, `kernel` tool-call model | **Dropped. Known gap.** `kernel` and `read_image` results render as plain tool cards; images are not previewed inline. |

## Packages that moved into upstream

- Agent Teams (`agent-team`, `tool-agent-team`, `client-ui-agent-team`, `agent-team-profile`): alpha.4 ships them under `packages/team` and mounts them in `dsh-base`. The fork's copies were removed and `install.ps1` removes the old `experimental-agent-team-profile` profile entry.
- The fork's schedule seam (`NewTaskDialog`, `create-task`) was retired in the rc.1 merge for the same reason.

## Source ports done for alpha.4

- `tool-executor-native` is now `tool-registry-native`; `ctx.tools.schemas()` is `getAll()` (roster, kernel-python seam). Under the optional PTC root `getAll()` lists only `run_code`, so the roster page shows no tools there.
- `AssembledSection.order` is required (`efai-identity` writes `-1000`).
- `/client` specifiers for `ui-slots`, `ui-primitives`, `ui-dockkit`; React 19.
- `session.modelCatalog()` is `models.catalog()`.
- `conversation.content` needs `onWorkspaceSelected` (skills studio).
- Typert packages list `lib/typert.remote-client.d.ts.map` in `files`.
- Tests: session fixtures moved to `SessionStore`/`SessionData`; the system prompt needs `SessionProjectionRegistry` mounted first.

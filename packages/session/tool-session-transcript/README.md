# @deepseek-ai/dsh-tool-session-transcript

Three read-only tools that let a model read and navigate a session's **full transcript**: the event log kept on disk, including everything compaction has since removed from the model's context.

A session's log is a zstd-compressed JSONL file. The model cannot open it with the file tools, and after a compaction the early part of the conversation is gone from its context. These tools read the log through the session services (the live session when it is loaded, the stored log otherwise) and render it as text.

| Tool | Use |
| --- | --- |
| `transcript_outline` | Size, compactions, and one line per turn: the prompt, tools used, how it ended, the final reply. Start here. |
| `transcript_read` | Events in order with `#seq` numbers. Select by `from_seq`/`to_seq`, by `turn`, or the end of the log with `tail`. Filter kinds with `types`. |
| `transcript_search` | Find text (literal or regex) across the whole log, with a snippet and `#seq` per match. |

Every tool takes an optional `session_id` (an id or a unique id prefix). Without it the tool reads the caller's own session. Other sessions are found with `session_find` from `@deepseek-ai/dsh-tool-session-link`, or from the id an `@session` tag gives the model.

## What the output looks like

```
#12 2026-12-08 07:21:44Z user (from user) [compacted]
  please list the files
#13 2026-12-08 07:21:49Z assistant turn 3 step 1
  listing
  → bash({"command":"ls"})
#14 2026-12-08 07:21:50Z tool result bash [call_9]
  a.txt …
```

- `[compacted]` marks an event that compaction replaced, so it is no longer in the model's context but is still in the log.
- Bodies longer than `max_chars` (default 2000) are cut in the middle with a note. `transcript_read from_seq=<seq> limit=1 max_chars=20000` reads one whole.
- A response that stops early ends with the exact call that continues it.
- Default kinds are user and assistant messages, tool results, turn boundaries, compaction summaries, todos and titles. `types` selects others by name or prefix: `step`, `tool` (calls and results), `system`, `developer`, `request`, or an exact type such as `tool/call`.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `crossSession` | `true` | Allow reading sessions other than the caller's. `false` limits the tools to the caller's own transcript. |
| `eventChars` | `2000` | Characters kept of one event body. |
| `maxEventChars` | `100000` | Largest `max_chars` a call may ask for. |
| `responseChars` | `60000` | Size at which one response stops and offers a continuation. |
| `defaultLimit` / `maxLimit` | `40` / `200` | Events per `transcript_read`. |
| `cacheSeconds` | `20` | How long a stored session's decoded log is reused. A live session is always read fresh. |

Reading another session exposes its prompts and tool output to the caller. Turn `crossSession` off where that is not wanted.

The package also exports the log loader and the turn and surface folds (`createLogLoader`, `buildTurns`, `foldSurface`) for other plugins; `@deepseek-ai/dsh-tool-session-link` uses them.

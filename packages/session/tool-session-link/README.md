# @deepseek-ai/dsh-tool-session-link

Tools that let sessions find each other, check on each other, and work together by sending messages.

| Tool | Use |
| --- | --- |
| `session_find` | List other sessions, newest activity first: id, title, state (`running`, `idle`, `dormant`), working directory. Filter by words, state, archived. |
| `session_status` | Where one session stands: state, turn count, the last message it received, the tail of its last reply. |
| `session_message` | Send a session a message it acts on. Optionally wait for its reply. |

To read what another session did, pass its id to the transcript tools from `@deepseek-ai/dsh-tool-session-transcript` (`transcript_outline`, `transcript_read`, `transcript_search`).

## Tagging sessions

The Web composer already tags sessions with `@`. A tag gives the model a bounded snapshot of that session and its id. The model passes the id to `session_message`, `session_status` or the transcript tools. Nothing here adds a second picker.

## How a message works

`session_message to=<id | prefix | title words> message=<text>`

- The target reads the text as a new user message carrying the sender's id, title and directory, labelled as coming from another agent rather than the user.
- An idle session starts a turn at once. A running session reads the message at its next step. A dormant (stored) session is loaded and woken.
- By default the call returns when the message is accepted. The target's reply, if it sends one, arrives as a message to the sender.
- `wait_seconds` blocks until the target finishes its turn, up to `maxWaitSeconds`, and returns its reply text. If the target is still working, the call returns its latest text and says so.
- Each message ends with an instruction to reply only when an answer is needed, with `session_message` and without waiting, and not to send acknowledgements.
- Subagent sessions, archived sessions and the sender itself are refused. Use `send_message` for subagents.
- A sender may send `rateLimitCount` messages to one target within `rateLimitWindowSeconds`. The limit applies per sender and target pair and stops two sessions looping.

Messages appear in the target's transcript, so the user sees them.

This package leaves upstream's disabled `session_send_message` alone. The tool names do not collide.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `maxMessageChars` | `8000` | Longest message. |
| `rateLimitCount` | `12` | Messages per sender and target pair within the window. |
| `rateLimitWindowSeconds` | `300` | Window length. |
| `maxWaitSeconds` | `300` | Longest `wait_seconds`. |
| `maxReplyChars` | `4000` | Longest reply text returned after waiting. |

Needs the Web composition's session controller and workspace registry. Without them the plugin does not load.

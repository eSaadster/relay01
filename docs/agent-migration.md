# Migrating relay01 from a Slack bot to a Slack agent

Status: plan · Drafted 2026-12-10 · Branch: `dev-rlm`

## Why

Slack now treats agents as their own kind of app. An agent is a bot with the **Agents** feature turned on (`agent_view` in the manifest, `assistant:write` scope). In return it gets:

- a top-bar entry point and a split-view pane;
- a Messages tab where each conversation is a thread (an *agent session*), with suggested prompts;
- a Tasks tab;
- session status, titles and a **Stop** button;
- native streaming (`chat.startStream` / `appendStream` / `stopStream`) with plan and task steps;
- awareness of what the user is looking at (`app_context_changed`).

Slack is moving its AI apps onto this model: `assistant_view` is removed in Feb 2027, and `assistant.threads.setStatus`/`setTitle` are being deprecated in favour of `agents.sessions.*`. relay01 doesn't use the old assistant APIs, so no deadline forces the move. We're doing it because this is where Slack's UX is going and it replaces code we maintain ourselves.

## Today vs. target

| Concern | Today (bot) | Target (agent) | Code |
|---|---|---|---|
| Transport | Socket Mode + `xoxb` | Unchanged | `slack.ts` |
| DM reply shape | Top-level message in the DM | Reply in a thread, one thread = one agent session | `slack.ts:693` (`replyThreadTs` is undefined for DMs) |
| Channel reply shape | Top-level for a top-level mention, in-thread otherwise | Always in the mention's thread (streaming needs `thread_ts`) | `slack.ts:693` |
| Progress | `_Thinking_` placeholder + ` ...` suffix, edited with `chat.update` | `agents.sessions.setStatus(processing/active)` | `slack.ts:847-911` |
| Steps | `renderStepChecklist` text swapped in via `replaceMessage` | `task_update` chunks / `plan` display mode | `checklist.ts`, `durable-slack.ts:509-534` |
| Answer text | Final text only, split by `splitSlackText` and overflowed into the thread | Token streaming via `chat.appendStream` | `durable-slack.ts:571`, `durable.ts:782-790` (`text_delta` already surfaced as `onText`) |
| Cancel | Typing `stop` | Stop button → `agent_session_stopped` (keep `stop` too) | `main.ts:93-118`, `DurableSlack.stop` |
| Titles | None | `agents.sessions.rename`; react to `agent_session_title_changed` | new |
| Feedback | 👍/👎 reactions | `context_actions` → `feedback_buttons` (keep reactions) | `slack.ts:570-617`, `feedback.ts` |
| Rich UI | `render_ui` Block Kit cards, live cards, approval buttons | Same blocks, attached at `stopStream` or posted as a separate message in the thread | `blocks.ts`, `live-card.ts`, `approvals.ts` |
| Context | Channel log only | `app_context_changed` entities fed into the prompt | new |
| Entry/onboarding | None | `app_home_opened` (tab=messages) → suggested prompts | new |
| Scheduled work | Clicks/events post top-level messages | Each proactive run opens its own session thread; Tasks tab (spike) | `clicks/alerts.ts:97`, `events/watcher.ts:414`, `main.ts:472-514` |
| DM durable key | `D…:U…` (one conversation per user) | Decision D1 below | `durable.ts:123` |

## Decisions to make before coding

- **D1. What is a DM session?** Slack shows every DM thread as a separate session. Today relay keeps one durable conversation per user.
  - (a) Keep one durable conversation per user. Slack threads are just where replies go. Memory is fully continuous, but Stop and status apply per thread while the agent's context spans all of them, and titles mean little.
  - (b) One durable conversation per thread (`D…:U…:thread_ts`). This matches Slack's model: a new thread gets fresh context, and continuity comes from the scratchpad plus the shared-memory harvest (Phase 3 of durable). It costs more sessions on disk, and the harvester has to run on session close/idle.
  - **Decided (2026-12-10): (b).** One conversation per DM thread; the user's memory (scratchpad + harvested shared memory) stays shared across threads. Add an idle-close policy so old threads get compacted and harvested.
- **D2. Channel @mentions always reply in a thread.** Streaming requires `thread_ts`. **Decided (2026-12-10): yes.** It's also Slack's own pattern for agents in channels.
- **D3. Proactive messages (clicks, events, alerts, `notifyFn`).** **Decided (2026-12-10):** each one starts a new top-level message that becomes its own session. Follow-ups happen in its thread.
- **D4. Approval wait state.** While the agent waits on a write-approval button, should the session show `processing` (refreshed under the 1-hour timeout) or `suspended`? **Decided (2026-12-10): `suspended`**, falling back to `processing` (refreshed under the 1-hour timeout) if the Phase 0 spike shows `suspended` renders badly or hides Stop.
- **D5. Kill switch granularity.** **Decided (2026-12-10):** `SLACK_AGENT_MODE=off|dm|all`, read at boot. `off` keeps today's renderer byte for byte.

## Phase 0: Prerequisites and spikes (no production changes)

1. **Plan check.** Confirm the workspace plan allows agents. If not, join the Slack Developer Program and use a sandbox.
2. **Staging app.** Create a second Slack app (`relay01-staging`) with `agent_view` turned on, its own `xapp`/`xoxb` tokens, and a second pm2 process (`relay01-staging`) with its own session dir. **The `agent_view` switch can't be undone, so the production app is switched only in Phase 9.**
3. **SDK check.** `@slack/web-api` 7.14.1 already has `chat.startStream/appendStream/stopStream`, `client.chatStream()` (a `ChatStreamer` with buffering) and `assistant.threads.setSuggestedPrompts`. Confirm whether `agents.sessions.setStatus/rename` exist in the newest 7.x. If not, call them with `webClient.apiCall("agents.sessions.setStatus", …)` and wrap them in a typed helper.
4. **Spikes.** Write a throwaway script for each, run it against staging, and write down the answer here:
   - does `chat.startStream` work over a Socket Mode app (expected yes, since it's plain Web API);
   - `recipient_user_id`/`recipient_team_id` rules for channel threads;
   - the `appendStream` rate-limit tier and the best `buffer_size`;
   - the maximum `markdown_text` per append and per finished message (do we still need `splitSlackText`?);
   - whether `stopStream` accepts `blocks` with buttons, and whether `chat.update` works on a stopped stream's `ts` (needed for live cards and restart recovery);
   - how a `task_update` with `status:error` renders, and what `task_display_mode` values exist;
   - how the `suspended` status renders (for D4);
   - the shape of `app_context_changed` entities for channels, threads, canvases and lists;
   - whether `assistant.threads.setSuggestedPrompts` in the Messages tab needs a `thread_ts`/`channel_id`;
   - whether there's a public API for the Tasks tab (feeds Phase 8).
5. **Record decisions D1–D5** in this doc.

Exit: staging app answers a DM through the legacy renderer, the spike answers are written down, and D1–D5 are decided.

### Phase 0 findings (2026-12-10, staging app `relay01-staging`, scripts in `.tmp/spikes/`)

| Question | Finding | Consequence |
|---|---|---|
| Paid plan | Yes | none |
| Streaming over Socket Mode, in a DM | Works; `recipient_user_id`/`team_id` not needed in a DM | Pass them anyway (needed in channels) |
| Stream mode | Fixed at `startStream`: a stream started with `markdown_text` rejects chunks and vice versa (`streaming_mode_mismatch`). A chunks stream accepts `markdown_text` *chunks* and `task_update` mixed in any order | **Always start streams in chunks mode**; send text as `{type:"markdown_text"}` chunks |
| Chunk types (SDK `@slack/types` 2.20) | `markdown_text`, `plan_update` (title), `task_update` (`id`, `title`, `status`: pending/in_progress/complete/error, `details`, `output`, `sources`) | Map tool start→`in_progress`, end→`complete`/`error` |
| `task_display_mode` | `"plan"` works; omitted also works (default timeline) | `plan` for multi-step turns |
| Max size of one streamed message | About **11.8k chars** (between 11,828 and 12,000); one append of 4k is fine | Start a new streamed message at around 11k chars; `splitSlackText` not needed for streams |
| Append rate | 80 sequential appends in 19s with no 429s | `chatStream` `buffer_size` around 256 is plenty |
| `stopStream` with `blocks` (section, button, `context_actions`/`feedback_buttons`) | Accepted | Cards and feedback attach at stop |
| `chat.update` on a stopped stream | Works | Live cards and restart recovery can edit the streamed message |
| `agents.sessions.setStatus` / `rename` | Work through `webClient.apiCall`; **not in SDK 7.14.1** | Typed wrapper in `agent-api.ts` |
| `suspended` rendering | Looks fine (user-checked) | D4 confirmed |
| Stop button | Shown while `processing`; each click sends `agent_session_stopped` `{channel, thread_ts, user, streaming_message_ts[]}`; **double clicks send duplicate events**; the UI says "Stopping" until the app sets `active` | Stop handler must be idempotent and must set `active` |
| Legacy `assistant.threads.setStatus` | Still accepted | none |
| Suggested prompts | `assistant.threads.setSuggestedPrompts` accepted with and without `thread_ts`; visible in the Messages tab | Send on `app_home_opened` without a thread |
| `app_home_opened` | `{user, channel: D…, tab: "messages"}`; no `app_context` yet | none |
| `app_context_changed`, `agent_session_title_changed` | **Not received**; the events are likely not subscribed on the staging app | Re-test in Phase 1 after subscribing |
| Tasks tab | On by default for agent apps (`features.app_home.agent_tasks_enabled`); docs list no API and no trigger payload; not captured yet | Re-test in Phase 8 by creating a task and logging what arrives |
| Channel streaming | Works in a channel thread (tested 2026-12-10 in 🔒#vibe-marketing, the staging test channel) with status + plan tasks; **without recipient ids it fails** (`missing_recipient_team_id`); **with no `thread_ts` it fails** (`invalid_thread_ts`) | Always pass recipient ids; channel replies must be threaded (confirms D2) |
| DM user messages | Arrive top-level (no `thread_ts`) or in a thread | Top-level DM message = new session (thread on its `ts`) |

## Phase 1: Foundations

**Status (2026-12-10): done.** Channel streaming passed. The `agent_session_title_changed` check was skipped on purpose (re-check in Phase 4 with titles); `app_context_changed` is re-checked in Phase 6. Code: `src/slack/agent-mode.ts`, `agent-api.ts`, `agent-events.ts`; manifests in `manifests/`. Mode is read from env in `main.ts` (not `src/config/`, which holds `relay01.json`). With the mode set, the new events are only logged (`[agent] …`) until Phase 2+.

1. **Manifest as code.** Add `manifests/prod.yaml` and `manifests/staging.yaml` (no tokens), checked in:
   - `features.agent_view`, App Home with the Messages tab on, bot user;
   - scopes: everything in the README list plus `assistant:write`, `commands`, and `chat:write.customize` if we keep custom names;
   - bot events: `app_mention`, `message.channels`, `message.groups`, `message.im`, `reaction_added`, `app_home_opened`, `app_context_changed`, `agent_session_stopped`, `agent_session_title_changed`;
   - `interactivity` on, `socket_mode_enabled: true`, the slash command(s).
2. **Config.** Add `SLACK_AGENT_MODE` (D5) to `src/config/` and `.env.example`. Log the mode at boot.
3. **Team id.** Store `team_id` from `auth.test` in `MomBot.prepare()`. Streaming into channels needs it.
4. **`src/slack/agent-api.ts`.** A thin typed wrapper; pure logic only, no state:
   - `setStatus(channel, threadTs, "processing" | "active" | "suspended" | "closed")`
   - `rename(channel, threadTs, title)`
   - `startStream/append/stop` around `client.chatStream()`, with a `buffer_size` setting
   - `setSuggestedPrompts(...)`
   - Error mapping: `not_allowed`, `missing_scope`, `feature_not_enabled` and `invalid_arguments` become a `Capability` result, so callers fall back to legacy rendering instead of crashing.
5. **Event plumbing in `MomBot.setupEventHandlers`.** Register handlers for `app_home_opened`, `app_context_changed`, `agent_session_stopped` and `agent_session_title_changed`. Each one acks and forwards to optional callbacks on `MomBotConfig` (`onHomeOpened`, `onContextChanged`, `onSessionStopped`, `onTitleChanged`), the same way `onFeedback`/`onBlockAction` work today.
6. **Event-shape normalisers.** Add `src/slack/agent-events.ts` with pure parse functions for each payload, plus a unit test each, using fixtures captured in Phase 0.

Exit: `pnpm build`/`test` are clean; staging logs the new events; production behaviour is unchanged (mode `off`).

## Phase 2: Threaded conversations (sessions)

**Status (2026-12-10): built, being tested on staging.** How it was built:
- When agent mode covers DMs (`dm`/`all`), **every DM goes through durable** (`DurableFlags.dms`), keyed `D…:U…:<thread root ts>`. The folder stays `@user`, so scratchpad/memory are shared, and the harvester writes each thread's facts back to the folder after 2h idle.
- The legacy `D…:U…` key stays the folder's home session for notes/events (`keyOfFolder` ignores thread keys) until Phase 7.
- Upload/card renderers are keyed by durable session key (`renderKey`), so concurrent DM threads don't steal each other's renderer.
- `stop` targets the thread it's typed in; if that thread is idle, it stops every busy thread of the user's DM.
- At boot, thread sessions are attached only if they were touched in the last 24h or have pending input; a sweeper detaches thread runtimes idle for 6h+ (they re-attach on the next message).
- Replies are threaded on agent surfaces (`replyThreadFor`): DMs in `dm`/`all`, channel mentions in `all`. Uploads go to the same thread.
- Channels keep one durable conversation per channel (D1 only covers DMs).

1. **DM replies go into threads.** In `createContext`, use `replyThreadTs = event.thread_ts ?? event.ts` for DMs in agent mode. Apply the same rule to `DurableSlack.intake` (`durable-slack.ts:282`) and to `files.uploadV2` (pass `thread_ts`).
2. **Channel mentions** reply in the mention's thread (D2). Thread subscription (`subscribeThread`) keeps working unchanged.
3. **Session keying (D1b).**
   - `sessionKey` takes an optional `threadTs` for DMs → `D…:U…:<threadTs>`.
   - The folder stays `@user`, so scratchpad, attachments, clicks and events stay per user. Only the durable *conversation* is per thread.
   - Migration: an existing `D…:U…` conversation becomes the "legacy" one. It stays readable and is harvested once, so nothing is lost.
   - `DurableSlack.stop` and `owners` move to the session key, so one thread's run can be stopped without touching another.
   - Concurrency: today `activeRuns` and `owners` are keyed per folder, which means one run per user. Decide whether two DM threads may run at once. The recommendation is to allow it, but `setUploadFunction`/`setBlockRenderer` are registered per folder (`main.ts:222-224`, `durable-slack.ts:507-508`) and must be re-keyed per session, or the second run steals the first one's renderer.
4. **Idle close and harvest.** After N hours idle, set the session to `closed`, compact it and run the harvester, so per-thread conversations don't pile up.
5. **Legacy (non-durable) path** in `main.ts` (`sessionName = @user`): apply the same per-thread keying or route it through durable only. Agent mode is a good moment to require durable for DMs.
6. **Store/log.** `store.logBotResponse` and the channel log keep working; add `threadTs` to log entries so the context loader can scope history to the thread.

Exit: on staging, two DM threads keep separate agent context; channel mentions answer in-thread; mode `off` is unchanged.

## Phase 3: Streaming renderer

**Status (2026-12-10): built, being tested on staging.** `src/slack/agent-context.ts` wraps the classic context:
- The agent behaviour starts only once a run begins (`setTyping`/`setWorking`). Local commands (`stop`, `reload clicks`, …) still use the classic reply.
- Status: `processing` at run start, refreshed every 50 min, and `active` when the stream stops.
- Text: `onText` snapshots are diffed into deltas and flushed every 400 ms or 600 chars. A new assistant message after a tool starts on a new paragraph.
- At `respond`, only the part not already streamed is appended; MEDIA lines are ignored, and a mismatch is appended as a new paragraph.
- Steps: tool start/end become `task_update` chunks; `plan` mode is used when the stream opens with a task. Leftover in-progress tasks are marked `error` at stop.
- Rollover: the stream is stopped and a new one started at 11k chars or 9 minutes, carrying over in-progress tasks.
- Cards: `render_ui` stops the stream with the blocks attached (falling back to a new threaded message); the final text then goes into a new stream.
- Queued turns show only the `processing` status, with no queued placeholder message.
- Fallback: a capability error from any agent call switches the rest of the turn to the classic renderer.
- Verified live: a task chunk can follow a text-first chunk stream.

Add a second `SlackContext` implementation, `createAgentContext`, in a new `src/slack/agent-context.ts`. `createContext` chooses between them by mode and surface. The interface stays the same, so `durable-slack.ts` and `main.ts` mostly don't change.

| `SlackContext` method | Agent implementation |
|---|---|
| `setTyping(true)` | `setStatus(processing)`; no placeholder message |
| `setWorking(bool)` | `processing` / `active` (no `...` suffix) |
| `replaceMessage(checklist)` | Swapped for a structured `onStep` (below); plain-text replace becomes "stop the current stream, start a new one" |
| `respond(text)` | If a stream is open: `append(markdown_text)` then `stop()`; otherwise `chat.postMessage` in the thread |
| `respondBlocks(blocks, text, meta)` | `stop({ blocks, metadata })` if a stream is open, otherwise post in the thread. Remember the `ts` for live-card updates |
| `respondInThread` | Post in the session thread (it's already a thread) |
| `uploadFile` | `files.uploadV2` with `thread_ts` |
| `placeholderTs()` | The stream's `ts` (for restart recovery) |
| `hasRenderedBlocks()` | Unchanged semantics |

Work items:

1. **Text deltas.** Durable already emits `text_delta` (`durable.ts:782-790`, `Caller.onText`). Wire `onText` from `DurableSlack.reply` into `ctx.streamText(delta)`, a new optional method that's a no-op in legacy mode. Keep the final `respond(cleaned)` path for anything not streamed: media splitting, `[SILENT]`, self-correct repair.
2. **Steps.** Replace `renderStepChecklist` + `replaceMessage` in `onToolActivity` (`durable-slack.ts:509-534`) with `ctx.step({ id: toolCallId, title: label, status })`. It maps to `task_update` chunks in agent mode and to the existing checklist text in legacy mode, so `checklist.ts` becomes the legacy adapter. Use `task_display_mode: "plan"` for runs with more than one tool. Put step `output`/`sources` in only when short and safe (no secrets; use `obfuscateUsernames`).
3. **Queued state.** `_Queued behind N messages_` (`durable-slack.ts:537-541`) becomes a status (`processing`) plus a one-line `markdown_text` chunk, replaced when the turn starts.
4. **Self-correct retry.** A repair attempt (`repair`) starts a new task group ("Retrying…") instead of wiping the message.
5. **10-minute stream cap.** A stream manager tracks `startedAt`. At about 9 minutes it calls `stop({ session_status: "processing" })` and starts a new stream in the same thread, carrying over open tasks. Every turn that reaches `processing` refreshes status at least every 50 minutes (1-hour timeout). Approval waits (D4) stop the stream and set `suspended` or keep refreshing `processing`.
6. **Overflow.** Use the Phase 0 limits. If a finished stream would pass the max, stop and open a new stream (preferred), otherwise fall back to `splitSlackText`.
7. **Errors.** Catch-path `respond("_Error…_")` → `stop` with an error line, mark open tasks `error`, status `active`. If any streaming call fails with a capability error, switch this turn to the legacy renderer and log once.
8. **`[SILENT]` event turns.** Don't open a stream until the first non-silent delta, so silent event turns leave no empty message behind.
9. **Logging and SSE.** `emitAgentEvent` and `log.logResponse` are unchanged. Add `streamTs` to the dashboard SSE so the console can link to the message.

Exit: on staging, a multi-tool DM turn streams text, shows plan tasks and finishes with a live card; a run over 10 minutes survives a stream rollover; mode `off` is unchanged.

## Phase 4: Session lifecycle

**Status (2026-12-10): built, being tested on staging.**
- Stop button: `agent_session_stopped` → `DurableSlack.stop({ exact: true })` stops only that thread's run. The reply flow then appends `_Stopped_`, marks open tasks `error` and sets `active`. If nothing was running, the session is set `active` directly. Repeat events within 15 s are ignored.
- Titles (`src/slack/agent-sessions.ts`, state in `<stateDir>/agent-threads.json`):
  - a quick title from the first prompt at the first turn;
  - one refined 3–6 word title from the summarizer model after the first answer;
  - `agent_session_title_changed` marks a title as the user's, which is never overwritten.
- Restart recovery:
  - at boot, every thread still marked processing is set `active`;
  - durable delivery after a restart sets the thread `active`;
  - if `chat.update` on a placeholder or stream fails, the reply is posted in the thread instead.
- Sweeper: every 30 min, any thread processing for over 1 h is set `active`.

1. **Stop button.** `agent_session_stopped`, then:
   - resolve the session from `channel`+`thread_ts`;
   - call `DurableSlack.stop` (or `manager.resetSession` on the legacy path);
   - stop any open stream (`streaming_message_ts`) with a "Stopped" line;
   - set status `active` ourselves, since Slack doesn't.

   Keep the `stop` text command as an alias. Make both idempotent.
2. **Titles.**
   - On a session's first turn, set a quick title (the first ~60 characters of the prompt, cleaned up).
   - After the first reply, set a better title from a cheap model call, reusing `pi-agent-summarizer.ts`.
   - Save `title` in `SessionMap` entries.
   - `agent_session_title_changed` → save the user's title, and from then on never overwrite a title the user set.
3. **Restart recovery.**
   - At boot, for every durable session with an unsettled submission: set the status to `processing` again, and deliver with `chat.update` on the stopped stream `ts` (from `PLACEHOLDER_KIND`) or a new thread message.
   - Slack auto-finishes streams left open by a crash after 10 minutes and marks open tasks `error`. `StreamedReplies` + `RESTARTED_REPLY_NOTE` already cover the "partially streamed, then restarted" case; check the copy still reads well.
   - After delivery, set every recovered session to `active`, so nothing sits on a spinner until the 1-hour timeout.
4. **Status sweeper.** Every 30 minutes, any session we believe is `processing` but has no live run gets set to `active`, to clean up after bugs.

Exit: Stop works from the UI during a tool call; `pm2 restart` mid-turn leaves the thread finished and the status `active`.

## Phase 5: Messages tab, suggested prompts, feedback

1. **`app_home_opened` (tab=`messages`).** Send suggested prompts (at most 4). Build them per user from:
   - the user's recent sessions;
   - active clicks/events in their folder;
   - static defaults in `SYSTEM.md` front-matter or `~/relay01/slack/{session}/prompts.json`.

   Throttle to once per user per N minutes. `app_home_opened` fires often.
2. **First-time welcome.** A short intro the first time a user opens the tab, at most once per user (saved in the store).
3. **Feedback buttons.** Add a `context_actions` block with `feedback_buttons` to every finished agent reply, attached at `stopStream`. Route the `block_actions` to the existing `onFeedback` → `applyFeedbackToScratchpad`, and open a modal on 👎 to collect details. That needs `views.open` and a `view_submission` handler on the `interactive` socket event. Keep reaction feedback working.
4. **`card-actions.ts` / `dispatchClickTurn`.** Clicks on cards inside a session thread become new turns in *that* session (pass the session thread). Check that `thread_ts` resolution still holds when the card is the stream message itself.

**Status (2026-12-10): built, being tested on staging.**
- `src/slack/agent-home.ts`: suggested prompts (a folder's `prompts.json` first, then one prompt for the user's first enabled click, then defaults; at most 4, re-sent at most every 10 minutes per user), the one-time welcome (stored in `<stateDir>/agent-home.json`), the feedback block and the 👎 modal.
- Finished agent replies get a `context_actions` → `feedback_buttons` block at `stopStream`. Verified live: the streamed text stays and the block sits below it. Slack adds ", with interactive elements" to the message text, which is stripped before saving feedback.
- 👍 saves feedback straight away. 👎 opens a modal; Send saves the reason with the note, and Skip (`view_closed`) saves the 👎 without one. If the modal can't open, the 👎 is saved directly. Reaction feedback still works.
- Card clicks: `dispatchClickTurn` already uses `thread_ts ?? messageTs`, so a click on a card in a session thread, including one attached to the stream message, continues that session. No change was needed.

## Phase 6: Context awareness

1. **`app_context_changed`.** Keep an in-memory `Map<userId, { entities, at }>` with a short TTL. Also read `app_context` off `message.im` / `app_home_opened` payloads once subscribed.
2. **Prompt injection.** For each turn, add a `Current Slack context` section:
   - for each entity: type, id, name, permalink;
   - for a channel or thread the bot is a member of: the last N messages from the channel log/`conversations.replies`;
   - for canvases and lists: pointers only.

   It's a pure `formatContextPrompt(entities, lookups)` function with a unit test.
3. **Privacy rules (must have):**
   - only fetch content for conversations the bot is already a member of;
   - never pull private-channel content into a session other users can read, which matters for channel sessions;
   - never pull the context user's DMs with other people;
   - log what was injected in debug.
4. **Tool.** Add a `slack_context` tool that the agent can call to re-read the current view on demand, instead of always injecting it.

**Status (2026-12-10): built, waiting for the first live event.**
- Payload (from Slack's docs): `event.context.entities` on `app_context_changed` and `app_home_opened`, `event.app_context` on `message.im`. Each entity is `{type, value, team_id}`; the documented types are `slack#/types/channel_id` (`value` = channel ID) and `slack#/types/message_context` (`value` = `{channel_id, message_ts}`). `app_context_changed` only fires while relay is open beside what the user is viewing (the agent panel), which explains why Phase 0 never saw it. Slack has no API to fetch the context on demand.
- `src/slack/view-context.ts`: `normalizeEntities`, an in-memory `ViewContexts` per user (30-minute TTL), `contentAllowed` and `formatContextPrompt`. MomBot updates the view from `app_context_changed`, from `app_home_opened` when it carries entities, and from `app_context` on DM messages.
- For each agent-DM turn, durable intake appends a `## Current Slack context` section to the submitted text. It reads the last 10 messages of a channel, or the thread of a message, only when relay is a member and the conversation is a public or private channel. DMs and group DMs are named only as "a direct message conversation", and other entity types (canvases, lists) are pointers only. Context goes only into the viewing user's own DM session, never into a channel session. Each turn logs what was injected (`[agent] context for U…: C1:10, C2:pointer`).
- `slack_context` tool (DM sessions only) re-reads the current view on demand.
- The legacy (non-durable) path doesn't get context.

## Phase 7: Proactive and background work

1. **Clicks/events/alerts/`notifyFn`** (`clicks/alerts.ts:97`, `events/watcher.ts:414`, `main.ts:472-514`, `durable-slack.ts:393`). Route them all through one `postProactive(folder, text|blocks)` helper. In agent mode it posts a top-level message, which becomes a session thread (D3), sets the title from the click/event name, and gives agent follow-ups a durable session keyed to that thread.
2. **Event-injected turns** (`EVENT_KIND`) stream into the thread they belong to, or a new one per D3, with status handled like any other turn.
3. **Approvals** (`approvals.ts:134-220`). Post the approval card *inside* the session thread, set the status per D4, and resume streaming after approve/deny.
4. **Sub-agents** (`agents/*`, `agent run …`). A long child run gets its own session thread with a `plan` of child steps. Child completion arrives as an event turn in that thread.
5. **Slash commands.** No change (ephemeral replies). Optionally add `/relay new` to start a fresh session thread.

**Status (2026-12-10): built, being tested on staging.**
- Live checks: `suspended` works with `agents.sessions.setStatus` and as `session_status` at `stopStream`, so D4 needs no fallback. `agents.sessions.rename` returns `not_authorized` on a thread the bot started until that thread has had an agent stream; after that it works. A top-level `chat.startStream` (no `thread_ts`) is rejected with `invalid_thread_ts`.
- Proactive posts (click alerts, event replies, background-run results) stay top-level messages, so each one is its own session (D3). Each passes a title: the click name, the event file name, or `Run <id>`. `AgentSessions.named` tries to rename right away; if Slack refuses, it keeps the title and applies it on the first turn in that thread. Proactive titles are never replaced by the LLM title.
- Replies in a thread relay started on its own open a new thread session. Intake appends the root message ("Earlier in this thread", `threadSeed`), so the follow-up knows what it's replying to.
- Background runs record the conversation key they were started from (`AgentRun.origin`). Completion and question notes go back to that session thread when it still exists, instead of the folder's base session.
- `send_message` (`notify`) from a DM thread session posts in that thread.
- Approvals: the gate passes the session key. In a DM thread session the card is posted in the thread, and the live turn is suspended: its stream stops with `suspended` and open tasks carry over to a new stream when it resumes. After approve/deny the status goes back to `processing`. Channel approvals are unchanged.
- Live run progress (added after Phase 7): the runner forwards each child `tool_execution_start`/`tool_execution_end` through `AgentRunManager` `onRunStep`. For runs started from a DM session thread, `src/slack/run-progress.ts` keeps one checklist message in that thread: it posts once, then updates it at most every 2 seconds. It shows the last 12 steps, labels child tools (the leading comment of an `execute` cell becomes the step label), shows the current stage of a chain run, and marks the final outcome when the run ends. This uses a normal `chat.update` message rather than a stream, because runs can outlast Slack's roughly 10-minute stream window.
- Not done: `/relay new` (optional).

## Phase 8: Tasks tab (spike → build)

**Status (2026-12-10): built; live check pending.**

What Slack allows (changelog 2026-11-18, observations in sweatco/archie-hq#516):
- There is no app API for the Tasks tab. Apps can't create, list, edit or pause tasks. Slack keeps the schedule.
- Creating or deleting a task sends the app nothing.
- Each scheduled run arrives as a normal top-level `message.im` from the user, with a `workflow_id` and no `client_msg_id`.
- "Run now" in the Tasks tab looks exactly like a typed DM.

So relay's clicks and events **can't** appear in the Tasks tab. What we built:
- **Slack task runs** (`src/slack/slack-tasks.ts`):
  - a DM with `workflow_id` is recorded in `<session>/slack-tasks.json`, keyed by `workflow_id`, with prompt, run count, last run and last result;
  - the thread is titled `🗓️ <prompt>`;
  - the agent is told that the user may not be watching, so it should do the task without asking questions;
  - `onDelivered` marks the result `Replied`.
- **Dashboard:** `sessionAutomations()` in `src/console/model.ts` now returns clicks, events and Slack tasks for one session. The Automations page tags Slack tasks and doesn't offer Run now for them.
- **Home tab** (`src/slack/home-tab.ts`): `app_home_opened` with `tab=home` publishes the same rows. Relay schedules get a Run now button, which runs only the clicker's own session. Slack tasks come from the record above. This needs `home_tab_enabled: true` (manifests updated).
- **Open:** is `workflow_id` stable across runs of one task? If not, each run shows as its own row; then key on the prompt instead.

1. Using the Phase 0 findings, decide whether clicks (scheduled polling) and cron events can be shown or created in Slack's Tasks tab.
2. If there's an API: map `clicks.json` / event schedules to Tasks in both directions, and keep `clicks.json` as the source of truth.
3. If there's no API: show schedules in App Home or in suggested prompts ("Show my scheduled checks"), and come back to this later.

## Phase 9: Cutover and cleanup

1. **Staging soak.** Run at least a week on staging with the team using it for real work. Watch the error rate of streaming calls, status sweeper hits and capability fallbacks.
2. **Production switch:**
   - back up `~/relay01/slack/.env` and the session dir (see the re-clone warning in memory);
   - turn on `agent_view` on the production app (irreversible);
   - add the scope and events from the manifest and reinstall;
   - set `SLACK_AGENT_MODE=dm`, `pm2 restart relay01`, check for a clean boot;
   - after a few days, set `all`.
3. **Rollback.** Setting `SLACK_AGENT_MODE=off` brings the legacy renderer back. `chat.postMessage`/`update` work unchanged in an agent app; only the agent UX goes away.
4. **Cleanup, once `all` has been stable for 2+ weeks:**
   - remove the `_Thinking_` placeholder, the ` ...` working indicator and `isThinking`/`isWorking` state;
   - turn `checklist.ts` into a legacy-only adapter, or delete it if legacy mode goes;
   - collapse `createContext` to the agent path plus a minimal fallback for capability errors;
   - drop the per-user DM `activeRuns` gating.
5. **Docs:**
   - README (features, setup → manifest);
   - `AGENTS.md` (new files, mode flag, staging pm2 process);
   - `docs/agent-mode.md` (operator guide);
   - mark this doc as done.
6. **Console.** Show the session list (title, status, thread link) per folder, and a Stop action that calls the same stop path as the button.

## Cross-cutting

**Testing.** Keep tests to the essentials:
- one pure unit test each for event normalisers, `formatContextPrompt`, the stream-rollover timing, step→`task_update` mapping, session-key derivation and title cleanup;
- a fake `WebClient` recording calls, for one `createAgentContext` happy-path test and one capability-fallback test;
- a manual checklist on staging per phase: DM, channel mention, thread follow-up, Stop, restart mid-turn, run over 10 minutes, approval, live card click, proactive click alert, 👍/👎.

**Observability.** Add `[agent]` log lines for status transitions, stream start/stop/rollover, capability fallbacks and stop events. Add counters to `/status` on the dashboard bridge.

**Rate limits.** Buffer appends (`buffer_size` from the spike). Don't call `setStatus` on every tool step, only on transitions. Back off on 429 and use `Retry-After`.

**Security.**
- Context injection follows the privacy rules in Phase 6.
- Step `output` shown to users goes through the same redaction as thread details (`obfuscateUsernames`).
- No new tokens.
- Manifests in the repo hold no secrets.

## File impact summary

| File | Change |
|---|---|
| `src/slack/slack.ts` | team id, new event handlers, mode-aware `createContext`, threaded DM replies |
| `src/slack/agent-api.ts` (new) | Typed wrappers: status, rename, stream, prompts, capability errors |
| `src/slack/agent-context.ts` (new) | Streaming `SlackContext` implementation and stream manager (rollover, refresh) |
| `src/slack/agent-events.ts` (new) | Payload normalisers |
| `src/slack/durable-slack.ts` | `onText`, `step`, per-session owners/stop, threaded DM `threadTs`, restart delivery onto stream ts |
| `src/auto-reply/durable.ts` | `sessionKey` with thread, `SessionMap` title, idle close + harvest |
| `src/slack/checklist.ts` | Becomes the legacy step adapter |
| `src/slack/main.ts` | Wires new callbacks, per-session renderer registration, proactive helper, stop alias |
| `src/auto-reply/pi-agent-tools.ts` | Per-session (not per-folder) upload and block renderer registry |
| `src/auto-reply/approvals.ts` | Post in the session thread, status handling |
| `src/auto-reply/clicks/alerts.ts`, `events/watcher.ts` | Go through `postProactive` |
| `src/slack/card-actions.ts`, `live-card.ts` | Session-thread-aware click turns, update on stream ts |
| `src/auto-reply/feedback.ts` | Accept button feedback and modal details |
| `src/config/*`, `.env.example` | `SLACK_AGENT_MODE` |
| `src/api/dashboard-bridge.ts`, `src/console/*` | Session list, status, stop |
| `manifests/*.yaml` (new), README, AGENTS.md, `docs/agent-mode.md` | Config as code and docs |

## Risks

| Risk | Mitigation |
|---|---|
| `agent_view` can't be undone | Staging app first; the mode flag keeps a legacy renderer |
| Paid plan needed | Check in Phase 0 |
| Agent APIs are young; payloads may change | Normalisers + capability fallback; pin the SDK minor version |
| Per-thread DM sessions fragment memory (D1b) | Scratchpad stays per user; harvest on idle close |
| Spinner stuck on a crash or bug | Boot-time recovery + 30-minute sweeper |
| Streams cut off at 10 minutes | Rollover manager |
| Context injection leaks private data | Membership checks + no cross-user injection |
| Two concurrent DM threads clash on per-folder registries | Re-key the registries per session in Phase 2 |

## Suggested order and size

| Phase | Depends on | Size |
|---|---|---|
| 0 Spikes | none | S |
| 1 Foundations | 0 | S |
| 2 Threads/sessions | 1 | M–L (durable keying is the hard part) |
| 3 Streaming | 2 | L |
| 4 Lifecycle | 3 | M |
| 5 Messages tab/feedback | 1 (can run in parallel with 3–4) | S–M |
| 6 Context | 2 | M |
| 7 Proactive | 3, 4 | M |
| 8 Tasks tab | 0 spike | S–M |
| 9 Cutover | all | S + soak |

# Changelog

Each plugin is versioned on its own (`plugins/<name>/.claude-plugin/plugin.json`), and each release is tagged `<plugin>-v<version>`.

## prompt-cache-control

### 0.21.0 — 2026-12-20
- The cold-cache guard no longer stops a message nobody typed here (another session's message, a channel's, a task notification, a scheduled prompt) on a question nobody sees: it is sent and the price logged. A first body line `[cache: clear]`, `[cache: compact]` or `[cache: send]` before such a message picks `/clear` or `/compact` first (the message then goes on under the plugin's name, never as the user's) or a plain send; the line is taken out. Typed prompts keep the configured guard.

### 0.20.2 — 2026-12-10
- The `idle compact` row is read again on each `/cache`, and its `re-read` button reads it on demand: it was read only at session start, so `"idleCompaction": false` written mid-session showed only after a restart (`/reload-plugins` does not run session start again).

### 0.20.1 — 2026-12-10
- The cold-cache guard no longer lets a cold write through on a session resumed weeks later. Each session start used to delete other sessions' saved requests after a week, so a conversation resumed after 15 days had none, and the guard, seeing no cache, passed a 310k-token cold write. Other sessions' saved requests are now trimmed to their last one after a week and dropped after a year: a resume still finds its last request, its size and time, and the guard asks.
- The guard's question no longer marks its first answer `(default)`: the default is the first one, preselected.
- Durations of two days or more read in days (`15d`), not hours (`360h00m`).

### 0.20.0 — 2026-12-03
- The cold-cache guard also asks before a slash command that runs a model turn: your own skills and commands (`/teletal`), MCP prompts, plugin skills (`/plugin:skill`) and the built-ins that are skills or prompts (`/init`, `/code-review`, `/loop`, ...). `/clear`, `/compact`, the other built-ins and the mods' own commands (`/cache`, `/keepwarm`) still pass. `/clear, then send` and `/compact, then send` send the slash line again after them.

### 0.19.1 — 2026-12-03
- The status record is written again on Claude Code 2.1.335+, which refuses `/proc/self/stat` to mods (`UNHELD`): the pid now falls back to the `~/.claude/sessions/<pid>.json` record that carries this conversation's `sessionId`, looked up again on each write until found.
- Keepwarm no longer stops after a restart. A restarted or resumed process has nothing to fork until a turn has run (`nothing-to-fork`); the window and its store keys now stay, the band says `waiting for a turn`, and pinging resumes after the next message.
- A repeated `session.start` (Claude Code 2.1.335 may run it again for a late-loaded plugin) can no longer leave two ping timers: `arm()` disarms again after its await.

### 0.19.0 — 2026-12-03
- Cold-cache guard (`ask`): a fourth answer, `/compact, then send`, compacts the conversation and sends the message after the summary.
- New `guardDefault` option (also in `/cache settings`): which answer the question offers first, preselected so Enter picks it: `clear` (the new default), `compact`, `send` or `cancel`. The others follow in that order.
- The costly answers are marked with their price in the question: `Send anyway (💸 costly ≈ $…)` re-writes the cache, `/compact, then send (💸 costly ≈ $…)` reads the whole conversation once uncached. The settings pane marks a costly default too.

### 0.18.0 — 2026-12-01
- `renewKeepwarm` option (also in `/cache settings`): each message restarts the running keepwarm window at its own length, so a 6-hour window ends only after 6 hours without a message instead of 6 hours after it opened. Off by default.

### 0.17.0 — 2026-12-01
- The status record says whether the keepwarm window was resumed from the store after a restart (`keepwarm.resumed`) and whether it waits for a turn because the cache is cold, compacted or not yet written (`keepwarm.waiting`). A test pins that a restarted process inside a live window on a warm cache pings on without a turn. Format in `HANDOFF.md`.

### 0.16.0 — 2026-12-01
- The status record carries the account's rate-limit windows (`rateLimits`: five-hour, seven-day and any other kind Claude Code reports, with the share used and the reset time), refreshed on every write. Format in `HANDOFF.md`.

### 0.15.0 — 2026-12-01
- The status record's `expiresAt` is Claude Code's own figure (`$.session.usage().promptCache`, 2.1.333+) when it has one; measured on Remote Control within 20–120 ms of the mod's estimate, after turns and keepwarm pings alike. A new `expiresSource` says which, and `lastMissCauses` carries Claude Code's likely causes of the latest miss. The mod's own estimate stays as the fallback. Format in `HANDOFF.md`.

### 0.14.0 — 2026-11-30
- A status record for outside readers: after every request, keepwarm ping, keepwarm start or stop and `/clear`, the mod writes `~/.local/state/prompt-cache-control/<pid>.json` (last request and whether it was a ping, TTL, expiry, keepwarm window). The pid pairs it with `~/.claude/sessions/<pid>.json`, also after `/clear`. Format in `HANDOFF.md`.

### 0.13.1 — 2026-11-29
- The guard's */clear, then send* now works: 0.13.0 ran `/clear` from inside the `prompt.submit` hook, which Claude Code refuses (the command would wait on the turn the hook holds), so the message was dropped and nothing followed. It now runs from a timer after the drop, and empties the terminal's prompt box first, so the message is not sent twice.

### 0.13.0 — 2026-11-29
- The cold-cache guard asks by default (`guard: ask`): a message to a big cold cache shows its price and offers *Send anyway*, */clear, then send* (the message goes to the fresh conversation, without pasted images) or *Cancel*. The question is Claude Code's own dialog, so it also reaches the Remote Control apps (desktop, web, Android), where the band and the log lines do not. Unanswered, it refuses once as `refuse` did; `refuse`, `warn` and `off` work as before; the settings pane's guard button steps ask → refuse → warn → off.

### 0.12.1 — 2026-11-23
- Idle compaction: the newer `compact_on_return` flag mode counts as rolled out, so the pane shows the real reason it is off (`off (idleCompaction: false)`) or `ON (on return)`, not `off (not rolled out)`. An unknown flag mode shows as `unknown (flag mode …)`.
- The idle-compaction warning no longer claims a fixed ~54-minute delay.

### 0.12.0 — 2026-10-29
- On the desktop app the band's `details` button is a 📊 icon and the `/cache` pane's `settings` button a ⚙; the terminal keeps the words.
- The band's buttons sit at the end of the row, and the band no longer repeats the cache lifetime (`1h`); the `/cache` pane shows it.

### 0.11.0 — 2026-10-29
- A ⚙ button in the band opens the settings pane.
- While the settings pane is open the band stays above the prompt, even beside the `/cache` pane, so each toggle's effect shows at once.

### 0.10.0 — 2026-10-29
- `/cache settings` (or the `settings` button in the `/cache` pane) opens a pane that turns the band, the token breakdown, the status entry, the 5-hour window, the toasts and auto-keepwarm on or off, and steps the cold-cache guard through refuse / warn / off. The choice is kept across sessions over the plugin's options; `reset to options` drops it.

### 0.9.0 — 2026-10-28
- TURNS: a `time` column with the local time (`14:05`) each turn's first request started.
- With a question card above the prompt the band no longer disappears: it shrinks to one row (`● cache 98.4% ⏱ 4:12`) without the details button.

### 0.8.1 — 2026-10-26
- A keepwarm timer that fired early no longer stops the pings until the next turn: it re-arms once per request.
- When the cache went cold inside a running keepwarm window without a ping (Claude Code was not running or the computer slept), the band and the pane name the missed ping (`cold, missed the 14:05 ping`), and a restart logs it once. The window's start is saved (`keepwarm.start:<sid>`), so a restart no longer assumes a 6-hour window.

### 0.8.0 — 2026-10-14
- The cold-cache guard stops a message only at `compactAtTokens` (100k by default) or more, the size where the expired hint stops saying "just keep going", instead of a fixed 50k.
- The pane and `/cache text` show Claude Code's idle compaction (`idle compact`), read at session start from its cached remote flag and the settings that turn it off. When it is on, a notice says keepwarm's 50m ping is wasted on conversations it compacts, since keepwarm pings do not reset its timer.
- The warm advice reads `warm, keep going`.

### 0.7.0 — 2026-10-09
- The `/cache` pane and `/cache text` show how long the session has run (`session`), counted from its first launch when resumed and restarted by `/clear`.

### 0.6.0 — 2026-10-08
- New `autoKeepwarm` option, off by default: a message opens a 6-hour keepwarm window whenever none is running. `/keepwarm off` or the pane's stop keeps it off for the session until it is started by hand.

### 0.5.0 — 2026-10-08
- The 5-hour plan window under the prompt: `5h 42% · reset 2h13m`, after the cache entry when `status` is on. New `limit` option, on by default; shown only on a Claude subscription.

### 0.4.2 — 2026-10-08
- The open details pane counts seconds again: since 0.4.1 it redrew only once a minute above 10 minutes.
- The band's keepwarm segment counts the pings in the window (`· 3 pings`) instead of the last ping's tokens and price, counted from the saved requests so it survives a restart; the details pane still shows the tokens and price.

### 0.4.1 — 2026-10-08
- The band's countdown shows whole minutes (`35m`) from 10 minutes up and seconds only below, so it no longer ticks every second. The status line follows; the details pane stays to the second.

### 0.4.0 — 2026-10-08
- Saved requests survive a process restart under an idle session: the band no longer drops back to "waiting for the first request", and keepwarm keeps its last turn.
- TURNS: cold-write turns marked with ❄, a cost column and a 5h% column.
- Keepwarm button in the pane; a placeholder band before the first request.
- The cache row sits above other mods' rows.
- `/cache` answers in text where nothing draws the pane (Remote Control), and recounts the active sessions from the store.
- Experimental estimate of the 5-hour plan window, summed across sessions.

### 0.3.0
- First release in this marketplace.

## context-band

### 0.3.0 — 2026-10-29
- "⚡ no skill" (dim) when no skill has been loaded since your last message.
- /context-band, or the band's ⚙, opens a pane that turns the directory, branch, skill and "no skill" parts on or off; the choice is kept across sessions.

### 0.2.0 — 2026-10-08
- A blank row instead of a rule under the cache band.

### 0.1.0
- First release in this marketplace.

# zadoli-mods

Zádori Olivér's Claude Code mods (function-hook plugins), as the `zadoli-mods` plugin marketplace (repo: `zadoli/claude-mods`).

| Mod | What it does |
| --- | --- |
| `prompt-cache-control` | Cache meter above the prompt (hit rate, countdown, keepwarm, cold price) with a `details` button that opens a pane; `/keepwarm` pings the cache after idle stretches; a message to a cold cache of `compactAtTokens` (100k)+ tokens is stopped once with its price. |
| `context-band` | Desktop app only: a row above the prompt with the working directory, git branch and the skill loaded since your last message. |

Needs Claude Code 2.1.287 or newer.

## Install on a machine

```bash
claude plugin marketplace add zadoli/claude-mods
claude plugin install prompt-cache-control@zadoli-mods
claude plugin install context-band@zadoli-mods
```

Then `/reload-plugins` in a running session (or start a new one). The repo is private: the machine needs `gh auth login` (or git credentials) for GitHub first.

Update later with `claude plugin marketplace update zadoli-mods`.

## Releasing

1. Bump `version` in `plugins/<name>/.claude-plugin/plugin.json`, so an update shows up as a new version.
2. Add the entry to `CHANGELOG.md`.
3. Commit, tag with `git tag -a <name>-v<version> -m "<name> <version>"` (annotated: `--follow-tags` skips lightweight tags), and push with `git push --follow-tags`.
4. On each machine: `claude plugin marketplace update zadoli-mods`, then `/reload-plugins`.

## Options

In `~/.claude/settings.json` (the key is `<plugin>@zadoli-mods` when installed from this marketplace):

```json
"pluginConfigs": {
  "prompt-cache-control@zadoli-mods": {
    "options": { "ttl": "1h", "breakdown": false, "status": false, "guard": "refuse" }
  }
}
```

- `ttl`: `auto` | `5m` | `1h`. Pin `1h` behind a proxy (e.g. `ANTHROPIC_BASE_URL` to a local proxy) that drops the rate-limit headers the subscription is detected from.
- `breakdown`: read / wrote / new in the band.
- `status`: a short entry under the prompt.
- `autoKeepwarm`: start a 6-hour keepwarm window with each message when none is running (off by default; `/keepwarm off` keeps it off for the session).
- `renewKeepwarm`: each message restarts the running keepwarm window at its own length, so it ends only after that long without a message (off by default: the window ends a fixed time after it opened).
- `limit`: the 5-hour plan window under the prompt, `5h 42% · reset 2h13m` (on by default; only on a Claude subscription).
- `guard`: `ask` (default: asks to `/clear` then send, `/compact` then send, send anyway, or cancel, `guardDefault` preselected), `refuse` (stop a cold send once), `warn` (send and log the price), `off`.
- `guardDefault`: the guard's preselected answer, `clear` (default), `compact`, `send` or `cancel`. Pick `compact` or `send` where losing the context hurts, e.g. a session that has to hand off later.
- Messages nobody typed at the session (another session's `SendMessage`, a channel such as Slack, a task notification or a scheduled prompt) never get the guard's question, whatever `guard` says: on a cold cache they are sent and the price is logged. A first body line `[cache: clear]`, `[cache: compact]` or `[cache: send]` on such a message says what to do instead (the line is taken out): `/clear` or `/compact` first and then the message (re-sent under the plugin's name, not as the user's), or send. Typed prompts (terminal, Remote Control apps) keep the configured guard.
- also `warnSeconds`, `compactAtTokens`, `band`, `toast` (see the plugin's `plugin.json`).

## Develop

```bash
claude plugin validate plugins/prompt-cache-control
claude plugin test plugins/prompt-cache-control
```

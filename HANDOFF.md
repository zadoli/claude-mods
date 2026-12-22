# HANDOFF

Interfaces this repo offers to other tools on the machine.

## prompt-cache-control: status record (since 0.14.0)

For dashboards (the HomeLab projekt-tábla's Sessionök view) that need the
cache state of a running session, keepwarm pings included. Pings never reach
the transcript, so this record is the only place they show.

**Where:** `~/.local/state/prompt-cache-control/<pid>.json`, one file per
Claude Code process. `<pid>` is the `claude` process's own pid (read from
`/proc/self/stat`, or where Claude Code 2.1.335+ refuses that, from the
`~/.claude/sessions/<pid>.json` record carrying this conversation's `sessionId`;
Linux only), the same as the name of
`~/.claude/sessions/<pid>.json`.

**When:** rewritten whole (one JSON object, one line) after every main-loop
request, every keepwarm ping, a keepwarm window starting or stopping, at
session start (once keepwarm is set up) and on `/clear`. Writes are best effort.

**Pairing:** by pid. A pid can be reused, so check the record against the
session record: `record.writtenAt >= session.startedAt`. `sessionId` is the
conversation's current id as `$.session.id()` reports it at write time;
`modSid` is the id the mod's store keys use (`samples:<modSid>`,
`keepwarm.deadline:<modSid>`), the one the process started with. They differ
after `/clear`; right after a `/clear` the record may still carry the old
`sessionId` until the next request.

**Stale files:** not removed when a process exits (also left by `claude -p`
runs). Read only the files whose pid has a live session record.

```json
{
  "v": 1,
  "pid": 1845195,
  "sessionId": "8a2816c8-…",
  "modSid": "8a2816c8-…",
  "writtenAt": 1796053473878,
  "last": {
    "at": 1796053471125,
    "ping": false,
    "model": "claude-haiku-5-5",
    "read": 0, "write": 34848, "fresh": 2,
    "hitRatio": 0
  },
  "ttlMs": 3600000,
  "ttlSource": "Claude subscription default",
  "expiresAt": 1796057071125,
  "expiresSource": "engine",
  "lastMissCauses": null,
  "rateLimits": [
    { "kind": "five_hour", "percentUsed": 23.5, "resetsAt": "2026-12-01T12:00:00.000Z" },
    { "kind": "seven_day", "percentUsed": 7, "resetsAt": "2026-12-05T08:00:00.000Z" }
  ],
  "keepwarm": {
    "on": true,
    "deadline": 1796075072394,
    "periodMs": 3000000,
    "windowStart": 1796053472394,
    "stopped": null,
    "resumed": false,
    "waiting": false
  }
}
```

| field | meaning |
|---|---|
| `v` | format version, 1 |
| `writtenAt` | when the record was written, ms since the epoch |
| `last` | the last request, a turn's or a ping's; `null` before the first (and after `/clear`) |
| `last.at` | when it started, ms; the cache lifetime counts from here |
| `last.ping` | `true` for a keepwarm ping |
| `last.read` / `write` / `fresh` | cache-read, cache-write and uncached prompt tokens |
| `last.hitRatio` | `read / (read + write + fresh)`, 0 to 1 |
| `ttlMs` | the cache lifetime the mod counts with (300000 or 3600000) |
| `ttlSource` | why that lifetime (setting, env var, account default, observed) |
| `expiresAt` | when the cache lapses, ms; `null` when nothing was cached (since 0.15.0 Claude Code's own figure, else `last.at + ttlMs`) |
| `expiresSource` | `engine` (`$.session.usage().promptCache.expiresAt`, Claude Code 2.1.333+), `estimate` (`last.at + ttlMs`: an older Claude Code, or its figure trailed the mod's latest request by over a minute), `null` with no expiry; since 0.15.0 |
| `lastMissCauses` | Claude Code's likely causes of the session's latest cache miss (`ttl_expired_5m`, `ttl_expired_1h`, `likely_server_side`, `unknown`, or what changed in the prompt); it stays after later hits, `null` before a miss or on an older Claude Code; since 0.15.0 |
| `rateLimits` | the account's rate-limit windows (`$.session.usage().rateLimits`) as the last API response of this session reported them, `[{ kind, percentUsed, resetsAt? }]`: `five_hour`, `seven_day` and any other kind Claude Code reports; `percentUsed` 0 to 100, `resetsAt` ISO 8601. `null` with no reading (off a subscription, before the first response). Account-wide, so across sessions take the record with the newest `writtenAt`; since 0.16.0 |
| `keepwarm.on` | a keepwarm window is running |
| `keepwarm.deadline` | when the window ends, ms; `null` when off |
| `keepwarm.periodMs` | the idle stretch after which a ping goes out |
| `keepwarm.windowStart` | when the window started, ms; `null` when off |
| `keepwarm.stopped` | why keepwarm stopped itself (a failed or cold ping), else `null` |
| `keepwarm.resumed` | the running window was restored from the mod's store when this process started (an agent restart or a resumed session), not opened in it; it cannot ping until a turn has run in this process (see below). `false` when off; since 0.17.0 |
| `keepwarm.waiting` | the window runs but no ping goes out until the next turn: the cache is cold (expired while no process ran, so a ping would rewrite it at full price), compacted, nothing was requested yet, or a ping found nothing to fork after a restart (0.19.1+). `false` when off; since 0.17.0 |

Cache warm now: `expiresAt != null && now < expiresAt`. Next ping, while keepwarm
is on and the cache is warm: `last.at + periodMs` (no ping on a cold cache; the
next turn writes it, then pinging resumes).

**Only a running process pings.** Keepwarm lives in the Claude Code process. After an agent
(Remote Control server) restart, a conversation gets a process again only when something
opens or addresses it; until then nothing pings it and its record (from the old pid) is stale.
Once a process starts under it, a window still open in the store resumes (`resumed: true`),
but opening the conversation is not enough: `$.model.fork` answers `nothing-to-fork` until a turn has
run in the new process. `waiting` turns `true` only when the first due ping finds that out, so before
it read `resumed: true` as "needs a message". A message before `expiresAt` keeps the cache; after it,
that message writes the cache anew at full price.

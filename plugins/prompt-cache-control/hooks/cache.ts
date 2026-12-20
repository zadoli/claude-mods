/**
 * cache.ts — the pure half of prompt-cache-control: no `$`, no engine.
 *
 * What it models, from Anthropic's prompt-caching documentation:
 *   - the cache lives 5 minutes by default, 1 hour when asked for; a read
 *     refreshes the entry at no extra cost, and the lifetime is measured from
 *     the START of the request that wrote or read it
 *   - a request's prompt is `input_tokens` (uncached remainder) +
 *     `cache_read_input_tokens` + `cache_creation_input_tokens`
 *   - writes cost 1.25x base input for 5m and 2x for 1h; reads about 0.1x
 *     (less on some models), so an expired cache on a large context is the
 *     expensive moment
 *   - a prefix change (model, effort/thinking settings, tool set, system
 *     prompt) makes the next request write instead of read
 *
 * Claude Code's own switches (read from the environment):
 *   ENABLE_PROMPT_CACHING_1H=1   ask for the 1-hour TTL
 *   FORCE_PROMPT_CACHING_5M=1    force the 5-minute TTL, beating the above
 *   DISABLE_PROMPT_CACHING=1     no caching; DISABLE_PROMPT_CACHING_{HAIKU,SONNET,OPUS}
 *                                 turn it off for that model family only
 */

export type Ttl = '5m' | '1h'

export type CacheEnv = {
  enable1h?: string
  force5m?: string
  /** CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" or "1h" for the main conversation */
  ttlVar?: string
  disableAll?: string
  disableHaiku?: string
  disableSonnet?: string
  disableOpus?: string
}

/** One main-loop request, as the API reported it. */
export type Sample = {
  turnId: string
  index: number
  model: string
  /** ms since the epoch when the request started: the cache's lifetime is counted from here */
  startedAt: number
  read: number
  write: number
  fresh: number
  output: number
}

export type AdviceKind = 'off' | 'cold' | 'uncached' | 'warm' | 'soon' | 'expired' | 'miss'

export type Advice = {
  kind: AdviceKind
  /** one sentence for the band */
  text: string
}

export type Policy = {
  ttl: Ttl
  warnMs: number
  compactAtTokens: number
}

export const isOn = (v: string | undefined) => v === '1' || v?.toLowerCase() === 'true'

/** What the account is billed as, as far as the mod can tell. */
export type Account = 'subscription' | 'credits' | 'other'

export type TtlChoice = { ttl: Ttl; source: string }

const asTtl = (v: unknown): Ttl | undefined => (v === '5m' || v === '1h' ? v : undefined)

/**
 * Which lifetime Claude Code asks for on the main conversation, in the order
 * its documentation gives (https://code.claude.com/docs/en/prompt-caching,
 * "Choose the TTL yourself"), after the mod's own `ttl` option:
 *
 *   FORCE_PROMPT_CACHING_5M, CLAUDE_CODE_PROMPT_CACHE_TTL, the promptCacheTtl
 *   setting, ENABLE_PROMPT_CACHING_1H, then the default of the account: one
 *   hour on a Claude subscription within its plan usage, five minutes on usage
 *   credits, an API key or a cloud provider.
 */
export function decideTtl(option: unknown, env: CacheEnv, setting?: unknown, account?: Account): TtlChoice {
  const pinned = asTtl(option)
  if (pinned) return { ttl: pinned, source: 'the ttl option' }
  if (isOn(env.force5m)) return { ttl: '5m', source: 'FORCE_PROMPT_CACHING_5M' }
  const fromVar = asTtl(env.ttlVar)
  if (fromVar) return { ttl: fromVar, source: 'CLAUDE_CODE_PROMPT_CACHE_TTL' }
  const fromSetting = asTtl(setting)
  if (fromSetting) return { ttl: fromSetting, source: 'the promptCacheTtl setting' }
  if (isOn(env.enable1h)) return { ttl: '1h', source: 'ENABLE_PROMPT_CACHING_1H' }
  if (account === 'subscription') return { ttl: '1h', source: 'Claude subscription default' }
  if (account === 'credits') return { ttl: '5m', source: 'usage credits default' }
  return { ttl: '5m', source: 'default' }
}

export const resolveTtl = (option: unknown, env: CacheEnv, setting?: unknown, account?: Account): Ttl =>
  decideTtl(option, env, setting, account).ttl

/**
 * The account, from the rate-limit windows the last response reported: a
 * five-hour or seven-day window means a Claude subscription, and one that is
 * full means the next requests draw on usage credits. No window (an API key,
 * a cloud provider, or no response yet) says nothing.
 */
export function accountOf(windows: readonly { kind: string; percentUsed: number }[]): Account {
  const plan = windows.filter(w => w.kind === 'five_hour' || w.kind === 'seven_day')
  if (plan.length === 0) return 'other'
  return plan.some(w => w.percentUsed >= 100) ? 'credits' : 'subscription'
}

export function ttlMs(ttl: Ttl): number {
  return ttl === '1h' ? 3_600_000 : 300_000
}

/** Caching switched off for this model by the environment. */
export function isCachingDisabled(model: string, env: CacheEnv): boolean {
  if (isOn(env.disableAll)) return true
  const name = model.toLowerCase()
  if (name.includes('haiku')) return isOn(env.disableHaiku)
  if (name.includes('sonnet')) return isOn(env.disableSonnet)
  if (name.includes('opus')) return isOn(env.disableOpus)
  return false
}

export const promptTokens = (s: Sample) => s.read + s.write + s.fresh

/** Share of the prompt the cache served, 0 to 1; 0 for an empty prompt. */
export function hitRatio(s: Sample): number {
  const total = promptTokens(s)
  return total === 0 ? 0 : s.read / total
}

/** When the cache entry the sample touched lapses, ms since the epoch. */
export const expiresAt = (s: Sample, ttl: Ttl) => s.startedAt + ttlMs(ttl)

/** Zero for a request that read and wrote nothing: it created or refreshed no entry, so there is nothing to count down. */
export function remainingMs(s: Sample, ttl: Ttl, now: number): number {
  if (s.read + s.write === 0) return 0
  return Math.max(0, expiresAt(s, ttl) - now)
}

/**
 * Why a request that should have read the cache wrote it instead; undefined
 * when it did not miss. A prompt that shrank is a /compact or /clear, not a
 * miss, and the first request of a session has nothing to read.
 */
export function missReason(prev: Sample | undefined, cur: Sample, ttl: Ttl): string | undefined {
  if (!prev) return undefined
  const before = promptTokens(prev)
  if (before === 0 || promptTokens(cur) < before * 0.7) return undefined
  if (cur.read >= before * 0.5 || cur.write === 0) return undefined
  if (cur.model !== prev.model) return `model changed (${prev.model} to ${cur.model})`
  if (cur.startedAt - prev.startedAt > ttlMs(ttl)) return `the ${ttl} cache had lapsed`
  return 'the prompt prefix changed (effort, tools, system prompt or CLAUDE.md)'
}

export function advise(last: Sample | undefined, prev: Sample | undefined, policy: Policy, now: number, disabled: boolean): Advice {
  if (disabled) return { kind: 'off', text: 'prompt caching is off for this model (DISABLE_PROMPT_CACHING*)' }
  if (!last) return { kind: 'cold', text: 'no request yet: the first one writes the cache' }
  if (last.read + last.write === 0) {
    return { kind: 'uncached', text: 'this request was not cached (prompt under the model minimum, or caching off)' }
  }
  const miss = missReason(prev, last, policy.ttl)
  const left = remainingMs(last, policy.ttl, now)
  const size = promptTokens(last)
  if (left <= 0) {
    const big = size >= policy.compactAtTokens
    return {
      kind: 'expired',
      text: big
        ? `expired: the next message rewrites ${fmtTokens(size)} tokens. /compact first, or /clear if the task is done`
        : `expired: only ${fmtTokens(size)} tokens to rebuild, just keep going`,
    }
  }
  if (left <= policy.warnMs) {
    return { kind: 'soon', text: 'expires soon: any message refreshes it for free' }
  }
  if (miss) return { kind: 'miss', text: `cache missed: ${miss}` }
  return { kind: 'warm', text: 'warm, keep going' }
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

/** m:ss, or h:mm:ss from an hour up. */
export function fmtClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/** the band's countdown: whole minutes (rounded down) from 10 minutes up, so it does not tick; m:ss below */
/** a wall-clock time of day in local time, "14:05" */
export function fmtTimeOfDay(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function fmtCountdown(ms: number): string {
  if (ms < 10 * 60_000) return fmtClock(ms)
  const total = Math.floor(ms / 60_000)
  const h = Math.floor(total / 60)
  const m = total % 60
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

/** the 5-hour plan window under the prompt: `5h 42% · reset 2h13m`; undefined without a reading or once it has reset */
export function fmtLimit(w: { percentUsed: number; resetsAt?: string } | undefined, now: number): string | undefined {
  if (!w) return undefined
  const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN
  if (Number.isNaN(at)) return `5h ${w.percentUsed}%`
  if (at <= now) return undefined
  const total = Math.ceil((at - now) / 60_000)
  const h = Math.floor(total / 60)
  const m = total % 60
  return `5h ${w.percentUsed}% · reset ${h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`}`
}

export function bar(ratio: number, width: number): string {
  const filled = Math.round(Math.min(1, Math.max(0, ratio)) * width)
  return '█'.repeat(filled) + '░'.repeat(width - filled)
}

export type TurnRow = {
  turnId: string
  /** when the turn's first request started, ms since the epoch */
  startedAt: number
  steps: number
  read: number
  write: number
  fresh: number
  output: number
}

/** Samples grouped by turn, oldest first, each turn's requests summed. */
export function byTurn(samples: readonly Sample[]): TurnRow[] {
  const rows: TurnRow[] = []
  for (const s of samples) {
    let row = rows[rows.length - 1]
    if (!row || row.turnId !== s.turnId) {
      row = { turnId: s.turnId, startedAt: s.startedAt, steps: 0, read: 0, write: 0, fresh: 0, output: 0 }
      rows.push(row)
    }
    row.steps += 1
    row.read += s.read
    row.write += s.write
    row.fresh += s.fresh
    row.output += s.output
  }
  return rows
}

export const rowRatio = (r: TurnRow) => {
  const total = r.read + r.write + r.fresh
  return total === 0 ? 0 : r.read / total
}

export function positive(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback
}

/** Share of the cache lifetime left, 0 to 1. */
export function lifeRatio(leftMs: number, ttl: Ttl): number {
  return Math.min(1, Math.max(0, leftMs / ttlMs(ttl)))
}

/**
 * Widths of the three stacked-bar segments (read, wrote, new) over `width`
 * cells: proportional, each non-empty part at least one cell, summing to width.
 */
export function segments(read: number, write: number, fresh: number, width: number): [number, number, number] {
  const total = read + write + fresh
  if (total === 0 || width <= 0) return [0, 0, 0]
  const parts = [read, write, fresh]
  const cells = parts.map(p => (p > 0 ? Math.max(1, Math.round((p / total) * width)) : 0))
  let over = cells.reduce((a, b) => a + b, 0) - width
  while (over !== 0) {
    const i = over > 0 ? cells.indexOf(Math.max(...cells)) : parts.indexOf(Math.max(...parts))
    cells[i] += over > 0 ? -1 : 1
    over += over > 0 ? -1 : 1
  }
  return [cells[0], cells[1], cells[2]]
}

/** Seconds left at which a toast counts down after the one at the warning threshold. */
export const COUNTDOWN_MARKS = [10, 3, 2, 1]

/**
 * The toast mark to fire now, or undefined. `level` is the mark last fired for
 * this cache entry (Infinity before any); a late tick skips straight to the
 * newest mark crossed, so a stalled clock never replays old ones.
 */
export function nextToastMark(secsLeft: number, warnSecs: number, level: number): number | undefined {
  const marks = [warnSecs, ...COUNTDOWN_MARKS].filter(m => m <= warnSecs)
  const due = marks.filter(m => secsLeft <= m && m < level)
  return due.length ? Math.min(...due) : undefined
}

export type LifeColor = 'green' | 'yellow' | 'red'

/** Countdown colour: green while there is plenty, yellow below 40% of the lifetime, red from the warning threshold down. */
export function lifeColor(leftMs: number, ttl: Ttl, warnMs: number): LifeColor {
  if (leftMs <= warnMs) return 'red'
  return leftMs / ttlMs(ttl) <= 0.4 ? 'yellow' : 'green'
}

// requests are timed from their start, so a little slack keeps a hit that
// landed just inside the lifetime from reading as proof of the longer one
const SLACK_MS = 10_000

/**
 * What the traffic says about the cache lifetime, given the request before and
 * `known`, what earlier requests already showed.
 *
 *   - a hit (the cache served at least half of the previous prompt) more than
 *     5 minutes after the previous request began proves the 1-hour lifetime,
 *     and nothing later undoes it: a miss afterwards is more likely a changed
 *     prefix than a lapse
 *   - a miss with the same model and a prompt that did not shrink, 5 minutes to
 *     an hour after the previous request, says the entry lapsed: 5 minutes
 *     (weaker: a changed prefix looks the same, so a later hit overrules it)
 *
 * Needed because the API names the TTL of a write (`cache_creation.ephemeral_*`)
 * but Claude Code's mod API passes on only the four token counts.
 */
export function observeTtl(prev: Sample | undefined, cur: Sample, known: Ttl | undefined): Ttl | undefined {
  if (!prev || prev.read + prev.write === 0 || cur.model !== prev.model) return known
  const gap = cur.startedAt - prev.startedAt
  const before = promptTokens(prev)
  if (gap <= ttlMs('5m') + SLACK_MS) return known
  if (cur.read >= before * 0.5) return '1h'
  if (known === '1h') return known
  const lapsed = cur.write > 0 && promptTokens(cur) >= before * 0.7 && gap < ttlMs('1h') + SLACK_MS
  return lapsed ? '5m' : known
}

export type GuardMode = 'ask' | 'refuse' | 'warn' | 'off'

/** what the settings pane turns on or off; the plugin's options give the defaults */
export type Toggles = { band: boolean; breakdown: boolean; status: boolean; limit: boolean; toast: boolean; autoKeepwarm: boolean; renewKeepwarm: boolean; guard: GuardMode; guardDefault: GuardChoice }
export const TOGGLE_KEYS = ['band', 'breakdown', 'status', 'limit', 'toast', 'autoKeepwarm', 'renewKeepwarm', 'guard', 'guardDefault'] as const

/** what the guard's question offers: /clear then send, /compact then send, send anyway, cancel */
export type GuardChoice = 'clear' | 'compact' | 'send' | 'cancel'
export const GUARD_CHOICES: readonly GuardChoice[] = ['clear', 'compact', 'send', 'cancel']
const isGuardChoice = (v: unknown): v is GuardChoice => (GUARD_CHOICES as readonly unknown[]).includes(v)

/** the question's options in order: the default first (preselected), the rest as GUARD_CHOICES lists them */
export const guardOrder = (def: GuardChoice): GuardChoice[] => [def, ...GUARD_CHOICES.filter(c => c !== def)]

/** the next default choice, as the settings pane's button steps through them */
export const nextGuardDefault = (c: GuardChoice): GuardChoice => GUARD_CHOICES[(GUARD_CHOICES.indexOf(c) + 1) % GUARD_CHOICES.length] ?? 'clear'

/** the toggles from the plugin's options, as each option's own default reads them */
export function togglesOf(o: Record<string, unknown>): Toggles {
  return {
    band: o.band !== false,
    breakdown: o.breakdown !== false,
    status: o.status === true,
    limit: o.limit !== false,
    toast: o.toast !== false,
    autoKeepwarm: o.autoKeepwarm === true,
    renewKeepwarm: o.renewKeepwarm === true,
    guard: o.guard === 'refuse' || o.guard === 'warn' || o.guard === 'off' ? o.guard : 'ask',
    guardDefault: isGuardChoice(o.guardDefault) ? o.guardDefault : 'clear',
  }
}

/** what the pane stored over the options' toggles; a value of the wrong kind is dropped */
export function mergeToggles(base: Toggles, stored: unknown): Toggles {
  const out = { ...base }
  if (!stored || typeof stored !== 'object') return out
  const v = stored as Record<string, unknown>
  for (const k of TOGGLE_KEYS) {
    if (k === 'guard') {
      if (v.guard === 'ask' || v.guard === 'refuse' || v.guard === 'warn' || v.guard === 'off') out.guard = v.guard
    } else if (k === 'guardDefault') {
      if (isGuardChoice(v.guardDefault)) out.guardDefault = v.guardDefault
    } else if (typeof v[k] === 'boolean') out[k] = v[k] as boolean
  }
  return out
}

/** the next guard mode, as the pane's button steps through them */
export const nextGuard = (g: GuardMode): GuardMode => (g === 'ask' ? 'refuse' : g === 'refuse' ? 'warn' : g === 'warn' ? 'off' : 'ask')

/**
 * What to do with a message (cold-cache guard, from cache-tax): `coldAt` is when
 * the last request's cache lapsed (undefined while warm), `minTokens` the prompt size below which a
 * cold write is cheap enough to just send (compactAtTokens, as in `advise`), `startedAt` that
 * request's start, `ackedAt` the request a previous refusal was for. `ask` asks the
 * person (clear, compact or send, the default first, or cancel); when nobody answers it refuses once as `refuse`.
 */
/**
 * Prompts nobody typed at this session: another session's message, a channel's,
 * a task's or trigger's. The guard never asks on these (the question would wait
 * with nobody to answer it); a human's prompt (composer, Remote Control bridge,
 * SDK host) keeps the configured guard.
 */
export const AUTOMATED_ORIGINS: ReadonlySet<string> = new Set([
  'peer', 'peer-send-message', 'channel', 'projects-relay', 'coordinator', 'observer', 'observer-activity',
  'task-notification', 'scheduled-trigger', 'slack-ping', 'unclassified',
])

export type CacheDirective = 'clear' | 'compact' | 'send'

const DIRECTIVE_RE = /^\s*\[cache:\s*(clear|compact|send)\s*\]\s*$/i
// the frame a peer or channel delivery may carry around its body
const ENVELOPE_RE = /^\s*(Another Claude session sent a message:|<\\?cross-session-message\b|<channel\b)/

/**
 * A `[cache: clear|compact|send]` line put before an automated message's body (its
 * first line, after any delivery frame): the directive, and the text without that line.
 */
export function cacheDirective(text: string): { directive?: CacheDirective; text: string } {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim() || ENVELOPE_RE.test(line)) continue
    const m = DIRECTIVE_RE.exec(line)
    if (!m) return { text }
    lines.splice(i, 1)
    return { directive: m[1]!.toLowerCase() as CacheDirective, text: lines.join('\n') }
  }
  return { text }
}

export function guardVerdict(g: { mode: GuardMode; coldAt: number | undefined; tokens: number; minTokens: number; startedAt: number; ackedAt: number }): 'pass' | 'ask' | 'warn' | 'drop' | 'resend' {
  if (g.mode === 'off' || g.coldAt === undefined || g.tokens < g.minTokens) return 'pass'
  if (g.mode === 'warn') return 'warn'
  if (g.mode === 'ask' && g.ackedAt !== g.startedAt) return 'ask'
  return g.ackedAt === g.startedAt ? 'resend' : 'drop'
}

/**
 * Claude Code's idle compaction (2.1.299): about 54 minutes into a 1h cache it
 * compacts a conversation of `minTokens` or more. A remote flag
 * (`tengu_sunny_locket.mode` in ~/.claude.json's cachedGrowthBookFeatures:
 * `compact`, or later `compact_on_return`) turns it on; `idleCompaction: false`, `autoCompactEnabled: false` or
 * DISABLE_AUTO_COMPACT turn it off. Our keepwarm pings do not reset its timer
 * (they are auxiliary requests), so with it on a ping at 50m is paid for nothing.
 */
/** flag modes that roll idle compaction out: `compact` (2.1.299), `compact_on_return` (later), `log` (dry run) */
const IDLE_COMPACT_MODES = ['compact', 'compact_on_return', 'log']

export function idleCompactState(i: { flagMode: unknown; idleSetting: unknown; autoCompact: unknown; disableEnv: string | undefined; minEnv: string | undefined }): { on: boolean; text: string; minTokens: number } {
  const n = Number(i.minEnv)
  const minTokens = Number.isFinite(n) && n > 0 ? Math.max(100_000, n) : 200_000
  const off = (text: string) => ({ on: false, text, minTokens })
  if (i.flagMode === undefined) return off('unknown (no flag cached)')
  if (i.flagMode === 'off' || i.flagMode === false || i.flagMode === null) return off('off (not rolled out)')
  if (!IDLE_COMPACT_MODES.includes(i.flagMode as string)) return off(`unknown (flag mode ${JSON.stringify(i.flagMode)})`)
  if (i.idleSetting === false) return off('off (idleCompaction: false)')
  if (i.autoCompact === false) return off('off (autoCompactEnabled: false)')
  if (isOn(i.disableEnv)) return off('off (DISABLE_AUTO_COMPACT)')
  if (i.flagMode === 'log') return off('dry run (flag mode log)')
  const when = i.flagMode === 'compact_on_return' ? ' (on return)' : ''
  return { on: true, text: `ON${when} at ${fmtTokens(minTokens)}+ tokens on a 1h cache`, minTokens }
}

/** a request re-wrote the prefix: the guard let a cold send through, or it wrote half a 20k+ previous prompt or more (from cache-tax) */
export const isColdWrite = (prevTokens: number, write: number, guardLetThrough: boolean) =>
  guardLetThrough || (prevTokens > 20_000 && write >= 0.5 * prevTokens)

/**
 * Experimental: percent of a plan window per list-price dollar, from how far
 * the window moved (`pct0` to `pct`) while `usd0` to `usd` was spent. Undefined
 * until the window moved half a percent, as it reports one decimal.
 */
export function calibRate(pct0: number, usd0: number, pct: number, usd: number): number | undefined {
  const dp = pct - pct0
  const du = usd - usd0
  return dp >= 0.5 && du > 0 ? dp / du : undefined
}

/** one session's spend in a plan window, as each session writes it to the shared store */
export type Spend = { resetsAt: string; usd: number; at: number }

/**
 * Every session's spend in the window that resets at `resetsAt`, summed; how
 * many of them wrote within `activeMs`; and the keys left from other windows.
 */
export function windowSpend(entries: [string, unknown][], resetsAt: string, now: number, activeMs = 10 * 60_000) {
  let usd = 0
  let active = 0
  const stale: string[] = []
  for (const [key, v] of entries) {
    const s = v as Partial<Spend> | undefined
    if (!s || s.resetsAt !== resetsAt || typeof s.usd !== 'number') {
      stale.push(key)
      continue
    }
    usd += s.usd
    if (typeof s.at === 'number' && now - s.at <= activeMs) active++
  }
  return { usd, active, stale }
}

/**
 * The status record the mod writes for outside readers (a dashboard), one file
 * per Claude Code process: `~/.local/state/prompt-cache-control/<pid>.json`.
 * `pid` pairs it with `~/.claude/sessions/<pid>.json`; `sessionId` is the
 * conversation's current id (it changes on /clear), `modSid` the one the mod's
 * store keys use (the id the process started with). Format: HANDOFF.md.
 */
export type StatusRecord = {
  v: 1
  pid: number | null
  sessionId: string
  modSid: string
  /** when this record was written, ms since the epoch */
  writtenAt: number
  /** the last request, a turn's or a keepwarm ping's; null before the first */
  last: { at: number; ping: boolean; model: string; read: number; write: number; fresh: number; hitRatio: number } | null
  ttlMs: number
  ttlSource: string
  /** when the cache lapses: Claude Code's own figure when it has one, else last.at + ttlMs; null when nothing is cached */
  expiresAt: number | null
  /** where expiresAt came from: `engine` ($.session.usage().promptCache) or `estimate` (last.at + ttlMs) */
  expiresSource: 'engine' | 'estimate' | null
  /** Claude Code's likely causes of the session's latest cache miss; null before a miss or when it has none */
  lastMissCauses: string[] | null
  /** the account's rate-limit windows as the last API response reported them ($.session.usage().rateLimits); null with none */
  rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[] | null
  keepwarm: { on: boolean; deadline: number | null; periodMs: number; windowStart: number | null; stopped: string | null; resumed: boolean; waiting: boolean }
}

/** how far the engine's expiry may trail our own before it counts as stale (measured: 20–120 ms apart) */
export const ENGINE_LAG_MS = 60_000

export function statusRecord(s: {
  pid: number | null
  sessionId: string
  modSid: string
  now: number
  last: Sample | undefined
  ttl: Ttl
  ttlSource: string
  deadline: number
  periodMs: number
  windowStart: number
  stopped: string | null
  /** the window was restored from the store when this process started (a restart or resume), not opened in it */
  resumed?: boolean
  /** no ping goes out until the next turn: the cache is cold or compacted, or nothing was requested yet */
  waiting?: boolean
  /** `$.session.usage().promptCache`, when the engine reports it */
  engine?: { expiresAt?: number; lastMissCauses?: readonly string[] }
  /** `$.session.usage().rateLimits` */
  rateLimits?: readonly { kind: string; percentUsed: number; resetsAt?: string }[]
}): StatusRecord {
  const l = s.last
  const on = s.deadline > s.now
  const estimate = l && l.read + l.write > 0 ? expiresAt(l, s.ttl) : null
  // the engine's figure wins, unless it lags our latest request (read before it was counted): then the estimate
  const eng = s.engine?.expiresAt
  const useEngine = eng !== undefined && (estimate === null || eng >= estimate - ENGINE_LAG_MS)
  return {
    v: 1,
    pid: s.pid,
    sessionId: s.sessionId,
    modSid: s.modSid,
    writtenAt: s.now,
    last: l
      ? { at: l.startedAt, ping: l.turnId.startsWith('keepwarm-'), model: l.model, read: l.read, write: l.write, fresh: l.fresh, hitRatio: hitRatio(l) }
      : null,
    ttlMs: ttlMs(s.ttl),
    ttlSource: s.ttlSource,
    expiresAt: useEngine ? eng : estimate,
    expiresSource: useEngine ? 'engine' : estimate === null ? null : 'estimate',
    lastMissCauses: s.engine?.lastMissCauses?.length ? [...s.engine.lastMissCauses] : null,
    rateLimits: s.rateLimits?.length ? s.rateLimits.map(r => ({ ...r })) : null,
    keepwarm: { on, deadline: on ? s.deadline : null, periodMs: s.periodMs, windowStart: on ? s.windowStart : null, stopped: s.stopped, resumed: on && !!s.resumed, waiting: on && !!s.waiting },
  }
}

/** the pid from the text of /proc/self/stat ("1234 (name) S ..."); null when it does not parse */
export function pidOfStat(text: string): number | null {
  const n = Number(/^(\d+) /.exec(text)?.[1])
  return Number.isInteger(n) && n > 0 ? n : null
}

/** the pid in a ~/.claude/sessions/<pid>.json record whose sessionId is `id`; null for another session's or one that does not parse */
export function pidOfSessionRecord(text: string, id: string): number | null {
  try {
    const r = JSON.parse(text) as { pid?: unknown; sessionId?: unknown }
    return r.sessionId === id && typeof r.pid === 'number' && Number.isInteger(r.pid) && r.pid > 0 ? r.pid : null
  } catch {
    return null
  }
}

/** built-in commands that run a model turn (the rest are local: /clear, /compact, /model, /config, ...) */
// (the built-in skills of 2.1.335 among them, from $.command.list(); a new one passes until it is added here)
const MODEL_BUILTINS = new Set([
  'init', 'review', 'security-review', 'code-review', 'simplify', 'batch', 'debug', 'verify', 'insights',
  'design', 'dataviz', 'update-config', 'keybindings-help', 'fewer-permission-prompts', 'claude-approvals',
  'claude-api', 'loop', 'schedule', 'run', 'run-skill-generator', 'plugin-authoring', 'team-onboarding',
])

/**
 * Whether a slash line runs a model turn, so the cold-cache guard should ask first: a skill or command of the
 * person's own (`user`) or an MCP prompt does, as does a plugin's skill (`plugin:skill`); a mod's own command
 * (`/cache`, `/keepwarm`, no colon) and the built-ins do not, but for MODEL_BUILTINS. Unknown names pass.
 */
export function slashRunsTurn(text: string, commands: readonly { name: string; source: string }[]): boolean {
  const name = /^\/(\S+)/.exec(text.trimStart())?.[1]
  const info = name ? commands.find(c => c.name === name) : undefined
  if (!info) return false
  if (info.source === 'user' || info.source === 'mcp') return true
  if (info.source === 'plugin') return info.name.includes(':')
  return info.source === 'builtin' && MODEL_BUILTINS.has(info.name)
}

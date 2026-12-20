/**
 * prompt-cache-control — Claude Mod
 *
 * A prompt-cache meter for Claude Code. Every main-loop request reports how
 * many prompt tokens the cache served (`cache_read_input_tokens`), wrote
 * (`cache_creation_input_tokens`) and sent uncached (`input_tokens`); this mod
 * keeps those per request and per turn, counts down to the moment the cache
 * lapses, and says what to do about it: keep going, /compact or /clear.
 *
 *   - `turn.step` reads each main-loop request's usage (subagents have their
 *     own prefixes and are left out)
 *   - `$.clock.every(1000)` redraws the countdown, and only while its text
 *     changes: an idle, expired session costs nothing
 *   - `/keepwarm` pings the cache after idle stretches (ported from cache-tax)
 *   - a row above the prompt (the AbovePrompt component), an optional status
 *     line entry, and `/cache`, a pane with one row per turn
 *
 * The lifetime is counted from the start of the request that last wrote or read
 * the cache, as Anthropic documents it. Which lifetime Claude Code asked for
 * follows its documented rules (see decideTtl in ./cache.ts): FORCE_PROMPT_CACHING_5M,
 * CLAUDE_CODE_PROMPT_CACHE_TTL, the promptCacheTtl setting, ENABLE_PROMPT_CACHING_1H,
 * then the account (1 hour on a Claude subscription, 5 minutes otherwise). The
 * API names the TTL of a write but the mod API passes on only the token counts,
 * so the mod also watches the gaps between requests (a hit after more than 5
 * minutes proves 1 hour; see observeTtl). `ttl: "5m" | "1h"` pins it.
 *
 * Needs Claude Code >= 2.1.287.
 *
 * Options (pluginConfigs["prompt-cache-control@skills-dir"].options):
 *   ttl: "auto" | "5m" | "1h"   cache lifetime (default auto)
 *   warnSeconds: number         countdown threshold for the warning (default 60)
 *   compactAtTokens: number     prompt size that makes an expired cache suggest /compact (default 100000)
 *   band: boolean               row above the prompt (default true)
 *   breakdown: boolean          read/wrote/new token counts in the band (default true)
 *   status: boolean             entry under the prompt (default false)
 *   toast: boolean              toasts near expiry: at warnSeconds, then 10, 3, 2 and 1 s (default true)
 */
import type { EngineInterface, Register, RenderChildren } from 'claude-code'
import {
  calibRate,
  windowSpend,
  type Spend,
  guardVerdict,
  idleCompactState,
  isColdWrite,
  advise,
  ttlMs,
  COUNTDOWN_MARKS,
  bar,
  byTurn,
  fmtClock,
  fmtCountdown,
  fmtTimeOfDay,
  fmtLimit,
  fmtTokens,
  hitRatio,
  isCachingDisabled,
  accountOf,
  decideTtl,
  observeTtl,
  lifeColor,
  lifeRatio,
  nextToastMark,
  positive,
  promptTokens,
  remainingMs,
  rowRatio,
  segments,
  togglesOf,
  mergeToggles,
  nextGuard,
  nextGuardDefault,
  guardOrder,
  statusRecord,
  pidOfStat,
  pidOfSessionRecord,
  slashRunsTurn,
  AUTOMATED_ORIGINS,
  cacheDirective,
} from './cache.ts'
import type { Account, Advice, CacheEnv, GuardChoice, GuardMode, Sample, Toggles, Ttl } from './cache.ts'

const PANE = 'cache'
const SETTINGS_PANE = 'cache-settings'
// what the settings pane chose, over the plugin's options
const KEY_TOGGLES = 'toggles'
// the pane's label column
const LABEL_W = 13
const COMMAND = 'cache'
const KEEP = 200
// below this a lapsed cache costs too little to interrupt anyone about
const TOAST_MIN_TOKENS = 20_000

let samples: Sample[] = []
let ttl: Ttl = '5m'
let baseTtl: Ttl = '5m'
let pinned = false
let observed: Ttl | undefined
let setting: unknown
let account: Account = 'other'
/** the 5-hour plan window as the last response reported it, for the line under the prompt */
let fiveHour: { percentUsed: number; resetsAt?: string } | undefined
let ttlSource = 'default'
let envSource = 'default'
let env: CacheEnv = {}
let timer: { cancel: () => void } | undefined
let lastKey = ''
let toastedFor = 0
let toastLevel = Infinity
let isPaneOpen = false
/** the settings pane is open: the band shows even beside the /cache pane, so a toggle's effect is seen */
let isSettingsOpen = false
/** when the session began (its first launch if resumed, /clear restarts it); 0 until known */
let sessionStartedAt = 0

type Policy = { warnMs: number; compactAtTokens: number }

function current(policy: Policy, now: number) {
  const last = samples[samples.length - 1]
  const prev = samples[samples.length - 2]
  const disabled = last ? isCachingDisabled(last.model, env) : isCachingDisabled('', env)
  const advice: Advice = advise(last, prev, { ttl, ...policy }, now, disabled)
  const left = last ? remainingMs(last, ttl, now) : 0
  return { last, advice, left }
}

const COLOR: Record<Advice['kind'], string | undefined> = {
  warm: 'green',
  soon: 'yellow',
  expired: 'red',
  miss: 'red',
  off: undefined,
  cold: undefined,
  uncached: undefined,
}

/** a hit rate with one decimal, e.g. 99.5% */
const pct1 = (ratio: number) => `${(ratio * 100).toFixed(1)}%`

async function openSettings($: EngineInterface) {
  isSettingsOpen = true
  await $.ui.open({ id: SETTINGS_PANE, title: 'cache settings', focus: true })
  $.ui.invalidate('ui.render')
}

/** the settings pane's choice drawn at once and kept in the store (undefined: dropped) */
async function saveToggles($: EngineInterface, t: Toggles | undefined, status: string | undefined) {
  $.ui.status(status)
  $.ui.invalidate('ui.render')
  await (t ? $.store.set(KEY_TOGGLES, t) : $.store.delete(KEY_TOGGLES))
    .catch(err => $.ui.log(`prompt-cache-control: settings not saved: ${err}`, { to: 'debug' }))
}

async function openPane($: EngineInterface) {
  isPaneOpen = true
  await $.ui.open({ id: PANE, title: 'cache', focus: true })
  $.ui.invalidate('ui.render')
}

function shortLine(policy: Policy, now: number): string {
  const { last, advice, left } = current(policy, now)
  if (!last || advice.kind === 'off') return `cache: ${advice.text}`
  const clock = left > 0 ? ` · ${fmtCountdown(left)}` : ''
  return `cache ${pct1(hitRatio(last))}${clock}`
}

// the promptCacheTtl setting, from the settings files that can carry it (local over project over user)
async function readSetting($: EngineInterface): Promise<unknown> {
  const home = await $.env.get('HOME').catch(() => undefined)
  const cwd = await $.session.cwd().catch(() => undefined)
  const files = [cwd && `${cwd}/.claude/settings.local.json`, cwd && `${cwd}/.claude/settings.json`, home && `${home}/.claude/settings.json`]
  for (const file of files) {
    if (!file) continue
    try {
      const value = JSON.parse(await $.fs.read(file)).promptCacheTtl
      if (value === '5m' || value === '1h') return value
    } catch {
      // missing or unreadable: the next file
    }
  }
  return undefined
}

let idle: ReturnType<typeof idleCompactState> | undefined
/** Claude Code's idle compaction, from its cached remote flag and the settings that turn it off */
async function readIdleCompact($: EngineInterface) {
  const none = () => undefined
  const home = (await $.env.get('HOME').catch(none)) ?? (await $.env.get('USERPROFILE').catch(none))
  const json = async (file: string) => JSON.parse(await $.fs.read(file).catch(() => '{}'))
  const cfg = home ? await json(`${home}/.claude.json`).catch(() => ({})) : {}
  const cwd = await $.session.cwd().catch(none)
  let idleSetting: unknown
  for (const file of [cwd && `${cwd}/.claude/settings.local.json`, cwd && `${cwd}/.claude/settings.json`, home && `${home}/.claude/settings.json`]) {
    if (!file) continue
    const v = (await json(file).catch(() => ({}))).idleCompaction
    if (typeof v === 'boolean') { idleSetting = v; break }
  }
  return idleCompactState({
    flagMode: cfg.cachedGrowthBookFeatures?.tengu_sunny_locket?.mode,
    idleSetting,
    autoCompact: cfg.autoCompactEnabled,
    disableEnv: await $.env.get('DISABLE_AUTO_COMPACT').catch(none),
    minEnv: await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS').catch(none),
  })
}


// ---- /keepwarm, ported from cache-tax 2.2.1 (MIT): a tool-less $.model.fork after each idle stretch re-reads
// the cached prefix; each ping is recorded as a Sample, so the meter counts it
const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000
const MIN_PING_MS = 60 * 1000
const PING_PROMPT = 'Reply with the single word: warm'
const KEY_DEADLINE = 'keepwarm.deadline'
const KEY_EVERY = 'keepwarm.every'
const KEY_START = 'keepwarm.start'
const KEY_ALWAYS = 'keepwarm.always'

// $ per million tokens, [cache read, 1h cache write, output], list prices September 2026 (from cache-tax).
const PRICES: Array<[string, number, number, number]> = [
  ['fable-5-1', 0.25, 20, 50],
  ['fable-5', 1, 20, 50],
  ['opus-5', 0.5, 10, 25],
  ['opus-4', 0.5, 10, 25],
  ['sonnet-5', 0.2, 4, 10],
  ['sonnet', 0.3, 6, 15],
  ['haiku', 0.1, 2, 5],
]

type Ping = { read: number; usd: number | null }

function parseDuration(text: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 * 1000
}

function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  // a resume after days: "15d", not "360h00m"
  if (h >= 48) return `${Math.round(h / 24)}d`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

function priceOf(model: string): [number, number, number] | null {
  const m = model.toLowerCase().replace(/[\s.]+/g, '-')
  for (const [family, read, write, output] of PRICES) if (m.includes(family)) return [read, write, output]
  return null
}

function fmtUsd(usd: number | null): string {
  return usd == null ? 'n/a' : '$' + usd.toFixed(2)
}

/** 50m on a 1h cache, about 4m on a 5m one */
const defaultEvery = (ttlMs: number) => Math.max(MIN_PING_MS, Math.round((ttlMs * 5) / 6))

let sid = ''
let deadline = 0
let windowStart = 0 // when the current window was armed, for the pane's bar
let resumed = false // the window came back from the store at this process's start
let every = 0 // 0: the default for the TTL in force
let always = false
// ponytail: in memory, a plugin reload or a restarted process lets autoKeepwarm start it again
let userOff = false // /keepwarm off or the pane's stop: autoKeepwarm leaves it off until it is started by hand
let compacted = false
// $.model.fork answered nothing-to-fork: a restarted or resumed process holds no snapshot until a turn has run,
// so keepwarm waits for one instead of stopping (the window and its store keys stay)
let needTurn = false
const waitsForTurn = () => compacted || needTurn
let stopped: string | null = null
let lastPing: Ping | null = null
/** keepwarm pings in the current window, counted from the samples (they survive a restart with them) */
// ponytail: a restart keeps the last SAVED samples, so a longer run of pings than that counts short
const pingsInWindow = () => samples.filter(x => x.turnId.startsWith('keepwarm-') && x.startedAt >= windowStart).length
let pending: { cancel: () => void } | null = null
let rearmedFor = 0 // the request whose early ping was already re-armed

const period = () => every || defaultEvery(ttlMs(ttl))
const lastAt = () => samples[samples.length - 1]?.startedAt ?? 0
const isCold = (now: number) => lastAt() > 0 && now - lastAt() >= ttlMs(ttl)

/** the cache went cold inside a running window without a ping: the ping's time, which the process slept through */
function missedAt(now: number): number | undefined {
  if (!deadline || !lastAt() || waitsForTurn() || !isCold(now)) return undefined
  const due = lastAt() + period()
  return lastAt() + ttlMs(ttl) > windowStart && due < deadline ? due : undefined
}

const fmtTime = (at: number) => new Date(at).toTimeString().slice(0, 5)

/** the band's segment, undefined when keepwarm is off */
function keepwarmStatus(now: number): { text: string; stopped: boolean } | undefined {
  if (stopped) return { text: `keepwarm stopped: ${stopped}`, stopped: true }
  if (!deadline || now >= deadline) return undefined
  const missed = missedAt(now)
  const next = !lastAt() || waitsForTurn() ? 'waiting for a turn'
    : missed ? `cold, missed the ${fmtTime(missed)} ping`
    : isCold(now) ? 'cold'
    : `ping ${fmtDuration(lastAt() + period() - now)}`
  const pings = pingsInWindow()
  const last = pings ? ` · ${pings} ping${pings === 1 ? '' : 's'}` : ''
  return { text: `♨ keepwarm ${fmtDuration(deadline - now)} · ${next}${last}`, stopped: false }
}

/** keepwarm for the pane, as values rather than one line */
function keepwarmInfo(now: number) {
  const on = !!deadline && now < deadline
  const missed = on ? missedAt(now) : undefined
  const next = !on ? undefined
    : !lastAt() || waitsForTurn() ? 'after the next turn'
    : missed ? `cold: missed the ${fmtTime(missed)} ping, after the next turn`
    : isCold(now) ? 'cold, after the next turn'
    : `in ${fmtDuration(lastAt() + period() - now)}`
  return {
    on,
    stopped,
    always,
    left: on ? deadline - now : 0,
    window: on ? Math.max(1, deadline - windowStart) : 1,
    next,
    every: period(),
    lastPing,
  }
}

/** from the module's session.start (one hook per event per module) */
async function keepwarmStart($: EngineInterface) {
  disarm()
  sid = await $.session.id()
  const now = Date.now()
  const saved = await $.store.get(keyOf(KEY_DEADLINE))
  const savedEvery = await $.store.get(keyOf(KEY_EVERY))
  const savedStart = await $.store.get(keyOf(KEY_START))
  deadline = typeof saved === 'number' && saved > now ? saved : 0
  // a window saved before its start was stored: assume the default length
  windowStart = !deadline ? 0 : typeof savedStart === 'number' && savedStart <= now ? savedStart : Math.min(now, deadline - DEFAULT_WINDOW_MS)
  if (!deadline) {
    await $.store.delete(keyOf(KEY_DEADLINE))
    await $.store.delete(keyOf(KEY_EVERY))
    await $.store.delete(keyOf(KEY_START))
  }
  every = typeof savedEvery === 'number' && savedEvery >= MIN_PING_MS ? savedEvery : 0
  resumed = deadline > 0
  const missed = missedAt(now)
  if (missed) $.ui.log(`prompt-cache-control: keepwarm missed the ${fmtTime(missed)} ping (Claude Code was not running or the computer slept), so the cache went cold. The next message writes it again, then pinging resumes.`)
  always = (await $.store.get(KEY_ALWAYS)) === true
  if (always) await startWindow($, DEFAULT_WINDOW_MS, 0)
  await $.command.register({
    name: 'keepwarm',
    description: 'Keep the prompt cache warm: bare for 6h, a window such as 90m, always, off, or status',
    argumentHint: '[6h | always | off | status]',
    immediate: true,
  })
  await arm($)
}

/** from the module's session.end */
async function keepwarmEnd($: EngineInterface, reason: string) {
  // /clear starts a new conversation: nothing to keep warm until it has a turn
  if (reason === 'clear') {
    await stop($, null)
    lastPing = null
    userOff = false
    misses = []
    ackedAt = 0
    coldWritePending = false
  } else disarm()
}

const keyOf = (k: string) => `${k}:${sid}`

const disarm = () => {
  pending?.cancel()
  pending = null
}

async function stop($: EngineInterface, why: string | null, forgetAlways = false) {
  if (forgetAlways) userOff = true
  deadline = 0
  every = 0
  resumed = false
  stopped = why
  disarm()
  await $.store.delete(keyOf(KEY_DEADLINE))
  await $.store.delete(keyOf(KEY_EVERY))
  await $.store.delete(keyOf(KEY_START))
  if (forgetAlways) {
    always = false
    await $.store.delete(KEY_ALWAYS)
  }
  await writeStatus($)
  $.ui.invalidate('ui.render')
}

async function arm($: EngineInterface) {
  disarm()
  await writeStatus($)
  // a second arm() may have run during the await (a repeated session.start): keep one timer
  disarm()
  if (!deadline) return
  const now = Date.now()
  if (now >= deadline) return stop($, null)
  // a cold or compacted cache is not pinged: the next turn writes it anew, then pinging resumes
  if (lastAt() && !waitsForTurn() && !isCold(now)) {
    const delay = Math.min(deadline - now, lastAt() + ttlMs(ttl) - now, Math.max(1000, lastAt() + period() - now))
    pending = $.clock.after(delay, () => void ping($))
  } else {
    pending = $.clock.after(deadline - now, () => void arm($))
  }
  $.ui.invalidate('ui.render')
}

async function ping($: EngineInterface) {
  pending = null
  if (!deadline) return
  const now = Date.now()
  if (now >= deadline || isCold(now)) return arm($)
  // early: a timer that fired ahead of time, or a clock that moved; re-arming once per request keeps keepwarm
  // from going quiet without a timer loop
  if (now - lastAt() < period() - 1000) {
    if (rearmedFor === lastAt()) return
    rearmedFor = lastAt()
    return arm($)
  }
  const model = samples[samples.length - 1]?.model ?? ''
  let reply
  try {
    reply = await $.model.fork({ prompt: PING_PROMPT })
  } catch (err) {
    return stop($, `the ping failed, ${err instanceof Error ? err.message : String(err)}`)
  }
  if (reply.isAnswered === false && reply.reason === 'nothing-to-fork') {
    needTurn = true
    return arm($)
  }
  if (reply.isAnswered === false) {
    const reason = reply.reason === 'api-error' ? `the API call failed${reply.status === null ? '' : ` (${reply.status})`}`
      : reply.reason === 'aborted' ? 'the ping was interrupted'
      : 'the ping returned no text'
    return stop($, reason)
  }
  const u = reply.usage
  const price = priceOf(model)
  const usd = price
    ? (u.cache_read_input_tokens * price[0] + u.cache_creation_input_tokens * price[1] + (u.input_tokens * price[1]) / 2 + u.output_tokens * price[2]) / 1e6
    : null
  lastPing = { read: u.cache_read_input_tokens, usd }
  if (usd != null) spentUsd += usd
  await pushSample($, {
    turnId: `keepwarm-${now}`,
    index: 0,
    model,
    startedAt: now,
    read: u.cache_read_input_tokens,
    write: u.cache_creation_input_tokens,
    fresh: u.input_tokens,
    output: u.output_tokens,
  })
  $.ui.invalidate('ui.render')
  // a warm ping reads the prefix and writes only its own message; a write of a tenth of the read or more means the prefix broke
  const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < 0.1 * u.cache_read_input_tokens
  if (!warm) return stop($, `the ping wrote ${fmtTokens(u.cache_creation_input_tokens)} tokens (${fmtUsd(usd)}), the cache was already gone`)
  await arm($)
}

async function startWindow($: EngineInterface, windowMs: number, everyMs: number) {
  every = everyMs
  if (every) await $.store.set(keyOf(KEY_EVERY), every)
  else await $.store.delete(keyOf(KEY_EVERY))
  windowStart = Date.now()
  deadline = windowStart + windowMs
  resumed = false
  userOff = false
  stopped = null
  await $.store.set(keyOf(KEY_DEADLINE), deadline)
  await $.store.set(keyOf(KEY_START), windowStart)
  await arm($)
}

/** renewKeepwarm: a message restarts the running window at its own length, so it lapses only after that long idle */
async function renewWindow($: EngineInterface) {
  const now = Date.now()
  const length = deadline - windowStart
  if (!(deadline > now) || length <= 0) return
  windowStart = now
  deadline = now + length
  resumed = false
  await $.store.set(keyOf(KEY_DEADLINE), deadline)
  await $.store.set(keyOf(KEY_START), windowStart)
}

function statusLine(now: number): string | undefined {
  if (stopped) return `keepwarm stopped: ${stopped}`
  if (!deadline || now >= deadline) return undefined
  const missed = missedAt(now)
  const next = !lastAt() ? ' · waiting for the first turn'
    : compacted ? ' · waiting for the first turn after compaction'
    : needTurn ? ' · waiting for a turn: after a restart Claude Code has nothing to ping until one has run'
    : missed ? ` · cold now: the ${fmtTime(missed)} ping was missed (Claude Code was not running or the computer slept), first ping ${fmtDuration(period())} after the next turn`
    : isCold(now) ? ` · cold now, first ping ${fmtDuration(period())} after the next turn`
    : ` · ping in ${fmtDuration(lastAt() + period() - now)}`
  const last = lastPing ? ` · last ping read ${fmtTokens(lastPing.read)} ${fmtUsd(lastPing.usd)}` : ''
  return `keepwarm ${fmtDuration(deadline - now)} left${next}${last}`
}

function armedText(windowMs: number): string {
  if (isCold(Date.now())) return `keepwarm on for ${fmtDuration(windowMs)}. The cache is cold now, so the first ping comes ${fmtDuration(period())} after the next turn`
  return `keepwarm on for ${fmtDuration(windowMs)}, a ping ${fmtDuration(period())} after each idle stretch keeps the cache read, not re-written`
}

// ---- cold-cache price and guard, ported from cache-tax 2.2.1 (MIT)
/** the last request's cache has lapsed: the next message writes the whole prefix again */
function coldSince(now: number): number | undefined {
  const last = samples[samples.length - 1]
  if (!last || compacted || last.read + last.write === 0) return undefined
  const at = last.startedAt + ttlMs(ttl)
  return now >= at ? at : undefined
}

/** $ per million tokens written to the cache for `model` at the TTL in force: the 1h rate is 2x base, the 5m one 1.25x */
function writeRate(model: string): number | null {
  const price = priceOf(model)
  return price ? (ttl === '1h' ? price[1] : price[1] * 0.625) : null
}

const AUTO_WARM_MS = 3 * 60 * 60 * 1000
type Miss = { at: number; turnId: string; tokens: number; usd: number | null }
/** this session's cold writes */
let misses: Miss[] = []
/** the guard let a message to a cold cache through: its turn pays a cold write */
let coldWritePending = false

/** the request of `turnId` that re-wrote the prefix: after the guard let it through, or one that wrote half the previous prompt or more */
function coldWriteOf(turnId: string): Sample | undefined {
  const i = samples.findIndex(x => x.turnId === turnId)
  if (i < 0) return undefined
  const prevTokens = i > 0 ? promptTokens(samples[i - 1]) : 0
  const first = samples[i]
  return isColdWrite(prevTokens, first.write, coldWritePending) ? first : undefined
}


/** what re-writing the last prompt costs, and what a warm turn would have read it for */
function coldPrice(): { tokens: number; cold: number | null; warm: number | null } {
  const last = samples[samples.length - 1]
  const tokens = last ? promptTokens(last) : 0
  const price = priceOf(last?.model ?? '')
  const write = writeRate(last?.model ?? '')
  return { tokens, cold: write == null ? null : (tokens * write) / 1e6, warm: price ? (tokens * price[0]) / 1e6 : null }
}

/** the band's and pane's segment while the cache is cold */
function coldStatus(now: number): string | undefined {
  if (coldSince(now) === undefined) return undefined
  const { tokens, cold } = coldPrice()
  return `❄ re-warm ${fmtTokens(tokens)} ≈ ${fmtUsd(cold)}`
}

function guardText(now: number): string {
  const since = coldSince(now) ?? now
  const { tokens, cold, warm } = coldPrice()
  return `the prompt cache went cold ${fmtDuration(now - since)} ago. Sending this re-writes about ${fmtTokens(tokens)} tokens ≈ ${fmtUsd(cold)}` +
    (warm == null ? '' : ` (a warm turn would have cost ${fmtUsd(warm)})`) + '.'
}

let ackedAt = 0

/** the guard question's labels; the default one goes first, preselected */
const GUARD_LABEL: Record<GuardChoice, string> = {
  clear: '/clear, then send',
  compact: '/compact, then send',
  send: 'Send anyway',
  cancel: 'Cancel',
}
/** the answers that pay for the whole prompt again: send re-writes the cache, compact reads it all once uncached */
const GUARD_COSTLY: ReadonlySet<GuardChoice> = new Set(['send', 'compact'])
/** what each costly answer pays, in $ (null: the model's price is unknown) */
function guardCosts(): Partial<Record<GuardChoice, number | null>> {
  const { tokens, cold } = coldPrice()
  const last = samples[samples.length - 1]
  const price = priceOf(last?.model ?? '')
  // a compaction reads the conversation as plain input: half the 1h write price (the summary it writes is small)
  return { send: cold, compact: price ? (tokens * price[1]) / 2 / 1e6 : null }
}
function guardLabel(c: GuardChoice, costs: Partial<Record<GuardChoice, number | null>>): string {
  if (!GUARD_COSTLY.has(c)) return GUARD_LABEL[c]
  const usd = costs[c]
  return `${GUARD_LABEL[c]} (${usd == null ? '💸 costly' : `💸 costly ≈ ${fmtUsd(usd)}`})`
}

// ---- experimental: list price as a share of the 5-hour plan window. The engine
// reports the window's percentUsed but not its size, so this session's spend at
// list price is set against how far the window moved. Each session writes its
// spend in the window under `spend:<sid>` in the shared store and the estimate
// sums them all; sessions without this mod (claude.ai, other machines) still
// make it read high.
const KEY_CALIB = 'calib.pctPerUsd'
const KEY_SPEND = 'spend'
/** this session's spend at list price, requests and keepwarm pings */
let spentUsd = 0
/** the window this session last wrote its spend for, and spentUsd when that window began for it */
let winResetsAt: string | undefined
let winBase = 0
/** where the window and every session's spend stood when this window was first seen */
let anchor: { resetsAt: string; pct: number; usd: number } | undefined
/** the last estimate: percent of the 5-hour window per list-price dollar */
let pctPerUsd: number | undefined
/** sessions that wrote their spend in the last 10 minutes, this one included */
let activeSessions = 0

/** a call's list price: cache read, cache write at the TTL in force, uncached input at base (half the 1h write rate), output */
function usdOf(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }, model: string): number | null {
  const price = priceOf(model)
  const rate = writeRate(model)
  if (!price || rate == null) return null
  return (u.cache_read_input_tokens * price[0] + u.cache_creation_input_tokens * rate + (u.input_tokens * price[1]) / 2 + u.output_tokens * price[2]) / 1e6
}

/** a turn's requests at list price, each at its own model's rates; null when a model's price is unknown */
function turnUsd(turnId: string): number | null {
  let sum = 0
  for (const x of samples) {
    if (x.turnId !== turnId) continue
    const usd = usdOf({ input_tokens: x.fresh, output_tokens: x.output, cache_read_input_tokens: x.read, cache_creation_input_tokens: x.write }, x.model)
    if (usd == null) return null
    sum += usd
  }
  return sum
}

/** after a turn: move the anchor on a new window, otherwise update the estimate */
async function calibrate($: EngineInterface) {
  const w = (await $.session.usage().catch(() => undefined))?.rateLimits?.find(x => x.kind === 'five_hour')
  if (!w || !w.resetsAt) return
  const mine = keyOf(KEY_SPEND)
  if (winResetsAt !== w.resetsAt) {
    // a reload zeroes spentUsd: carry on from what this session wrote for the same window
    const saved = winResetsAt === undefined ? ((await $.store.get(mine)) as Partial<Spend> | undefined) : undefined
    winBase = saved?.resetsAt === w.resetsAt && typeof saved.usd === 'number' ? spentUsd - saved.usd : spentUsd
    winResetsAt = w.resetsAt
  }
  const now = Date.now()
  await $.store.set(mine, { resetsAt: w.resetsAt, usd: spentUsd - winBase, at: now } satisfies Spend)
  // ponytail: one JSON file for every session, two writing at once can drop one write; the next turn rewrites it
  const keys = (await $.store.keys()).filter(k => k.startsWith(`${KEY_SPEND}:`))
  const all = await Promise.all(keys.map(async k => [k, await $.store.get(k)] as [string, unknown]))
  const { usd, active, stale } = windowSpend(all, w.resetsAt, now)
  activeSessions = active
  for (const k of stale) await $.store.delete(k)
  if (!anchor || anchor.resetsAt !== w.resetsAt || w.percentUsed < anchor.pct) {
    anchor = { resetsAt: w.resetsAt, pct: w.percentUsed, usd }
    return
  }
  const r = calibRate(anchor.pct, anchor.usd, w.percentUsed, usd)
  if (r !== undefined) {
    pctPerUsd = r
    await $.store.set(KEY_CALIB, r)
  }
}

/** recount the active sessions from the store, for /cache between turns */
async function refreshActive($: EngineInterface) {
  if (!winResetsAt) return
  const keys = (await $.store.keys()).filter(k => k.startsWith(`${KEY_SPEND}:`))
  const all = await Promise.all(keys.map(async k => [k, await $.store.get(k)] as [string, unknown]))
  activeSessions = windowSpend(all, winResetsAt, Date.now()).active
}

const sessionsText = () => `${activeSessions} active session${activeSessions === 1 ? '' : 's'}`

// ---- the status record for outside readers (the projekt-tábla), one file per process; format in HANDOFF.md
let pid: number | null = null
let statusPath = ''

/** ~/.claude/sessions/<pid>.json carries the conversation's id: the one that carries ours is this process */
async function pidFromSessions($: EngineInterface, home: string): Promise<number | null> {
  const id = await $.session.id().catch(() => '')
  if (!id) return null
  const dir = `${home}/.claude/sessions`
  const entries = await $.fs.list(dir).catch(() => [])
  for (const entry of entries) {
    if (!/^\d+\.json$/.test(entry.name)) continue
    const text = await $.fs.read(`${dir}/${entry.name}`).catch(() => '')
    const n = pidOfSessionRecord(typeof text === 'string' ? text : '', id)
    if (n) return n
  }
  return null
}

async function initStatus($: EngineInterface) {
  if (statusPath) return
  const home = await $.env.get('HOME').catch(() => undefined)
  // 2.1.335 refuses /proc/self (UNHELD): then the session record whose sessionId is ours names the pid
  pid = pidOfStat(await $.fs.read('/proc/self/stat').catch(() => '')) ?? (home ? await pidFromSessions($, home) : null)
  if (home && pid) statusPath = `${home}/.local/state/prompt-cache-control/${pid}.json`
}

/** best effort: a failed write must never take the meter down */
async function writeStatus($: EngineInterface) {
  // the session record may come after session.start: look again until the pid is known
  if (!statusPath) await initStatus($).catch(() => undefined)
  if (!statusPath) return
  const now = Date.now()
  const usage = await $.session.usage().catch(() => undefined)
  const rec = statusRecord({
    pid,
    sessionId: await $.session.id().catch(() => sid),
    modSid: sid,
    now,
    last: samples[samples.length - 1],
    ttl,
    ttlSource,
    deadline,
    periodMs: period(),
    windowStart,
    stopped,
    resumed,
    waiting: !lastAt() || waitsForTurn() || isCold(now),
    engine: usage?.promptCache,
    rateLimits: usage?.rateLimits,
  })
  await $.fs.write(statusPath, JSON.stringify(rec) + '\n').catch(() => undefined)
}

// the engine's process can stop under an idle session and start again on resume, which runs session.start
// with the module's variables zeroed: keep the latest requests in the store, under `samples:<sid>`
const KEY_SAMPLES = 'samples'
const SAVED = 30
const DAY_MS = 24 * 60 * 60 * 1000
const SAVED_FOR_MS = 7 * DAY_MS
// a session resumed after weeks needs its last request, or the guard sees no cache and lets a cold write through
const LAST_FOR_MS = 365 * DAY_MS

async function pushSample($: EngineInterface, sample: Sample) {
  samples.push(sample)
  if (samples.length > KEEP) samples = samples.slice(-KEEP)
  lastKey = ''
  await $.store.set(keyOf(KEY_SAMPLES), { at: Date.now(), samples: samples.slice(-SAVED) }).catch(() => undefined)
}

/** this session's saved requests; trims other sessions' older than a week to their last, drops them after a year */
async function restoreSamples($: EngineInterface): Promise<Sample[]> {
  const now = Date.now()
  let mine: Sample[] = []
  for (const k of (await $.store.keys()).filter(k => k.startsWith(`${KEY_SAMPLES}:`))) {
    const v = (await $.store.get(k)) as { at?: number; samples?: Sample[] } | undefined
    if (k === keyOf(KEY_SAMPLES)) mine = Array.isArray(v?.samples) ? v.samples : []
    else if (!v || typeof v.at !== 'number' || !Array.isArray(v.samples) || !v.samples.length || now - v.at > LAST_FOR_MS) await $.store.delete(k)
    else if (now - v.at > SAVED_FOR_MS && v.samples.length > 1) await $.store.set(k, { at: v.at, samples: v.samples.slice(-1) })
  }
  return mine
}

/**
 * /clear or /compact, then the message again: from a timer after the drop, since command.run refuses
 * a call the held prompt.submit would wait on. A message nobody typed goes back under the plugin's
 * name, never as the user's, so another session's words do not gain the user's authority.
 */
function commandThenSend($: EngineInterface, command: 'clear' | 'compact', text: string, asUser: boolean) {
  $.clock.after(300, () => {
    void (async () => {
      // the terminal keeps a dropped prompt in the box: empty it, or it would be sent twice
      const box = await $.prompt.read()
      if (box.text.trim() === text.trim()) await $.prompt.fill({ text: '' }).catch(() => undefined)
      await $.command.run({ command })
      await $.prompt.submit({ text, asUser })
    })().catch(err => $.ui.log(`prompt-cache-control: /${command} then send failed (${String(err)}); the message was: ${text}`))
  })
}

export const register: Register = (on, options) => {
  const policy: Policy = {
    warnMs: positive(options.warnSeconds, 60) * 1000,
    compactAtTokens: positive(options.compactAtTokens, 100_000),
  }
  const fromOptions = togglesOf(options)
  let toggles: Toggles = fromOptions
  let showBand = true
  let showBreakdown = true
  let showStatus = false
  let showLimit = true
  let autoWarm = false
  let renewWarm = false
  let wantToast = true
  let guard: GuardMode = 'ask'
  let guardDefault: GuardChoice = 'clear'
  const applyToggles = (t: Toggles) => {
    toggles = t
    showBand = t.band
    showBreakdown = t.breakdown
    showStatus = t.status
    showLimit = t.limit
    autoWarm = t.autoKeepwarm
    renewWarm = t.renewKeepwarm
    wantToast = t.toast
    guard = t.guard
    guardDefault = t.guardDefault
  }
  applyToggles(fromOptions)
  /** the entry under the prompt: the cache's short line and/or the 5-hour window */
  const statusText = (now: number) =>
    [showStatus ? shortLine(policy, now) : undefined, showLimit ? fmtLimit(fiveHour, now) : undefined].filter(Boolean).join(' · ') || undefined
  /** a choice from the settings pane (undefined: back to the options); answers the entry under the prompt */
  const choose = (t: Toggles | undefined) => {
    applyToggles(t ?? fromOptions)
    lastKey = ''
    return statusText(Date.now())
  }

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    applyToggles(mergeToggles(fromOptions, await $.store.get(KEY_TOGGLES).catch(() => undefined)))
    samples = []
    lastKey = ''
    toastedFor = 0
    const none = () => undefined
    env = {
      enable1h: await $.env.get('ENABLE_PROMPT_CACHING_1H').catch(none),
      force5m: await $.env.get('FORCE_PROMPT_CACHING_5M').catch(none),
      ttlVar: await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL').catch(none),
      disableAll: await $.env.get('DISABLE_PROMPT_CACHING').catch(none),
      disableHaiku: await $.env.get('DISABLE_PROMPT_CACHING_HAIKU').catch(none),
      disableSonnet: await $.env.get('DISABLE_PROMPT_CACHING_SONNET').catch(none),
      disableOpus: await $.env.get('DISABLE_PROMPT_CACHING_OPUS').catch(none),
    }
    pinned = options.ttl === '5m' || options.ttl === '1h'
    observed = undefined
    setting = await readSetting($)
    idle = await readIdleCompact($).catch(() => undefined)
    if (idle?.on) $.ui.log(`prompt-cache-control: Claude Code's idle compaction is ${idle.text}: it compacts a big conversation after a long idle stretch whatever keepwarm does, so keepwarm's pings on such a conversation may be wasted. "idleCompaction": false in settings.json turns it off.`)
    const usage = await $.session.usage().catch(() => undefined)
    sessionStartedAt = usage?.startedAt ?? 0
    const limits = usage?.rateLimits ?? []
    account = accountOf(limits)
    fiveHour = limits.find(x => x.kind === 'five_hour')
    const choice = decideTtl(options.ttl, env, setting, account)
    baseTtl = choice.ttl
    ttl = baseTtl
    envSource = choice.source
    ttlSource = envSource

    await $.command
      .register({
        name: COMMAND,
        description: 'Prompt-cache usage per turn and the time left before it lapses (settings: what it shows; stop closes)',
        argumentHint: '[settings | stop]',
        immediate: true,
      })
      .catch(err => $.ui.log(`prompt-cache-control: /${COMMAND} not registered: ${err}`))
    $.ui.log(`prompt-cache-control loaded: ${ttl} cache (${ttlSource}), /${COMMAND} opens the table`, { to: 'debug' })

    // the cache's part waits for the first request; this also clears what a previous load left
    $.ui.status(showLimit ? fmtLimit(fiveHour, Date.now()) : undefined)
    spentUsd = 0
    winResetsAt = undefined
    winBase = 0
    activeSessions = 0
    anchor = undefined
    const savedRate = await $.store.get(KEY_CALIB).catch(() => undefined)
    pctPerUsd = typeof savedRate === 'number' && savedRate > 0 ? savedRate : undefined
    // a resumed session, or a restarted process under it, goes on from its saved requests
    sid = await $.session.id().catch(() => '')
    samples = sid ? await restoreSamples($).catch(() => []) : []
    await initStatus($).catch(() => undefined)
    // keepwarm failing to start must not take the meter down with it
    try {
      await keepwarmStart($)
    } catch (err) {
      $.ui.log(`prompt-cache-control: /keepwarm not started: ${err}`, { to: 'debug' })
    }
    timer?.cancel()
    timer = $.clock.every(1000, () => {
      const now = Date.now()
      const { last, advice, left } = current(policy, now)
      // the band counts in minutes from 10 minutes up; the open pane counts seconds, so it redraws each one
      const key = `${advice.kind}|${advice.text}|${left > 0 ? (isPaneOpen ? fmtClock(left) : fmtCountdown(left)) : ''}|${keepwarmStatus(now)?.text ?? ''}|${coldStatus(now) ?? ''}|${showLimit ? fmtLimit(fiveHour, now) ?? '' : ''}|${isPaneOpen && sessionStartedAt ? fmtClock(now - sessionStartedAt) : ''}`
      if (key !== lastKey) {
        lastKey = key
        if (showStatus || showLimit) $.ui.status(statusText(now))
        $.ui.invalidate('ui.render')
      }
      if (wantToast && last && left > 0 && promptTokens(last) >= TOAST_MIN_TOKENS) {
        if (toastedFor !== last.startedAt) {
          toastedFor = last.startedAt
          toastLevel = Infinity
        }
        // the first toast comes at warnSeconds, then 10, 3, 2 and 1 seconds; a late tick skips to the newest one
        const secs = Math.ceil(left / 1000)
        const mark = nextToastMark(secs, policy.warnMs / 1000, toastLevel)
        if (mark !== undefined) {
          toastLevel = mark
          const tail = secs <= COUNTDOWN_MARKS[0] ? 'send a message now' : `send a message to keep ${fmtTokens(promptTokens(last))} tokens warm`
          $.ui.toast(`cache expires in ${secs >= 60 ? fmtClock(left) : `${secs}s`}: ${tail}`)
        }
      }
    })
    return r
  })

  on('session.end', async ($, e, next) => {
    await keepwarmEnd($, e.reason)
    // /clear starts a new conversation in the same process: its cache is a new one
    if (e.reason === 'clear') {
      samples = []
      lastKey = ''
      toastedFor = 0
      observed = undefined
      ttl = baseTtl
      ttlSource = envSource
      await writeStatus($)
      $.ui.invalidate('ui.render')
      return next(e)
    }
    timer?.cancel()
    timer = undefined
    return next(e)
  })

  // the plan windows moved: the 5-hour one goes under the prompt
  on('session.measure', async ($, e, next) => {
    const w = e.rateLimits.find(x => x.kind === 'five_hour')
    if (w) fiveHour = w
    if (showLimit) $.ui.status(statusText(Date.now()))
    return next(e)
  })

  // each main-loop request: what the cache did with it
  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)
    const startedAt = Date.now()
    const r = yield* next(e)
    if (r.usage) {
      await pushSample($, {
        turnId: e.turnId,
        index: e.index,
        model: r.usage.model || e.model,
        startedAt,
        read: r.usage.cache_read_input_tokens,
        write: r.usage.cache_creation_input_tokens,
        fresh: r.usage.input_tokens,
        output: r.usage.output_tokens,
      })
      // autoKeepwarm: a message opens a window when none is running, unless the person turned it off
      if (autoWarm && !userOff && !(deadline > Date.now())) {
        await startWindow($, DEFAULT_WINDOW_MS, every).catch(err => $.ui.log(`prompt-cache-control: autoKeepwarm not started: ${err}`, { to: 'debug' }))
      } else if (renewWarm) {
        await renewWindow($).catch(err => $.ui.log(`prompt-cache-control: keepwarm window not renewed: ${err}`, { to: 'debug' }))
      }
      if (!pinned) {
        // the account can change under a session: a subscription running out of plan usage moves to usage credits
        account = accountOf((await $.session.usage().catch(() => undefined))?.rateLimits ?? [])
        const choice = decideTtl(options.ttl, env, setting, account)
        baseTtl = choice.ttl
        envSource = choice.source
        if (observed === undefined) {
          ttl = baseTtl
          ttlSource = envSource
        }
        const seen = observeTtl(samples[samples.length - 2], samples[samples.length - 1], observed)
        if (seen !== observed) {
          observed = seen
          ttl = seen ?? baseTtl
          ttlSource = `observed from request timing; ${envSource} said ${baseTtl}`
          $.ui.log(`prompt-cache-control: cache lifetime is ${ttl} (${ttlSource})`, { to: 'debug' })
        }
      }
      lastKey = ''
      await writeStatus($)
      if (showStatus || showLimit) $.ui.status(statusText(Date.now()))
      $.ui.invalidate('ui.render')
    }
    return r
  })

  /** the pane as plain lines, for where nothing draws it (Remote Control) */
  function textSummary(now: number): string {
    const { last, advice, left } = current(policy, now)
    const kwi = keepwarmInfo(now)
    const { cold, warm } = coldPrice()
    const isColdNow = coldSince(now) !== undefined
    const price = priceOf(last?.model ?? '')
    const rate = writeRate(last?.model ?? '')
    const breakEven = price && rate ? Math.floor(rate / price[0]) : undefined
    const paid = misses.reduce((a, m) => a + (m.usd ?? 0), 0)
    const counting = !!last && advice.kind !== 'uncached' && advice.kind !== 'off'
    const row = (label: string, value: string) => `${label.padEnd(LABEL_W)}${value}`
    // the engine prefixes the plugin's name to the first line
    const lines = [advice.text]
    if (sessionStartedAt) lines.push(row('session', fmtClock(now - sessionStartedAt)))
    if (counting) lines.push(row('expires in', left > 0 ? fmtClock(left) : '0:00'))
    if (last) {
      lines.push(row('last request', `${pct1(hitRatio(last))} hit`))
    }
    lines.push(row('keepwarm', kwi.stopped ? `stopped: ${kwi.stopped}`
      : kwi.on ? `${fmtDuration(kwi.left)} left · next ping ${kwi.next ?? ''} · every ${fmtDuration(kwi.every)}`
      : kwi.always ? 'off until next session (always)' : 'off (/keepwarm arms 6h)'))
    if (kwi.lastPing) lines.push(row('last ping', `${fmtTokens(kwi.lastPing.read)} read · ${fmtUsd(kwi.lastPing.usd)}`))
    if (breakEven !== undefined) lines.push(row('break-even', `${breakEven} pings = one cold write, ~${fmtDuration(breakEven * kwi.every)} idle`))
    if (last && cold != null) {
      lines.push(row('cold write', `${fmtUsd(cold)}${isColdNow ? ' · cold now: the next message pays it' : ''}` +
        (warm != null ? ` (warm turn ${fmtUsd(warm)})` : '')))
    }
    if (idle) lines.push(row('idle compact', idle.text))
    lines.push(row('guard', guard === 'ask' ? 'ask' : guard === 'refuse' ? 'refuse once' : guard === 'warn' ? 'warn only' : 'off'))
    if (pctPerUsd !== undefined && cold != null && warm != null) {
      lines.push(row('5h window', `≈ ${(cold * pctPerUsd).toFixed(1)}% cold · ${(warm * pctPerUsd).toFixed(1)}% warm (experimental, ${sessionsText()})`))
    }
    lines.push(row('this session', `${misses.length} cold write${misses.length === 1 ? '' : 's'} · ${fmtUsd(paid)}`))
    return lines.join('\n')
  }

  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'settings') {
      await openSettings($)
      return { text: 'cache settings opened' }
    }
    if (arg === 'stop') {
      await $.ui.close({ id: PANE }).catch(() => undefined)
      isPaneOpen = false
      $.ui.invalidate('ui.render')
      return { text: 'cache table closed' }
    }
    // nothing draws the pane under Remote Control: answer in text
    await refreshActive($).catch(() => undefined)
    // the settings may have changed since session start (/reload-plugins does not run it again)
    idle = await readIdleCompact($).catch(() => idle)
    const surfaces = await $.session.surfaces().catch(() => [])
    if (arg === 'text' || surfaces.length === 0) return { text: textSummary(Date.now()) }
    await openPane($)
    const { advice } = current(policy, Date.now())
    return { text: `${ttl} cache (${ttlSource}) · ${advice.text} · /${COMMAND} stop closes` }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === SETTINGS_PANE) {
      isSettingsOpen = false
      $.ui.invalidate('ui.render')
      return next(e)
    }
    if (e.id !== PANE) return next(e)
    isPaneOpen = false
    // the band hides while the pane is open: draw it again now, not at the next countdown tick
    $.ui.invalidate('ui.render')
    return next(e)
  })

  on('ui.press', async ($, e, next) => {
    if (e.plugin !== $.plugin.name || e.requestId !== PANE) return next(e)
    if (e.element === 'close') await $.ui.close({ id: PANE }).catch(() => undefined)
    if (e.element === 'settings') await openSettings($)
    if (e.element === 'kw-start') await startWindow($, DEFAULT_WINDOW_MS, 0)
    if (e.element === 'kw-stop') await stop($, null, true)
    if (e.element === 'idle-reread') {
      idle = await readIdleCompact($).catch(() => idle)
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!showBand || (isPaneOpen && !isSettingsOpen)) return next(e)
    const { last, advice, left } = current(policy, Date.now())
    const { Box, Text, Button } = $.ui.resolve(e)
    const columns = e.viewport?.columns ?? 100
    const color = COLOR[advice.kind]
    // a question card above the prompt: one short row, no button and no gap, so the card keeps the room
    const compact = !!e.props.hasSurvey
    // other mods' rows above the prompt come back from next(e). Ours goes on top, with a gap before theirs,
    // so the order does not hang on which mod the engine loaded first (it differs by install source)
    const rest = await next(e)
    // the desktop draws icons; the terminal keeps words, which read better in a grid of cells
    const icons = e.surface === 'desktop'
    const buttons = [
      icons
        ? <Button key="open" label="📊" plain dimColor onPress={() => openPane($)} />
        : <Button key="open" label="details" onPress={() => openPane($)} />,
      <Button key="settings" label="⚙" plain dimColor onPress={() => openSettings($)} />,
    ]
    const band = (row: RenderChildren) => (
      <Box flexDirection="column">
        {row}
        {rest ? <Box key="rest" flexDirection="column" marginTop={compact ? 0 : 1}>{rest}</Box> : null}
      </Box>
    )

    if (compact) {
      const kw = last ? keepwarmStatus(Date.now()) : null
      const counting = !!last && advice.kind !== 'uncached' && advice.kind !== 'off'
      return band(
        <Box key="cache" flexDirection="row" columnGap={1}>
          <Text bold color={last ? color : undefined} dimColor={!last}>{!last ? '○' : advice.kind === 'warm' ? '●' : advice.kind === 'soon' ? '▲' : advice.kind === 'off' || advice.kind === 'cold' || advice.kind === 'uncached' ? '○' : '✖'}</Text>
          <Text bold color="cyan">cache</Text>
          {last ? <Text bold>{pct1(hitRatio(last))}</Text> : <Text dimColor>{advice.kind === 'off' ? advice.text : 'waiting'}</Text>}
          {counting && <Text bold color={left > 0 ? lifeColor(left, ttl, policy.warnMs) : 'red'}>{`⏱ ${left > 0 ? fmtCountdown(left) : '0:00'}`}</Text>}
          {kw && <Text color={kw.stopped ? 'red' : 'magenta'} wrap="truncate-end">{kw.text}</Text>}
        </Box>,
      )
    }

    // no request yet (new session, /clear, a plugin reload): a placeholder row, so the band does not vanish
    if (!last) {
      return band(
        <Box key="cache" flexDirection="row" columnGap={1}>
          <Text dimColor wrap="truncate-end">{advice.kind === 'off' ? `cache: ${advice.text}` : '○ cache · waiting for the first request'}</Text>
          {buttons}
        </Box>,
      )
    }

    const ratio = hitRatio(last)
    const wide = columns >= 90
    const kw = keepwarmStatus(Date.now())
    const cold = coldStatus(Date.now())
    return band(
      <Box key="cache" flexDirection="row" columnGap={1}>
        <Text bold color={color}>{advice.kind === 'warm' ? '●' : advice.kind === 'soon' ? '▲' : advice.kind === 'off' || advice.kind === 'cold' || advice.kind === 'uncached' ? '○' : '✖'}</Text>
        <Text bold color="cyan">cache</Text>
        <Text color={color}>{bar(ratio, wide ? 10 : 6)}</Text>
        <Text bold>{pct1(ratio)}</Text>
        {!showBreakdown ? null : wide ? (
          <>
            <Text color="green">{`read ${fmtTokens(last.read)}`}</Text>
            <Text color="yellow">{`wrote ${fmtTokens(last.write)}`}</Text>
            <Text color="cyan">{`new ${fmtTokens(last.fresh)}`}</Text>
          </>
        ) : (
          <Text dimColor>{`${fmtTokens(promptTokens(last))} tok`}</Text>
        )}
        {advice.kind !== 'uncached' && advice.kind !== 'off' && (
          <Text bold color={left > 0 ? lifeColor(left, ttl, policy.warnMs) : 'red'}>{left > 0 ? `⏱ ${fmtCountdown(left)}` : '⏱ 0:00'}</Text>
        )}
        {kw && <Text color={kw.stopped ? 'red' : 'magenta'}>{kw.text}</Text>}
        {cold && <Text color="cyan">{cold}</Text>}
        <Text dimColor wrap="truncate-end">{advice.text}</Text>
        {buttons}
      </Box>,
    )
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const width = Math.max(30, e.props.bodyColumns - 1)
    // HTML collapses runs of spaces and trims a text's ends; a no-break space keeps them
    const sp = (t: string) => (e.surface === 'terminal' ? t : t.replace(/ /g, ' '))
    const now = Date.now()
    const { last, advice, left } = current(policy, now)
    const kw = keepwarmStatus(now)
    const all = byTurn(samples)
    const counting = !!last && advice.kind !== 'uncached' && advice.kind !== 'off'
    // the countdown goes green, then yellow, then red as the cache runs out
    const clockColor = counting ? lifeColor(left, ttl, policy.warnMs) : undefined
    const stateColor = advice.kind === 'expired' || advice.kind === 'miss' ? 'red' : (clockColor ?? COLOR[advice.kind])
    const hitColor = (pct: number) => (pct >= 80 ? 'green' : pct >= 40 ? 'yellow' : 'red')
    // solid bars are filled Boxes, not block characters, so HTML draws no seams between cells
    const solid = (key: string, parts: [number, string | undefined][]) => (
      <Box key={key} flexDirection="row" height={1} flexShrink={0}>
        {parts.map(([w, c], i) => (w > 0 ? <Box key={`${key}:${i}`} width={w} height={1} flexShrink={0} backgroundColor={c} /> : null))}
      </Box>
    )
    const cell = (key: string, w: number, text: string, c?: string, bold = false) => (
      <Box key={key} width={w} flexShrink={0} justifyContent="flex-end">
        <Text color={c} bold={bold} dimColor={!c}>{sp(text)}</Text>
      </Box>
    )

    const barW = Math.max(8, Math.min(width - LABEL_W - 10, 32))
    const life = lifeRatio(left, ttl)
    const lifeFilled = Math.round(life * barW)
    const [sr, sw, sn] = last ? segments(last.read, last.write, last.fresh, barW) : [0, 0, 0]
    const rows = all.slice(-Math.max(3, (e.viewport?.rows ?? 24) - 30))
    const icon = advice.kind === 'warm' ? '●' : advice.kind === 'soon' ? '▲' : advice.kind === 'expired' || advice.kind === 'miss' ? '✖' : '○'
    const kwi = keepwarmInfo(now)
    const { tokens, cold, warm } = coldPrice()
    const isColdNow = coldSince(now) !== undefined
    const price = priceOf(last?.model ?? '')
    const rate = writeRate(last?.model ?? '')
    const breakEven = price && rate ? Math.floor(rate / price[0]) : undefined
    const paid = misses.reduce((a, m) => a + (m.usd ?? 0), 0)

    // a section: a title, then label/value rows under it
    const section = (key: string, title: string, children: RenderChildren[]) => (
      <Box key={key} flexDirection="column" marginTop={1}>
        <Text bold color="cyan">{sp(title)}</Text>
        {children}
      </Box>
    )
    // one row: the label dim in a fixed column, the value after it
    const row = (key: string, label: string, ...value: RenderChildren[]) => (
      <Box key={key} flexDirection="row" columnGap={1}>
        <Box width={LABEL_W} flexShrink={0}>
          <Text dimColor>{sp(label)}</Text>
        </Box>
        {value}
      </Box>
    )
    const bar = (key: string, ratio: number, c: string) => {
      const w = Math.max(0, Math.min(barW, Math.round(ratio * barW)))
      return solid(key, [[w, c], [barW - w, 'gray']])
    }

    // same as /keepwarm and /keepwarm off; handled in ui.press like close
    const kwButton = kwi.on
      ? <Button key="kw-stop" label="stop" onPress={() => {}} />
      : <Button key="kw-start" label={`start ${DEFAULT_WINDOW_MS / 3600000}h`} onPress={() => {}} />

    return (
      <Box flexDirection="column">
        <Box key="title" flexDirection="row" columnGap={1}>
          <Text bold color="cyan">{sp('⚡ PROMPT CACHE')}</Text>
          <Text bold color={stateColor}>{sp(`${icon} ${advice.text}`)}</Text>
        </Box>

        {section('cache', 'CACHE', [
          sessionStartedAt ? row('c:session', 'session', <Text key="v" bold>{sp(fmtClock(now - sessionStartedAt))}</Text>) : null,
          row('c:ttl', 'lifetime', <Text key="v" bold>{sp(ttl)}</Text>, <Text key="s" dimColor>{sp(`(${ttlSource})`)}</Text>),
          row('c:left', 'expires in',
            counting ? solid('life', [[lifeFilled, clockColor], [barW - lifeFilled, 'gray']]) : null,
            <Text key="v" bold color={clockColor}>{sp(counting ? (left > 0 ? fmtClock(left) : '0:00') : '--:--')}</Text>),
          last ? row('c:model', 'model', <Text key="v" bold>{sp(last.model)}</Text>) : null,
          last ? row('c:prompt', 'prompt', <Text key="v" bold>{sp(`${fmtTokens(promptTokens(last))} tokens`)}</Text>) : null,
        ])}

        {last ? section('req', 'LAST REQUEST', [
          row('r:hit', 'hit rate', solid('stack', [[sr, 'green'], [sw, 'yellow'], [sn, 'cyan']]),
            <Text key="v" bold color={hitColor(Math.round(hitRatio(last) * 100))}>{sp(pct1(hitRatio(last)))}</Text>),
          row('r:read', 'read', <Text key="v" bold color="green">{sp(`■ ${fmtTokens(last.read)}`)}</Text>, <Text key="s" dimColor>{sp('served by the cache')}</Text>),
          row('r:wrote', 'wrote', <Text key="v" bold color="yellow">{sp(`■ ${fmtTokens(last.write)}`)}</Text>, <Text key="s" dimColor>{sp('new cache entry')}</Text>),
          row('r:new', 'new', <Text key="v" bold color="cyan">{sp(`■ ${fmtTokens(last.fresh)}`)}</Text>, <Text key="s" dimColor>{sp('sent uncached')}</Text>),
        ]) : null}

        {section('kw', 'KEEPWARM', [
          kwi.stopped
            ? row('k:state', 'status', <Text key="v" bold color="red">{sp(`stopped: ${kwi.stopped}`)}</Text>, kwButton)
            : kwi.on
              ? row('k:state', 'window', bar('kwbar', kwi.left / kwi.window, 'magenta'),
                  <Text key="v" bold color="magenta">{sp(`${fmtDuration(kwi.left)} left`)}</Text>, kwButton)
              : row('k:state', 'status', <Text key="v" bold>{sp(kwi.always ? 'off until next session (always)' : 'off')}</Text>, kwButton),
          kwi.on ? row('k:next', 'next ping', <Text key="v" bold>{sp(kwi.next ?? '')}</Text>, <Text key="s" dimColor>{sp(`every ${fmtDuration(kwi.every)}`)}</Text>) : null,
          kwi.lastPing ? row('k:last', 'last ping', <Text key="v" bold>{sp(`${fmtTokens(kwi.lastPing.read)} read · ${fmtUsd(kwi.lastPing.usd)}`)}</Text>) : null,
          breakEven !== undefined ? row('k:be', 'break-even', <Text key="v" bold>{sp(`${breakEven} pings`)}</Text>,
            <Text key="s" dimColor>{sp(`= one cold write, ~${fmtDuration(breakEven * kwi.every)} idle`)}</Text>) : null,
          idle ? row('k:idle', 'idle compact', <Text key="v" bold color={idle.on ? 'red' : undefined}>{sp(idle.text)}</Text>,
            <Button key="idle-reread" label="re-read" onPress={() => {}} />) : null,
        ])}

        {section('cost', 'COST', [
          last && cold != null ? row('$:cold', 'cold write', bar('coldbar', 1, isColdNow ? 'red' : 'yellow'),
            <Text key="v" bold color={isColdNow ? 'red' : 'yellow'}>{sp(fmtUsd(cold))}</Text>,
            <Text key="s" dimColor>{sp(isColdNow ? `cold now: the next message re-writes ${fmtTokens(tokens)}` : `to re-write ${fmtTokens(tokens)}`)}</Text>) : null,
          last && warm != null && cold ? row('$:warm', 'warm turn', bar('warmbar', Math.max(warm / cold, 1 / barW), 'green'),
            <Text key="v" bold color="green">{sp(fmtUsd(warm))}</Text>) : null,
          row('$:guard', 'guard', <Text key="v" bold>{sp(guard === 'ask' ? 'ask' : guard === 'refuse' ? 'refuse once' : guard === 'warn' ? 'warn only' : 'off')}</Text>,
            <Text key="s" dimColor>{sp(`on a cold cache of ${fmtTokens(policy.compactAtTokens)}+ tokens`)}</Text>),
          pctPerUsd !== undefined && cold != null && warm != null
            ? row('$:plan', '5h window', <Text key="v" bold color="magenta">{sp(`≈ ${(cold * pctPerUsd).toFixed(1)}% cold · ${(warm * pctPerUsd).toFixed(1)}% warm`)}</Text>,
                <Text key="s" dimColor>{sp(`🧪 ${pctPerUsd.toFixed(2)}% per $ · ${sessionsText()}`)}</Text>)
            : anchor
              ? row('$:plan', '5h window', <Text key="v" dimColor>{sp(`🧪 calibrating… · ${sessionsText()}`)}</Text>)
              : null,
          row('$:session', 'this session', <Text key="v" bold color={misses.length ? 'red' : undefined}>{sp(`${misses.length} cold write${misses.length === 1 ? '' : 's'} · ${fmtUsd(paid)}`)}</Text>),
        ])}

        {section('turns', 'TURNS', [
          rows.length === 0 ? <Text key="none" dimColor>{sp('no requests yet')}</Text> : <Box key="head" flexDirection="row" columnGap={1}>
            {cell('h:turn', 4, 'turn', 'cyan', true)}
            {cell('h:time', 5, 'time', 'cyan', true)}
            {cell('h:steps', 5, 'steps', 'cyan', true)}
            {cell('h:read', 6, 'read', 'green', true)}
            {cell('h:wrote', 6, 'wrote', 'yellow', true)}
            {cell('h:new', 5, 'new', 'cyan', true)}
            {cell('h:hit', 6, 'hit', 'magenta', true)}
            {cell('h:usd', 6, 'cost', 'cyan', true)}
            {pctPerUsd !== undefined ? cell('h:pct', 7, '5h% 🧪', 'magenta', true) : null}
          </Box>,
          ...rows.map((r, i) => {
            const n = all.length - rows.length + i + 1
            const pct = Math.round(rowRatio(r) * 100)
            const usd = turnUsd(r.turnId)
            return (
              <Box key={`t:${r.turnId}`} flexDirection="row" columnGap={1}>
                {r.turnId.startsWith('keepwarm-') ? cell(`c:turn:${r.turnId}`, 4, '♨')
                  : misses.some(m => m.turnId === r.turnId) ? cell(`c:turn:${r.turnId}`, 4, `❄${n}`, 'cyan', true)
                  : cell(`c:turn:${r.turnId}`, 4, String(n))}
                {cell(`c:time:${r.turnId}`, 5, fmtTimeOfDay(r.startedAt))}
                {cell(`c:steps:${r.turnId}`, 5, String(r.steps))}
                {cell(`c:read:${r.turnId}`, 6, fmtTokens(r.read), 'green')}
                {cell(`c:wrote:${r.turnId}`, 6, fmtTokens(r.write), 'yellow')}
                {cell(`c:new:${r.turnId}`, 5, fmtTokens(r.fresh), 'cyan')}
                {cell(`c:hit:${r.turnId}`, 6, pct1(rowRatio(r)), hitColor(pct), true)}
                {cell(`c:usd:${r.turnId}`, 6, fmtUsd(usd))}
                {pctPerUsd !== undefined ? cell(`c:pct:${r.turnId}`, 7, usd == null ? 'n/a' : `${(usd * pctPerUsd).toFixed(1)}%`, 'magenta') : null}
              </Box>
            )
          }),
        ])}

        <Box key="foot" marginTop={1} flexDirection="row" columnGap={2}>
          {e.surface === 'desktop'
            ? <Button key="settings" label="⚙" plain dimColor onPress={() => {}} />
            : <Button key="settings" label="settings" onPress={() => {}} />}
          <Button key="close" label="close" onPress={() => {}} />
        </Box>
      </Box>
    )
  })

  // /cache settings: each part on or off, kept in the store over the plugin's options
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== SETTINGS_PANE) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const flags: [Exclude<keyof Toggles, 'guard' | 'guardDefault'>, string][] = [
      ['band', 'band above the prompt'],
      ['breakdown', 'read / wrote / new tokens in the band'],
      ['status', 'hit rate and countdown under the prompt'],
      ['limit', '5-hour window under the prompt'],
      ['toast', 'toasts as the cache lapses'],
      ['autoKeepwarm', 'start keepwarm with each message'],
      ['renewKeepwarm', 'each message restarts the keepwarm window'],
    ]
    const changed = JSON.stringify(toggles) !== JSON.stringify(fromOptions)
    return (
      <Box flexDirection="column" rowGap={1}>
        <Text dimColor>What prompt-cache-control shows and does; kept across sessions.</Text>
        {flags.map(([k, label]) => (
          <Box key={`row:${k}`} flexDirection="row" columnGap={1}>
            <Button key={k} label={toggles[k] ? 'on ' : 'off'} variant={toggles[k] ? 'primary' : 'secondary'}
              onPress={() => {
                const t = { ...toggles, [k]: !toggles[k] }
                void saveToggles($, t, choose(t))
              }} />
            <Text dimColor={!toggles[k]}>{label}</Text>
          </Box>
        ))}
        <Box key="row:guard" flexDirection="row" columnGap={1}>
          <Button key="guard" label={toggles.guard} variant={toggles.guard === 'off' ? 'secondary' : 'primary'}
            onPress={() => {
              const t = { ...toggles, guard: nextGuard(toggles.guard) }
              void saveToggles($, t, choose(t))
            }} />
          <Text dimColor={toggles.guard === 'off'}>
            {`cold-cache guard (${toggles.guard === 'ask' ? 'asks: clear, compact or send, or cancel' : toggles.guard === 'refuse' ? 'refuses the first send' : toggles.guard === 'warn' ? 'sends, logs the price' : 'does nothing'})`}
          </Text>
        </Box>
        <Box key="row:guardDefault" flexDirection="row" columnGap={1}>
          <Button key="guardDefault" label={toggles.guardDefault} variant={toggles.guard === 'ask' ? 'primary' : 'secondary'}
            onPress={() => {
              const t = { ...toggles, guardDefault: nextGuardDefault(toggles.guardDefault) }
              void saveToggles($, t, choose(t))
            }} />
          <Text dimColor={toggles.guard !== 'ask'}>{`guard's default answer, first in its question (${GUARD_LABEL[toggles.guardDefault]}${GUARD_COSTLY.has(toggles.guardDefault) ? ', 💸 costly: pays for the whole prompt again' : ''})`}</Text>
        </Box>
        <Box key="foot" flexDirection="row" columnGap={2}>
          {changed ? <Button key="reset" label="reset to options" onPress={() => void saveToggles($, undefined, choose(undefined))} /> : null}
          <Button key="close-settings" label="close" role="dismiss" onPress={() => void $.ui.close({ id: SETTINGS_PANE })} />
        </Box>
      </Box>
    )
  })

  // a message to a cold cache: a question with its price (guard: ask), refused once with its price (refuse), or sent with the price logged (warn)
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin' || typeof e.text !== 'string') return next(e)
    // a message nobody typed here: never a question nobody would see. A [cache: …] line before it says what to do
    const automated = AUTOMATED_ORIGINS.has(e.origin.kind)
    const parsed = automated ? cacheDirective(e.text) : { text: e.text }
    const directive = 'directive' in parsed ? parsed.directive : undefined
    if (directive) e = { ...e, text: parsed.text }
    const now = Date.now()
    const last = samples[samples.length - 1]
    if (!last) return next(e)
    const verdict = guardVerdict({ mode: automated ? 'warn' : guard, coldAt: coldSince(now), tokens: promptTokens(last), minTokens: policy.compactAtTokens, startedAt: last.startedAt, ackedAt })
    if (verdict === 'pass') return next(e)
    if (automated) {
      if (directive === 'clear' || directive === 'compact') {
        $.ui.log(`prompt-cache-control: ${guardText(now)} The ${e.origin.kind} message asked for /${directive} first; then it goes on.`)
        commandThenSend($, directive, e.text, false)
        return { drop: `prompt-cache-control: /${directive} first, as the message asked, then it goes on.` }
      }
      $.ui.log(`prompt-cache-control: ${guardText(now)} Sending the ${e.origin.kind} message anyway${directive === 'send' ? ', as it asked' : ''}; keepwarm will hold the cache for ${fmtDuration(AUTO_WARM_MS)} once it lands.`)
      coldWritePending = true
      return next(e)
    }
    // a slash line is guarded only when it runs a model turn (a skill such as /teletal), not /clear, /compact or /cache
    if (e.text.trimStart().startsWith('/') && !slashRunsTurn(e.text, await $.command.list().catch(() => []))) return next(e)
    if (verdict === 'ask') {
      const text = e.text
      const order = guardOrder(guardDefault)
      const labels = order.map(c => guardLabel(c, guardCosts()))
      const answer = await $.ui
        .ask(`Cold cache: ${guardText(now)} What now?`, { header: 'Cold cache', options: labels })
        .catch(() => undefined)
      const pick = answer === undefined ? undefined : order[labels.indexOf(answer)]
      if (pick === 'send') {
        coldWritePending = true
        return next(e)
      }
      if (pick === 'clear' || pick === 'compact') {
        const command = pick
        commandThenSend($, command, text, true)
        return {
          drop: command === 'clear'
            ? 'prompt-cache-control: /clear first, then your message goes to the fresh conversation.'
            : 'prompt-cache-control: /compact first (it reads the whole conversation once, uncached), then your message goes after the summary.',
        }
      }
      if (answer === undefined) {
        // nobody answered (dismissed, or no one to ask): refuse once, as the refuse mode does
        ackedAt = last.startedAt
        return { drop: `prompt-cache-control: ${guardText(now)} Send it again to pay it, or /clear and start from a note.` }
      }
      // Cancel, a skipped question ("[No preference]") or free text typed under Other
      return { drop: `prompt-cache-control: not sent, the cache stays cold. Your message: ${text}` }
    }
    if (verdict === 'warn') {
      $.ui.log(`prompt-cache-control: ${guardText(now)} Sending anyway; keepwarm will hold the cache for ${fmtDuration(AUTO_WARM_MS)} once it lands.`)
      coldWritePending = true
      return next(e)
    }
    if (verdict === 'resend') {
      ackedAt = 0
      coldWritePending = true
      return next(e)
    }
    ackedAt = last.startedAt
    return { drop: `prompt-cache-control: ${guardText(now)} Send it again to pay it, and keepwarm will then hold the cache for ${fmtDuration(AUTO_WARM_MS)}. Or /clear and start from a note.` }
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId) {
      compacted = true
      await arm($)
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    compacted = false
    if (needTurn) {
      needTurn = false
      await arm($)
    }
    if (e.usage) {
      const usd = usdOf(e.usage, e.usage.model || (samples[samples.length - 1]?.model ?? ''))
      if (usd != null) spentUsd += usd
    }
    await calibrate($).catch(() => undefined)
    const paid = coldWriteOf(e.turnId)
    coldWritePending = false
    if (paid) {
      const rate = writeRate(paid.model)
      const usd = rate == null ? null : (paid.write * rate) / 1e6
      misses.push({ at: paid.startedAt, turnId: paid.turnId, tokens: paid.write, usd })
      // a cold write was just paid: keep it from being paid again today
      if (deadline < Date.now() + AUTO_WARM_MS) {
        await startWindow($, AUTO_WARM_MS, every)
        $.ui.log(`prompt-cache-control: cold write of ${fmtTokens(paid.write)} tokens paid (${fmtUsd(usd)}). Keeping the cache warm for ${fmtDuration(AUTO_WARM_MS)} so it is not paid again today; /keepwarm off to stop.`)
      }
    }
    await arm($)
    return r
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    if (words[0] === 'off') {
      const wasAlways = always
      await stop($, null, true)
      return { text: wasAlways ? 'keepwarm is off, and no longer arms itself at session start' : 'keepwarm is off' }
    }
    if (words[0] === 'always') {
      always = true
      await $.store.set(KEY_ALWAYS, true)
      await startWindow($, DEFAULT_WINDOW_MS, 0)
      return { text: `keepwarm always on: every session starts with a ${fmtDuration(DEFAULT_WINDOW_MS)} window; /keepwarm off turns it off for good` }
    }
    if (!words.length) {
      await startWindow($, DEFAULT_WINDOW_MS, 0)
      return { text: armedText(DEFAULT_WINDOW_MS) }
    }
    if (words[0] === 'status') return { text: statusLine(Date.now()) ?? 'keepwarm is off' }
    const windowMs = parseDuration(words[0])
    if (windowMs == null) return { text: 'keepwarm takes a window such as 6h or 90m, or always, off, or status' }
    let everyMs = 0
    if (words[1] === 'every') {
      const p = parseDuration(words[2] ?? '')
      if (p == null || p < MIN_PING_MS) return { text: 'every takes a period of at least 1m' }
      everyMs = p
    }
    await startWindow($, windowMs, everyMs)
    return { text: armedText(windowMs) }
  })
}

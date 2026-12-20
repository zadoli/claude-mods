// Run with: claude plugin test observability/prompt-cache-control
import { describe, expect, test } from 'claude-code/testing'
import {
  advise,
  lifeColor,
  segments,
  observeTtl,
  decideTtl,
  accountOf,
  nextToastMark,
  bar,
  byTurn,
  fmtClock,
  fmtCountdown,
  fmtTimeOfDay,
  fmtLimit,
  fmtTokens,
  hitRatio,
  isCachingDisabled,
  missReason,
  remainingMs,
  resolveTtl,
  calibRate,
  windowSpend,
  guardVerdict,
  idleCompactState,
  isColdWrite,
  togglesOf,
  mergeToggles,
  nextGuard,
  nextGuardDefault,
  guardOrder,
  statusRecord,
  pidOfStat,
  pidOfSessionRecord,
  slashRunsTurn,
  cacheDirective,
} from '../hooks/cache.ts'
import type { Policy, Sample } from '../hooks/cache.ts'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const T0 = 1_000_000_000_000
const policy: Policy = { ttl: '5m', warnMs: 60_000, compactAtTokens: 100_000 }

const sample = (over: Partial<Sample> = {}): Sample => ({
  turnId: 't1',
  index: 0,
  model: 'claude-sonnet-5-5',
  startedAt: T0,
  read: 80_000,
  write: 1_000,
  fresh: 500,
  output: 300,
  ...over,
})

describe('ttl and switches', () => {
  test('auto follows the environment; the option wins; FORCE_5M beats ENABLE_1H', () => {
    expect(resolveTtl('auto', {})).toBe('5m')
    expect(resolveTtl('auto', { enable1h: '1' })).toBe('1h')
    expect(resolveTtl('auto', { enable1h: '1', force5m: '1' })).toBe('5m')
    expect(resolveTtl('1h', { force5m: '1' })).toBe('1h')
    expect(resolveTtl(undefined, { enable1h: 'true' })).toBe('1h')
  })

  test('DISABLE_PROMPT_CACHING variants are per model family', () => {
    expect(isCachingDisabled('claude-opus-5-5', { disableAll: '1' })).toBe(true)
    expect(isCachingDisabled('claude-opus-5-5', { disableSonnet: '1' })).toBe(false)
    expect(isCachingDisabled('claude-sonnet-5-5', { disableSonnet: '1' })).toBe(true)
    expect(isCachingDisabled('claude-haiku-4-5', { disableHaiku: '1' })).toBe(true)
  })
})

describe('the countdown counts from the start of the request', () => {
  test('remaining time and expiry', () => {
    const s = sample()
    expect(remainingMs(s, '5m', T0 + 100_000)).toBe(200_000)
    expect(remainingMs(s, '1h', T0 + 100_000)).toBe(3_500_000)
    expect(remainingMs(s, '5m', T0 + 400_000)).toBe(0)
  })

  test('a request that touched no cache has no countdown', () => {
    expect(remainingMs(sample({ read: 0, write: 0 }), '5m', T0 + 1000)).toBe(0)
  })

  test('formatting', () => {
    expect(fmtClock(200_000)).toBe('3:20')
    expect(fmtClock(3_500_000)).toBe('58:20')
    expect(fmtClock(3_600_000)).toBe('1:00:00')
    expect(fmtClock(1)).toBe('0:01')
    expect(fmtCountdown(599_000)).toBe('9:59')
    expect(fmtCountdown(600_000)).toBe('10m')
    expect(fmtCountdown(2_159_000)).toBe('35m')
    expect(fmtCountdown(3_900_000)).toBe('1h05m')
    const at = (ms: number) => new Date(T0 + ms).toISOString()
    expect(fmtLimit({ percentUsed: 42, resetsAt: at(2 * 3600_000 + 13 * 60_000) }, T0)).toBe('5h 42% · reset 2h13m')
    expect(fmtLimit({ percentUsed: 7.5, resetsAt: at(59 * 60_000 + 1) }, T0)).toBe('5h 7.5% · reset 1h00m')
    expect(fmtLimit({ percentUsed: 7, resetsAt: at(-1) }, T0)).toBeUndefined()
    expect(fmtLimit({ percentUsed: 7 }, T0)).toBe('5h 7%')
    expect(fmtLimit(undefined, T0)).toBeUndefined()
    expect(fmtTokens(950)).toBe('950')
    expect(fmtTokens(84_200)).toBe('84.2k')
    expect(fmtTokens(182_000)).toBe('182k')
    expect(fmtTokens(1_200_000)).toBe('1.2M')
    expect(bar(0.5, 10)).toBe('█████░░░░░')
    expect(Math.round(hitRatio(sample()) * 1000)).toBe(982)
  })
})

describe('advice', () => {
  test('warm, then soon, then expired', () => {
    const s = sample()
    expect(advise(s, undefined, policy, T0 + 10_000, false).kind).toBe('warm')
    expect(advise(s, undefined, policy, T0 + 250_000, false).kind).toBe('soon')
    expect(advise(s, undefined, policy, T0 + 300_000, false).kind).toBe('expired')
  })

  test('an expired large context suggests /compact, a small one says keep going', () => {
    const big = advise(sample({ read: 150_000 }), undefined, policy, T0 + 400_000, false)
    expect(big.text).toContain('/compact')
    const small = advise(sample({ read: 5_000, write: 100, fresh: 50 }), undefined, policy, T0 + 400_000, false)
    expect(small.text).toContain('keep going')
    expect(small.text).not.toContain('/compact')
  })

  test('the 1h cache stays warm where the 5m one has lapsed', () => {
    const s = sample()
    expect(advise(s, undefined, { ...policy, ttl: '1h' }, T0 + 1_000_000, false).kind).toBe('warm')
  })

  test('off, cold and uncached', () => {
    expect(advise(sample(), undefined, policy, T0, true).kind).toBe('off')
    expect(advise(undefined, undefined, policy, T0, false).kind).toBe('cold')
    expect(advise(sample({ read: 0, write: 0, fresh: 900 }), undefined, policy, T0, false).kind).toBe('uncached')
  })
})

describe('misses', () => {
  const prev = sample({ read: 50_000, write: 1_000, fresh: 200 })

  test('names the cause', () => {
    const wrote = { read: 0, write: 52_000, fresh: 300 }
    expect(missReason(prev, sample({ ...wrote, model: 'claude-opus-5-5', startedAt: T0 + 20_000 }), '5m')).toContain('model changed')
    expect(missReason(prev, sample({ ...wrote, startedAt: T0 + 400_000 }), '5m')).toContain('had lapsed')
    expect(missReason(prev, sample({ ...wrote, startedAt: T0 + 20_000 }), '5m')).toContain('prefix changed')
  })

  test('a hit, a first request and a /compact are not misses', () => {
    expect(missReason(prev, sample({ read: 51_000, write: 400, fresh: 100 }), '5m')).toBeUndefined()
    expect(missReason(undefined, sample(), '5m')).toBeUndefined()
    expect(missReason(prev, sample({ read: 0, write: 8_000, fresh: 100 }), '5m')).toBeUndefined()
  })

  test('advise reports a miss while the entry is still live', () => {
    const cur = sample({ read: 0, write: 52_000, fresh: 300, startedAt: T0 + 20_000 })
    const a = advise(cur, prev, policy, T0 + 30_000, false)
    expect(a.kind).toBe('miss')
    expect(a.text).toContain('prefix changed')
  })
})

describe('per-turn rows', () => {
  test('requests of one turn are summed', () => {
    const rows = byTurn([
      sample({ turnId: 'a', index: 0, read: 10, write: 5, fresh: 1 }),
      sample({ turnId: 'a', index: 1, read: 15, write: 0, fresh: 2 }),
      sample({ turnId: 'b', index: 0, read: 20, write: 0, fresh: 3 }),
    ])
    expect(rows.length).toBe(2)
    expect(rows[0]).toEqual(expect.objectContaining({ turnId: 'a', steps: 2, read: 25, write: 5, fresh: 3 }))
    expect(rows[1].steps).toBe(1)
  })

  test('a turn starts when its first request did', () => {
    const rows = byTurn([
      sample({ turnId: 'a', index: 0, startedAt: 1_000 }),
      sample({ turnId: 'a', index: 1, startedAt: 5_000 }),
    ])
    expect(rows[0].startedAt).toBe(1_000)
  })

  test('time of day is local hours and minutes', () => {
    expect(fmtTimeOfDay(new Date(2026, 9, 28, 9, 5, 59).getTime())).toBe('09:05')
  })
})

// The module end to end: a main-loop request feeds the band, a subagent's does not.
type Calls = { status: (string | undefined)[]; logs: string[] }

function fakeEngine(on: On, env: Record<string, string>, calls: Calls, cache = { read: 80_000, write: 1_000 }, limits: { kind: string; percentUsed: number }[] = []) {
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: limits } }) as never)
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('session.end', async () => ({ sessionId: 's1' }) as never)
  on('env.get', ($, e) => ({ value: env[e.name] }))
  on('command.register', () => ({ value: undefined }) as never)
  on('clock.every', () => ({ value: undefined }) as never)
  on('ui.open', () => ({ value: undefined }) as never)
  on('ui.close', () => ({ value: undefined }) as never)
  on('ui.invalidate', () => ({ value: undefined }) as never)
  on('ui.toast', () => ({ value: undefined }))
  // the engine's own row above the prompt: nothing
  on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  on('ui.log', ($, e) => {
    calls.logs.push(String((e as { text: unknown }).text))
    return { value: undefined }
  })
  on('ui.status', ($, e) => {
    calls.status.push((e as { text?: string }).text)
    return { value: undefined }
  })
  on('turn.step', async function* ($, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: 'end_turn',
      usage: { model: 'claude-sonnet-5-5', input_tokens: 300, output_tokens: 50, cache_read_input_tokens: cache.read, cache_creation_input_tokens: cache.write },
    } as never
  })
}

async function step($: Engine, over: { turnId?: string; index?: number; agentId?: string } = {}) {
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 3, ...over } as never)
  for (;;) {
    const n = await stream.next()
    if (n.done) return n.value
  }
}

/** session s1 with a store held in a Map, so a second session.start sees what the first saved */
function memStore(on: On, store = new Map<string, unknown>()) {
  on('session.id', () => ({ value: 's1' }) as never)
  on('store.get', ($, e) => ({ value: store.get((e as { key: string }).key) }) as never)
  on('store.set', ($, e) => (store.set((e as { key: string }).key, (e as { value: unknown }).value), { value: undefined }) as never)
  on('store.delete', ($, e) => (store.delete((e as { key: string }).key), { value: undefined }) as never)
  on('store.keys', () => ({ value: [...store.keys()] }) as never)
  return store
}

const BAND = { hasSurvey: false } as never
const band = ($: Engine) => $.ui.mount({ plugin: 'prompt-cache-control', surface: 'terminal', component: 'AbovePrompt', props: BAND })

describe('the band', () => {
  test('shows nothing before the first request, then the hit rate and the countdown', { options: { status: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)

    expect(calls.status.filter(Boolean)).toEqual([])
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /98\.4%/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /read 80k/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /wrote 1k/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /new 300/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^warm/ })).toBeDefined()
    await ui.unmount()
    expect(calls.status.at(-1)).toMatch(/^cache 98\.4% · [45]:\d\d$/)
  })

  test('a question card above the prompt shrinks the band to one row without the button', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const mount = () => $.ui.mount({ plugin: 'prompt-cache-control', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: true } as never })

    let ui = await mount()
    expect(await ui.find({ type: 'Text', text: /waiting/ })).toBeDefined()
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    await ui.unmount()

    await step($)
    ui = await mount()
    expect(await ui.find({ type: 'Text', text: /98\.4%/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /⏱ [45]:\d\d/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /read 80k|^warm/ })).toBeUndefined()
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    await ui.unmount()
  })

  test('a restart under the same session keeps the last request, not "waiting for the first request"', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    memStore(on)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /98\.4%/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /waiting for the first request/ })).toBeUndefined()
    await ui.unmount()
  })

  test('the keepwarm segment counts the pings in the window from the saved samples', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    const now = Date.now()
    const req = (turnId: string, startedAt: number) => ({ turnId, index: 0, model: 'claude-sonnet-5-5', startedAt, read: 80_000, write: 100, fresh: 300, output: 5 })
    memStore(on, new Map<string, unknown>([
      ['keepwarm.deadline:s1', now + 5 * 3600_000],
      // a ping from before this window, then a turn and two pings in it
      ['samples:s1', { at: now, samples: [req('keepwarm-1', now - 3 * 3600_000), req('t1', now - 30 * 60_000), req('keepwarm-2', now - 20 * 60_000), req('keepwarm-3', now - 60_000)] }],
    ]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /· 2 pings$/ })).toBeDefined()
    await ui.unmount()
  })

  test('a restart names the ping the window missed while the process was down', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    const now = Date.now()
    memStore(on, new Map<string, unknown>([
      ['keepwarm.deadline:s1', now + 3 * 3600_000],
      ['keepwarm.start:s1', now - 3 * 3600_000],
      ['samples:s1', { at: now, samples: [{ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', startedAt: now - 2 * 3600_000, read: 80_000, write: 100, fresh: 300, output: 5 }] }],
    ]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /cold, missed the \d\d:\d\d ping/ })).toBeDefined()
    await ui.unmount()
    expect(calls.logs.join('\n')).toMatch(/keepwarm missed the \d\d:\d\d ping/)
  })

  test('a restart inside a live window on a warm cache pings on without a turn', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    // a subscription: the 1h cache
    fakeEngine(on, {}, calls, undefined, [{ kind: 'five_hour', percentUsed: 10 }])
    const delays: number[] = []
    on('clock.after', ($, e) => (delays.push((e as { ms: number }).ms), { value: { cancel: () => {} } }) as never)
    const now = Date.now()
    memStore(on, new Map<string, unknown>([
      ['keepwarm.deadline:s1', now + 3 * 3600_000],
      ['keepwarm.start:s1', now - 3 * 3600_000],
      // the last ping went out 35 minutes ago: the next is due in 15 (50m period on the 1h cache)
      ['samples:s1', { at: now, samples: [{ turnId: 'keepwarm-1', index: 0, model: 'claude-sonnet-5-5', startedAt: now - 35 * 60_000, read: 80_000, write: 100, fresh: 300, output: 5 }] }],
    ]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ping = delays.at(-1) ?? 0
    expect(ping).toBeGreaterThan(14 * 60_000)
    expect(ping).toBeLessThanOrEqual(15 * 60_000)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /ping 1[45]m/ })).toBeDefined()
    await ui.unmount()
  })

  test('other sessions keep their last request for a year, so the guard knows a resume weeks later is cold', { options: { guard: 'refuse' } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    const now = Date.now()
    const day = 24 * 3600_000
    const req = (startedAt: number) => ({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', startedAt, read: 300_000, write: 100, fresh: 300, output: 5 })
    const store = memStore(on, new Map<string, unknown>([
      ['samples:fresh', { at: now - day, samples: [req(now - day - 2), req(now - day - 1)] }],
      ['samples:week', { at: now - 10 * day, samples: [req(now - 10 * day - 2), req(now - 10 * day - 1)] }],
      ['samples:ancient', { at: now - 400 * day, samples: [req(now - 400 * day)] }],
      // this session's own, left 15 days ago and trimmed by another session meanwhile
      ['samples:s1', { at: now - 15 * day, samples: [req(now - 15 * day)] }],
    ]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect((store.get('samples:fresh') as { samples: unknown[] }).samples).toHaveLength(2)
    expect(store.get('samples:week')).toEqual({ at: now - 10 * day, samples: [req(now - 10 * day - 1)] })
    expect(store.has('samples:ancient')).toBe(false)
    const r = (await $.prompt.submit({ text: 'folytassuk', origin: { kind: 'user' } } as never)) as { drop?: string }
    expect(r.drop).toMatch(/Send it again to pay it/)
  })

  const coldSetup = (on: On) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    const timers: number[] = []
    on('clock.after', ($, e) => (timers.push((e as { ms: number }).ms), { value: { cancel: () => {} } }) as never)
    on('prompt.submit', ($, e) => ({ text: (e as { text: string }).text }) as never)
    const now = Date.now()
    memStore(on, new Map<string, unknown>([
      ['samples:s1', { at: now - 2 * 3600_000, samples: [{ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', startedAt: now - 2 * 3600_000, read: 300_000, write: 100, fresh: 300, output: 5 }] }],
    ]))
    return { calls, timers }
  }

  test("another session's message to a cold cache is sent without a question, the price logged", async ($, on) => {
    const { calls } = coldSetup(on)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const r = (await $.prompt.submit({ text: 'Another Claude session sent a message:\n[cache: send]\nszia', origin: { kind: 'peer' } } as never)) as { drop?: string; text?: string }
    expect(r.drop).toBeUndefined()
    expect(r.text).toBe('Another Claude session sent a message:\nszia')
    expect(calls.logs.join('\n')).toMatch(/Sending the peer message anyway/)
  })

  test('a channel message with [cache: clear] is dropped, /clear runs, then it goes on', async ($, on) => {
    const { timers } = coldSetup(on)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const r = (await $.prompt.submit({ text: '<channel source="slack">\n[cache: clear]\nmi a helyzet?', origin: { kind: 'channel', server: 'slack' } } as never)) as { drop?: string }
    expect(r.drop).toMatch(/\/clear first, as the message asked/)
    expect(timers).toContain(300)
  })

  test("a typed prompt keeps the guard's question, and its [cache: …] line means nothing", async ($, on) => {
    coldSetup(on)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    // nobody answers the question in a test: the guard refuses once, as it does unanswered
    const r = (await $.prompt.submit({ text: '[cache: send]\nfolytassuk', origin: { kind: 'composer' } } as never)) as { drop?: string }
    expect(r.drop).toMatch(/Send it again to pay it/)
  })

  test('a restarted process that has nothing to fork keeps the window and waits for a turn', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls, undefined, [{ kind: 'five_hour', percentUsed: 10 }])
    // the first timer (the due ping) fires at once, later ones wait
    let timers = 0
    on('clock.after', () => (++timers === 1 ? { value: undefined } : new Promise(() => {})) as never)
    let forks = 0
    on('model.fork', () => (forks++, { value: { isAnswered: false, reason: 'nothing-to-fork' } }) as never)
    const now = Date.now()
    const store = memStore(on, new Map<string, unknown>([
      ['keepwarm.deadline:s1', now + 3 * 3600_000],
      ['keepwarm.start:s1', now - 3 * 3600_000],
      // the last request 55 minutes ago on the 1h cache: the ping is due, the cache still warm
      ['samples:s1', { at: now, samples: [{ turnId: 't0', index: 0, model: 'claude-sonnet-5-5', startedAt: now - 55 * 60_000, read: 80_000, write: 100, fresh: 300, output: 5 }] }],
    ]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    // clock.after returned at once, so its callback, the ping, has run
    await new Promise(r => setTimeout(r, 50))
    expect(forks).toBe(1)
    expect(store.get('keepwarm.deadline:s1')).toBe(now + 3 * 3600_000)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /waiting for a turn/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /stopped/ })).toBeUndefined()
    await ui.unmount()
    expect(timers).toBeGreaterThan(1)
  })

  test('a window opened on an already cold cache missed no ping', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    const now = Date.now()
    memStore(on, new Map<string, unknown>([
      ['keepwarm.deadline:s1', now + 3 * 3600_000],
      ['keepwarm.start:s1', now - 10 * 60_000],
      ['samples:s1', { at: now, samples: [{ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', startedAt: now - 2 * 3600_000, read: 80_000, write: 100, fresh: 300, output: 5 }] }],
    ]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /· cold$/ })).toBeDefined()
    await ui.unmount()
    expect(calls.logs.join('\n')).not.toContain('missed')
  })

  test('the 5-hour window goes under the prompt, after the cache entry when that is on', { options: { status: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    const resetsAt = new Date(Date.now() + 2 * 3600_000 + 13 * 60_000 + 30_000).toISOString()
    fakeEngine(on, {}, calls, undefined, [{ kind: 'five_hour', percentUsed: 42, resetsAt } as never])
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.status.at(-1)).toBe('5h 42% · reset 2h14m')
    await step($)
    expect(calls.status.at(-1)).toMatch(/^cache 98\.4% · (59m|1h00m) · 5h 42% · reset 2h1[34]m$/)
  })

  test('the limit option turns the 5-hour window off', { options: { limit: false } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls, undefined, [{ kind: 'five_hour', percentUsed: 42, resetsAt: new Date(Date.now() + 3600_000).toISOString() } as never])
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    expect(calls.status.filter(Boolean)).toEqual([])
  })

  test('autoKeepwarm opens a window with the first message, not before and not by default', { options: { autoKeepwarm: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    memStore(on)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    let ui = await band($)
    expect(await ui.find({ type: 'Text', text: /keepwarm/ })).toBeUndefined()
    await ui.unmount()
    await step($)
    ui = await band($)
    expect(await ui.find({ type: 'Text', text: /^♨ keepwarm 6h00m/ })).toBeDefined()
    await ui.unmount()
  })

  test('renewKeepwarm: a message restarts the running window at its length; off, the window keeps its end', { options: { renewKeepwarm: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    const now = Date.now()
    // a 6h window opened 5 hours ago: 1h left
    const store = memStore(on, new Map<string, unknown>([
      ['keepwarm.deadline:s1', now + 3600_000],
      ['keepwarm.start:s1', now - 5 * 3600_000],
    ]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const end = store.get('keepwarm.deadline:s1') as number
    expect(end - Date.now()).toBeGreaterThan(6 * 3600_000 - 5000)
    expect(end - Date.now()).toBeLessThanOrEqual(6 * 3600_000)
    expect(store.get('keepwarm.start:s1') as number).toBeGreaterThanOrEqual(now)
  })

  test('without renewKeepwarm a message leaves the window end where it was', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    const now = Date.now()
    const store = memStore(on, new Map<string, unknown>([
      ['keepwarm.deadline:s1', now + 3600_000],
      ['keepwarm.start:s1', now - 5 * 3600_000],
    ]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    expect(store.get('keepwarm.deadline:s1')).toBe(now + 3600_000)
  })

  test('without autoKeepwarm a message leaves keepwarm off', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    memStore(on)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /keepwarm/ })).toBeUndefined()
    await ui.unmount()
  })

  test('autoKeepwarm leaves keepwarm off once the person stops it', { options: { autoKeepwarm: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('clock.after', () => ({ value: { cancel: () => {} } }) as never)
    memStore(on)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const pane = await $.ui.mount({ plugin: 'prompt-cache-control', surface: 'terminal', component: 'Pane', requestId: 'cache', props: { bodyColumns: 70 } } as never)
    await pane.press({ key: 'kw-stop' })
    await pane.unmount()
    await step($, { turnId: 't2' })
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /keepwarm/ })).toBeUndefined()
    await ui.unmount()
  })

  test('a subagent request is not the main loop and leaves the meter alone', { options: { status: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($, { agentId: 'agent-1' })
    expect(calls.status.filter(t => t?.includes('%'))).toEqual([])
    await step($)
    expect(calls.status.filter(t => t?.includes('%')).length).toBe(1)
  })

  test('ENABLE_PROMPT_CACHING_1H makes the lifetime an hour; the option beats the environment', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { ENABLE_PROMPT_CACHING_1H: '1' }, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('1h cache (ENABLE_PROMPT_CACHING_1H)')
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /⏱ (59m|1h00m)/ })).toBeDefined()
    await ui.unmount()
  })

  test('a Claude subscription defaults to an hour, usage credits to five minutes', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls, undefined, [{ kind: 'five_hour', percentUsed: 12 }])
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('1h cache (Claude subscription default)')
  })

  test('CLAUDE_CODE_PROMPT_CACHE_TTL beats the subscription default', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' }, calls, undefined, [{ kind: 'five_hour', percentUsed: 12 }])
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('5m cache (CLAUDE_CODE_PROMPT_CACHE_TTL)')
  })

  test('the ttl option beats the environment', { options: { ttl: '5m' } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { ENABLE_PROMPT_CACHING_1H: '1' }, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('5m cache (the ttl option)')
  })

  test('before the first request the band shows a placeholder, not nothing', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /waiting for the first request/ })).toBeDefined()
    await ui.unmount()
  })

  test('a request that touched no cache shows no countdown', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls, { read: 0, write: 0 })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /not cached/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /⏱/ })).toBeUndefined()
    await ui.unmount()
  })

  test('DISABLE_PROMPT_CACHING says so instead of a countdown', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { DISABLE_PROMPT_CACHING: '1' }, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /prompt caching is off/ })).toBeDefined()
    await ui.unmount()

    // after a request the band still shows no countdown
    await step($)
    const after = await band($)
    expect(await after.find({ type: 'Text', text: /⏱/ })).toBeUndefined()
    await after.unmount()
  })
})

describe('pane helpers', () => {
  test('the countdown is green, then yellow below 40%, then red from the warning threshold', () => {
    expect(lifeColor(250_000, '5m', 60_000)).toBe('green')
    expect(lifeColor(110_000, '5m', 60_000)).toBe('yellow')
    expect(lifeColor(60_000, '5m', 60_000)).toBe('red')
    expect(lifeColor(5_000, '1h', 60_000)).toBe('red')
    expect(lifeColor(1_800_000, '1h', 60_000)).toBe('green')
  })
  test('segments sum to the width and keep small parts visible', () => {
    const s = segments(113_000, 4_000, 2, 48)
    expect(s[0] + s[1] + s[2]).toBe(48)
    expect(s[2]).toBeGreaterThanOrEqual(1)
    expect(segments(0, 0, 0, 48)).toEqual([0, 0, 0])
  })
})

describe('countdown toasts', () => {
  test('fires at the threshold, then 10, 3, 2 and 1 seconds, once each', () => {
    let level = Infinity
    const fired: number[] = []
    for (let secs = 70; secs >= 1; secs--) {
      const m = nextToastMark(secs, 60, level)
      if (m !== undefined) {
        fired.push(secs)
        level = m
      }
    }
    expect(fired).toEqual([60, 10, 3, 2, 1])
  })
  test('a stalled clock skips to the newest mark; a short warning drops the early ones', () => {
    expect(nextToastMark(2, 60, Infinity)).toBe(2)
    expect(nextToastMark(2, 60, 2)).toBeUndefined()
    expect(nextToastMark(5, 5, Infinity)).toBe(5)
    expect(nextToastMark(30, 5, Infinity)).toBeUndefined()
  })
})

describe('observed lifetime', () => {
  const prev = sample({ startedAt: T0 })
  const MIN = 60_000
  test('a hit more than 5 minutes later proves the 1-hour lifetime and sticks', () => {
    const hit = sample({ startedAt: T0 + 20 * MIN, read: 80_000, write: 500 })
    expect(observeTtl(prev, hit, undefined)).toBe('1h')
    const miss = sample({ startedAt: T0 + 40 * MIN, read: 0, write: 81_000 })
    expect(observeTtl(hit, miss, '1h')).toBe('1h')
  })
  test('a miss 5 minutes to an hour later says 5 minutes; a later hit overrules it', () => {
    const miss = sample({ startedAt: T0 + 7 * MIN, read: 0, write: 81_000 })
    expect(observeTtl(prev, miss, undefined)).toBe('5m')
    const hit = sample({ startedAt: T0 + 20 * MIN, read: 80_000, write: 500 })
    expect(observeTtl(miss, hit, '5m')).toBe('1h')
  })
  test('says nothing inside 5 minutes, across a model change, after /compact, or when nothing was cached', () => {
    expect(observeTtl(prev, sample({ startedAt: T0 + 2 * MIN, read: 0, write: 81_000 }), undefined)).toBeUndefined()
    expect(observeTtl(prev, sample({ startedAt: T0 + 20 * MIN, model: 'claude-opus-5-5', read: 0, write: 81_000 }), undefined)).toBeUndefined()
    expect(observeTtl(prev, sample({ startedAt: T0 + 20 * MIN, read: 0, write: 5_000, fresh: 100 }), undefined)).toBeUndefined()
    expect(observeTtl(sample({ read: 0, write: 0 }), sample({ startedAt: T0 + 20 * MIN }), undefined)).toBeUndefined()
    expect(observeTtl(prev, sample({ startedAt: T0 + 2 * MIN, read: 80_000 }), undefined)).toBeUndefined()
  })
})

describe('which lifetime Claude Code asks for', () => {
  test('follows the documented order: force 5m, CLAUDE_CODE_PROMPT_CACHE_TTL, setting, ENABLE_1H, account', () => {
    expect(decideTtl('auto', { force5m: '1', ttlVar: '1h' }, '1h', 'subscription').ttl).toBe('5m')
    expect(decideTtl('auto', { ttlVar: '5m', enable1h: '1' }, '1h', 'subscription')).toEqual({ ttl: '5m', source: 'CLAUDE_CODE_PROMPT_CACHE_TTL' })
    expect(decideTtl('auto', { enable1h: '1' }, '5m', 'other')).toEqual({ ttl: '5m', source: 'the promptCacheTtl setting' })
    expect(decideTtl('auto', { enable1h: '1' }, undefined, 'other').ttl).toBe('1h')
    expect(decideTtl('auto', {}, 'junk', 'subscription')).toEqual({ ttl: '1h', source: 'Claude subscription default' })
    expect(decideTtl('auto', {}, undefined, 'credits').ttl).toBe('5m')
    expect(decideTtl('auto', {}, undefined, 'other').ttl).toBe('5m')
    expect(decideTtl('1h', { force5m: '1' }, '5m', 'other').ttl).toBe('1h')
  })
  test('the account comes from the plan windows the last response reported', () => {
    expect(accountOf([])).toBe('other')
    expect(accountOf([{ kind: 'spend_limit', percentUsed: 10 }])).toBe('other')
    expect(accountOf([{ kind: 'five_hour', percentUsed: 20 }, { kind: 'seven_day', percentUsed: 5 }])).toBe('subscription')
    expect(accountOf([{ kind: 'five_hour', percentUsed: 100 }])).toBe('credits')
  })
})


describe('the cold-cache guard', () => {
  test('refuse drops the first message to a big cold cache and lets the resend through; warn only logs', () => {
    const big = { coldAt: T0, tokens: 120_000, minTokens: policy.compactAtTokens, startedAt: T0 - 1 }
    expect(guardVerdict({ ...big, mode: 'refuse', ackedAt: 0 })).toBe('drop')
    expect(guardVerdict({ ...big, mode: 'refuse', ackedAt: T0 - 1 })).toBe('resend')
    expect(guardVerdict({ ...big, mode: 'warn', ackedAt: 0 })).toBe('warn')
    expect(guardVerdict({ ...big, mode: 'ask', ackedAt: 0 })).toBe('ask')
    expect(guardVerdict({ ...big, mode: 'ask', ackedAt: T0 - 1 })).toBe('resend')
    expect(guardVerdict({ ...big, tokens: 81_000, mode: 'ask', ackedAt: 0 })).toBe('pass')
    expect(guardVerdict({ ...big, mode: 'off', ackedAt: 0 })).toBe('pass')
    expect(guardVerdict({ ...big, coldAt: undefined, mode: 'refuse', ackedAt: 0 })).toBe('pass')
    expect(guardVerdict({ ...big, tokens: 81_000, mode: 'refuse', ackedAt: 0 })).toBe('pass')
  })
})

describe('idle compaction', () => {
  test('on only when the flag says compact and nothing turns it off; the env var moves the minimum, floored at 100k', () => {
    const base = { flagMode: 'compact', idleSetting: undefined, autoCompact: undefined, disableEnv: undefined, minEnv: undefined }
    expect(idleCompactState(base)).toMatchObject({ on: true, minTokens: 200_000 })
    expect(idleCompactState({ ...base, minEnv: '50000' }).minTokens).toBe(100_000)
    expect(idleCompactState({ ...base, minEnv: '300000' }).minTokens).toBe(300_000)
    expect(idleCompactState({ ...base, flagMode: 'off' }).on).toBe(false)
    expect(idleCompactState({ ...base, flagMode: undefined }).text).toMatch(/unknown/)
    expect(idleCompactState({ ...base, flagMode: 'log' }).on).toBe(false)
    expect(idleCompactState({ ...base, idleSetting: false }).text).toMatch(/idleCompaction/)
    expect(idleCompactState({ ...base, autoCompact: false }).on).toBe(false)
    expect(idleCompactState({ ...base, disableEnv: '1' }).on).toBe(false)
  })

  test('compact_on_return is rolled out too, so the setting that turns it off is the reason shown', () => {
    const ret = { flagMode: 'compact_on_return', idleSetting: undefined, autoCompact: undefined, disableEnv: undefined, minEnv: undefined }
    expect(idleCompactState(ret)).toMatchObject({ on: true, text: expect.stringMatching(/on return/) })
    expect(idleCompactState({ ...ret, idleSetting: false }).text).toBe('off (idleCompaction: false)')
    expect(idleCompactState({ ...ret, flagMode: 'off' }).text).toBe('off (not rolled out)')
    expect(idleCompactState({ ...ret, flagMode: 'something_new' }).text).toMatch(/unknown.*something_new/)
  })
})

describe('cold writes', () => {
  test('half the previous prompt re-written counts; small prompts and normal growth do not', () => {
    expect(isColdWrite(200_000, 190_000, false)).toBe(true)
    expect(isColdWrite(200_000, 8_000, false)).toBe(false)
    expect(isColdWrite(10_000, 10_000, false)).toBe(false)
    expect(isColdWrite(200_000, 0, true)).toBe(true)
  })
})

describe('the pane', () => {
  // the desktop draws spaces as no-break spaces, so the patterns match any one character there
  for (const surface of ['terminal', 'desktop'] as const) {
    test(`draws its sections with labels on the ${surface}`, async ($, on) => {
      const calls: Calls = { status: [], logs: [] }
      fakeEngine(on, {}, calls)
      await $.session.start({ cwd: '/repo', surface, isInteractive: true } as never)
      await step($)
      const ui = await $.ui.mount({ plugin: 'prompt-cache-control', surface, component: 'Pane', requestId: 'cache', props: { bodyColumns: 70 } } as never)
      for (const text of [/CACHE/, /LAST.REQUEST/, /KEEPWARM/, /COST/, /TURNS/, /hit.rate/, /cold.write/, /98\.4%/, /^cost$/, /^\$0\.0\d$/]) {
        expect(await ui.find({ type: 'Text', text })).toBeDefined()
      }
      await ui.unmount()
    })
  }

  test('the keepwarm button starts and stops the window', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('store.set', () => ({ value: undefined }) as never)
    on('store.delete', () => ({ value: undefined }) as never)
    on('clock.after', () => ({ value: undefined }) as never)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    // fakeEngine swallows ui.invalidate: mount afresh to see each press
    const pane = () => $.ui.mount({ plugin: 'prompt-cache-control', surface: 'terminal', component: 'Pane', requestId: 'cache', props: { bodyColumns: 70 } } as never)
    let ui = await pane()
    expect(await ui.find({ type: 'Text', text: 'off' })).toBeDefined()
    await ui.press({ key: 'kw-start' })
    await ui.unmount()
    ui = await pane()
    expect(await ui.find({ type: 'Text', text: /6h00m left/ })).toBeDefined()
    await ui.press({ key: 'kw-stop' })
    await ui.unmount()
    ui = await pane()
    expect(await ui.find({ type: 'Text', text: 'off' })).toBeDefined()
    await ui.unmount()
  })
})

describe('plan window estimate (experimental)', () => {
  test('percent per dollar once the window moved half a percent', () => {
    expect(calibRate(10, 1, 12, 3)).toBe(1)
    expect(calibRate(10, 1, 10.4, 3)).toBeUndefined()
    expect(calibRate(10, 1, 11, 1)).toBeUndefined()
  })

  test('sums every session in the window, counts the recent ones, drops other windows', () => {
    const r = windowSpend(
      [
        ['spend:a', { resetsAt: 'W', usd: 2, at: T0 }],
        ['spend:b', { resetsAt: 'W', usd: 1.5, at: T0 - 20 * 60_000 }],
        ['spend:c', { resetsAt: 'old', usd: 9, at: T0 }],
        ['spend:d', null],
      ],
      'W',
      T0,
    )
    expect(r).toEqual({ usd: 3.5, active: 1, stale: ['spend:c', 'spend:d'] })
  })
})

describe('settings toggles', () => {
  test('the options give the defaults, as each option reads them', () => {
    expect(togglesOf({})).toEqual({ band: true, breakdown: true, status: false, limit: true, toast: true, autoKeepwarm: false, renewKeepwarm: false, guard: 'ask', guardDefault: 'clear' })
    expect(togglesOf({ band: false, status: true, guard: 'warn' })).toMatchObject({ band: false, status: true, guard: 'warn' })
  })

  test('stored choices win over the options; a value of the wrong kind is dropped', () => {
    const base = togglesOf({})
    expect(mergeToggles(base, undefined)).toEqual(base)
    expect(mergeToggles(base, { band: false, limit: 'no', guard: 'off', extra: 1 })).toEqual({ ...base, band: false, guard: 'off' })
    expect(mergeToggles(base, { guard: 'loud' }).guard).toBe(base.guard)
  })

  test('guardDefault: the option or the store picks the first answer; a wrong value keeps clear', () => {
    expect(togglesOf({ guardDefault: 'compact' }).guardDefault).toBe('compact')
    expect(togglesOf({ guardDefault: 'nope' }).guardDefault).toBe('clear')
    expect(mergeToggles(togglesOf({}), { guardDefault: 'send' }).guardDefault).toBe('send')
    expect(mergeToggles(togglesOf({ guardDefault: 'cancel' }), { guardDefault: 1 }).guardDefault).toBe('cancel')
    expect(guardOrder('compact')).toEqual(['compact', 'clear', 'send', 'cancel'])
    expect(guardOrder('clear')).toEqual(['clear', 'compact', 'send', 'cancel'])
    expect(nextGuardDefault('clear')).toBe('compact')
    expect(nextGuardDefault('cancel')).toBe('clear')
  })

  test('cacheDirective reads the first body line, past a delivery frame, and takes it out', () => {
    expect(cacheDirective('[cache: clear]\nmi a helyzet?')).toEqual({ directive: 'clear', text: 'mi a helyzet?' })
    expect(cacheDirective('Another Claude session sent a message:\n<cross-session-message from="x">\n[Cache: Compact]\nszia\n</cross-session-message>')).toEqual({
      directive: 'compact',
      text: 'Another Claude session sent a message:\n<cross-session-message from="x">\nszia\n</cross-session-message>',
    })
    expect(cacheDirective('szia\n[cache: clear]')).toEqual({ text: 'szia\n[cache: clear]' })
    expect(cacheDirective('[cache: nuke]\nszia')).toEqual({ text: '[cache: nuke]\nszia' })
  })

  test('the guard asks before a slash line only when it runs a model turn', () => {
    const cmds = [
      { name: 'teletal', source: 'user' },
      { name: 'clear', source: 'builtin' },
      { name: 'compact', source: 'builtin' },
      { name: 'init', source: 'builtin' },
      { name: 'cache', source: 'plugin' },
      { name: 'mattpocock-skills:tdd', source: 'plugin' },
      { name: 'github:pr', source: 'mcp' },
    ]
    expect(slashRunsTurn('/teletal jövő hét', cmds)).toBe(true)
    expect(slashRunsTurn('  /mattpocock-skills:tdd', cmds)).toBe(true)
    expect(slashRunsTurn('/github:pr 12', cmds)).toBe(true)
    expect(slashRunsTurn('/init', cmds)).toBe(true)
    expect(slashRunsTurn('/clear', cmds)).toBe(false)
    expect(slashRunsTurn('/compact', cmds)).toBe(false)
    expect(slashRunsTurn('/cache settings', cmds)).toBe(false)
    expect(slashRunsTurn('/nincsilyen', cmds)).toBe(false)
  })

  test('the guard button steps refuse, warn, off and round', () => {
    expect(nextGuard('refuse')).toBe('warn')
    expect(nextGuard('warn')).toBe('off')
    expect(nextGuard('off')).toBe('ask')
    expect(nextGuard('ask')).toBe('refuse')
  })

  test('the band hides beside the /cache pane, but shows while the settings pane is open', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    on('session.surfaces', () => ({ value: ['terminal'] }) as never)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const shown = async () => {
      const ui = await band($)
      const hit = await ui.find({ type: 'Text', text: /98\.4%/ })
      await ui.unmount()
      return !!hit
    }
    expect(await shown()).toBe(true)
    await $.command.run({ command: 'cache', args: '' } as never)
    expect(await shown()).toBe(false)
    await $.command.run({ command: 'cache', args: 'settings' } as never)
    expect(await shown()).toBe(true)
  })

  test('/cache reads the idle compaction setting again, not only at session start', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { HOME: '/h' }, calls)
    const files: Record<string, string> = {
      '/h/.claude.json': JSON.stringify({ cachedGrowthBookFeatures: { tengu_sunny_locket: { mode: 'compact' } } }),
      '/h/.claude/settings.json': '{}',
    }
    on('fs.read', ($, e) => {
      const f = files[(e as { path: string }).path]
      return (f === undefined ? Promise.reject(new Error('ENOENT')) : { value: f }) as never
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const text = async () => ((await $.command.run({ command: 'cache', args: 'text' } as never)) as { text: string }).text
    expect(await text()).toMatch(/idle compact\s+ON/)
    files['/h/.claude/settings.json'] = JSON.stringify({ idleCompaction: false })
    expect(await text()).toMatch(/idle compact\s+off \(idleCompaction: false\)/)
  })

  test('a stored choice applies at session start, over the options', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls, undefined, [{ kind: 'five_hour', percentUsed: 42, resetsAt: new Date(Date.now() + 3600_000).toISOString() } as never])
    memStore(on, new Map<string, unknown>([['toggles', { ...togglesOf({}), limit: false }]]))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    expect(calls.status.filter(Boolean)).toEqual([])
  })
})

describe('status record', () => {
  const base = { pid: 42, sessionId: 'cur', modSid: 'first', ttl: '1h' as const, ttlSource: 'x', periodMs: 3_000_000, windowStart: 1000, stopped: null }
  const s = (turnId: string, startedAt: number) => ({ turnId, index: 0, model: 'opus', startedAt, read: 900, write: 100, fresh: 0, output: 5 })

  test('a ping is marked, and the cache lapses a TTL after it', () => {
    const r = statusRecord({ ...base, now: 2000, last: s('keepwarm-1500', 1500), deadline: 9000 })
    expect(r.last?.ping).toBe(true)
    expect(r.last?.hitRatio).toBe(0.9)
    expect(r.expiresAt).toBe(1500 + 3_600_000)
    expect(r.keepwarm).toEqual({ on: true, deadline: 9000, periodMs: 3_000_000, windowStart: 1000, stopped: null, resumed: false, waiting: false })
  })

  test('a turn is not a ping; a lapsed window reads as off', () => {
    const r = statusRecord({ ...base, now: 10_000, last: s('turn-1', 1500), deadline: 9000 })
    expect(r.last?.ping).toBe(false)
    expect(r.keepwarm.on).toBe(false)
    expect(r.keepwarm.deadline).toBe(null)
  })

  test('no request yet: no expiry', () => {
    const r = statusRecord({ ...base, now: 1, last: undefined, deadline: 0 })
    expect(r.last).toBe(null)
    expect(r.expiresAt).toBe(null)
  })

  test("the engine's expiry wins, with its miss causes", () => {
    const r = statusRecord({ ...base, now: 2000, last: s('turn-1', 1500), deadline: 0, engine: { expiresAt: 1500 + 3_600_100, lastMissCauses: ['ttl_expired_1h'] } })
    expect(r.expiresAt).toBe(1500 + 3_600_100)
    expect(r.expiresSource).toBe('engine')
    expect(r.lastMissCauses).toEqual(['ttl_expired_1h'])
  })

  test("an engine expiry behind our latest request is stale: the estimate stands", () => {
    const r = statusRecord({ ...base, now: 3_000_000, last: s('keepwarm-2999000', 2_999_000), deadline: 0, engine: { expiresAt: 1500 + 3_600_000 } })
    expect(r.expiresAt).toBe(2_999_000 + 3_600_000)
    expect(r.expiresSource).toBe('estimate')
    expect(r.lastMissCauses).toBe(null)
  })

  test('without the engine figure: the estimate, no causes, no rate limits', () => {
    const r = statusRecord({ ...base, now: 2000, last: s('turn-1', 1500), deadline: 0, rateLimits: [] })
    expect(r.expiresSource).toBe('estimate')
    expect(r.lastMissCauses).toBe(null)
    expect(r.rateLimits).toBe(null)
  })

  test('a restored window is marked, and a cold one waits for a turn', () => {
    const r = statusRecord({ ...base, now: 2000, last: s('turn-1', 1500), deadline: 9000, resumed: true, waiting: true })
    expect(r.keepwarm.resumed).toBe(true)
    expect(r.keepwarm.waiting).toBe(true)
    const off = statusRecord({ ...base, now: 10_000, last: s('turn-1', 1500), deadline: 9000, resumed: true, waiting: true })
    expect(off.keepwarm.resumed).toBe(false)
    expect(off.keepwarm.waiting).toBe(false)
  })

  test('the rate-limit windows go in as reported', () => {
    const limits = [
      { kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-01T12:00:00Z' },
      { kind: 'seven_day', percentUsed: 7 },
    ]
    const r = statusRecord({ ...base, now: 2000, last: undefined, deadline: 0, rateLimits: limits })
    expect(r.rateLimits).toEqual(limits)
  })

  test('the pid comes from /proc/self/stat', () => {
    expect(pidOfStat('1099859 (claude) S 1 2 3')).toBe(1099859)
    expect(pidOfStat('')).toBe(null)
  })

  test('the pid comes from the session record that carries this conversation', () => {
    const rec = JSON.stringify({ pid: 100528, sessionId: 'a05c', cwd: '/repo' })
    expect(pidOfSessionRecord(rec, 'a05c')).toBe(100528)
    expect(pidOfSessionRecord(rec, 'other')).toBe(null)
    expect(pidOfSessionRecord('{', 'a05c')).toBe(null)
    expect(pidOfSessionRecord(JSON.stringify({ pid: '1', sessionId: 'a05c' }), 'a05c')).toBe(null)
  })
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopServer, inprocArgs, race, streamOf } from '../inproc.js'

const later = (ms, v, fail) => new Promise((ok, no) => setTimeout(() => (fail ? no(v) : ok(v)), ms))

test("a hold's argv", () => {
  assert.deepEqual(inprocArgs(['@dsh-desktop', '--preset', 'omd', '--system', '/s.md', '--persona', 'own', '--keep-model']), { preset: 'omd', system: '/s.md', persona: 'own', keepModel: true })
  assert.deepEqual(inprocArgs(['@dsh-desktop']), {})
  assert.deepEqual(inprocArgs(['@dsh-desktop', '--preset', 'omd', '--attach', 'omd.ultra.workflow']), { preset: 'omd', attach: 'omd.ultra.workflow' })
  assert.deepEqual(inprocArgs(['@dsh-desktop', '--attach']), {})
})

/** dsh's SDK server as far as a hold's createSession uses it, over a fake Desktop. */
function server(o) {
  const steps = []
  const agents = new Map()
  const agent = (id) => ({
    session: { id },
    status: 'idle',
    model: { current: () => ({ provider: 'deepseek', model: 'old' }), select: (s) => steps.push(['route', s.model]) },
  })
  const ctx = {
    agents,
    get: (n) =>
      n === 'sessionController'
        ? {
            create: async ({ sessionId }) => (steps.push(['create', sessionId]), agents.set(sessionId, agent(sessionId)), { sessionId }),
            resolveAgent: async (id) => (agents.set(id, agent(id)), { agent: agents.get(id) }),
          }
        : undefined,
  }
  class Base {
    constructor(c) {
      Object.assign(this, { ctx: c, disposers: [() => {}, () => {}], userQuestions: { unregister() {} }, sessions: new Map(), cwd: '/p', provider: 'deepseek', model: 'v4' })
    }
  }
  const S = desktopServer(Base)
  return { s: new S(ctx, { request() {}, notify() {} }, o), steps }
}

test('a new session made with its start key, after its route, before its first turn; never on resume', async () => {
  const logs = []
  const { s, steps } = server({ startKey: async (agent) => steps.push(['key', agent.session.id]), log: (m) => logs.push(m) })
  await s.createSession('n1', false)
  assert.deepEqual(steps, [['create', 'n1'], ['route', 'v4'], ['key', 'n1']])
  await s.createSession('r1', true)
  assert.deepEqual(steps.at(-1), ['route', 'v4'])
  // A key that fails: logged, the session made all the same.
  const f = server({ startKey: async () => Promise.reject(new Error('no OMD preset')), log: (m) => logs.push(m) })
  assert.ok((await f.s.createSession('n2', false)).handle.agent)
  assert.deepEqual(logs, ['start key: no OMD preset'])
})

test("the Iridium answers first: its answer, Desktop's card withdrawn", async () => {
  const req = { signal: new AbortController().signal }
  let deskSignal
  const r = await race(req, () => ((deskSignal = req.signal), new Promise(() => {})), () => later(10, 'allowed-once'))
  assert.equal(r, 'allowed-once')
  assert.equal(deskSignal.aborted, true)
})

test("Desktop answers first: its answer, the Iridium's ask cancelled", async () => {
  const req = {}
  let irSignal
  const r = await race(req, () => later(10, 'rejected'), (s) => ((irSignal = s), new Promise(() => {})))
  assert.equal(r, 'rejected')
  assert.equal(irSignal.aborted, true)
  assert.equal(req.signal.aborted, false)
})

test('no window of Desktopen (unavailable, NO_PROVIDER): the Iridium is waited for', async () => {
  assert.equal(await race({}, () => 'unavailable', () => later(20, 'allowed-once')), 'allowed-once')
  const noProvider = Object.assign(new Error('none'), { code: 'NO_PROVIDER' })
  assert.deepEqual(await race({}, () => Promise.reject(noProvider), () => later(20, { answers: [] })), { answers: [] })
})

test("neither answers: Desktop's own end; the Iridium gone: Desktop alone", async () => {
  assert.equal(await race({}, () => 'unavailable', () => Promise.reject(new Error('transport closed'))), 'unavailable')
  assert.equal(await race({}, () => later(20, 'allowed-once'), () => Promise.reject(new Error('transport closed'))), 'allowed-once')
})

test('the turn cancelled: both sides end with it', async () => {
  const ac = new AbortController()
  const req = { signal: ac.signal }
  const p = race(
    req,
    () => new Promise((_, no) => req.signal.addEventListener('abort', () => no(new Error('aborted')))),
    (s) => new Promise((_, no) => s.addEventListener('abort', () => no(new Error('cancelled')))),
  )
  setTimeout(() => ac.abort(), 10)
  await assert.rejects(p)
})

test('a prompt marked steer joins the running turn; else, or idle, it waits for the next', async () => {
  const make = (status) => {
    const steps = []
    const nextTurn = []
    const agent = {
      status,
      inbox: { nextTurn, remove: (id) => (steps.push(['remove', id]), nextTurn.splice(nextTurn.findIndex((m) => m.id === id), 1)) },
      steer: (m) => steps.push(['steer', m.id]),
    }
    class Base {
      constructor(c) {
        Object.assign(this, { ctx: c, disposers: [() => {}, () => {}], userQuestions: { unregister() {} }, sessions: new Map([['s', { handle: { agent } }]]) })
      }
      async prompt() {
        const m = { id: 'm' + nextTurn.length }
        nextTurn.push(m)
        return { messageId: m.id }
      }
    }
    const S = desktopServer(Base)
    return { s: new S({ agents: new Map(), get() {} }, { request() {}, notify() {} }, {}), steps, nextTurn }
  }
  let r = make('running')
  assert.deepEqual(await r.s.prompt({ sessionId: 's', contentBlocks: [], steer: true }), { messageId: 'm0' })
  assert.deepEqual(r.steps, [['remove', 'm0'], ['steer', 'm0']])
  assert.equal(r.nextTurn.length, 0)
  r = make('running')
  await r.s.prompt({ sessionId: 's', contentBlocks: [] })
  assert.deepEqual(r.steps, [])
  r = make('idle')
  await r.s.prompt({ sessionId: 's', contentBlocks: [], steer: true })
  assert.deepEqual(r.steps, [])
  assert.equal(r.nextTurn.length, 1)
})

test("what its model writes as it comes: its thoughts and words, its own, as session.stream", () => {
  const listeners = []
  const ctx = { on: (name, f) => (listeners.push([name, f]), () => listeners.splice(listeners.findIndex((l) => l[1] === f), 1)) }
  const agent = { session: { id: 's1' }, ctx }
  const sent = []
  const off = streamOf(agent, { notify: (m, p) => sent.push([m, p]) })
  assert.equal(listeners[0][0], 'agent/assistant-stream')
  const emit = (frame, subject = agent) => listeners.forEach(([, f]) => f({ agent: subject, frame }))
  emit({ type: 'start' })
  emit({ type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'Let me look.' } })
  emit({ type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '' } })
  emit({ type: 'chunk', chunk: { type: 'tool-call-delta', index: 1 } })
  emit({ type: 'chunk', chunk: { type: 'text-delta', index: 2, text: 'Hi' } })
  emit({ type: 'chunk', chunk: { type: 'text-delta', index: 0, text: 'another agent' } }, { session: { id: 's2' } })
  emit({ type: 'end' })
  assert.deepEqual(sent, [
    ['session.stream', { sessionId: 's1', kind: 'reasoning', text: 'Let me look.' }],
    ['session.stream', { sessionId: 's1', kind: 'text', text: 'Hi' }],
  ])
  off()
  assert.equal(listeners.length, 0)
  // A dsh with no such event (no ctx.on): nothing.
  assert.equal(streamOf({ session: { id: 's3' } }, { notify() {} }), undefined)
})

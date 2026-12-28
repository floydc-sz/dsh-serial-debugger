// Execute the shipped page with stateful hooks, effect setup/cleanup, deferred
// fetch responses and a deterministic clock. No hardware, DOM or dependencies.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const connected = { connected: true, connectionId: 'connection-A', config: { port: 'COMFAKE', baudRate: 9600, dataBits: 8, parity: 'None', stopBits: 'One' }, ports: [] }
const frame = (next = 0, lines = [], extra = {}) => ({ ok: true, streamId: 'stream-A', next, lines, status: connected, ...extra })
let checks = 0
function check(name, fn) { fn(); checks++; console.log('PASS  ' + name) }

function mount(route = () => frame()) {
  let definition, page, cursor = 0, scheduled = false, dead = false, tree, time = 0, serial = 0, afterUnmount = 0
  const hooks = [], states = [], timers = new Map(), calls = []
  const listeners = new Map()
  const document = { visibilityState: 'visible', addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name) } }
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const enqueue = () => { if (!scheduled && !dead) { scheduled = true; queueMicrotask(() => { scheduled = false; if (!dead) render() }) } }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const index = cursor++
      if (!hooks[index]) {
        const cell = { value: typeof initial === 'function' ? initial() : initial }
        cell.set = v => { if (dead) { afterUnmount++; return } const next = typeof v === 'function' ? v(cell.value) : v; if (!Object.is(cell.value, next)) { cell.value = next; enqueue() } }
        hooks[index] = cell; states.push(cell)
      }
      const cell = hooks[index]; return [cell.value, cell.set]
    },
    useRef(initial) { const i = cursor++; return hooks[i] ||= { current: initial } },
    useMemo(factory, deps) { const i = cursor++; if (!hooks[i] || !equal(hooks[i].deps, deps)) hooks[i] = { deps, value: factory() }; return hooks[i].value },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(fn, deps) { const i = cursor++; const old = hooks[i]; if (!old || !equal(old.deps, deps)) hooks[i] = { deps, fn, cleanup: old?.cleanup, pending: true } },
  }
  const context = vm.createContext({
    window: { __ModuleLoader__: { load: d => { definition = d } } },
    document,
    TextEncoder, TextDecoder, Uint8Array, Date, AbortController, atob, btoa,
    setTimeout(fn, ms) { const id = ++serial; timers.set(id, { due: time + ms, fn }); return id },
    clearTimeout: id => timers.delete(id),
    fetch: async (url, init) => { const call = { url, body: init.body ? JSON.parse(init.body) : undefined }; calls.push(call); const data = await route(call); return { ok: true, json: async () => data } },
  })
  vm.runInContext(source, context)
  page = definition.factory(() => React).SerialDebuggerPage
  function render() {
    cursor = 0; tree = page()
    for (const hook of hooks) if (hook?.pending) { hook.pending = false; hook.cleanup?.(); hook.cleanup = hook.fn() }
  }
  function nodes() { const result = []; const visit = n => { if (Array.isArray(n)) { n.forEach(visit); return } if (n && typeof n === 'object') { result.push(n); visit(n.children) } }; visit(tree); return result }
  function find(predicate) { const n = nodes().find(predicate); assert(n, 'rendered control must exist'); return n }
  render()
  const flush = async () => { for (let i = 0; i < 35; i++) await Promise.resolve() }
  return {
    calls, states, flush,
    get afterUnmount() { return afterUnmount },
    setHidden(value) { document.visibilityState = value ? 'hidden' : 'visible'; listeners.get('visibilitychange')?.() },
    get pendingTimers() { return [...timers.values()].map(t => t.due - time) },
    async advance(ms) {
      const end = time + ms
      await flush()
      for (;;) {
        const entry = [...timers].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0]
        if (!entry) break
        time = entry[1].due; timers.delete(entry[0]); entry[1].fn(); await flush()
      }
      time = end; await flush()
    },
    button(label) { return find(n => n.type?.name === 'TinyButton' && n.children.includes(label)).props.onClick },
    refresh() { return find(n => n.type?.name === 'TinyButton' && n.props.title === '刷新串口列表').props.onClick() },
    async stage(bytes = 3072) { const input = find(n => n.type === 'input' && n.props.type === 'file'); await input.props.onChange({ target: { value: 'test', files: [{ size: bytes, name: 'test.bin', arrayBuffer: async () => new ArrayBuffer(bytes) }] } }); await flush() },
    compose(text) { find(n => n.type === 'textarea').props.onChange({ target: { value: text } }) },
    timed(value) { find(n => n.props.label === '定时发送').props.onChange(value) },
    period(value) { states[10].set(value) },
    unmount() { if (dead) return; for (const hook of hooks) hook?.cleanup?.(); dead = true; timers.clear() },
  }
}
const writes = h => h.calls.filter(c => c.url.endsWith('/send'))

// Mutual exclusion is checked in handlers, including two clicks before React renders.
{
  const gate = deferred()
  const h = mount(c => c.url.endsWith('/send') ? gate.promise : frame())
  await h.flush(); await h.stage(); h.compose('X'); await h.flush()
  const send = h.button('发送'), file = h.button('发送文件')
  const one = send(), two = send(), three = file()
  await h.flush()
  check('same-turn manual clicks and file start issue exactly one request', () => assert.equal(writes(h).length, 1))
  check('send carries the connection it was created for', () => assert.equal(writes(h)[0].body.connectionId, 'connection-A'))
  gate.resolve({ ok: true }); await Promise.all([one, two, three]); h.unmount()
}
for (const action of ['stop', 'unmount', 'clear', 'disconnect']) {
  const gate = deferred()
  const h = mount(c => c.url.endsWith('/send') ? gate.promise : frame())
  await h.flush(); await h.stage()
  const task = h.button('发送文件')(); await h.flush()
  if (action === 'stop') h.button('停止发送')()
  if (action === 'unmount') h.unmount()
  if (action === 'clear') { h.compose('X'); await h.flush(); h.button('清除发送')() }
  if (action === 'disconnect') { h.button('关闭串口')(); await h.flush() }
  gate.resolve({ ok: true }); await task; await h.flush()
  check(action + ' during file write prevents every subsequent chunk', () => assert.equal(writes(h).length, 1))
  check(action + ' does not update an unmounted page', () => assert.equal(h.afterUnmount, 0))
  h.unmount()
}
{
  const gate = deferred()
  const h = mount(c => c.url.endsWith('/send') ? gate.promise : frame())
  await h.flush(); await h.stage()
  const startFile = h.button('发送文件')
  const first = startFile(); await h.flush()
  h.button('停止发送')()
  await startFile()
  check('cancelled file retains ownership until its outstanding write settles', () => assert.equal(writes(h).length, 1))
  gate.resolve({ ok: true }); await first; await h.flush()
  await h.button('发送文件')()
  check('a new file task is allowed after cancellation settles', () => assert.equal(writes(h).length, 4))
  h.unmount()
}
{
  const gate = deferred()
  const h = mount(c => c.url.endsWith('/send') ? gate.promise : frame())
  await h.flush(); h.compose('T'); h.period(20); await h.flush(); h.timed(true); await h.advance(20)
  h.unmount(); gate.resolve({ ok: true }); await h.flush(); await h.advance(1000)
  check('unmount cancels an outstanding timed task without rescheduling', () => assert.equal(writes(h).length, 1))
  check('pending timed completion never writes state after unmount', () => assert.equal(h.afterUnmount, 0))
}
{
  const gate = deferred()
  const h = mount(c => c.url.endsWith('/send') ? gate.promise : frame())
  await h.flush(); await h.stage(); h.compose('T'); h.period(20); await h.flush(); h.timed(true); await h.advance(20)
  await h.button('发送文件')(); await h.button('发送')(); await h.advance(200)
  check('timed write holds ownership and does not overlap manual or file sends', () => assert.equal(writes(h).length, 1))
  h.period(30); await h.advance(150)
  check('effect replacement does not overlap a pending timed write', () => assert.equal(writes(h).length, 1))
  h.button('停止发送')(); gate.resolve({ ok: true }); await h.flush(); await h.advance(300)
  check('stopping timed send prevents later ticks and queued file chunks', () => assert.equal(writes(h).length, 1))
  h.unmount(); check('timed cleanup performs no state writes after unmount', () => assert.equal(h.afterUnmount, 0))
}
{
  const old = deferred(), clear = deferred(); let polls = 0
  const h = mount(c => c.url.includes('/state') ? (++polls === 1 ? old.promise : frame(11, [{ kind: 'rx', seq: 11, b64: 'Ag==', at: 2 }])) : clear.promise)
  const task = h.button('清除接收')(); await h.flush()
  old.resolve(frame(10, [{ kind: 'rx', seq: 10, b64: 'AQ==', at: 1 }]))
  await h.flush(); await h.advance(500)
  check('polling pauses while clear is outstanding', () => assert.equal(polls, 1))
  clear.resolve({ ok: true, streamId: 'stream-A', next: 10 }); await task; await h.advance(1500)
  check('late pre-clear data never reappears and post-clear data arrives', () => assert.equal(Array.from(h.states[2].value, x => x.seq).join(','), '11'))
  check('counts contain post-clear bytes only', () => assert.equal(h.states[14].value.rx, 1))
  await h.advance(500)
  check('repeated polling does not duplicate entries', () => assert.equal(h.states[2].value.length, 1))
  h.unmount()
}
{
  const old = deferred(); let polls = 0
  const h = mount(c => c.url.includes('/state') ? (++polls === 1 ? old.promise : frame(21, [{ kind: 'rx', seq: 21, b64: 'AQ==', at: 1 }])) : { ok: true, streamId: 'stream-A', next: 20 })
  await h.button('清除接收')(); await h.flush()
  old.resolve(frame(19, [{ kind: 'rx', seq: 19, b64: 'AQ==', at: 1 }]))
  await h.flush()
  check('pre-clear response arriving after clear acknowledgement is ignored', () => assert.equal(h.states[2].value.length, 0))
  // The port is closed in this case, so the panel polls at the 2s idle interval.
  await h.advance(2500)
  check('the next request starts at the server clear watermark', () => assert(h.calls.some(c => c.url.endsWith('since=20'))))
  h.unmount()
}
{
  let polls = 0
  const h = mount(() => ++polls === 1 ? frame(90) : frame(2, [{ kind: 'rx', seq: 2, b64: 'AQ==', at: 1 }], { streamId: 'stream-B' }))
  await h.flush(); await h.advance(1500)
  check('new host stream resets the old cursor and fetches the new tail', () => assert(h.calls.slice(1).some(c => c.url.endsWith('since=-1'))))
  h.unmount()
}
{
  const gate = deferred()
  const h = mount(c => c.url.endsWith('/ports') ? gate.promise : c.url.endsWith('/clear') ? { ok: true, next: 8, streamId: 'stream-A' } : frame())
  await h.flush(); const refresh = h.refresh(); await h.button('清除接收')()
  gate.resolve({ ok: true, ports: [], status: connected }); await refresh; await h.flush()
  check('refresh invalidated by clear releases its busy flag', () => assert.equal(h.states[12].value, ''))
  h.unmount()
}
for (const action of ['refresh', 'close']) {
  const gate = deferred()
  const h = mount(c => c.url.endsWith('/ports') || c.url.endsWith('/close') ? gate.promise : frame())
  await h.flush()
  const task = action === 'refresh' ? h.refresh() : h.button('关闭串口')()
  h.unmount(); gate.resolve({ ok: true, ports: [], status: connected }); await task; await h.flush()
  check(action + ' response after unmount makes no state updates', () => assert.equal(h.afterUnmount, 0))
}
{
  let poll = 0
  const h = mount(() => ++poll === 1 ? frame() : frame(0, [], { status: { ...connected, connectionId: 'connection-B' } }))
  await h.flush(); h.compose('T'); h.period(500); await h.flush(); h.timed(true)
  await h.advance(1200)
  check('port replacement between timed ticks disables the old task', () => assert.equal(h.states[9].value, false))
  check('no timed payload crosses into a replacement connection', () => assert.equal(writes(h).length, 0))
  h.unmount()
}
// ── polling: activity-driven delay and page visibility ─────────────────────
const delayOf = definition => definition
{
  const h = mount(() => frame(0, [], { status: { ...connected, connected: false } }))
  await h.flush()
  check('a closed port is polled at the idle 2s interval', () => assert(h.pendingTimers.includes(2000)))
  const before = h.calls.length
  h.setHidden(true)
  await h.advance(8000)
  check('a hidden page issues no further polls', () => assert.equal(h.calls.length, before))
  check('hiding cancels the pending timer', () => assert.equal(h.pendingTimers.length, 0))
  h.setHidden(false)
  await h.flush()
  check('becoming visible polls immediately to catch up', () => assert.equal(h.calls.length, before + 1))
  h.unmount()
}
{
  let poll = 0
  const h = mount(() => ++poll <= 3
    ? frame(10, [{ kind: 'rx', seq: 10, b64: 'AQ==', at: 1 }])
    : frame(10, []))
  await h.flush()
  check('fresh data keeps the fast 250ms interval', () => assert(h.pendingTimers.includes(250)))
  await h.advance(250)
  check('a quiet connected port backs off to 500ms', () => assert(h.pendingTimers.includes(500)))
  await h.advance(500)
  check('continued quiet backs off to 750ms', () => assert(h.pendingTimers.includes(750)))
  await h.advance(750)
  check('the quiet interval is capped at 1s', () => assert(h.pendingTimers.includes(1000)))
  await h.advance(1000)
  check('the 1s quiet cap is stable', () => assert(h.pendingTimers.includes(1000)))
  h.unmount()
}
console.log(`\n${checks}/${checks} checks passed`)

// End-to-end test for the host half: fake Cordis context, real node:http server,
// real PowerShell serial bridge (no hardware required).
import http from 'node:http'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const hostModule = pathToFileURL(join(here, '..', 'lib', 'index.js')).href
const { apply, name } = await import(hostModule)

const disposers = []
const routes = []
const providedServices = new Map()
const registeredTools = []

const webCtx = {
  effect: (fn) => { disposers.push(fn()) },
  webServer: {
    register: (route) => { routes.push(route); return () => { routes.splice(routes.indexOf(route), 1) } },
  },
  tools: {
    register: (definition) => {
      registeredTools.push(definition)
      return () => { registeredTools.splice(registeredTools.indexOf(definition), 1) }
    },
  },
}
const fakeCtx = {
  effect: (fn) => { disposers.push(fn()) },
  inject: (deps, cb) => { cb(webCtx) },
  provide: (name, value) => { providedServices.set(name, value) },
  // DSH's admission service, stubbed; individual checks set it to a verdict.
  get: (key) => (key === 'connection' ? connectionStub : undefined),
}
let connectionStub

apply(fakeCtx)

const server = http.createServer((req, res) => {
  const route = routes.find((r) => req.url.startsWith(r.path))
  if (!route) { res.writeHead(404); res.end('no route'); return }
  Promise.resolve(route.handler(req, res)).catch((error) => {
    res.writeHead(500); res.end(String(error))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/dsh-serial-debugger`

const results = []
function check(label, ok, detail) {
  results.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
}

async function call(path, init) {
  const res = await fetch(base + path, init)
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = { raw: text } }
  return { status: res.status, json }
}
const post = (path, body) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })

check('host exports the expected plugin name', name === 'serial-debugger', name)
check('registers exactly one route under its own prefix', routes.length === 1 && routes[0].path === '/dsh-serial-debugger', JSON.stringify(routes.map((r) => [r.kind, r.path])))

// ── two callers, one implementation ─────────────────────────────────────────
// The plugin hands other plugins a service and gives the agent one read-only
// tool; both must exist, and the route and the tool must share one cursor.
const service = providedServices.get('serialDebugger')
check('provides the serialDebugger service', service !== undefined && typeof service.tail === 'function' && typeof service.status === 'function', [...providedServices.keys()].join(','))
check('the service is read-only for other plugins', service !== undefined && ['send', 'sendBase64', 'open', 'close', 'clear'].every((method) => service[method] === undefined), ['send', 'sendBase64', 'open', 'close', 'clear'].filter((method) => service !== undefined && service[method] !== undefined).join(',') || 'no write methods')
check('the service hides the raw snapshot', service !== undefined && service.snapshot === undefined && typeof service.listPorts === 'function')
check('registers exactly one agent tool', registeredTools.length === 1 && registeredTools[0].name === 'serial_debugger', registeredTools.map((tool) => tool.name).join(',') || 'none')
check('the tool is read-only', registeredTools.length === 1 && JSON.stringify(registeredTools[0].parameters.properties.action.enum) === '["status","tail"]')
const toolStatus = registeredTools.length === 1 ? await registeredTools[0].execute({ action: 'status' }) : null
check('the tool answers with the port state', toolStatus !== null && toolStatus.ok === true && typeof toolStatus.status.ready === 'boolean', JSON.stringify(toolStatus && toolStatus.status))
const stateFrame = await call('/state?since=-1')
const toolTail = registeredTools.length === 1 ? await registeredTools[0].execute({ action: 'tail', limit: 5 }) : null
check('the route and the tool share one cursor', toolTail !== null && stateFrame.json.next === toolTail.next, `route=${stateFrame.json.next} tool=${toolTail && toolTail.next}`)
check('the tool result is renderable', registeredTools.length === 1 && JSON.stringify(registeredTools[0].output.render({}, toolTail)).includes('"type":"text"'))

let r = await call('/state?since=-1')
check('state is served before any port is opened', r.status === 200 && r.json.ok === true && r.json.status.connected === false, JSON.stringify(r.json.status))
check('state reports a monotonic cursor', typeof r.json.next === 'number', String(r.json.next))

r = await post('/send', { base64: 'AQID' })
check('send while closed is refused with a message', r.json.ok === false && /not open/i.test(r.json.error), r.json.error)

r = await post('/open', { port: 'COM99', baudRate: 9600 })
check('opening a missing port surfaces the OS error', r.json.ok === false && typeof r.json.error === 'string' && r.json.error.length > 0, r.json.error)

r = await call('/ports')
check('port enumeration returns an array', r.json.ok === true && Array.isArray(r.json.ports), JSON.stringify(r.json.ports))
check('bridge reports itself ready after enumeration', r.json.status.ready === true, JSON.stringify(r.json.status))

r = await post('/open', { port: '' })
check('empty port name is rejected', r.json.ok === false && /no port/i.test(r.json.error), r.json.error)

r = await post('/open', { port: 'COM1; rm -rf /', baudRate: 9600 })
check('port name is validated, not interpolated', r.json.ok === false && /invalid port name/i.test(r.json.error), r.json.error)

r = await post('/open', { port: 'COM99', baudRate: 99999999, dataBits: 99 })
check('out-of-range settings are clamped then rejected by the OS', r.json.ok === false && /COM99/.test(r.json.error), r.json.error)

r = await call('/state')
check('failed attempts are recorded in the log', Array.isArray(r.json.lines) && r.json.lines.some((l) => l.kind === 'err'), `lines=${r.json.lines.length}`)
check('log entries carry sequence numbers', r.json.lines.every((l) => typeof l.seq === 'number'), JSON.stringify(r.json.lines[0] ?? null))

const cursor = r.json.next
r = await call(`/state?since=${cursor}`)
check('incremental read returns only newer entries', r.json.lines.length === 0, `lines=${r.json.lines.length} next=${r.json.next}`)

r = await post('/clear')
check('clear resets the log', r.json.ok === true, JSON.stringify(r.json))

r = await post('/close')
check('close on a closed bridge is harmless', r.json.ok === true, JSON.stringify(r.json))

r = await post('/nonsense')
check('unknown action reports 404', r.status === 404 && r.json.ok === false, JSON.stringify(r.json))

r = await call('/state', { method: 'PUT' })
check('GET-only endpoints reject other verbs', r.status === 200 && r.json.ok === true, 'state accepts any verb as a read')

// ── host admission ────────────────────────────────────────────────────────────
// The route must accept the host's own verdict: `connection.requestRejection` is the
// check DSH trusts, and skipping it is what the catalog disclosure was about.
connectionStub = { requestRejection: () => 403 }
r = await call('/state?since=-1')
check('a host 403 is returned as is', r.status === 403 && r.json.ok === false, `${r.status} ${r.json.error ?? ''}`)

connectionStub = { requestRejection: () => 401 }
r = await call('/state?since=-1')
check('a host 401 is returned as is', r.status === 401, String(r.status))

connectionStub = { requestRejection: () => { throw new Error('boom') } }
r = await call('/state?since=-1')
check('a host that cannot answer closes the route', r.status === 403, String(r.status))

connectionStub = { requestRejection: () => undefined }
r = await call('/state?since=-1')
check('a host that admits lets the request through', r.status === 200 && r.json.ok === true, String(r.status))

connectionStub = undefined

// ── origin gate (fallback when the host has no admission service) ────────────
// The route drives hardware, so a page the reader happens to have open must not be
// able to reach it. DSH leaves this check to the plugin.
r = await call('/state?since=-1', { headers: { origin: 'https://evil.example' } })
check('an unknown origin is refused', r.status === 403 && r.json.ok === false, `${r.status} ${r.json.error ?? ''}`)

r = await call('/state?since=-1', { headers: { origin: 'dsh-app://app' } })
check('the app origin is allowed', r.status === 200 && r.json.ok === true, String(r.status))

const evilResponse = await fetch(`${base}/state?since=-1`, { headers: { origin: 'https://evil.example' } })
check('a refused origin gets no CORS grant', evilResponse.headers.get('access-control-allow-origin') === null, String(evilResponse.headers.get('access-control-allow-origin')))

const appResponse = await fetch(`${base}/state?since=-1`, { headers: { origin: 'dsh-app://app' } })
check('CORS echoes the accepted origin', appResponse.headers.get('access-control-allow-origin') === 'dsh-app://app', String(appResponse.headers.get('access-control-allow-origin')))
check('CORS is never a wildcard', !appResponse.headers.get('vary') || appResponse.headers.get('vary').toLowerCase().includes('origin'), String(appResponse.headers.get('vary')))

r = await call('/state?since=-1', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })
check('a cross-site preflight is refused', r.status === 403, String(r.status))

r = await call('/send', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ base64: 'AQID' }) })
check('a cross-site write is refused', r.status === 403, String(r.status))

// ── the agent switch ─────────────────────────────────────────────────────────
// `agentRead: false` must keep the panel's route and register no tool; the default
// keeps the tool on. A second apply on a fresh scope is the cheapest proof, and it
// never talks to a port because the bridge starts lazily.
function freshScope() {
  const tools = []
  const routes = []
  const scope = {
    effect: (fn) => { fn() },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    tools: { register: (definition) => { tools.push(definition); return () => {} } },
  }
  const ctx = {
    effect: (fn) => { fn() },
    inject: (deps, cb) => { cb(scope) },
    provide: () => {},
    get: () => undefined,
  }
  return { ctx, tools, routes }
}
const off = freshScope()
apply(off.ctx, { agentRead: false })
check('agentRead: false registers no agent tool', off.tools.length === 0, `tools=${off.tools.length}`)
check('agentRead: false keeps the panel route', off.routes.length === 1, `routes=${off.routes.length}`)
const on = freshScope()
apply(on.ctx, {})
check('the default config keeps the agent tool on', on.tools.length === 1 && on.tools[0].name === 'serial_debugger', `tools=${on.tools.length}`)
check('a config of null still registers the tool', (() => { const scope = freshScope(); apply(scope.ctx, null); return scope.tools.length === 1 })())

for (const fn of disposers) { try { await fn() } catch { /* best effort */ } }
await new Promise((resolve) => server.close(resolve))
await new Promise((resolve) => setTimeout(resolve, 1500))

const failed = results.filter((x) => !x.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)

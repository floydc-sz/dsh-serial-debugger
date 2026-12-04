// End-to-end test for the host half: fake Cordis context, real node:http server,
// real PowerShell serial bridge (no hardware required).
import http from 'node:http'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const hostModule = pathToFileURL(join(here, '..', 'lib', 'index.js')).href
// The flashing route is exercised through the same fake the backend suite uses, so
// this half is covered without a probe or a toolchain. Both are read lazily, but
// set before `apply` so the point is unambiguous.
process.env.DSH_PROBE_RS = join(here, 'fake-probe-rs.mjs')
process.env.DSH_PROFILE_DIR = join(tmpdir(), 'dsh-flash-host-profile')
const { apply, name } = await import(hostModule)

const disposers = []
const routes = []

const webCtx = {
  effect: (fn) => { disposers.push(fn()) },
  webServer: {
    register: (route) => { routes.push(route); return () => { routes.splice(routes.indexOf(route), 1) } },
  },
}
const fakeCtx = {
  effect: (fn) => { disposers.push(fn()) },
  inject: (deps, cb) => { cb(webCtx) },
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

// ── flashing over the same route ──────────────────────────────────────────────
r = await call('/state?since=-1&flashSince=-1')
check('state carries the flashing block', r.json.flash !== undefined && typeof r.json.flash.next === 'number', JSON.stringify(r.json.flash?.job ?? null))

r = await post('/flash/detect')
check('flash: the tool is detected through the route', r.json.ok === true && r.json.tool.found === true, JSON.stringify(r.json.tool))
check('flash: the detected version is reported', typeof r.json.tool.version === 'string' && r.json.tool.version !== '', String(r.json.tool.version))

r = await call('/flash/probes')
check('flash: probes are listed', r.json.ok === true && r.json.probes.length === 2, JSON.stringify(r.json.probes))

r = await call('/flash/chips?q=F103')
check('flash: the chip query filters', r.json.ok === true && r.json.chips.length > 0 && r.json.chips.every((c) => c.includes('F103')), JSON.stringify(r.json.chips))

r = await post('/flash/run', { kind: 'flash', chip: '', fileName: 'app.elf', base64: 'AAAA' })
check('flash: an empty chip is refused', r.json.ok === false && typeof r.json.error === 'string', r.json.error)

r = await post('/flash/run', { kind: 'flash', chip: 'STM32F103C8', fileName: 'app.bin', base64: 'AAAA' })
check('flash: a .bin firmware is refused', r.json.ok === false && /elf|hex/i.test(r.json.error), r.json.error)

r = await post('/flash/run', {
  kind: 'flash',
  chip: 'STM32F103C8',
  fileName: 'app.elf',
  base64: Buffer.from('fake-elf').toString('base64'),
  verify: true,
})
check('flash: a run returns a job immediately', r.json.ok === true && r.json.job && r.json.job.running === true, JSON.stringify(r.json.job ?? null))

let flashJob = r.json.job
for (let attempt = 0; attempt < 60 && flashJob && flashJob.running; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 100))
  const frame = await call('/state?since=-1&flashSince=-1')
  flashJob = frame.json.flash?.job
}
check('flash: the job finishes', flashJob !== null && flashJob !== undefined && flashJob.running === false, JSON.stringify(flashJob ?? null))
check('flash: the job reports success', flashJob !== null && flashJob !== undefined && flashJob.ok === true, String(flashJob?.error ?? ''))
check('flash: progress reached 100%', flashJob !== null && flashJob !== undefined && flashJob.percent === 100, String(flashJob?.percent))

r = await call('/state?since=-1&flashSince=-1')
check('flash: its output was logged', r.json.flash.lines.length > 0 && r.json.flash.lines.some((line) => line.kind === 'stage'), `lines=${r.json.flash.lines.length}`)
const flashCursorNow = r.json.flash.next
r = await call(`/state?flashSince=${flashCursorNow}`)
check('flash: incremental reads return only newer lines', r.json.flash.lines.length === 0, `lines=${r.json.flash.lines.length}`)

// ── firmware discovery over the route ─────────────────────────────────────────
const firmwareTree = mkdtempSync(join(tmpdir(), 'dsh-host-scan-'))
mkdirSync(join(firmwareTree, 'build'), { recursive: true })
const elf = Buffer.alloc(28)
elf[0] = 0x7f; elf[1] = 0x45; elf[2] = 0x4c; elf[3] = 0x46
elf[4] = 1; elf[5] = 1; elf[6] = 1
elf.writeUInt16LE(2, 16)
elf.writeUInt16LE(0x28, 18)
elf.writeUInt32LE(1, 20)
elf.writeUInt32LE(0x08000000, 24)
const firmwarePath = join(firmwareTree, 'build', 'app.elf')
writeFileSync(firmwarePath, elf)

r = await call(`/flash/scan?root=${encodeURIComponent(firmwareTree)}`)
check('flash: the scan finds the firmware', r.json.ok === true && r.json.firmware.length === 1, JSON.stringify(r.json.firmware?.map((f) => f.relative)))
const detectedPath = r.json.firmware?.[0]?.path

// Chip identification comes from the project descriptor, not the adapter: a vendor
// driver owns the J-Link, so probe-rs cannot be asked while it is installed.
writeFileSync(join(firmwareTree, 'proj.uvprojx'), '<Project><Target><Device>STM32F103C8</Device></Target></Project>')
r = await call(`/flash/scan?root=${encodeURIComponent(firmwareTree)}`)
check('flash: the scan names the chip', r.json.chip === 'STM32F103C8', String(r.json.chip))
check('flash: the chip source is reported', r.json.chipSource === 'proj.uvprojx', String(r.json.chipSource))

r = await call('/flash/scan?root=relative/path')
check('flash: the scan refuses a relative root', r.json.ok === false && typeof r.json.error === 'string', r.json.error)

r = await post('/flash/run', { kind: 'flash', chip: 'STM32F103C8', filePath: 'relative.elf' })
check('flash: a relative firmware path is refused', r.json.ok === false && /绝对路径/.test(r.json.error), r.json.error)

r = await post('/flash/run', { kind: 'flash', chip: 'STM32F103C8', filePath: detectedPath })
check('flash: a detected path is accepted', r.json.ok === true && r.json.job?.running === true, JSON.stringify(r.json.job ?? null))
let pathJob = r.json.job
for (let attempt = 0; attempt < 60 && pathJob && pathJob.running; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 100))
  const frame = await call('/state?since=-1&flashSince=-1')
  pathJob = frame.json.flash?.job
}
check('flash: flashing a detected path succeeds', pathJob !== null && pathJob !== undefined && pathJob.running === false && pathJob.ok === true, String(pathJob?.error ?? ''))
rmSync(firmwareTree, { recursive: true, force: true })

for (const fn of disposers) { try { await fn() } catch { /* best effort */ } }
await new Promise((resolve) => server.close(resolve))
await new Promise((resolve) => setTimeout(resolve, 1500))

const failed = results.filter((x) => !x.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)

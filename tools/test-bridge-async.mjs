// Asynchronous behaviour of the host half.
//
// The other suites check what the host computes. This one checks what it does
// when the bridge answers late, answers for the wrong request, refuses a
// write, or dies mid-command: a reply must settle the command it belongs to
// and no other, two writes must not overlap, a refused write must leave no
// trace in the log, and a bridge that dies must fail the command at once and
// let the next one start a fresh bridge.
//
// The bridge is the controllable double in async-test-bridge.mjs; no hardware
// is involved.
import fs from 'node:fs'
import http from 'node:http'
import { listenForTest } from './test-http-server.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const controlFile = join(here, 'async-bridge-control.json')

// The host reads the bridge path once, when it loads.
process.env.DSH_SERIAL_HELPER = join(here, 'async-test-bridge.mjs')
process.env.DSH_ASYNC_BRIDGE_CONTROL = controlFile

const { apply } = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href)

const results = []
function check(label, ok, detail) {
	results.push({ label, ok })
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
}

/** Tell the double how to behave from now on. */
function setControl(settings) {
	fs.writeFileSync(controlFile, JSON.stringify(settings))
}

/** A fresh host, with its own bridge process, served over HTTP. */
async function makeHost() {
	const disposers = []
	const routes = []
	const webCtx = {
		effect: (fn) => { disposers.push(fn()) },
		webServer: { register: (route) => { routes.push(route); return () => {} } },
	}
	apply({
		effect: (fn) => { disposers.push(fn()) },
		inject: (deps, cb) => cb(webCtx),
	})
	const server = http.createServer((req, res) => {
		const route = routes.find((r) => req.url.startsWith(r.path))
		if (!route) { res.writeHead(404); res.end(); return }
		Promise.resolve(route.handler(req, res)).catch(() => { res.writeHead(500); res.end() })
	})
	await listenForTest(server)
	const base = `http://127.0.0.1:${server.address().port}/dsh-serial-debugger`
	return {
		base,
		call: async (path) => (await fetch(base + path)).json(),
		post: async (path, body) => (await fetch(base + path, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body ?? {}),
		})).json(),
		dispose: () => {
			for (const dispose of disposers) {
				try { dispose() } catch { /* already gone */ }
			}
			server.close()
		},
	}
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ── 1. a reply for another request must not settle the command ─────────────
{
	setControl({ mode: 'wrong-then-right' })
	const host = await makeHost()
	const opened = await host.post('/open', { port: 'COMASYNC1', baudRate: 9600 })
	check('the host opens the port', opened.ok === true && opened.status.connected === true, JSON.stringify(opened.config))

	const started = Date.now()
	const sent = await host.post('/send', { base64: Buffer.from('PING').toString('base64'), label: 'PING' })
	const elapsed = Date.now() - started
	check('the send is accepted', sent.ok === true, JSON.stringify(sent))
	check('a reply for another request does not settle the command', elapsed >= 35, `${elapsed}ms`)

	const state = await host.call('/state?since=-1')
	const tx = state.lines.filter((line) => line.kind === 'tx')
	check('the transmit is recorded once', tx.length === 1, `tx=${tx.length}`)
	check('the transmit carries its exact byte count', tx.length === 1 && tx[0].bytes === 4, JSON.stringify(tx[0]))
	check('the state names its stream', typeof state.streamId === 'string' && state.streamId !== '', state.streamId)
	host.dispose()
}

// Unsolicited diagnostics must not settle a command that has its own id.
{
	setControl({ mode: 'notice-then-right' })
	const host = await makeHost()
	await host.post('/open', { port: 'COMASYNC1' })
	const started = Date.now()
	const sent = await host.post('/send', { base64: 'AQ==' })
	check('untagged diagnostic does not fail or settle the write', sent.ok === true && Date.now() - started >= 50)
	const state = await host.call('/state?since=-1')
	check('the correct acknowledgement records exactly one transmit', state.lines.filter(l => l.kind === 'tx').length === 1)
	host.dispose()
}

// ── 2. two writes must not overlap ──────────────────────────────────────────
{
	setControl({ mode: 'echo', delayMs: 60 })
	const host = await makeHost()
	await host.post('/open', { port: 'COMASYNC1', baudRate: 9600 })

	const started = Date.now()
	const resultsOfWrites = await Promise.all([
		host.post('/send', { base64: Buffer.from('one').toString('base64') }),
		host.post('/send', { base64: Buffer.from('two').toString('base64') }),
		host.post('/send', { base64: Buffer.from('three').toString('base64') }),
	])
	const elapsed = Date.now() - started
	check('every write is accepted', resultsOfWrites.every((r) => r.ok === true), JSON.stringify(resultsOfWrites.map((r) => r.ok)))
	check('the writes are serialized, not overlapped', elapsed >= 150, `${elapsed}ms for three 60ms writes`)

	const state = await host.call('/state?since=-1')
	const tx = state.lines.filter((line) => line.kind === 'tx')
	check('every transmit is recorded', tx.length === 3, `tx=${tx.length}`)
	const labels = tx.map((line) => Buffer.from(line.b64, 'base64').toString('utf8'))
	check('the transmits keep their order', labels.join(',') === 'one,two,three', labels.join(','))
	host.dispose()
}

// ── 3. a refused write leaves no trace in the log ───────────────────────────
{
	setControl({ mode: 'fail-write' })
	const host = await makeHost()
	await host.post('/open', { port: 'COMASYNC1', baudRate: 9600 })

	const sent = await host.post('/send', { base64: Buffer.from('PING').toString('base64'), label: 'PING' })
	check('the refused write is reported', sent.ok === false && /not open/i.test(sent.error), JSON.stringify(sent.error))

	const state = await host.call('/state?since=-1')
	const tx = state.lines.filter((line) => line.kind === 'tx')
	check('a refused write is not recorded as sent', tx.length === 0, `tx=${tx.length}`)
	host.dispose()
}

// ── 4. a bridge that dies fails the command at once, and the next one recovers
{
	setControl({ mode: 'crash' })
	const host = await makeHost()
	await host.post('/open', { port: 'COMASYNC1', baudRate: 9600 })

	const started = Date.now()
	const sent = await host.post('/send', { base64: Buffer.from('PING').toString('base64'), label: 'PING' })
	const elapsed = Date.now() - started
	check('the dying bridge fails the command', sent.ok === false, JSON.stringify(sent.error))
	check('the failure is reported at once, not after the timeout', elapsed < 5_000, `${elapsed}ms`)

	const state = await host.call('/state?since=-1')
	const notes = state.lines.filter((line) => line.kind === 'err')
	check('the crash is recorded in the log', notes.length > 0, `err=${notes.length}`)

	// The next command must start a fresh bridge rather than stay broken.
	setControl({ mode: 'echo' })
	const ports = await host.call('/ports')
	check('the host starts a fresh bridge after a crash', ports.ok === true && Array.isArray(ports.ports), JSON.stringify(ports.ports))
	const opened = await host.post('/open', { port: 'COMASYNC1', baudRate: 9600 })
	check('the port opens again on the new bridge', opened.ok === true && opened.status.connected === true, JSON.stringify(opened.config))
	host.dispose()
}

// ── 5. a reply for another request alone must not settle anything ──────────
{
	setControl({ mode: 'wrong-only' })
	const host = await makeHost()
	await host.post('/open', { port: 'COMASYNC1', baudRate: 9600 })
	// The write is answered with the wrong id, so the host keeps waiting; the
	// request is abandoned here and the host must stay usable afterwards.
	const pending = host.post('/send', { base64: Buffer.from('PING').toString('base64') })
	await wait(200)
	const state = await host.call('/state?since=-1')
	const tx = state.lines.filter((line) => line.kind === 'tx')
	check('a reply for another request records no transmit', tx.length === 0, `tx=${tx.length}`)
	host.dispose()
	pending.catch(() => {})
}

try {
	fs.unlinkSync(controlFile)
} catch {
	// The control file is a scratch file; leaving it behind is harmless.
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)

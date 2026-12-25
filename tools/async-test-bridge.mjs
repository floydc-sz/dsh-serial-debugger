// A bridge double whose behaviour the test drives through a control file.
//
// The real bridges answer with the request id of the command they answer. This
// one can also answer with the wrong id, answer late, or die mid-command, so
// the host's handling of a misdirected reply, of a slow reply and of a bridge
// that goes away can be observed without any hardware.
//
// The control file is read per command, so one test can change the behaviour
// between two requests.
import fs from 'node:fs'
import { createInterface } from 'node:readline'

const controlFile = process.env.DSH_ASYNC_BRIDGE_CONTROL

/** The behaviour the test asked for, or the default one. */
function control() {
	try {
		return JSON.parse(fs.readFileSync(controlFile, 'utf8'))
	} catch {
		return { mode: 'echo' }
	}
}

function emit(payload) {
	process.stdout.write(JSON.stringify(payload) + '\n')
}

/** The ports this double reports. */
const PORTS = [{ name: 'COMASYNC1', description: 'Async A' }]

async function handle(line) {
	let command
	try {
		command = JSON.parse(line)
	} catch {
		emit({ type: 'error', op: 'parse', message: 'invalid JSON' })
		return true
	}
	const settings = control()
	const id = typeof command.requestId === 'string' ? command.requestId : undefined
	const op = String(command.op)

	// Die without answering: the host must notice at once.
	if (settings.mode === 'crash' && op === 'write') {
		process.exit(7)
	}

	const delay = Number(settings.delayMs) || 0
	const answer = (payload) => {
		if (delay > 0) setTimeout(() => emit(payload), delay)
		else emit(payload)
	}

	switch (op) {
		case 'list':
			answer({ type: 'ports', ports: PORTS, requestId: id })
			return true
		case 'open':
			answer({
				type: 'opened',
				port: String(command.port),
				baudRate: Number(command.baudRate) || 115200,
				dataBits: 8,
				parity: 'None',
				stopBits: 'One',
				handshake: 'None',
				requestId: id,
			})
			return true
		case 'write': {
			const count = Buffer.from(String(command.base64 || ''), 'base64').length
			if (settings.mode === 'notice-then-right') {
				emit({ type: 'error', op: 'notice', message: 'unrelated diagnostic' })
				setTimeout(() => emit({ type: 'written', count, requestId: id }), 60)
				return true
			}
			if (settings.mode === 'wrong-then-right') {
				// A reply for another request must not settle this one; the
				// right answer comes later.
				answer({ type: 'written', count, requestId: 'a-different-request' })
				setTimeout(() => emit({ type: 'written', count, requestId: id }), 40)
				return true
			}
			if (settings.mode === 'wrong-only') {
				answer({ type: 'written', count, requestId: 'a-different-request' })
				return true
			}
			if (settings.mode === 'fail-write') {
				answer({ type: 'error', op: 'write', message: 'the port is not open', requestId: id })
				return true
			}
			answer({ type: 'written', count, requestId: id })
			return true
		}
		case 'close':
			answer({ type: 'closed', requestId: id })
			return true
		case 'ping':
			answer({ type: 'pong', requestId: id })
			return true
		case 'shutdown':
			return false
		default:
			answer({ type: 'error', op, message: 'unknown op', requestId: id })
			return true
	}
}

emit({ type: 'ready', pid: process.pid, ports: PORTS })

const reader = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
let stopping = false

function stop() {
	if (stopping) return
	stopping = true
	emit({ type: 'bye' })
	reader.close()
	setTimeout(() => process.exit(0), 30).unref()
}

reader.on('line', (line) => {
	const trimmed = line.trim()
	if (trimmed === '' || stopping) return
	handle(trimmed).then((keepGoing) => {
		if (keepGoing === false) stop()
	}).catch(() => {})
})
reader.on('close', () => stop())
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

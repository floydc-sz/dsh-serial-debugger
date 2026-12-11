// Tests for the shared service and the agent tool, with a stub bridge: no port,
// no child process, no harness. Everything the route and the tool promise is
// decided here, so a regression fails without hardware.
import { createReadOnlyFacade, createSerialService, describeEntry, encodePayload, printable, DEFAULT_LIMIT, MAX_LIMIT, MAX_PREVIEW_BYTES } from '../lib/serial-service.js'
import { serialToolDefinition, TOOL_NAME } from '../lib/serial-tool.js'

const results = []
function check(label, ok, detail) {
	results.push({ label, ok })
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
}

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')
const asText = (payload) => Buffer.from(payload, 'base64').toString('binary')

function makeBridge() {
	const entries = []
	let seq = 0
	const log = {
		get seq() { return seq },
		push(entry) {
			seq += 1
			const record = { seq, at: 1000 + seq, ...entry }
			entries.push(record)
			return record
		},
		since(cursor) {
			return cursor < 0 ? entries.slice(-500) : entries.filter((entry) => entry.seq > cursor)
		},
		clear() { entries.length = 0 },
	}
	const state = { ready: true, connected: false, config: null, ports: [{ name: 'COM9', description: 'Fake adapter' }], lastError: null, pid: 4242 }
	const sent = []
	const bridge = {
		log,
		state,
		sent,
		status: () => ({ ...state }),
		listPorts: async () => state.ports,
		open: async (settings) => {
			state.connected = true
			state.config = { port: settings.port ?? '', baudRate: settings.baudRate ?? 115200 }
			state.lastError = null
			return state.config
		},
		close: async () => { state.connected = false; state.config = null },
		send: async (base64, label) => {
			sent.push({ base64, label })
			log.push({ kind: 'tx', b64: base64, text: label })
		},
	}
	return bridge
}

const bridge = makeBridge()
const service = createSerialService(bridge)

// ── state and ports ────────────────────────────────────────────────────────
check('status is the bridge state', service.status().ready === true && service.status().connected === false, JSON.stringify(service.status().ports))
check('ports come from the bridge', (await service.listPorts()).length === 1)
await service.open({ port: 'COM9', baudRate: 9600 })
check('open returns the negotiated settings', service.status().connected === true && service.status().config.baudRate === 9600, JSON.stringify(service.status().config))
await service.close()
check('close drops the connection', service.status().connected === false && service.status().config === null)

// ── encoding ───────────────────────────────────────────────────────────────
check('text encodes as UTF-8', asText(encodePayload({ text: 'AB' }).base64) === 'AB')
check('the line ending is appended', asText(encodePayload({ text: 'AB', lineEnding: 'crlf' }).base64) === 'AB\r\n')
check('hex accepts separators and 0x', asText(encodePayload({ text: '0xAA,0x55', encoding: 'hex' }).base64) === '\xaa\x55')
check('hex honours the line ending', asText(encodePayload({ text: 'AA', encoding: 'hex', lineEnding: 'lf' }).base64) === '\xaa\n')
check('byte counts are reported', encodePayload({ text: 'AB' }).bytes === 2 && encodePayload({ text: 'AA', encoding: 'hex' }).bytes === 1)
const throws = (fn) => { try { fn(); return false } catch { return true } }
check('empty text is refused', throws(() => encodePayload({ text: '' })))
check('empty hex is refused', throws(() => encodePayload({ text: '', encoding: 'hex' })))
check('odd hex digits are refused', throws(() => encodePayload({ text: 'ABC', encoding: 'hex' })))
check('non-hex characters are refused', throws(() => encodePayload({ text: 'ZZ', encoding: 'hex' })))

// ── sending ────────────────────────────────────────────────────────────────
await service.send({ text: 'PING', lineEnding: 'crlf' })
check('send reaches the bridge', bridge.sent.length === 1 && asText(bridge.sent[0].base64) === 'PING\r\n', JSON.stringify(bridge.sent[0]))
check('send reports its byte count', (await service.send({ text: 'AA55', encoding: 'hex' })).bytes === 2)
check('a transmission is logged as tx', bridge.log.since(-1).some((entry) => entry.kind === 'tx'), `${bridge.log.seq} entries`)
await service.sendBase64(b64('BYTES'), 'raw')
check('the panel path sends pre-encoded bytes', bridge.sent.at(-1).base64 === b64('BYTES'))

// ── bounded tail ───────────────────────────────────────────────────────────
bridge.log.clear()
const base = bridge.log.seq
for (let index = 1; index <= 250; index += 1) bridge.log.push({ kind: 'rx', b64: b64(`line-${index}`) })
const last = base + 250
const tail = service.tail({})
check('tail defaults to the documented window', tail.returned === DEFAULT_LIMIT, `returned=${tail.returned}`)
check('tail reports what it left out', tail.available === 250 && tail.omitted === 250 - DEFAULT_LIMIT, `available=${tail.available} omitted=${tail.omitted}`)
check('tail returns the newest entries', tail.entries.at(-1).seq === last && tail.entries[0].seq === last - DEFAULT_LIMIT + 1, `${tail.entries[0].seq}..${tail.entries.at(-1).seq}`)
check('tail exposes the cursor for the next read', tail.next === bridge.log.seq, `next=${tail.next}`)
check('a huge limit is clamped', service.tail({ limit: 9999 }).returned === MAX_LIMIT, `returned=${service.tail({ limit: 9999 }).returned}`)
check('a zero limit becomes one', service.tail({ limit: 0 }).returned === 1)
const incremental = service.tail({ since: last - 2 })
check('since returns only newer entries', incremental.returned === 2 && incremental.entries.every((entry) => entry.seq > last - 2), JSON.stringify(incremental.entries.map((entry) => entry.seq)))
check('a since beyond the log returns nothing', service.tail({ since: last + 100 }).returned === 0)

// ── bounded entries ────────────────────────────────────────────────────────
bridge.log.clear()
const big = 'A'.repeat(1000)
bridge.log.push({ kind: 'rx', b64: b64(big) })
const bounded = service.tail({ limit: 1, maxBytes: 16, hex: true }).entries[0]
check('an entry reports its full byte count', bounded.bytes === 1000, `bytes=${bounded.bytes}`)
check('an entry is truncated to maxBytes', bounded.text.length === 16 && bounded.hex.length === 32, `text=${bounded.text.length} hex=${bounded.hex.length}`)
check('truncation is flagged', bounded.truncated === true)
const full = service.tail({ limit: 1, maxBytes: MAX_PREVIEW_BYTES }).entries[0]
check('a large maxBytes is honoured and still flagged', full.truncated === false ? false : full.text.length === 512, `text=${full.text.length}`)
const noText = service.tail({ limit: 1, text: false }).entries[0]
check('text preview can be turned off', noText.text === undefined && noText.bytes === 1000, JSON.stringify(Object.keys(noText)))

bridge.log.clear()
bridge.log.push({ kind: 'rx', b64: b64('\x01\x02ok\n') })
const controls = service.tail({ limit: 1 }).entries[0]
check('control characters are made visible', controls.text === '··ok\n', JSON.stringify(controls.text))
check('printable keeps newlines', printable(Buffer.from('a\nb')) === 'a\nb')

bridge.log.clear()
bridge.log.push({ kind: 'err', text: 'x'.repeat(500) })
const notice = service.tail({ limit: 1 }).entries[0]
check('a notice line is capped and flagged', notice.text.length === 400 && notice.truncated === true, `len=${notice.text.length}`)
check('a notice carries no byte count', notice.bytes === undefined)
check('describeEntry is usable on its own', describeEntry({ seq: 1, at: 0, kind: 'rx', b64: b64('AB') }, { hex: true }).hex === '4142')

// ── the read-only facade other plugins receive ─────────────────────────────
// `ctx.provide` publishes to every plugin in the profile, so the published object
// must be the read half only: no writes, and no unbounded raw base64 channel.
const facade = createReadOnlyFacade(service)
check('the facade exposes the read methods', typeof facade.status === 'function' && typeof facade.tail === 'function' && typeof facade.listPorts === 'function', Object.keys(facade).join(','))
check('the facade has no write path', ['send', 'sendBase64', 'open', 'close', 'clear'].every((method) => facade[method] === undefined), ['send', 'sendBase64', 'open', 'close', 'clear'].filter((method) => facade[method] !== undefined).join(',') || 'none')
check('the facade hides the raw snapshot', facade.snapshot === undefined)
bridge.log.clear()
bridge.log.push({ kind: 'rx', b64: b64('hello') })
const facadeTail = facade.tail({ limit: 9999 })
check('the facade tail keeps the same ceiling', facadeTail.returned <= MAX_LIMIT && facadeTail.available === 1, `returned=${facadeTail.returned}`)
check('the facade never returns raw base64', facadeTail.entries.every((entry) => entry.b64 === undefined && typeof entry.text === 'string'), JSON.stringify(facadeTail.entries))
check('the facade status carries no write handle', facade.status().connected === false && typeof facade.status().ports !== 'undefined')

// ── the agent tool ─────────────────────────────────────────────────────────
const definition = serialToolDefinition(service)
check('tool name is stable', definition.name === TOOL_NAME && TOOL_NAME === 'serial_debugger', definition.name)
check('tool description explains what it returns', definition.description.length > 80 && /read-only/i.test(definition.description))
check('tool parameters name the actions', JSON.stringify(definition.parameters.properties.action.enum) === '["status","tail"]', JSON.stringify(definition.parameters.properties.action.enum))
check('the action is required and nothing else is admitted', JSON.stringify(definition.parameters.required) === '["action"]' && definition.parameters.additionalProperties === false)
check('every limit is bounded in the schema', definition.parameters.properties.limit.maximum === MAX_LIMIT && definition.parameters.properties.maxBytes.maximum === MAX_PREVIEW_BYTES)
check('tool output declares a schema and a renderer', typeof definition.output.schema === 'object' && typeof definition.output.render === 'function')
check('tool execution is marked concurrency-safe', definition.isConcurrencySafe() === true)

const rendered = definition.output.render({ action: 'status' }, { ok: true })
check('render produces a text block', rendered.length === 1 && rendered[0].type === 'text' && JSON.parse(rendered[0].text).ok === true)

bridge.log.clear()
bridge.log.push({ kind: 'rx', b64: b64('hello') })
const statusResult = await definition.execute({ action: 'status' })
check('status action returns the port state', statusResult.ok === true && statusResult.action === 'status' && statusResult.status.pid === 4242, JSON.stringify(statusResult.status))
const tailResult = await definition.execute({ action: 'tail', limit: 5, hex: true })
check('tail action returns entries and a cursor', tailResult.ok === true && tailResult.entries.length === 1 && typeof tailResult.next === 'number', JSON.stringify(tailResult.entries))
check('the tool honours the hex switch', tailResult.entries[0].hex === '68656c6c6f')
const defaulted = await definition.execute({})
check('a missing action defaults to tail', defaulted.action === 'tail' && defaulted.ok === true)
check('a non-object argument list still works', (await definition.execute(null)).ok === true && (await definition.execute('x')).ok === true)
check('an unknown action is refused', (await definition.execute({ action: 'send', text: 'hi' })).ok === false)
check('the tool cannot write: no send/open action exists', !definition.parameters.properties.action.enum.includes('send') && !definition.parameters.properties.action.enum.includes('open'))

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)

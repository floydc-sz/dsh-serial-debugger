/**
 * dsh-serial-debugger — the operations every caller shares.
 *
 * The panel's HTTP route and the agent tool answer from these methods, so the
 * two callers cannot drift into two implementations of "read the tail" or
 * "send bytes". Nothing here touches the harness: the factory takes the bridge
 * and returns plain functions, which is what makes every rule below testable
 * without a port, a child process, or a session.
 *
 * Read and write are separated on purpose. `tail`/`status` are safe for a model
 * to call unattended; `send`/`open` change hardware and are exposed only to the
 * route and to other plugins through the service, never to the agent tool.
 */

/** Entries a tail returns when the caller does not say. */
export const DEFAULT_LIMIT = 40
/** Hard ceiling on entries per tail, so a model call cannot pull the whole log. */
export const MAX_LIMIT = 200
/** Hard ceiling on the bytes previewed per entry. */
export const MAX_PREVIEW_BYTES = 512
/** Bytes previewed per entry when the caller does not say. */
export const DEFAULT_PREVIEW_BYTES = 96
/** Characters kept from a bridge notice line (sys/err entries carry text, not bytes). */
const MAX_NOTICE_CHARS = 400

const LINE_ENDINGS = { none: '', crlf: '\r\n', lf: '\n', cr: '\r' }
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

export function clampInt(value, min, max, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/**
 * Encode what a caller wants to transmit.
 *
 * Hex mode accepts the spellings a person types (`AA 55 01`, `0xAA,0x55`), and
 * the line ending is appended in whichever mode is in force. Both rejections
 * name the problem rather than returning padded bytes.
 */
export function encodePayload(request = {}) {
  const text = typeof request.text === 'string' ? request.text : ''
  const encoding = request.encoding === 'hex' ? 'hex' : 'text'
  const suffix = LINE_ENDINGS[request.lineEnding] ?? LINE_ENDINGS.none

  if (encoding === 'hex') {
    const cleaned = text.replace(/0x/gi, '').replace(/[\s,;:_-]+/g, '')
    if (cleaned === '' && suffix === '') throw new Error('hex payload is empty')
    if (!/^[0-9a-fA-F]*$/.test(cleaned)) throw new Error('hex payload contains a non-hex character')
    if (cleaned.length % 2 !== 0) throw new Error('hex payload needs an even number of digits')
    const bytes = Buffer.from(cleaned + Buffer.from(suffix, 'utf8').toString('hex'), 'hex')
    return { base64: bytes.toString('base64'), label: text, bytes: bytes.length, encoding, lineEnding: request.lineEnding ?? 'none' }
  }

  const payload = text + suffix
  if (payload === '') throw new Error('nothing to send')
  const bytes = Buffer.from(payload, 'utf8')
  return { base64: bytes.toString('base64'), label: text, bytes: bytes.length, encoding, lineEnding: request.lineEnding ?? 'none' }
}

/** Decode a byte slice for display: UTF-8, with control characters made visible. */
export function printable(bytes) {
  return Buffer.from(bytes).toString('utf8').replace(CONTROL, '·')
}

/**
 * Reduce one log entry to what a model can use without drowning in it.
 *
 * A byte entry carries its length, an optional hex view and an optional text
 * preview, each bounded; `truncated` says whether the preview is shorter than
 * the entry, so a reader knows to ask for the rest rather than assume it saw all.
 */
export function describeEntry(entry, options = {}) {
  const maxBytes = clampInt(options.maxBytes, 1, MAX_PREVIEW_BYTES, DEFAULT_PREVIEW_BYTES)
  const record = { seq: entry.seq, at: entry.at, kind: entry.kind }

  if (typeof entry.b64 !== 'string') {
    if (typeof entry.text === 'string') {
      record.text = entry.text.length > MAX_NOTICE_CHARS ? entry.text.slice(0, MAX_NOTICE_CHARS) : entry.text
      if (entry.text.length > MAX_NOTICE_CHARS) record.truncated = true
    }
    return record
  }

  const bytes = Buffer.from(entry.b64, 'base64')
  const head = bytes.subarray(0, Math.min(maxBytes, bytes.length))
  record.bytes = bytes.length
  if (bytes.length > head.length) record.truncated = true
  if (options.hex === true) record.hex = head.toString('hex')
  if (options.text !== false) record.text = printable(head)
  return record
}

/**
 * The read-only half, for other plugins.
 *
 * `ctx.provide` publishes whatever it is given to every plugin in the profile, so
 * what it is given is exactly this: status, the port list, and the bounded tail.
 * The write path stays in the internal service, behind the panel's route, and the
 * raw base64 snapshot stays there too — a consumer that wants more than the
 * bounded view has to change hardware through its own tool, with its own prompt,
 * rather than through a service that silently carried one.
 */
export function createReadOnlyFacade(service) {
  return {
    /** Port state, negotiated settings and last error. */
    status: () => service.status(),
    /** Ports the operating system lists, as the panel shows them. */
    listPorts: () => service.listPorts(),
    /** Bounded, decoded entries: no raw base64, capped by MAX_LIMIT/MAX_PREVIEW_BYTES. */
    tail: (options = {}) => service.tail(options),
  }
}

/**
 * Build the service the route, the tool and other plugins share.
 * @param bridge - the SerialBridge: `status()`, `log`, `listPorts()`, `open()`, `close()`, `send()`.
 */
export function createSerialService(bridge) {
  return {
    /** Port state, negotiated settings and the error a reader needs. */
    status: () => bridge.status(),

    /**
     * Raw entries for the panel: base64 preserved, because the browser decodes it.
     * @param options.since - sequence cursor; negative or absent means the tail.
     */
    snapshot: (options = {}) => {
      const since = Number(options.since)
      const cursor = Number.isFinite(since) && since >= 0 ? Math.trunc(since) : -1
      return { lines: bridge.log.since(cursor), next: bridge.log.seq }
    },

    /**
     * Bounded, decoded entries for a model turn.
     * @param options - `since`, `limit`, `hex`, `text`, `maxBytes`.
     */
    tail: (options = {}) => {
      const limit = clampInt(options.limit, 1, MAX_LIMIT, DEFAULT_LIMIT)
      const since = Number(options.since)
      const cursor = Number.isFinite(since) && since >= 0 ? Math.trunc(since) : -1
      const available = bridge.log.since(cursor)
      const entries = available.slice(-limit)
      return {
        entries: entries.map((entry) => describeEntry(entry, options)),
        next: bridge.log.seq,
        returned: entries.length,
        available: available.length,
        omitted: available.length - entries.length,
      }
    },

    listPorts: () => bridge.listPorts(),
    open: (settings) => bridge.open(settings),
    close: () => bridge.close(),

    /** Transmit bytes the caller already encoded (the panel's path). */
    sendBase64: (base64, label, connectionId) => bridge.send(base64, label, connectionId),

    /** Transmit text or hex, encoded here, for tools and other plugins. */
    send: async (request = {}) => {
      const encoded = encodePayload(request)
      await bridge.send(encoded.base64, encoded.label)
      return { bytes: encoded.bytes, encoding: encoded.encoding, lineEnding: encoded.lineEnding, next: bridge.log.seq }
    },

    clear: () => {
      bridge.log.clear()
      return { next: bridge.log.seq }
    },
  }
}

/**
 * dsh-serial-debugger — host half.
 *
 * Owns the serial port on behalf of the browser panel. Windows exposes no
 * in-box way to drive a COM port from Node without a native addon, so the port
 * is held by a persistent Windows PowerShell child (`lib/serial-helper.ps1`)
 * that ships with .NET's `System.IO.Ports`. This half speaks newline-delimited
 * JSON to that child, keeps a bounded receive/transmit log, and republishes it
 * to the client half over one HTTP route owned by this plugin.
 *
 * Deliberately depends on nothing but Node builtins: no `@deepseek-ai/*` import,
 * no native module, no build step. The harness surfaces used are
 * `ctx.webServer.register` (a plain `node:http` route), `ctx.provide` (the
 * `serialDebugger` service the route and the agent tool share) and
 * `ctx.tools.register` (the read-only `serial_debugger` tool), plus `ctx.effect`
 * for lifecycle cleanup.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createReadOnlyFacade, createSerialService } from './serial-service.js'
import { serialToolDefinition } from './serial-tool.js'

const HERE = dirname(fileURLToPath(import.meta.url))
/** The Windows bridge script: it drives System.IO.Ports, which ships with the OS. */
const WINDOWS_HELPER = join(HERE, 'serial-helper.ps1')
/** The POSIX bridge script: Linux and macOS have no System.IO.Ports in the box. */
const POSIX_HELPER = join(HERE, 'serial-helper.mjs')
/**
 * `DSH_SERIAL_HELPER` points at an alternative bridge speaking the same NDJSON
 * protocol. A `.mjs`/`.cjs`/`.js` path is run with this process's own Node on any
 * platform; anything else goes to the platform's shell. Deployments use this to
 * swap a backend, and the no-hardware tests use it to install their double.
 */
const HELPER_OVERRIDE = (() => {
  const override = process.env.DSH_SERIAL_HELPER
  return typeof override === 'string' && override.trim() !== '' ? override.trim() : null
})()

/** True when a script path should be run by Node rather than by the platform shell. */
function isNodeScript(script) {
  return /\.(mjs|cjs|js)$/i.test(script)
}

/** Route prefix owned by this plugin. */
const ROUTE = '/dsh-serial-debugger'
/** Entries retained in the receive/transmit log. */
const MAX_LINES = 4000
/** Total payload bytes retained before the oldest entries are dropped. */
const MAX_LOG_BYTES = 8 * 1024 * 1024
/** Entries returned when a client asks for the current tail. */
const TAIL_LINES = 500
/** Largest accepted request body. */
const MAX_BODY_BYTES = 1_000_000

/** Bounds applied to client-supplied port settings. */
const LIMITS = {
  baudRate: [50, 12_000_000],
  dataBits: [5, 8],
}

const PARITY_VALUES = ['None', 'Odd', 'Even', 'Mark', 'Space']
const STOP_BITS_VALUES = ['One', 'OnePointFive', 'Two']
const HANDSHAKE_VALUES = ['None', 'XOnXOff', 'RequestToSend', 'RequestToSendXOnXOff']

export const name = 'serial-debugger'

/** Resolve the PowerShell executable that carries the Windows serial bridge. */
function resolveShell() {
  const override = process.env.DSH_SERIAL_POWERSHELL
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const root = process.env.SystemRoot || 'C:\\Windows'
  // Windows PowerShell is present on every supported Windows install.
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * Resolve how to start the serial bridge: an interpreter and its arguments.
 *
 * POSIX runs the helper with `process.execPath` — the very Node that runs the
 * host — so starting a bridge involves no PATH lookup, shebang, or executable
 * bit, and cannot pick up a different Node than the one the plugin is using.
 */
function resolveBridge() {
  const script = HELPER_OVERRIDE ?? (process.platform === 'win32' ? WINDOWS_HELPER : POSIX_HELPER)
  if (isNodeScript(script)) return { command: process.execPath, args: [script], script }
  if (process.platform === 'win32') {
    return {
      command: resolveShell(),
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      script,
    }
  }
  return { command: process.execPath, args: [script], script }
}

function clampInt(value, [min, max], fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

function pickEnum(value, allowed, fallback) {
  if (typeof value !== 'string') return fallback
  const match = allowed.find((item) => item.toLowerCase() === value.trim().toLowerCase())
  return match === undefined ? fallback : match
}

/**
 * The number of bytes a base64 payload carries.
 *
 * Three characters encode two bytes, so the length alone over-counts by the
 * padding: `AQ==` is one byte, not three. The count is recorded once, where
 * the bytes are known, so every reader reports the same number.
 */
function byteLength(base64) {
  if (typeof base64 !== 'string' || base64 === '') return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

/** Bounded receive/transmit log with a monotonic sequence for incremental reads. */
class SerialLog {
  constructor() {
    this.streamId = randomUUID()
    this.entries = []
    this.bytes = 0
    this.seq = 0
  }

  push(entry) {
    this.seq += 1
    const record = { seq: this.seq, at: Date.now(), ...entry }
    this.entries.push(record)
    this.bytes += record.b64 === undefined ? 0 : record.b64.length
    while (this.entries.length > MAX_LINES || (this.bytes > MAX_LOG_BYTES && this.entries.length > 1)) {
      const dropped = this.entries.shift()
      this.bytes -= dropped.b64 === undefined ? 0 : dropped.b64.length
    }
    return record
  }

  /** Entries newer than `since`; a negative `since` returns the current tail. */
  since(since) {
    if (!Number.isFinite(since) || since < 0) return this.entries.slice(-TAIL_LINES)
    return this.entries.filter((entry) => entry.seq > since)
  }

  clear() {
    this.entries = []
    this.bytes = 0
  }
}

/**
 * One serial bridge: the PowerShell child, its negotiated port settings, and the
 * traffic log. The child starts lazily on first use because interpreter startup
 * costs roughly two seconds.
 */
class SerialBridge {
  constructor() {
    this.child = null
    this.startPromise = null
    this.startResolve = null
    this.startReject = null
    this.startTimer = null
    this.queue = Promise.resolve()
    this.pending = null
    this.ready = false
    this.ports = []
    this.config = null
    this.connectionId = null
    this.intent = 0
    this.lastError = null
    this.log = new SerialLog()
    this.stdoutCarry = ''
    this.disposed = false
  }

  /**
   * Run one operation at a time.
   *
   * A serial port is a single wire: two writes that overlap corrupt each
   * other, and a port switch (close, then open) is two commands that must not
   * be split by another command in between. The queue makes that structural
   * instead of a convention every caller has to remember.
   */
  enqueue(operation) {
    const result = this.queue.then(() => {
      if (this.disposed) throw new Error('the serial bridge has been disposed')
      return operation()
    })
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Resolve or reject the command that is in flight. */
  settle(error) {
    const pending = this.pending
    if (pending === null) return
    this.pending = null
    clearTimeout(pending.timer)
    if (error) pending.reject(error)
    else pending.resolve()
  }

  /** Settle the startup handshake, one way or the other. */
  settleStart(error) {
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer)
      this.startTimer = null
    }
    const resolve = this.startResolve
    const reject = this.startReject
    this.startResolve = null
    this.startReject = null
    if (resolve === null || reject === null) return
    if (error) reject(error)
    else resolve()
  }

  /**
   * Detach from a child that is gone or unusable.
   *
   * The state is cleared first, so a late callback from the old process cannot
   * touch the replacement that takes its place, and both the startup handshake
   * and the command in flight are settled instead of waiting for their
   * timeouts.
   */
  reset(child, error) {
    if (child !== this.child) return
    this.child = null
    this.ready = false
    this.config = null
    this.ports = []
    this.connectionId = null
    this.intent++
    this.stdoutCarry = ''
    this.startPromise = null
    this.settleStart(error)
    this.settle(error)
    if (this.disposed) return
    this.lastError = error.message
    this.note(error.message, 'err')
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }

  /** Record a bridge-level notice in the log. */
  note(text, kind = 'sys') {
    this.log.push({ kind, text })
  }

  /**
   * Fold one bridge event into the host state.
   *
   * Every command carries a `requestId`, and the bridge echoes it on the reply
   * that answers that command. A reply whose id does not match the command in
   * flight is ignored, so a late or duplicated answer cannot settle the wrong
   * request. The events the bridge raises on its own — `ready`, `data`, a
   * device disconnect — carry no id and never answer a command.
   */
  handleEvent(event) {
    const pending = this.pending
    const tagged = typeof event.requestId === 'string' && event.requestId !== ''

    if (tagged) {
      if (pending === null || pending.requestId !== event.requestId) return
      if (event.type !== pending.type && event.type !== 'error') return
    } else if (event.type !== 'ready' && event.type !== 'data' &&
               event.type !== 'closed' && event.type !== 'error' && event.type !== 'bye') {
      return
    }

    switch (event.type) {
      case 'ready':
        this.ready = true
        this.ports = Array.isArray(event.ports) ? event.ports : []
        this.note(`serial bridge ready (pid ${event.pid})`)
        this.settleStart()
        return
      case 'ports':
        this.ports = Array.isArray(event.ports) ? event.ports : []
        if (tagged) this.settle()
        return
      case 'opened':
        this.connectionId = randomUUID()
        this.config = {
          port: event.port,
          baudRate: event.baudRate,
          dataBits: event.dataBits,
          parity: event.parity,
          stopBits: event.stopBits,
          handshake: event.handshake,
        }
        this.lastError = null
        this.note(`opened ${event.port} @ ${event.baudRate} ${event.dataBits}${String(event.parity).charAt(0)}${event.stopBits}`)
        if (tagged) this.settle()
        return
      case 'closed':
        this.config = null
        this.connectionId = null
        if (!tagged) this.intent++
        this.note('port closed')
        // A close the bridge reports on its own means the device went away, so
        // the command in flight cannot be answered any more.
        if (tagged) this.settle()
        else this.settle(new Error('the serial port was closed by the device'))
        return
      case 'data':
        if (typeof event.base64 === 'string' && event.base64 !== '') {
          this.log.push({ kind: 'rx', b64: event.base64, bytes: byteLength(event.base64) })
        }
        return
      case 'written':
        // The transmit is committed here, synchronously, so it lands in the log
        // before any echo the bridge sends in the same breath.
        if (pending !== null && pending.tx !== undefined) this.log.push(pending.tx)
        if (tagged) this.settle()
        return
      case 'error':
        this.lastError = event.message
        this.note(`error${event.op ? ` (${event.op})` : ''}: ${event.message}`, 'err')
        if (tagged) this.settle(new Error(event.message))
        return
      case 'bye':
        this.reset(this.child, new Error('serial bridge shut down unexpectedly'))
        return
      default:
        return
    }
  }

  handleStdout(text) {
    this.stdoutCarry += text
    for (;;) {
      const index = this.stdoutCarry.indexOf('\n')
      if (index < 0) break
      const line = this.stdoutCarry.slice(0, index).trim()
      this.stdoutCarry = this.stdoutCarry.slice(index + 1)
      if (line === '') continue
      try {
        this.handleEvent(JSON.parse(line))
      } catch {
        this.note(`unparsed bridge output: ${line.slice(0, 200)}`)
      }
    }
  }

  /** Start the bridge child once; resolves when it reports ready. */
  start() {
    if (this.disposed) return Promise.reject(new Error('the serial bridge has been disposed'))
    if (this.startPromise !== null) return this.startPromise

    const bridge = resolveBridge()
    let promise = null
    let spawnFailed = false
    promise = new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(bridge.command, bridge.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      } catch (error) {
        spawnFailed = true
        reject(new Error(`could not start the serial bridge (${bridge.script}): ${error instanceof Error ? error.message : String(error)}`))
        return
      }

      this.child = child
      this.startResolve = resolve
      this.startReject = reject
      child.stdin.on('error', (error) => {
        this.reset(child, new Error(`serial bridge input error: ${error.message}`))
      })

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        // A late chunk from a replaced process must not reach the new one.
        if (this.child === child) this.handleStdout(chunk)
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        const text = String(chunk).trim()
        if (text !== '') this.note(`bridge stderr: ${text.slice(0, 400)}`, 'err')
      })
      child.on('error', (error) => {
        if (this.child !== child) return
        this.reset(child, new Error(`the serial bridge failed to start: ${error.message}`))
      })
      child.on('exit', (code, signal) => {
        if (this.child !== child) return
        this.reset(child, new Error(`the serial bridge exited (code ${code ?? 'null'}${signal ? `, ${signal}` : ''})`))
      })

      // A bridge that never greets is a failure the next attempt may retry.
      this.startTimer = setTimeout(() => {
        this.reset(child, new Error('the serial bridge did not become ready within 30s'))
      }, 30_000)
      if (typeof this.startTimer.unref === 'function') this.startTimer.unref()
    })

    this.startPromise = promise
    // A start that failed on its own must not poison the next attempt: the
    // promise is dropped so the next call spawns a fresh child. A child that
    // started fine keeps its promise until it dies.
    const drop = () => {
      if (spawnFailed && this.startPromise === promise) this.startPromise = null
    }
    promise.then(drop, drop)
    return this.startPromise
  }

  /** Send one command line to the child. */
  command(payload) {
    const child = this.child
    if (child === null || child.stdin === null || child.stdin.destroyed) {
      throw new Error('the serial bridge is not running')
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
      if (error) this.reset(child, new Error(`serial bridge write failed: ${error.message}`))
    })
  }

  /**
   * Run one command and wait for the reply that answers it.
   *
   * The command carries a fresh `requestId`, and only a reply with that id
   * settles it: a reply for another command, or an unsolicited event, is
   * ignored.
   *
   * @param payload - command written to the child.
   * @param type - the event type that answers the command.
   * @param timeoutMs - how long to wait before rejecting.
   * @param extra - `tx`: the log entry to commit once the write is confirmed.
   */
  request(payload, type, timeoutMs, extra = {}) {
    return this.start().then(() => new Promise((resolve, reject) => {
      const requestId = randomUUID()
      const child = this.child
      const pending = { requestId, type, resolve, reject, timer: null, tx: extra.tx }
      pending.timer = setTimeout(() => {
        if (this.pending === pending) this.reset(child, new Error(`the serial bridge did not answer "${payload.op}" within ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending = pending
      try {
        this.command({ ...payload, requestId })
      } catch (error) {
        this.reset(child, error instanceof Error ? error : new Error(String(error)))
      }
    }))
  }

  /** Read the current port list from the operating system. */
  listPorts() {
    return this.enqueue(async () => {
      await this.request({ op: 'list' }, 'ports', 20_000)
      return this.ports
    })
  }

  /** Open a port with validated settings. */
  open(raw) {
    this.intent++
    return this.enqueue(() => this.openInternal(raw))
  }

  /** Open a port; the queue keeps this beside the close it may need. */
  async openInternal(raw) {
    const requested = typeof raw === 'object' && raw !== null ? raw : {}
    const portName = typeof requested.port === 'string' ? requested.port.trim() : ''
    if (portName === '') throw new Error('no port was selected')
    if (!/^[A-Za-z0-9._\\/-]{1,64}$/.test(portName)) throw new Error(`invalid port name: ${portName}`)

    const settings = {
      op: 'open',
      port: portName,
      baudRate: clampInt(requested.baudRate, LIMITS.baudRate, 115200),
      dataBits: clampInt(requested.dataBits, LIMITS.dataBits, 8),
      parity: pickEnum(requested.parity, PARITY_VALUES, 'None'),
      stopBits: pickEnum(requested.stopBits, STOP_BITS_VALUES, 'One'),
      handshake: pickEnum(requested.handshake, HANDSHAKE_VALUES, 'None'),
      dtr: requested.dtr === undefined ? true : Boolean(requested.dtr),
      rts: requested.rts === undefined ? true : Boolean(requested.rts),
    }

    if (this.config !== null) await this.closeInternal()
    await this.request(settings, 'opened', 20_000)
    return this.config
  }

  /** Close the port if one is open. */
  close() {
    this.intent++
    return this.enqueue(() => this.closeInternal())
  }

  /** Close the port; the queue keeps this beside the open it may precede. */
  async closeInternal() {
    if (this.child === null) {
      this.config = null
      return
    }
    try {
      await this.request({ op: 'close' }, 'closed', 10_000)
    } finally {
      this.config = null
    }
  }

  /** Transmit already-encoded bytes and record them once the write is confirmed. */
  send(b64, label, expectedConnection) {
    const intent = this.intent
    const connection = this.connectionId
    return this.enqueue(() => {
      if (!connection) throw new Error('the port is not open')
      if (intent !== this.intent || connection !== this.connectionId ||
          (expectedConnection !== undefined && expectedConnection !== connection)) {
        throw new Error('the serial connection changed; send cancelled')
      }
      return this.sendInternal(b64, label)
    })
  }

  /** Write to the port; the queue keeps two writes from overlapping. */
  async sendInternal(b64, label) {
    if (this.config === null) throw new Error('the port is not open')
    if (typeof b64 !== 'string' || b64 === '') throw new Error('nothing to send')
    if (b64.length > 4_000_000) throw new Error('the payload is too large')
    const tx = { kind: 'tx', b64, text: label, bytes: byteLength(b64) }
    await this.request({ op: 'write', base64: b64 }, 'written', 15_000, { tx })
  }

  /** Snapshot for the client panel. */
  status() {
    return {
      ready: this.ready,
      connected: this.config !== null,
      connectionId: this.connectionId,
      config: this.config,
      ports: this.ports,
      lastError: this.lastError,
      pid: this.child === null ? null : this.child.pid ?? null,
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    const child = this.child
    this.child = null
    this.ready = false
    this.config = null
    // Nothing will answer the command in flight now.
    this.connectionId = null
    this.intent++
    this.settleStart(new Error('the serial bridge has been disposed'))
    this.settle(new Error('the serial bridge has been disposed'))
    if (child === null) return
    try {
      if (child.stdin !== null && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
        child.stdin.end()
      }
    } catch {
      // The child is already gone; fall through to the kill below.
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Already exited.
      }
    }, 3000)
    if (typeof timer.unref === 'function') timer.unref()
  }
}

/**
 * Origins a browser page may call this route from.
 *
 * DSH does not put an access check in front of a plugin's `webServer` route — the
 * plugin owns it — and this route drives a serial port: opening, closing and writing
 * to hardware. Without a check, any page the reader has open could reach it. The
 * packaged desktop shell serves the panel from `dsh-app://app`, so that origin is the
 * default; `DSH_SERIAL_ALLOWED_ORIGINS` adds others (comma separated) for a custom
 * carrier.
 */
const DEFAULT_ALLOWED_ORIGINS = ['dsh-app://app']

function allowedOrigins() {
  const extra = process.env.DSH_SERIAL_ALLOWED_ORIGINS
  const list = typeof extra === 'string' ? extra.split(',').map((item) => item.trim()).filter((item) => item !== '') : []
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...list])
}

/**
 * Whether a request may be served, and which origin to echo back.
 *
 * A request with no `Origin` is allowed: non-browser clients (the tests, curl) never
 * send one, and a browser always attaches it to `fetch`/XHR — including cross-site
 * GETs — so the absence of the header cannot be used by a web page to slip through.
 * Same-origin requests are recognised by comparing the origin's host to `Host`.
 */
function originVerdict(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return { ok: true, echo: null }
  if (allowedOrigins().has(origin)) return { ok: true, echo: origin }
  const host = req.headers.host
  if (typeof host === 'string' && host !== '') {
    try {
      if (new URL(origin).host === host) return { ok: true, echo: origin }
    } catch {
      // A malformed Origin cannot be trusted; fall through to the refusal.
    }
  }
  return { ok: false, echo: null }
}

/**
 * DSH's own admission check, when the host provides it.
 *
 * `connection.requestRejection` applies the carrier's Host/Origin checks and browser
 * authentication to a plugin-owned route, and returns 401, 403, or undefined. This is
 * the check the host trusts, so it runs first; the Origin gate below stays as the
 * fallback for a DSH too old to expose the service (it appeared before 0.2.2-rc.5).
 */
function dshRejection(ctx, req) {
  if (typeof ctx.get !== 'function') return undefined
  const connection = ctx.get('connection')
  if (connection === undefined || connection === null) return undefined
  if (typeof connection.requestRejection !== 'function') return undefined
  try {
    return connection.requestRejection({ headers: req.headers })
  } catch {
    // A host that cannot answer must not turn into an open route.
    return 403
  }
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  }
  // CORS is granted only to an origin the route accepted, and echoed rather than
  // wildcarded: `*` is what made a disclosure necessary in the first place.
  const echo = res.__corsOrigin
  if (typeof echo === 'string' && echo !== '') {
    headers['access-control-allow-origin'] = echo
    headers['access-control-allow-headers'] = 'content-type'
    headers['access-control-allow-methods'] = 'GET, POST, OPTIONS'
    headers.vary = 'origin'
  }
  res.writeHead(statusCode, headers)
  res.end(body)
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Mount the serial bridge and its HTTP route.
 * @param ctx - the host plugin context.
 */
export function apply(ctx, config = {}) {
  const bridge = new SerialBridge()
  ctx.effect(() => () => bridge.dispose(), 'serial-debugger: serial bridge')

  // The agent switch. It is read from the row's `config` without a Schemastery
  // `Config` export on purpose: that schema runtime comes from a DSH package, and
  // this plugin ships with no `@deepseek-ai/*` dependency. Default is on; a
  // profile patch can set `config: { agentRead: false }` to keep the tool out.
  const agentRead = config === null || typeof config !== 'object' ? true : config.agentRead !== false

  // One implementation behind two callers: the panel's route and the agent tool
  // answer from these methods, so a rule added here reaches both of them.
  const service = createSerialService(bridge)
  // Other plugins receive the read-only facade — never the write path and never
  // the raw snapshot. Registering is optional so a host without `provide` keeps
  // the route and the tool working.
  if (typeof ctx.provide === 'function') ctx.provide('serialDebugger', createReadOnlyFacade(service))

  // Last diagnostics frame posted by the client half. The panel already reports
  // bridge problems itself; this carries what only the page can observe — which
  // slot entries it sees and whether its sidebar row actually rendered — so a
  // mount problem is diagnosable without a browser console.
  let report = null

  const handler = async (req, res) => {
    // The host's admission runs first: it owns Host/Origin checks and browser
    // authentication, so a route that skips it is exactly what the catalog disclosed.
    const rejection = dshRejection(ctx, req)
    if (rejection !== undefined) {
      sendJson(res, rejection, { ok: false, error: '请求未被宿主接纳' })
      return
    }

    // Checked before anything else, including the preflight: a page the reader has open
    // must not be able to open a serial port or write to one through this route.
    const verdict = originVerdict(req)
    if (!verdict.ok) {
      sendJson(res, 403, { ok: false, error: '请求来源不被允许' })
      return
    }
    res.__corsOrigin = verdict.echo

    const method = req.method ?? 'GET'
    if (method === 'OPTIONS') {
      sendJson(res, 204, {})
      return
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const action = url.pathname.slice(ROUTE.length).replace(/^\/+/, '')

    try {
      if (action === 'state' || action === '') {
        const rawSince = Number(url.searchParams.get('since'))
        const snapshot = service.snapshot({ since: url.searchParams.has('since') ? rawSince : -1 })
        sendJson(res, 200, {
          ok: true,
          streamId: bridge.log.streamId,
          status: service.status(),
          report,
          lines: snapshot.lines,
          next: snapshot.next,
        })
        return
      }

      if (action === 'ports') {
        const ports = await service.listPorts()
        sendJson(res, 200, { ok: true, ports, status: service.status() })
        return
      }

      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `${action} requires POST` })
        return
      }

      const body = await readJsonBody(req)

      if (action === 'open') {
        const config = await service.open(body)
        sendJson(res, 200, { ok: true, config, status: service.status() })
        return
      }

      if (action === 'close') {
        await service.close()
        sendJson(res, 200, { ok: true, status: service.status() })
        return
      }

      if (action === 'send') {
        await service.sendBase64(body.base64, typeof body.label === 'string' ? body.label : undefined, body.connectionId)
        sendJson(res, 200, { ok: true, next: bridge.log.seq })
        return
      }

      if (action === 'report') {
        report = { at: Date.now(), payload: body }
        sendJson(res, 200, { ok: true })
        return
      }

      if (action === 'clear') {
        sendJson(res, 200, { ok: true, streamId: bridge.log.streamId, ...service.clear() })
        return
      }

      sendJson(res, 404, { ok: false, error: `unknown action: ${action}` })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      sendJson(res, 200, { ok: false, error: message, status: service.status() })
    }
  }

  // The agent surface, beside the browser one, and behind `agentRead`. The tool
  // is registered globally — every agent in the profile can call it, subagents
  // included — which is why the switch exists. Registration is guarded: a host
  // that rejects the definition must not take the panel's route down with it, so
  // the failure lands in the receive log instead of being thrown out of the effect.
  if (agentRead) {
    ctx.inject(['tools'], (toolsCtx) => {
      toolsCtx.effect(
        () => {
          try {
            return toolsCtx.tools.register(serialToolDefinition(service))
          } catch (error) {
            bridge.note(`agent tool not registered: ${error instanceof Error ? error.message : String(error)}`, 'err')
            return () => {}
          }
        },
        'serial-debugger: agent tool',
      )
    })
  } else {
    bridge.note('agent tool disabled (config.agentRead is false)', 'sys')
  }

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: ROUTE, handler }),
      'serial-debugger: http route',
    )
  })
}

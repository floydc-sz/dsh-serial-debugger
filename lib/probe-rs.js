/**
 * probe-rs backend: SWD flashing for J-Link and DAPLink probes.
 *
 * Nothing here talks to the probe itself — probe-rs owns the USB link and the
 * per-chip flash algorithms, which is the whole reason this route was chosen:
 * one optional external tool covers both probe families, and the plugin keeps
 * its "no native module" property. When the tool is missing every entry point
 * degrades to `found: false` and the panel shows install instructions.
 *
 * Two behaviours are worth knowing before reading the code:
 *
 *   · probe-rs draws a progress bar on stderr with `\r` and ANSI escapes, so a
 *     naive line reader floods the log with hundreds of snapshots. `parseProgress`
 *     reduces each snapshot to {phase, percent} and the runner emits an event only
 *     when one of those changes; everything unparseable is passed through, because
 *     the reason a flash failed is almost always in the raw text.
 *
 *   · the subcommand used to write a binary depends on the probe-rs version
 *     (`download` on current builds, `flash` on older ones). That is decided by
 *     asking the tool, not by comparing version strings.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/** Longest single probe-rs run before it is killed. */
const RUN_TIMEOUT_MS = 180_000
/** Chip names the catalogue is cached for; it is large and changes rarely. */
const CHIP_CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** Bytes of probe-rs output kept for the failure classifier. */
const MAX_CAPTURE = 64 * 1024
/** Largest firmware accepted for flashing. */
export const MAX_FIRMWARE_BYTES = 64 * 1024 * 1024

const SUPPORTED_EXTENSIONS = ['.elf', '.hex']

/**
 * Where `probe-rs` may live, most explicit first.
 *
 * `DSH_PROBE_RS` mirrors the `DSH_SERIAL_HELPER` override the serial half
 * already honours, and exists so tests can point at a fake without a real
 * toolchain anywhere on the machine.
 */
function candidates(env = process.env) {
  const list = []
  const override = typeof env.DSH_PROBE_RS === 'string' ? env.DSH_PROBE_RS.trim() : ''
  if (override !== '') list.push(override)
  const exe = process.platform === 'win32' ? 'probe-rs.exe' : 'probe-rs'
  const home = homedir()
  list.push(exe)
  if (process.platform === 'win32') {
    for (const dir of [
      join(home, '.cargo', 'bin'),
      join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'probe-rs'),
      join(env.ProgramFiles ?? 'C:\\Program Files', 'probe-rs'),
    ]) list.push(join(dir, exe))
  } else {
    for (const dir of [join(home, '.cargo', 'bin'), join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin']) {
      list.push(join(dir, exe))
    }
  }
  return [...new Set(list)]
}

/** A path-shaped candidate is only usable when it exists; a bare name is for PATH. */
function usable(command) {
  if (!command.includes('/') && !command.includes('\\')) return true
  return existsSync(command)
}

/**
 * Turn a candidate into something `spawn` can start.
 *
 * A `.mjs`/`.cjs`/`.js` target is run by this process's own Node — the same rule
 * the serial bridge applies to `DSH_SERIAL_HELPER`, and what makes the fake
 * probe-rs in `tools/` runnable on every platform without an executable bit.
 */
function spawnTarget(command, args) {
  if (/\.(mjs|cjs|js)$/i.test(command)) return { command: process.execPath, args: [command, ...args] }
  return { command, args: [...args] }
}

/**
 * Run one probe-rs invocation and collect its output.
 *
 * `onLine` receives every completed line (stdout and stderr interleaved). A
 * carriage return counts as a line end so progress snapshots are seen as they
 * are drawn rather than when the stream happens to flush a newline.
 */
function runOnce(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS
  const target = spawnTarget(command, args)
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(target.command, target.args, { windowsHide: true })
    } catch (error) {
      resolve({ ok: false, code: -1, signal: null, text: '', error: String(error && error.message) })
      return
    }
    let text = ''
    let carry = ''
    let settled = false
    const emit = (line) => {
      if (options.onLine !== undefined) options.onLine(line)
    }
    const feed = (chunk) => {
      carry += chunk
      // \r is a line end for progress bars; keep the trailing fragment for the next chunk.
      const parts = carry.split(/[\r\n]/)
      carry = parts.pop() ?? ''
      for (const part of parts) {
        if (part !== '') emit(part)
        text += `${part}\n`
        if (text.length > MAX_CAPTURE) text = text.slice(-MAX_CAPTURE)
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)

    const timer = setTimeout(() => {
      if (!settled) options.onTimeout?.()
      try {
        child.kill()
      } catch {}
    }, timeoutMs)

    const finish = (code, signal, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (carry !== '') {
        emit(carry)
        text += carry
      }
      resolve({ ok: code === 0, code, signal, text, error })
    }
    child.on('error', (error) => finish(-1, null, String(error && error.message)))
    child.on('close', (code, signal) => finish(code, signal))
    if (options.onChild !== undefined) options.onChild(child)
  })
}

/** `[0]: STLink V2-1 -- 0483:374b:0672FF5148 (ST-Link)` → probe records. */
export function parseProbeList(text) {
  const probes = []
  for (const raw of String(text).split(/\r?\n/)) {
    const match = /^\s*\[(\d+)\]:\s*(.+?)\s+--\s+([0-9A-Fa-f]{4}):([0-9A-Fa-f]{4}):(\S*)\s*(?:\((.*)\))?\s*$/.exec(raw)
    if (match === null) continue
    probes.push({
      index: Number(match[1]),
      name: match[2].trim(),
      vid: match[3].toLowerCase(),
      pid: match[4].toLowerCase(),
      serial: match[5],
      family: match[6] === undefined ? '' : match[6].trim(),
    })
  }
  return probes
}

/** Phase vocabulary probe-rs uses, mapped to a stable key the client can translate. */
const PHASES = [
  [/eras/i, 'erase'],
  [/program|writ/i, 'program'],
  [/verif|read.?back/i, 'verify'],
  [/reset/i, 'reset'],
  [/finish|done|complete/i, 'done'],
]

/**
 * Reduce one progress snapshot to {phase, percent}.
 *
 * Returns null for anything that is not a progress line, so the caller can keep
 * the raw text. Both shapes probe-rs emits are handled: a percentage, and a
 * done/total pair with a KiB/MiB unit.
 */
export function parseProgress(line) {
  const text = String(line).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
  let percent = null
  const pct = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(text)
  if (pct !== null) {
    percent = Math.max(0, Math.min(100, Number(pct[1])))
  } else {
    const pair = /(\d+(?:\.\d+)?)\s*(?:KiB|MiB|B)?\s*\/\s*(\d+(?:\.\d+)?)\s*(KiB|MiB)/i.exec(text)
    if (pair !== null) {
      const done = Number(pair[1])
      const total = Number(pair[2])
      if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
        percent = Math.max(0, Math.min(100, (done / total) * 100))
      }
    }
  }
  if (percent === null) return null
  let phase = 'working'
  for (const [pattern, key] of PHASES) {
    if (pattern.test(text)) {
      phase = key
      break
    }
  }
  return { phase, percent: Math.round(percent) }
}

/** `probe-rs chip list` prints one name per line; keep the identifier column. */
export function parseChipList(text) {
  const names = []
  const seen = new Set()
  for (const raw of String(text).split(/\r?\n/)) {
    const name = raw.trim().split(/\s+/)[0]
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) continue
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

/**
 * Turn probe-rs's failure text into an actionable hint.
 *
 * The panel shows `hint`; `code` exists so tests can assert the mapping without
 * freezing the wording.
 */
export function classifyFailure(text) {
  const body = String(text)
  // Checked before the busy rule: this one also says "failed to open", but the fix is a
  // driver swap, and telling the reader to close Keil would send them the wrong way.
  if (/incompatible driver|winusb|zadig/i.test(body)) {
    return {
      code: 'driver',
      hint: 'J-Link 装的是 SEGGER 驱动，probe-rs 需要 WinUSB：用 Zadig 把这个设备的驱动换成 WinUSB（换完后 SEGGER 自家的工具将无法再使用它）。',
    }
  }
  if (/no connected probes|no probes were found|no probe found/i.test(body)) {
    return {
      code: 'no-probe',
      hint: '未检测到探针：检查 USB 连接与驱动。J-Link 需安装 SEGGER 驱动，Windows 上可用 Zadig 换成 WinUSB；DAPLink 免驱。',
    }
  }
  if (/permission denied|access denied|not permitted/i.test(body)) {
    return {
      code: 'permission',
      hint: '没有访问探针的权限：Linux 下需要 udev 规则并把用户加入 plugdev；Windows 下换用 WinUSB 驱动。',
    }
  }
  if (/could not be opened|device busy|in use/i.test(body)) {
    return {
      code: 'busy',
      hint: '探针被其它程序占用：先关闭 Keil / IAR / STM32CubeIDE 等正在连接的软件。',
    }
  }
  if (/chip.*not found|unknown chip|no chip with the name/i.test(body)) {
    return {
      code: 'unknown-chip',
      hint: '芯片名不被 probe-rs 识别：检查拼写，或从下拉列表里选择。',
    }
  }
  if (/failed to open|not responding|could not connect|swd|no ack|timeout.*reset/i.test(body)) {
    return {
      code: 'no-target',
      hint: '连不上目标芯片：检查 SWDIO / SWCLK / GND / 3V3 接线、供电与复位脚。',
    }
  }
  if (/verify|mismatch/i.test(body)) {
    return {
      code: 'verify',
      hint: '校验失败：Flash 写入后读回不一致，可能是供电不稳或芯片型号选错。',
    }
  }
  return { code: 'unknown', hint: '' }
}

/** Chip catalogue cache: one file per profile, refreshed daily. */
function chipCachePath() {
  const base = process.env.DSH_PROFILE_DIR ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, 'cache', 'dsh-serial-debugger', 'probe-rs-chips.json')
}

/**
 * The probe-rs backend.
 *
 * `detect()` is deliberately cheap and cached: the panel calls it on every mount,
 * and a missing tool must render instructions rather than an error.
 */
export class ProbeRsBackend {
  constructor(options = {}) {
    this.explicit = options.command
    this.command = null
    this.version = null
    this.capabilities = { download: false, flash: false, erase: false, reset: false }
    this.detected = false
    this.chips = null
    this.chipsAt = 0
    this.child = null
    this.running = null
    this.timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS
  }

  /** Resolve the executable once, remembering a negative result until reset. */
  async detect(force = false) {
    if (this.detected && !force) return this.state()
    this.detected = true
    this.command = null
    this.version = null
    this.capabilities = { download: false, flash: false, erase: false, reset: false }
    const pool = this.explicit !== undefined && this.explicit !== '' ? [this.explicit] : candidates()
    for (const candidate of pool) {
      if (candidate === '' || !usable(candidate)) continue
      const version = await runOnce(candidate, ['--version'], { timeoutMs: 20_000 })
      if (version.ok === false) continue
      this.command = candidate
      this.version = (version.text.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/) ?? [''])[0]
      const help = await runOnce(candidate, ['--help'], { timeoutMs: 20_000 })
      const helpText = `${help.text}`
      // Subcommand naming changed with probe-rs 0.24; ask, do not guess.
      this.capabilities = {
        download: /\bdownload\b/.test(helpText),
        flash: /\bflash\b/.test(helpText),
        erase: /\berase\b/.test(helpText),
        reset: /\breset\b/.test(helpText),
      }
      return this.state()
    }
    return this.state()
  }

  state() {
    return {
      found: this.command !== null,
      command: this.command,
      version: this.version,
      capabilities: { ...this.capabilities },
      busy: this.running !== null,
    }
  }

  /** Probes currently attached, as probe-rs sees them. */
  async listProbes() {
    if (!this.detected) await this.detect()
    if (this.command === null) return { ok: false, probes: [], error: 'probe-rs not found' }
    const result = await runOnce(this.command, ['list'], { timeoutMs: 30_000 })
    const probes = parseProbeList(result.text)
    if (probes.length === 0) {
      return { ok: false, probes, error: result.ok ? 'no probes found' : result.text.trim() }
    }
    return { ok: true, probes }
  }

  /** Chip names, from a day-long cache when possible. */
  async listChips() {
    if (!this.detected) await this.detect()
    if (this.command === null) return { ok: false, chips: [], error: 'probe-rs not found' }
    const now = Date.now()
    if (Array.isArray(this.chips) && now - this.chipsAt < CHIP_CACHE_TTL_MS) {
      return { ok: true, chips: this.chips, cached: true }
    }
    const file = chipCachePath()
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8'))
      if (Array.isArray(stored.chips) && Number.isFinite(stored.at) && now - stored.at < CHIP_CACHE_TTL_MS) {
        this.chips = stored.chips
        this.chipsAt = stored.at
        return { ok: true, chips: this.chips, cached: true }
      }
    } catch {}
    const result = await runOnce(this.command, ['chip', 'list'], { timeoutMs: 60_000 })
    const chips = parseChipList(result.text)
    if (chips.length === 0) return { ok: false, chips: [], error: result.text.trim() || 'no chips listed' }
    this.chips = chips
    this.chipsAt = now
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ at: now, chips }))
    } catch {}
    return { ok: true, chips, cached: false }
  }

  /** Arguments for one operation, exposed so tests can assert without spawning. */
  buildArgs(kind, options) {
    // `download` replaced `flash` in probe-rs 0.24; whichever the tool advertises.
    const subcommand = kind === 'flash' ? (this.capabilities.download ? 'download' : 'flash') : kind
    const args = [subcommand]
    if (options.chip) args.push('--chip', String(options.chip))
    const probe = options.probe
    if (probe !== undefined && probe !== null && probe !== '') {
      // probe-rs accepts VID:PID, VID:PID:SERIAL, or a bare index.
      args.push('--probe', String(probe))
    }
    if (kind === 'flash') {
      if (options.verify !== false) args.push('--verify')
      args.push(String(options.file))
    }
    return args
  }

  /**
   * Flash, erase or reset. Resolves once the child exits.
   *
   * `onEvent` receives `{type: 'progress'|'log'|'phase', ...}` records; the HTTP
   * layer turns each into a log line so the client needs no new transport.
   */
  async run(kind, options, onEvent = () => {}) {
    // Detection is lazy on purpose: the panel may never have called it, and the
    // first flash of a session must still work.
    if (!this.detected) await this.detect()
    if (this.command === null) {
      return { ok: false, error: 'probe-rs not found', cancelled: false }
    }
    if (this.running !== null) {
      return { ok: false, error: 'busy', cancelled: false }
    }
    const args = this.buildArgs(kind, options)
    const startedAt = Date.now()
    this.running = { kind, startedAt, cancelled: false }
    onEvent({ type: 'log', text: `${this.command} ${args.join(' ')}` })
    let lastPercent = -1
    let lastPhase = ''
    const result = await runOnce(this.command, args, {
      timeoutMs: this.timeoutMs,
      onChild: (child) => {
        this.child = child
      },
      onLine: (line) => {
        const progress = parseProgress(line)
        if (progress === null) {
          const trimmed = line.trim()
          if (trimmed !== '') onEvent({ type: 'log', text: trimmed })
          return
        }
        if (progress.phase !== lastPhase) {
          lastPhase = progress.phase
          onEvent({ type: 'phase', phase: progress.phase, percent: progress.percent })
        }
        if (progress.percent !== lastPercent) {
          lastPercent = progress.percent
          onEvent({ type: 'progress', percent: progress.percent, phase: progress.phase })
        }
      },
      onTimeout: () => {
        onEvent({ type: 'log', text: `超时（${Math.round(this.timeoutMs / 1000)} 秒），已终止` })
      },
    })
    const cancelled = this.running !== null && this.running.cancelled
    this.running = null
    this.child = null
    if (result.ok) {
      onEvent({ type: 'phase', phase: 'done', percent: 100 })
      return { ok: true, cancelled, elapsedMs: Date.now() - startedAt }
    }
    const failure = classifyFailure(result.text)
    onEvent({ type: 'log', text: failure.hint !== '' ? failure.hint : 'probe-rs 执行失败' })
    return {
      ok: false,
      cancelled,
      code: result.code,
      signal: result.signal,
      error: failure.hint !== '' ? failure.hint : result.text.trim().split('\n').slice(-3).join(' '),
      failure: failure.code,
    }
  }

  /** Ask the running flash to stop; the child is killed and its exit is reported. */
  cancel() {
    if (this.running === null) return false
    this.running.cancelled = true
    try {
      this.child?.kill()
    } catch {}
    return true
  }

  dispose() {
    this.cancel()
  }
}

/** Extension gate shared by the HTTP layer and its tests. */
export function checkFirmware(name, byteLength) {
  const lower = String(name).toLowerCase()
  const ext = SUPPORTED_EXTENSIONS.find((item) => lower.endsWith(item))
  if (ext === undefined) {
    return { ok: false, error: `只支持 ${SUPPORTED_EXTENSIONS.join(' / ')} 文件` }
  }
  if (!Number.isFinite(byteLength) || byteLength <= 0) return { ok: false, error: '固件内容为空' }
  if (byteLength > MAX_FIRMWARE_BYTES) {
    return { ok: false, error: `固件过大（上限 ${Math.round(MAX_FIRMWARE_BYTES / 1024 / 1024)} MB）` }
  }
  return { ok: true, extension: ext }
}

/** Drop a firmware buffer somewhere probe-rs can read it, with a matching name. */
export function writeTempFirmware(name, bytes) {
  const safe = String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80) || 'firmware.bin'
  const dir = mkdtempSync(join(tmpdir(), 'dsh-flash-'))
  const file = join(dir, safe)
  writeFileSync(file, bytes)
  return {
    file,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    },
  }
}

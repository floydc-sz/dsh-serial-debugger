/**
 * Firmware discovery for the flashing band.
 *
 * DSH hands a plugin no workspace path — the environment carries DSH_HOME, the
 * profile directory and the session id, nothing about where the user's project
 * lives — so the panel asks for a directory once and remembers it. This module is
 * what runs behind that: a bounded walk that returns plausible `.elf` files,
 * newest first, each confirmed by its ELF header rather than its extension alone.
 *
 * Two budgets keep it from stalling the panel on a large tree: a cap on entries
 * visited and a wall-clock deadline. Both degrade to "whatever was found so far",
 * because a partial list is still useful and a UI that hangs is not.
 */
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'

/** Directories that never hold build output and are expensive to walk. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.vs', '.vscode', '.idea', '.hg', '.svn'])
/** Path fragments that suggest a build output directory. */
const BUILD_HINTS = ['debug', 'release', 'build', 'objects', 'out', 'target', 'bin', 'binaries']
/** Entries visited before the walk gives up. */
const MAX_ENTRIES = 20_000
/** Wall-clock budget for one scan. */
const MAX_MS = 3_000
/** Files returned to the panel. */
const MAX_RESULTS = 20
/** e_machine for 32-bit ARM — the overwhelming majority of STM32 parts. */
const EM_ARM = 0x28

/**
 * Read an ELF header far enough to confirm the file is an ELF image.
 *
 * Returns `{ elf, arm, entry }`. The extension already says `.elf`; this says the
 * bytes agree, which is what keeps a renamed text file out of the list. A
 * non-ELF file is still reported (so the panel can ignore it deliberately)
 * rather than silently dropped, and `arm` separates STM32 images from, say, an
 * x86 binary that happens to be named `.elf`.
 */
export async function readElfHeader(path) {
  let handle
  try {
    handle = await open(path, 'r')
    // 32 bytes covers ELF32's header prefix including e_entry at offset 24.
    const buffer = Buffer.alloc(32)
    const { bytesRead } = await handle.read(buffer, 0, 32, 0)
    if (bytesRead < 20) return { elf: false, arm: false, entry: null }
    const magic = buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46
    if (!magic) return { elf: false, arm: false, entry: null }
    // EI_DATA: 1 little-endian, 2 big-endian.
    const little = buffer[5] !== 2
    const machine = little ? buffer.readUInt16LE(18) : buffer.readUInt16BE(18)
    const entry = bytesRead >= 28 ? (little ? buffer.readUInt32LE(24) : buffer.readUInt32BE(24)) : null
    return { elf: true, arm: machine === EM_ARM, entry }
  } catch {
    return { elf: false, arm: false, entry: null }
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Whether a path sits under a directory whose name suggests build output. */
function buildScore(path) {
  const parts = path.split(/[\\/]/).map((part) => part.toLowerCase())
  return parts.some((part) => BUILD_HINTS.includes(part)) ? 1 : 0
}

/**
 * Walk `root` and return candidate firmware images, newest and most build-like first.
 *
 * `root` must be absolute: the caller passes a directory the user typed into the
 * panel, and a relative path would silently resolve against the host process's
 * own working directory instead of the project.
 */
export async function scanFirmware(root, options = {}) {
  if (typeof root !== 'string' || root.trim() === '') {
    return { ok: false, error: '目录为空', root: '', firmware: [] }
  }
  if (!isAbsolute(root)) {
    return { ok: false, error: '需要绝对路径，例如 D:\\proj\\firmware', root, firmware: [] }
  }
  const deadline = Date.now() + (options.maxMs ?? MAX_MS)
  const maxEntries = options.maxEntries ?? MAX_ENTRIES

  let rootStat
  try {
    rootStat = await stat(root)
  } catch {
    return { ok: false, error: '目录不存在', root, firmware: [] }
  }
  if (!rootStat.isDirectory()) {
    return { ok: false, error: '不是一个目录', root, firmware: [] }
  }

  const found = []
  let visited = 0
  let truncated = false

  const walk = async (dir, depth) => {
    if (truncated) return
    if (Date.now() > deadline) { truncated = true; return }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (truncated) return
      visited += 1
      if (visited > maxEntries) { truncated = true; return }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
        if (depth >= (options.maxDepth ?? 6)) continue
        await walk(join(dir, entry.name), depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (!/\.elf$/i.test(entry.name)) continue
      const full = join(dir, entry.name)
      let info
      try {
        info = await stat(full)
      } catch {
        continue
      }
      const header = await readElfHeader(full)
      if (!header.elf) continue
      found.push({
        path: full,
        name: entry.name,
        relative: relative(root, full),
        size: info.size,
        mtimeMs: info.mtimeMs,
        arm: header.arm,
        entry: header.entry,
        score: buildScore(full),
      })
    }
  }

  await walk(root, 0)

  found.sort((a, b) => (b.score - a.score) || (b.mtimeMs - a.mtimeMs))
  return {
    ok: true,
    root,
    firmware: found.slice(0, options.limit ?? MAX_RESULTS),
    total: found.length,
    truncated,
  }
}

/** Shorten a path for display: keep the tail, drop the noise. */
export function shortPath(path, max = 48) {
  const text = String(path)
  if (text.length <= max) return text
  const parts = text.split(sep)
  let tail = parts[parts.length - 1]
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    const next = `${parts[index]}${sep}${tail}`
    if (next.length > max) break
    tail = next
  }
  return `${parts[0]}${sep}…${sep}${tail}`
}

/**
 * Project descriptors that name the target part.
 *
 * This is the only chip-identification path that works while the adapter's own
 * vendor driver is installed: `probe-rs info` would read the part from the chip,
 * but opening a J-Link under the SEGGER driver already fails, so the answer has to
 * come from the project instead. Order is by how unambiguous the field is.
 */
const CHIP_SOURCES = [
  { pattern: /\.uvprojx?$/i, kind: 'keil', extract: (text) => /<Device>\s*([^<]+?)\s*<\/Device>/i.exec(text)?.[1] ?? null },
  { pattern: /\.ioc$/i, kind: 'cubemx', extract: (text) => /^Mcu\.(?:Name|UserName)\s*=\s*(\S+)/im.exec(text)?.[1] ?? null },
  { pattern: /\.ewp$/i, kind: 'iar', extract: (text) => /<name>\s*(STM32[A-Z0-9]+[A-Za-z0-9]*)\s*<\/name>/i.exec(text)?.[1] ?? null },
]

/**
 * Trim the package suffix vendors append: `STM32F103C8Tx` → `STM32F103C8`.
 *
 * CubeMX names a part by die plus package (`…C8Tx`), while probe-rs keys its
 * registry by die (`…C8`). Only the two suffixes that actually occur are removed,
 * and never down to nothing.
 */
export function normalizeChipName(raw) {
  if (typeof raw !== 'string') return null
  const name = raw.trim()
  if (name === '') return null
  const trimmed = name.replace(/(?:Tx|Ux)$/i, '')
  return trimmed.length >= 6 ? trimmed : name
}

/**
 * Decode a DSH session directory name back into the workspace path it stands for.
 *
 * DSH names `~/.dsh/sessions/<encoded workspace>/` after the directory the session
 * runs in: separators become `-`, other awkward characters become `~XXXX` (a space
 * is `~0020`), and the whole thing is wrapped in `--`. Turning it back is ambiguous
 * exactly where a name contains a hyphen — `dsh-serial-debugger` looks like three
 * segments — so every split is tried and only a path that exists on disk is
 * accepted. The filesystem is the disambiguator.
 */
export function decodeSessionDirName(name) {
  if (typeof name !== 'string') return null
  const body = name.replace(/^--/, '').replace(/--$/, '')
  if (body === '') return null
  const decoded = body.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  // Windows names start with the drive letter as its own segment, with the colon
  // dropped; anything else is treated as a POSIX absolute path.
  const driveMatch = /^([A-Za-z]):?-(.*)$/.exec(decoded)
  const isWindows = driveMatch !== null && process.platform === 'win32'
  const parts = (isWindows ? driveMatch[2] : decoded).split('-').filter((part) => part !== '')
  const rootDir = isWindows ? `${driveMatch[1].toUpperCase()}:${sep}` : sep
  if (parts.length === 0) return null

  const resolveFrom = (dir, index) => {
    if (index >= parts.length) return dir
    let segment = ''
    for (let cursor = index; cursor < parts.length; cursor += 1) {
      segment = segment === '' ? parts[cursor] : `${segment}-${parts[cursor]}`
      const candidate = join(dir, segment)
      let isDir = false
      try {
        isDir = statSync(candidate).isDirectory()
      } catch {
        isDir = false
      }
      if (!isDir) continue
      const rest = resolveFrom(candidate, cursor + 1)
      if (rest !== null) return rest
    }
    return null
  }

  return resolveFrom(rootDir, 0)
}

/**
 * Find the directory this session runs in.
 *
 * `DSH_SESSION_ID` is in the host's environment, and `~/.dsh/sessions/<encoded>/`
 * contains one entry named after each session that ran there — so the pair
 * identifies the workspace without asking DSH for anything it does not expose.
 * Returns null when the session has not been recorded yet, which is the honest
 * answer for a brand-new session: the reader then types the path once.
 */
export async function detectWorkspace(options = {}) {
  const home = options.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const sessionId = options.sessionId ?? process.env.DSH_SESSION_ID
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return null
  const sessionsDir = join(home, 'sessions')
  let entries
  try {
    entries = await readdir(sessionsDir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const marker = join(sessionsDir, entry.name, sessionId)
    let known = false
    try {
      known = statSync(marker) !== null
    } catch {
      known = false
    }
    if (!known) continue
    const decoded = decodeSessionDirName(entry.name)
    if (decoded !== null) return decoded
  }
  return null
}

/**
 * Read the chip name out of the project that owns this directory.
 *
 * Bounded like the firmware walk and deliberately shallow: a project descriptor
 * lives at the root, or one directory down for a monorepo layout. Returns null
 * when nothing names a part — the panel then leaves the field for the reader.
 */
export async function sniffChip(root, options = {}) {
  const maxEntries = options.maxEntries ?? 400
  const maxDepth = options.maxDepth ?? 2
  let visited = 0

  const walk = async (dir, depth) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return null
    }
    const files = []
    for (const entry of entries) {
      visited += 1
      if (visited > maxEntries) return null
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
        if (depth >= maxDepth) continue
        const nested = await walk(join(dir, entry.name), depth + 1)
        if (nested !== null) return nested
        continue
      }
      if (entry.isFile()) files.push(entry.name)
    }
    for (const source of CHIP_SOURCES) {
      for (const name of files) {
        if (!source.pattern.test(name)) continue
        const full = join(dir, name)
        let text
        try {
          // Descriptors are XML/INI and small; a cap keeps a pathological file cheap.
          text = await readFile(full, 'utf8').catch(() => '')
        } catch {
          continue
        }
        const raw = source.extract(text.slice(0, 512 * 1024))
        if (raw === null) continue
        const chip = normalizeChipName(raw)
        if (chip === null) continue
        // Both spellings travel: probe-rs's registry may carry either `STM32F407VGTx`
        // (as written in the project) or the die name without the package suffix, and
        // only the caller can tell which one it knows.
        return { chip, raw: raw.trim(), source: name, kind: source.kind, path: full }
      }
    }
    return null
  }

  return walk(root, 0)
}


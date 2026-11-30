// Conformance test for the probe-rs backend (no probe, target or toolchain needed).
//
// `tools/fake-probe-rs.mjs` stands in for the real tool through DSH_PROBE_RS, the
// same seam the serial tests use. It prints what probe-rs prints, including the
// `\r`-redrawn progress bar, so the parser is exercised against the real shape.
import { fileURLToPath } from 'node:url'
import { dirname, join, sep } from 'node:path'
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { ProbeRsBackend, checkFirmware, classifyFailure, parseChipList, parseProbeList, parseProgress, writeTempFirmware } from '../lib/probe-rs.js'
import { scanFirmware, sniffChip, normalizeChipName, decodeSessionDirName, detectWorkspace } from '../lib/firmware-scan.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-probe-rs.mjs')

let passed = 0
const failures = []
function check(name, condition, detail = '') {
  if (condition) {
    passed += 1
    console.log(`PASS  ${name}${detail === '' ? '' : ` — ${detail}`}`)
  } else {
    failures.push(name)
    console.log(`FAIL  ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

// ── parsers ───────────────────────────────────────────────────────────────────

const probeText = [
  'The following debug probes were found:',
  '[0]: J-Link -- 1366:0101:000123456789 (J-Link)',
  '[1]: DAPLink -- 0d28:0204:ABCDEF012345 (CMSIS-DAP)',
].join('\n')
const probes = parseProbeList(probeText)
check('probe list: both probes parsed', probes.length === 2, `got ${probes.length}`)
check('probe list: first is a J-Link', probes[0]?.family === 'J-Link' && probes[0]?.serial === '000123456789', JSON.stringify(probes[0]))
check('probe list: vid/pid normalised to lower case', probes[1]?.vid === '0d28' && probes[1]?.pid === '0204', `${probes[1]?.vid}:${probes[1]?.pid}`)
check('probe list: junk lines ignored', parseProbeList('hello\nworld').length === 0)

check('progress: percentage line', parseProgress('Programming [00:00:02] [########--] 80%')?.percent === 80)
check('progress: phase from the word', parseProgress('Erasing [00:00:01] [###-------] 30%')?.phase === 'erase')
check('progress: verify phase', parseProgress('Verifying [00:00:03] [##########] 100%')?.phase === 'verify')
check('progress: ANSI escapes stripped', parseProgress('\u001b[2K\u001b[1GWriting 45%')?.percent === 45)
check('progress: done/total with a unit', parseProgress('Programming 1.5/3.0 MiB')?.percent === 50, JSON.stringify(parseProgress('Programming 1.5/3.0 MiB')))
check('progress: non-progress line returns null', parseProgress('Finished in 3.1s') === null)

const chips = parseChipList('STM32F103C8\nSTM32F103CB\n\nSTM32F407VGTx')
check('chip list: three names', chips.length === 3, chips.join(','))
check('chip list: names de-duplicated', parseChipList('A1\nA1\nB2').length === 2)

check('failure: no probe', classifyFailure('Error: No connected probes were found.').code === 'no-probe')
// The driver case also reads "failed to open", so it must win over the busy rule.
check('failure: incompatible driver', classifyFailure('error while taking control over USB device: incompatible driver is installed for this device').code === 'driver')
check('failure: the driver hint names Zadig', /Zadig/.test(classifyFailure('incompatible driver is installed').hint), 'actionable')
check('failure: permission', classifyFailure('Permission denied on /dev/bus/usb').code === 'permission')
check('failure: busy device', classifyFailure('Error: could not be opened: in use').code === 'busy')
check('failure: unknown chip', classifyFailure('The chip STM32NOPE1 was not found').code === 'unknown-chip')
check('failure: no target', classifyFailure('could not connect to the target over SWD').code === 'no-target')
check('failure: verify mismatch', classifyFailure('Verification failed: mismatch').code === 'verify')
check('failure: unknown text stays unknown', classifyFailure('something else').code === 'unknown')

// ── argument building ─────────────────────────────────────────────────────────

const modern = new ProbeRsBackend({ command: fake })
modern.capabilities = { download: true, flash: false, erase: true, reset: true }
const dl = modern.buildArgs('flash', { chip: 'STM32F103C8', probe: '1366:0101', file: '/tmp/app.elf' })
check('args: current probe-rs uses download', dl[0] === 'download', dl.join(' '))
check('args: chip passed', dl.includes('--chip') && dl.includes('STM32F103C8'))
check('args: probe passed', dl.includes('--probe') && dl.includes('1366:0101'))
check('args: verify on by default', dl.includes('--verify'))
check('args: file last', dl[dl.length - 1] === '/tmp/app.elf')

const legacy = new ProbeRsBackend({ command: fake })
legacy.capabilities = { download: false, flash: true, erase: false, reset: false }
check('args: older probe-rs falls back to flash', legacy.buildArgs('flash', { chip: 'X', file: 'f.hex' })[0] === 'flash')
check('args: verify can be turned off', !modern.buildArgs('flash', { chip: 'X', file: 'f.elf', verify: false }).includes('--verify'))
check('args: erase takes no file', modern.buildArgs('erase', { chip: 'X' }).join(' ') === 'erase --chip X')

// ── firmware gates ────────────────────────────────────────────────────────────

check('firmware: .elf accepted', checkFirmware('app.elf', 1024).ok === true)
check('firmware: .hex accepted', checkFirmware('APP.HEX', 1024).ok === true)
check('firmware: .bin rejected', checkFirmware('app.bin', 1024).ok === false)
check('firmware: empty rejected', checkFirmware('app.elf', 0).ok === false)
check('firmware: oversized rejected', checkFirmware('app.elf', 200 * 1024 * 1024).ok === false)

const temp = writeTempFirmware('my app.elf', Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
check('temp: file written', existsSync(temp.file))
check('temp: bytes match', readFileSync(temp.file).length === 4)
check('temp: unsafe name sanitised', !temp.file.includes('my app'))
temp.cleanup()
check('temp: cleanup removes the directory', !existsSync(temp.file))

// ── end to end against the fake ───────────────────────────────────────────────

delete process.env.DSH_FAKE_PROBE_MODE
const backend = new ProbeRsBackend({ command: fake })

const state = await backend.detect(true)
check('detect: tool found', state.found === true, JSON.stringify(state))
check('detect: version parsed', state.version === '0.30.0', String(state.version))
check('detect: advertises download', state.capabilities.download === true)
check('detect: advertises erase and reset', state.capabilities.erase && state.capabilities.reset)

const listed = await backend.listProbes()
check('listProbes: two probes', listed.ok === true && listed.probes.length === 2, JSON.stringify(listed.probes?.length))

// The chip cache writes under DSH_PROFILE_DIR when set; point it at a temp tree so
// the test cannot disturb a real profile or leave anything in the checkout.
process.env.DSH_PROFILE_DIR = join(tmpdir(), 'dsh-flash-test-profile')
const chipResult = await backend.listChips()
check('listChips: names returned', chipResult.ok === true && chipResult.chips.length === 4, String(chipResult.chips?.length))
const cachedResult = await backend.listChips()
check('listChips: second call served from cache', cachedResult.cached === true)

const events = []
const flashed = await backend.run('flash', { chip: 'STM32F103C8', probe: '1366:0101', file: fake }, (event) => events.push(event))
check('run: exit ok', flashed.ok === true, JSON.stringify(flashed))
check('run: progress events emitted', events.filter((e) => e.type === 'progress').length >= 3, String(events.filter((e) => e.type === 'progress').length))
check('run: erase phase seen', events.some((e) => e.type === 'phase' && e.phase === 'erase'))
check('run: programme phase seen', events.some((e) => e.type === 'phase' && e.phase === 'program'))
check('run: final phase is done', events.filter((e) => e.type === 'phase').at(-1)?.phase === 'done')
check('run: command line logged first', events[0]?.type === 'log' && String(events[0].text).includes('download'))

process.env.DSH_FAKE_PROBE_MODE = 'no-probe'
const failBackend = new ProbeRsBackend({ command: fake })
const failed = await failBackend.run('flash', { chip: 'STM32F103C8', file: fake }, () => {})
check('run: failure reported', failed.ok === false)
check('run: failure classified', failed.failure === 'no-probe', String(failed.failure))
check('run: hint is actionable', typeof failed.error === 'string' && failed.error.includes('探针'))
delete process.env.DSH_FAKE_PROBE_MODE

// Cancel: wait until the child has actually reported something, then stop it —
// calling cancel() before the run reached spawn would test nothing.
const cancelBackend = new ProbeRsBackend({ command: fake })
let firstEventResolve
const firstEvent = new Promise((resolve) => {
  firstEventResolve = resolve
})
const running = cancelBackend.run('flash', { chip: 'X', file: fake }, () => firstEventResolve())
await firstEvent
const cancelledNow = cancelBackend.cancel()
const cancelResult = await running
check('cancel: cancel() reports it took effect', cancelledNow === true)
check('cancel: run reports cancelled', cancelResult.cancelled === true, JSON.stringify(cancelResult))
check('cancel: backend is idle again', cancelBackend.state().busy === false)

// ── firmware discovery ────────────────────────────────────────────────────────

/** A minimal but well-formed ELF header, so the scanner's checks can be exercised. */
function elfImage(machine = 0x28, entry = 0x08000000) {
  const buffer = Buffer.alloc(28)
  buffer[0] = 0x7f
  buffer[1] = 0x45
  buffer[2] = 0x4c
  buffer[3] = 0x46
  buffer[4] = 1 // 32-bit
  buffer[5] = 1 // little endian
  buffer[6] = 1 // version
  buffer.writeUInt16LE(2, 16) // e_type = EXEC
  buffer.writeUInt16LE(machine, 18)
  buffer.writeUInt32LE(1, 20)
  buffer.writeUInt32LE(entry, 24)
  return buffer
}

const tree = mkdtempSync(join(tmpdir(), 'dsh-scan-'))
mkdirSync(join(tree, 'build'), { recursive: true })
mkdirSync(join(tree, 'notes'), { recursive: true })
mkdirSync(join(tree, 'node_modules', 'pkg'), { recursive: true })
writeFileSync(join(tree, 'build', 'app.elf'), elfImage())
writeFileSync(join(tree, 'build', 'notes.txt'), 'not firmware')
writeFileSync(join(tree, 'notes', 'renamed.elf'), 'definitely not an elf')
writeFileSync(join(tree, 'node_modules', 'pkg', 'ignored.elf'), elfImage())

const scanned = await scanFirmware(tree)
check('scan: finds the real firmware', scanned.ok === true && scanned.firmware.length === 1, JSON.stringify(scanned.firmware.map((f) => f.relative)))
check('scan: reports the path relative to the root', scanned.firmware[0]?.relative === join('build', 'app.elf'), String(scanned.firmware[0]?.relative))
check('scan: confirms the ELF is ARM', scanned.firmware[0]?.arm === true, String(scanned.firmware[0]?.arm))
check('scan: reads the entry point', scanned.firmware[0]?.entry === 0x08000000, String(scanned.firmware[0]?.entry))
check('scan: skips node_modules', !scanned.firmware.some((item) => item.path.includes('node_modules')))
check('scan: a non-ELF named .elf is dropped', !scanned.firmware.some((item) => item.name === 'renamed.elf'))
check('scan: an empty root is refused', (await scanFirmware('')).ok === false)
check('scan: a relative root is refused', (await scanFirmware('build')).ok === false, 'needs an absolute path')
check('scan: a missing directory is refused', (await scanFirmware(join(tree, 'nowhere'))).ok === false)
check('scan: a non-ARM image is still reported', await (async () => {
  const other = mkdtempSync(join(tmpdir(), 'dsh-scan-x86-'))
  writeFileSync(join(other, 'x86.elf'), elfImage(0x3e))
  const result = await scanFirmware(other)
  rmSync(other, { recursive: true, force: true })
  return result.ok === true && result.firmware.length === 1 && result.firmware[0].arm === false
})(), 'flagged as non-ARM')

// ── chip identification from the project ──────────────────────────────────────

check('chip: CubeMX package suffix is trimmed', normalizeChipName('STM32F103C8Tx') === 'STM32F103C8', normalizeChipName('STM32F103C8Tx'))
check('chip: the untrimmed spelling is kept too', normalizeChipName('STM32F407VGTx') === 'STM32F407VG')
check('chip: empty input yields null', normalizeChipName('  ') === null)

const keilTree = mkdtempSync(join(tmpdir(), 'dsh-chip-keil-'))
writeFileSync(join(keilTree, 'proj.uvprojx'), '<?xml version="1.0"?><Project><Targets><Target><Device>STM32F103C8</Device></Target></Targets></Project>')
const keilChip = await sniffChip(keilTree)
check('chip: Keil project names the part', keilChip?.chip === 'STM32F103C8', JSON.stringify(keilChip))
check('chip: the raw spelling travels with it', keilChip?.raw === 'STM32F103C8', String(keilChip?.raw))
check('chip: the source file is reported', keilChip?.source === 'proj.uvprojx', String(keilChip?.source))
rmSync(keilTree, { recursive: true, force: true })

const iocTree = mkdtempSync(join(tmpdir(), 'dsh-chip-ioc-'))
mkdirSync(join(iocTree, 'app'), { recursive: true })
writeFileSync(join(iocTree, 'app', 'board.ioc'), 'Mcu.Name=STM32F103C8Tx\nMcu.Family=STM32F1\n')
const iocChip = await sniffChip(iocTree)
check('chip: CubeMX project is read', iocChip?.chip === 'STM32F103C8', JSON.stringify(iocChip))
check('chip: a nested descriptor is found', iocChip?.path?.includes('app'), String(iocChip?.path))
rmSync(iocTree, { recursive: true, force: true })

const bareTree = mkdtempSync(join(tmpdir(), 'dsh-chip-none-'))
writeFileSync(join(bareTree, 'README.md'), '# nothing to see')
check('chip: no descriptor yields null', (await sniffChip(bareTree)) === null)
rmSync(bareTree, { recursive: true, force: true })

// ── workspace discovery ───────────────────────────────────────────────────────

/** Encode a path the way DSH names a session directory (the drive colon is dropped). */
const encodeSessionDir = (path) => `--${path.replace(/:/g, '').split(sep).join('-').replace(/ /g, '~0020')}--`

const workspaceTree = mkdtempSync(join(tmpdir(), 'dsh-ws-'))
const inside = join(workspaceTree, 'DeepSeek Harness', 'dsh-serial-debugger')
mkdirSync(inside, { recursive: true })
const encoded = encodeSessionDir(inside)
check('workspace: the encoded name decodes back', decodeSessionDirName(encoded) === inside, `${encoded} -> ${decodeSessionDirName(encoded)}`)
check('workspace: hyphens inside a name survive', decodeSessionDirName(encoded)?.endsWith('dsh-serial-debugger'), 'dsh-serial-debugger kept intact')
check('workspace: an unknown directory yields null', decodeSessionDirName('--Z-nope-nope--') === null)
check('workspace: junk yields null', decodeSessionDirName('nonsense') === null)

const homeTree = mkdtempSync(join(tmpdir(), 'dsh-home-'))
mkdirSync(join(homeTree, 'sessions', encoded), { recursive: true })
writeFileSync(join(homeTree, 'sessions', encoded, 'session-abc'), '')
const detected = await detectWorkspace({ home: homeTree, sessionId: 'session-abc' })
check('workspace: the session store names the workspace', detected === inside, String(detected))
check('workspace: an unknown session yields null', (await detectWorkspace({ home: homeTree, sessionId: 'session-nope' })) === null)
check('workspace: a missing store yields null', (await detectWorkspace({ home: join(homeTree, 'nope'), sessionId: 'session-abc' })) === null)
rmSync(homeTree, { recursive: true, force: true })
rmSync(workspaceTree, { recursive: true, force: true })
rmSync(tree, { recursive: true, force: true })

// ── summary ───────────────────────────────────────────────────────────────────

console.log('')
if (failures.length === 0) {
  console.log(`${passed}/${passed} checks passed`)
  process.exit(0)
}
console.log(`${passed}/${passed + failures.length} checks passed; failed: ${failures.join(', ')}`)
process.exit(1)

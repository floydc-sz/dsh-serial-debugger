#!/usr/bin/env node
/**
 * A stand-in for `probe-rs`, so the flashing half can be tested on a machine
 * with no probe, no target and no toolchain installed.
 *
 * It answers the subcommands `lib/probe-rs.js` actually calls and prints what
 * the real tool prints — including the `\r`-redrawn progress bar, because the
 * parser's whole job is to survive that shape. `DSH_FAKE_PROBE_MODE` selects a
 * failure the classifier is expected to recognise.
 */
const args = process.argv.slice(2)
const mode = process.env.DSH_FAKE_PROBE_MODE ?? 'ok'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const out = (line) => process.stdout.write(`${line}\n`)
const err = (line) => process.stderr.write(`${line}\n`)

async function main() {
  if (args.includes('--version')) {
    out('probe-rs 0.30.0 (fake)')
    return 0
  }
  if (args.includes('--help')) {
    out('Flash and debug embedded devices')
    out('Usage: probe-rs <COMMAND>')
    out('Commands:')
    out('  download  Download a binary to the target')
    out('  erase     Erase all non-volatile memory')
    out('  reset     Reset the target')
    out('  list      List all connected debug probes')
    out('  chip      Inspect known chips')
    return 0
  }

  const [command] = args
  if (command === 'list') {
    if (mode === 'no-probe') {
      err('Error: No connected probes were found.')
      return 1
    }
    out('The following debug probes were found:')
    out('[0]: J-Link -- 1366:0101:000123456789 (J-Link)')
    out('[1]: DAPLink -- 0d28:0204:ABCDEF012345 (CMSIS-DAP)')
    return 0
  }

  if (command === 'chip') {
    out('STM32F103C8')
    out('STM32F103CB')
    out('STM32F407VGTx')
    out('STM32H743ZITx')
    return 0
  }

  if (command === 'download' || command === 'flash') {
    if (mode === 'no-probe') {
      err('Error: No connected probes were found.')
      return 1
    }
    if (mode === 'unknown-chip') {
      err('Error: The chip STM32NOPE1 was not found in the builtin target list')
      return 1
    }
    if (mode === 'no-target') {
      err('Error: Failed to open the target: could not connect to the target over SWD')
      return 1
    }
    if (mode === 'busy') {
      err('Error: could not be opened: the device is in use by another process')
      return 1
    }
    if (mode === 'verify') {
      err('Error: Verification failed: mismatch at 0x08000010')
      return 1
    }
    // The real tool redraws one line with \r; keep that shape so the parser is
    // exercised rather than a tidy newline-delimited imitation.
    process.stderr.write('Erasing [00:00:00] [###-------] 30%')
    await sleep(30)
    process.stderr.write('\rErasing [00:00:01] [#####-----] 55%')
    await sleep(30)
    process.stderr.write('\rProgramming [00:00:02] [########--] 80%')
    await sleep(30)
    process.stderr.write('\rVerifying [00:00:03] [##########] 100%\n')
    out('Finished in 3.1s')
    return 0
  }

  if (command === 'erase') {
    process.stderr.write('Erasing [00:00:01] [##########] 100%\n')
    out('Erased in 1.0s')
    return 0
  }

  if (command === 'reset') {
    out('Reset complete')
    return 0
  }

  err(`error: unrecognized subcommand '${command}'`)
  return 2
}

main().then(
  (code) => process.exit(code),
  (error) => {
    err(String(error))
    process.exit(2)
  },
)

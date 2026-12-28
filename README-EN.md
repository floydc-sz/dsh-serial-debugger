# dsh-serial-debugger

[中文](README.md) ｜ **English**

[![npm version](https://img.shields.io/npm/v/dsh-serial-debugger.svg?style=flat)](https://www.npmjs.com/package/dsh-serial-debugger) [![License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) ![DSH](https://img.shields.io/badge/DSH-0.2.0--rc.1+-blue.svg)

A serial-port debugger plugin for DeepSeek Harness. It supports **port parameter setup**, **real-time data reception and display**, **data transmission**, and **the agent reading and analysing what the serial port sends back**; the panel lives in the right sidebar, and the interface is available in Chinese and English.

- npm package: `dsh-serial-debugger`
- Repository: <https://github.com/floydc-sz/dsh-serial-debugger>
- Platform: **Windows / Linux** (Ubuntu 20.04 and later)

---

## Interface

The plugin lives in the **right sidebar of the DeepSeek Harness main window**, as a native tab.

1. Click **「打开侧边栏/Open sidebar」** in the title bar to open the right sidebar;
2. The right sidebar's guide page (its empty state) lists the tab types you can open, and one row is **「串口调试/Serial debugger」**;
3. Click that row and the serial debugger opens in the right column (the tab is labelled 「串口调试/Serial debugger」).

![The serial debugger panel](docs/screenshot.png)

| Interface area         | Functions                                                                                                                                                                                                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parameters - first row | The **「串口选择/Port」** dropdown shows each device with its description (such as `COM3:USB-SERIAL CH340` on Windows systems, `/dev/ttyUSB0:FTDI` on Linux systems), and **「刷新/Refresh」** re-enumerates; when nothing enumerates it falls back to a free-text field. The right end of the same row holds **「语言/Language」** and **「帮助/Help」**. |
| Parameters - values    | **「波特率/Baud rate」**, **「停止位/Stop bits」**, **「数据位/Data bits」** and **「校验位/Parity」**.                                                                                                                                                                                                                                                      |
| Parameters - actions   | **「串口操作/Port action」** opens or closes the port and locks the parameters while connected; **「保存窗口/Save window」** exports the receive area to .txt; **「清除接收/Clear receive」** empties it.                                                                                                                                                  |
| Parameters - switches  | **「16进制显示/Hex display」**, **「DTR」**, **「RTS」**, **「自动滚动/Auto-scroll」**, **「时间戳/Timestamps」**.                                                                                                                                                                                                                                            |
| Receive area           | Only newlines in the data break lines; a status line at the bottom shows the connection, the current parameters, the send/receive byte counts and the line count.                                                                                                                                                                        |
| Send area - input      | `Ctrl+Enter` sends, and **「发送/Send」** / **「清除发送/Clear send」** sit on the right.                                                                                                                                                                                                                                                          |
| Send area - switches   | **Above** the input: **「16进制发送/Hex send」** (accepts `AA 55 01` and `0xAA,0x55`), **「发送新行/Append newline」**, **「定时发送/Timed send」** and its **「周期/Period」** in milliseconds.                                                                                                                                                               |
| Send area - files      | **「打开文件/Open file」**, **「发送文件/Send file」** and **「停止发送/Stop sending」**, with the transfer progress bar and percentage on the right.                                                                                                                                                                                                      |
| Help                   | Opens the feature help; close it with 「关闭/Close」.                                                                                                                                                                                                                                                                                        |
| Language               | The **「语言/Language」** dropdown picks this plugin's Chinese or English interface; with no choice made it follows DeepSeek Harness's own language.                                                                                                                                                                                         |

Colors and fonts come from DeepSeek Harness theme tokens, so the panel follows the host's light and dark themes.

## Reading serial data in a conversation

Debugging no longer means copying the receive area by hand — just ask.

- Type "**read serial port data**" and the agent calls this plugin's read-only tool, pulls what the port received and sent, and analyses the device's replies; phrasings such as "read the latest data", "only what just arrived" or "what baud rate is it" work the same way, and to follow a live stream just let it keep reading from the `next` cursor.
- It reads the port the panel currently holds: with no port open it reports "not connected" and an empty list, and never invents content.

### What it returns

- Port name, baud rate / data bits / parity / stop bits, whether connected, and the last error.
- The recent receive (rx) and transmit (tx) entries, each with its byte count and an optional hex view and UTF-8 preview.
- 40 entries of 96 bytes by default, up to 200 entries / 512 bytes per entry; what exceeds the window is counted in `omitted`, and a truncated entry is flagged `truncated`.

### Limits and switches

- **Read-only**: the tool cannot open, close or write the port; those actions live in the panel.
- The `serialDebugger` service (`ctx.get('serialDebugger')`) gives other plugins a **read-only facade** — `status()`, `listPorts()`, `tail(options)`. Writes (`open` / `close` / `send` / `clear`) and the untruncated raw snapshot stay inside the plugin, used only by the panel's route, which shares one implementation with the tool.
- Switch: `config: { agentRead: false }` on the plugin row keeps the tool from registering (on by default); the change applies when the row is reloaded.
- Trust boundary: any enabled **host plugin** in the same profile can read bounded data through that service, and the tool is registered **globally**, so every agent in this profile (subagents included) can call it — which is why the switch exists. Nothing is reachable across profiles, processes, or machines.
- Data still lives only in host memory (4000 entries / 8 MB), never on disk; the returned slice enters the session log only when the agent calls the tool explicitly.

## Installation

```powershell
dsh plugin --profile desktop add dsh-serial-debugger
```

You can also install from a local directory (`<path-to-this-package>` is this repository checked out on disk):

```powershell
dsh plugin --profile desktop add <path-to-this-package>
```

After installing, restart DeepSeek Harness or let Hot Module Replacement apply, then open the panel as described under **Interface** above.

### Requirements

- **Windows.** The serial bridge uses .NET's `System.IO.Ports`, provided by the **Windows PowerShell 5.1** that ships with Windows, so there is nothing extra to install.

- **Linux (Ubuntu 20.04+).** There is no `System.IO.Ports` in the box, so the bridge drives the [`serialport`](https://www.npmjs.com/package/serialport) native binding. Install it once:

  ```bash
  dsh plugin --profile <your profile> add serialport
  ```

  If pnpm reports `ERR_PNPM_IGNORED_BUILDS`, allow the build script of `@serialport/bindings-cpp` and reinstall — DeepSeek Harness's notice offers exactly that.

- **Prebuilt or compiled.** `serialport` ships prebuilt binaries; where none exists it compiles locally and needs `build-essential` and `python3`.

- **Custom binding.** `DSH_SERIAL_MODULE` can point at another implementation of the same `SerialPort` surface, for offline deployments or a replacement.

- **Serial permissions.** A regular user cannot open `/dev/ttyUSB*` or `/dev/ttyACM*` by default. Add yourself to the serial group and **log back in**:

  ```bash
  sudo usermod -aG dialout $USER    # Ubuntu / Debian / Fedora
  sudo usermod -aG uucp    $USER    # Arch
  ```

  Without that, opening the port reports a clear message.

- **Access control on the local route.** The route goes through DSH's own admission first (`connection.requestRejection`, which applies the carrier's Host/Origin checks and browser authentication) and returns its 401/403 as is; a host without that service falls back to the plugin's Origin gate (only `dsh-app://app` and same-origin). The response no longer carries a wildcard `Access-Control-Allow-Origin`. Add other origins with the `DSH_SERIAL_ALLOWED_ORIGINS` environment variable (comma separated).

- **DSH `>= 0.2.0-rc.1`** (see `dsh.engines.dsh` in `package.json`).

## Release Notes

### 1.2.2 · 2026-12-28

- The panel now polls by activity: 250 ms while the port carries data, backing off to 1 s when it is open but quiet, and 2 s when no port is open.
- Polling stops while the page is hidden (another tab, or the window minimised) and resumes with an immediate read, so the panel does not spin in the background.
- Fixed: when the host rebuilds its log, the old response's sequence number overwrote the reset cursor, so the next request still asked for the old position.

### 1.2.1 · 2026-12-24

- Manual, file and timed sends now reserve one task owner synchronously. Stop, clear-send, connection changes and unmount cancel the task. A write already handed to the system may finish, but no further chunks are submitted.
- Each open connection has an independent identifier. Old panels and queued sends cannot write into a reopened port. Timed tasks also stop when the connection changes between ticks.
- Clearing reception pauses polling, discards responses requested before the clear, and resumes from the server's clear sequence number.
- Untagged diagnostics do not settle a command. Command timeouts, pipe errors and write callback failures reset the bridge so subsequent operations can restart it.
- `tools/test-client-async.mjs` executes state updates, effect setup and cleanup, a virtual clock and deferred responses. It covers cancellation, exclusivity, unmount and clear races using simulated hooks, without replacing browser acceptance tests.
- `tools/test-bridge-recovery.mjs` replaces process creation in a test-only module copy and exercises production timeout and response handling. The existing asynchronous suite continues to cover real child processes and HTTP loopback.

- Fixed: the byte counters counted the base64 padding as data (`AQ==` counted as 3 bytes); they now report the bytes that were really transferred
- Fixed: receive data could appear twice and be counted twice, because the poll and a request of the reader's own were in flight together; entries are now filtered by sequence number and the cursor only moves forward
- Fixed: with no port enumerated, typing the first character turned the field into a list, so a port name could not be typed out; the choice now follows whether the system reports any port
- Fixed: the timed sender did not wait for the previous send, so it interleaved with manual sends and file transfers; it now sends in turn and skips a tick while another sender owns the port
- Fixed: a manual send and a file transfer could run at the same time and the stop button stopped working; the three senders are now exclusive
- Fixed: a file transfer kept sending after the panel was closed; closing the panel stops it
- Fixed: a write that failed was recorded as sent; a transmit enters the log only once the port confirms it
- Improved: every serial command carries a request id, and only the reply that belongs to it can settle it, so a late reply cannot settle another command
- Improved: a bridge that dies ends the command in flight at once, and the next operation starts a fresh bridge instead of waiting for a timeout
- Improved: on Windows, an unplugged device reports the port as closed instead of repeating the error
- Tests: added asynchronous behaviour tests (a misdirected reply, overlapping writes, a bridge that dies and recovers) and cases for the byte count, the duplicate filter and the port field

### 1.2.0 · 2026-12-11

- Type "**read serial port data**" and the agent pulls the port state and the recent receive/transmit entries (hex view, bounded output, `next` cursor), then works from the debug replies
- Other plugins get a read-only facade only (`status` / `listPorts` / `tail`); writes and the raw snapshot stay private, and the panel's HTTP route and the tool share one implementation
- Added the `agentRead` switch (on by default) to turn the agent tool off; writes (open / close / send) stay inside the panel, never with the model

### 1.1.8 · 2026-12-04

- Fixed: the four hex-send validation messages stayed Chinese in the English interface; they now follow the 「语言」 switch
- Fixed: a failed file read showed the key name `readFileFailed` instead of the message
- Tests: the flashing suite is gone, and the dictionaries are checked for both a missing literal key and an entry nothing reads

### 1.1.7 · 2026-12-04

- The panel's HTTP route now goes through DSH's own admission first — `connection.requestRejection`, which applies the carrier's Host/Origin checks and browser authentication — and returns its 401/403 as is. The plugin's own Origin gate stays for a host without that service
- A host that throws is treated as a refusal, never as an open route

### 1.1.6 · 2026-11-30

- Security fix: the panel's HTTP route had no origin check and answered with a wildcard `Access-Control-Allow-Origin`, so any page could open or close the port or write to it. It now accepts only the desktop shell and same-origin callers, refuses everything else with 403, and echoes the accepted origin instead of `*`
- Added `DSH_SERIAL_ALLOWED_ORIGINS` for carriers that are neither of those

### 1.1.5 · 2026-11-13

- The interface section gained a screenshot, so the panel in the right sidebar can be seen without installing it
- The minimum DeepSeek Harness version is now 0.2.0-rc.1 and everything after it, where the declaration previously stopped at the 0.2.x line
- The requirements line uses the DSH abbreviation; the rest of the text keeps the full name

### 1.1.3 · 2026-11-11

- Documentation only: the interface table was rewritten to match the current panel, and the help, language, send-area and requirements notes were brought in line with the implementation
- Documentation only: abbreviations are spelled out — DSH is written as DeepSeek Harness, HMR as Hot Module Replacement

### 1.1.2 · 2026-11-11

- Fixed: one received message no longer splits across several lines, and Chinese text no longer turns into garbage
- With timestamps on, every line carries its own arrival time
- Both text areas are easier to read: larger type, clearer borders, a taller send box
- Send area reorganised: the send-mode switches moved above the input, and the file buttons share a line with the progress bar
- Parameters reorganised: the language switch joined the port row, Help moved to its right, control widths unified
- Help is now an overlay table with one entry per control, in on-screen order

### 1.1.1 · 2026-11-11

- Fixed: the plugin could not be updated on Windows (the new native-module dependency was blocked by the installer)
- Linux users install the serial library separately; see Requirements

### 1.1.0 · 2026-11-11

- Added Linux support (Ubuntu 20.04 and later); Windows usage and behaviour are unchanged

### 1.0.4 · 2026-11-10

- The language switch joined the port row, making the panel more compact

### 1.0.3 · 2026-11-10

- Added the interface language switch (中文 / English); the choice is remembered

### 1.0.2 · 2026-11-10

- Added an English README, `README-EN.md`

### 1.0.1 · 2026-11-10

- Corrected the requirements: the serial bridge is provided by the Windows PowerShell 5.1 that ships with Windows

### 1.0.0 · 2026-11-10

- First release: port parameters, real-time data reception and display, and data transmission

## License

MIT, see [LICENSE](LICENSE).

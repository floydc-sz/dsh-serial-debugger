// Exercise the production bridge class with injectable child streams. Only the
// spawn import is replaced in this test-only module copy; runtime code and its
// timers, response matching and recovery are executed unchanged. The companion
// test-bridge-async suite covers real child processes and HTTP round trips.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

let implementation
const key = '__serialRecoverySpawn'
globalThis[key] = (...args) => implementation(...args)
const url = new URL('../lib/index.js', import.meta.url)
const source = fs.readFileSync(url, 'utf8')
  .replace("import { spawn } from 'node:child_process'", `const spawn = globalThis.${key}`)
  .replace("fileURLToPath(import.meta.url)", `fileURLToPath(${JSON.stringify(url.href)})`)
  .replace("from './serial-service.js'", `from ${JSON.stringify(new URL('../lib/serial-service.js', import.meta.url).href)}`)
  .replace("from './serial-tool.js'", `from ${JSON.stringify(new URL('../lib/serial-tool.js', import.meta.url).href)}`)
const { SerialBridge } = await import('data:text/javascript;base64,' + Buffer.from(source + '\nexport { SerialBridge }\n').toString('base64'))
delete globalThis[key]
let checks = 0
const check = (name, fn) => { fn(); checks++; console.log('PASS  ' + name) }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const children = []
function childProcess() {
  const child = new EventEmitter()
  child.pid = children.length + 1; child.exitCode = null; child.signalCode = null
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough()
  child.killed = false; child.commands = []
  child.kill = () => { child.killed = true; child.signalCode = 'SIGKILL'; queueMicrotask(() => child.emit('exit', null, 'SIGKILL')) }
  let carry = ''
  child.stdin.on('data', data => {
    carry += data
    while (carry.includes('\n')) { const i = carry.indexOf('\n'); child.commands.push(JSON.parse(carry.slice(0, i))); carry = carry.slice(i + 1) }
  })
  child.reply = event => child.stdout.write(JSON.stringify(event) + '\n')
  children.push(child)
  queueMicrotask(() => child.reply({ type: 'ready', pid: child.pid, ports: [] }))
  return child
}
implementation = childProcess

{
  const bridge = new SerialBridge()
  await bridge.start()
  const old = bridge.child
  await assert.rejects(bridge.request({ op: 'list' }, 'ports', 25), /did not answer/)
  check('command timeout discards and terminates an unusable child', () => assert(bridge.child === null && old.killed))
  await bridge.start()
  check('next operation starts a different child after timeout', () => assert.notEqual(bridge.child, old))
  const p = bridge.request({ op: 'list' }, 'ports', 500)
  await delay(0)
  const id = bridge.child.commands.at(-1).requestId
  old.reply({ type: 'ports', requestId: id, ports: [{ name: 'OLD' }] })
  bridge.child.reply({ type: 'error', op: 'notice', message: 'diagnostic' })
  let settled = false; p.then(() => { settled = true }, () => { settled = true })
  await delay(0)
  check('old child responses and untagged errors cannot settle the new request', () => assert.equal(settled, false))
  bridge.child.reply({ type: 'ports', requestId: id, ports: [{ name: 'NEW' }] })
  await p
  check('only matching current-child response commits data', () => assert.equal(bridge.ports[0].name, 'NEW'))
  bridge.dispose()
}
{
  const bridge = new SerialBridge()
  await bridge.start()
  const old = bridge.child
  const p = bridge.request({ op: 'list' }, 'ports', 500)
  const rejected = assert.rejects(p, /input error/)
  await delay(0)
  old.stdin.emit('error', new Error('EPIPE'))
  await rejected
  check('asynchronous stdin error immediately rejects the command', () => assert.equal(bridge.child, null))
  await bridge.start()
  check('stdin failure permits restart', () => assert.notEqual(bridge.child, old))
  bridge.dispose()
}
{
  const bridge = new SerialBridge()
  await bridge.start()
  const old = bridge.child
  old.stdin.write = (_data, callback) => { queueMicrotask(() => callback(new Error('EPIPE'))); return false }
  await assert.rejects(bridge.request({ op: 'list' }, 'ports', 500), /write failed/)
  check('write callback failure resets the bridge', () => assert(bridge.child === null && old.killed))
  bridge.dispose()
}
{
  const bridge = new SerialBridge()
  await bridge.start()
  bridge.config = { port: 'A' }; bridge.connectionId = 'A'
  const stale = bridge.send('AQ==', undefined, 'A')
  bridge.intent++
  await assert.rejects(stale, /connection changed/)
  check('queued send cannot survive a close or switch intent', () => assert.equal(bridge.child.commands.length, 0))
  bridge.connectionId = 'B'
  await assert.rejects(bridge.send('AQ==', undefined, 'A'), /connection changed/)
  check('an old panel cannot transmit into a replacement connection', () => assert.equal(bridge.child.commands.length, 0))
  bridge.dispose()
}
{
  implementation = () => { throw new Error('spawn denied') }
  const bridge = new SerialBridge()
  await assert.rejects(bridge.start(), /spawn denied/)
  implementation = childProcess
  await bridge.start()
  check('synchronous startup failure does not poison subsequent starts', () => assert.equal(bridge.ready, true))
  bridge.dispose()
}
// Ensure fake streams and cleanup timers do not outlive the test.
for (const child of children) { child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy() }
console.log(`\n${checks}/${checks} checks passed`)

import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'

import { createTransport } from '../lib/index.js'

/**
 * Stand up a transport over in-memory pipes, so the tests observe the wire
 * without a model, a network connection or a child process.
 * @returns handles for driving the client side and reading both directions.
 */
function harness() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()

  /** Messages the plugin turned into steering. */
  const steered = []
  const agents = {
    get: (sessionId) => sessionId === 'live'
      ? { steer: (message) => steered.push(message) }
      : undefined,
  }

  const createUserMessage = (input) => ({ ...input, built: true })
  const transport = createTransport({ agents }, createUserMessage, { stdin, stdout })

  /** Messages the transport let through towards the server. */
  const forwarded = []
  const reader = transport.readable.getReader()
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done === true) return
      forwarded.push(value)
    }
  })()

  /** Messages the transport wrote back towards the client. */
  const outbound = []
  let outboundText = ''
  stdout.on('data', (chunk) => {
    outboundText += chunk.toString('utf8')
    let boundary = outboundText.indexOf('\n')
    while (boundary >= 0) {
      const line = outboundText.slice(0, boundary)
      outboundText = outboundText.slice(boundary + 1)
      boundary = outboundText.indexOf('\n')
      if (line.length > 0) outbound.push(JSON.parse(line))
    }
  })

  /** Write one frame as the client would. */
  const send = (message) => stdin.write(`${JSON.stringify(message)}\n`)
  /** Write raw bytes as the client would, for frames that are not JSON. */
  const sendRaw = (text) => stdin.write(text)

  /** Answer one request as the server would. */
  const writer = transport.writable.getWriter()
  const answer = (message) => writer.write(message)

  return { send, sendRaw, answer, forwarded, outbound, steered }
}

/**
 * Wait until a condition holds, so tests never depend on a fixed sleep.
 * @param predicate - called until it returns true.
 */
async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise((settle) => setTimeout(settle, 5))
  }
  throw new Error('condition never became true')
}

const prompt = (id, text) => ({
  jsonrpc: '2.0',
  id,
  method: 'session/prompt',
  params: { sessionId: 'live', prompt: [{ type: 'text', text }] },
})

test('an idle prompt is forwarded untouched', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))

  await until(() => t.forwarded.length === 1)
  assert.equal(t.forwarded[0].id, 1)
  assert.equal(t.steered.length, 0)
})

test('a prompt arriving mid-turn becomes steering instead of being forwarded', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)

  assert.equal(t.forwarded.length, 1, 'the second prompt must not reach the one-prompt slot')
  assert.deepEqual(t.steered[0].content, [{ type: 'text', text: '改方向' }])
  assert.equal(t.outbound.length, 0, 'nothing is answered before the running turn ends')
})

test('a parked steering request is answered with the finished turn stop reason', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)
  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)

  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
  await until(() => t.outbound.length === 2)

  const released = t.outbound.find((message) => message.id === 2)
  assert.deepEqual(released.result, { stopReason: 'end_turn' })
})

test('a parked request mirrors the turn failure it steered', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)
  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)

  const error = { code: -32603, message: 'turn failed' }
  await t.answer({ jsonrpc: '2.0', id: 1, error })
  await until(() => t.outbound.length === 2)

  assert.deepEqual(t.outbound.find((message) => message.id === 2).error, error)
})

test('once the turn ends the session admits a fresh prompt again', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)
  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })

  t.send(prompt(3, '新一轮'))
  await until(() => t.forwarded.length === 2)
  assert.equal(t.forwarded[1].id, 3)
  assert.equal(t.steered.length, 0)
})

test('steering refused for carrying non-text content is answered, not stripped', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/prompt',
    params: { sessionId: 'live', prompt: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] },
  })
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.equal(t.steered.length, 0)
  assert.equal(t.forwarded.length, 1)
})

test('steering refused for empty text is answered', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(prompt(2, '   '))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.equal(t.steered.length, 0)
})

test('every other inbound method passes through while a turn runs', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'live' } })
  t.send({ jsonrpc: '2.0', id: 7, method: 'session/set_config_option', params: { sessionId: 'live' } })
  await until(() => t.forwarded.length === 3)

  assert.equal(t.forwarded[1].method, 'session/cancel')
  assert.equal(t.forwarded[2].id, 7)
})

test('outbound messages reach the client byte-for-byte', async () => {
  const t = harness()
  const notification = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'live', update: { sessionUpdate: 'agent_message_chunk' } },
  }
  await t.answer(notification)
  await until(() => t.outbound.length === 1)
  assert.deepEqual(t.outbound[0], notification)
})

test('a frame that is not JSON is dropped without breaking the stream', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  // A malformed frame must not poison the buffer that follows it.
  const original = console.error
  console.error = () => {}
  try {
    t.sendRaw('{ not json\n')
    t.send(prompt(2, '改方向'))
    await until(() => t.steered.length === 1)
  } finally {
    console.error = original
  }
  assert.equal(t.forwarded.length, 1)
})

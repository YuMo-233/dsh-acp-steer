import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'

import { createTransport } from '../lib/index.js'

/** Canonical base64 for the four bytes `00 00 00`. */
const IMAGE_DATA = 'AAAA'

/**
 * Stand up a transport over in-memory pipes, so the tests observe the wire
 * without a model, a network connection or a child process.
 * @param options - host services and route exposed to the transport.
 * @returns handles for driving the client side and reading both directions.
 */
function harness(options = {}) {
  const services = options.services ?? {}
  const stdin = new PassThrough()
  const stdout = new PassThrough()

  /** Messages the plugin turned into steering. */
  const steered = []
  const agents = {
    get: (sessionId) => sessionId === 'live'
      ? {
        steer: (message) => steered.push(message),
        model: { current: () => options.route ?? { provider: 'test-provider', model: 'test-model' } },
      }
      : undefined,
  }

  const ctx = { agents, get: (service) => services[service] }
  const createUserMessage = (input) => ({ ...input, built: true })
  const transport = createTransport(ctx, createUserMessage, {
    stdin,
    stdout,
    isImageAdmissionError: (error) => error?.name === 'AttachmentError',
  })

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
  for (let attempt = 0; attempt < 400; attempt += 1) {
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

const blockPrompt = (id, blocks) => ({
  jsonrpc: '2.0',
  id,
  method: 'session/prompt',
  params: { sessionId: 'live', prompt: blocks },
})

/**
 * Run the harness up to the point where a turn is in flight.
 * @returns the harness, already holding one forwarded prompt.
 */
async function busy() {
  const t = harness()
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)
  return t
}

/** Host services good enough to admit an image. */
const imageCapable = () => ({
  attachments: {
    saveImages: async (images) => images.map((image, index) => ({ id: `attachment-${index}`, mediaType: image.mediaType })),
  },
  llm: {
    resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
  },
})

test('an idle prompt is forwarded untouched', async () => {
  const t = harness()
  t.send(prompt(1, '开始干活'))

  await until(() => t.forwarded.length === 1)
  assert.equal(t.forwarded[0].id, 1)
  assert.equal(t.steered.length, 0)
})

test('a prompt arriving mid-turn becomes steering instead of being forwarded', async () => {
  const t = await busy()

  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)

  assert.equal(t.forwarded.length, 1, 'the second prompt must not reach the one-prompt slot')
  assert.deepEqual(t.steered[0].content, [{ type: 'text', text: '改方向' }])
  assert.equal(t.outbound.length, 0, 'nothing is answered before the running turn ends')
})

test('a parked steering request is answered with the finished turn stop reason', async () => {
  const t = await busy()
  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)

  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
  await until(() => t.outbound.length === 2)

  const released = t.outbound.find((message) => message.id === 2)
  assert.deepEqual(released.result, { stopReason: 'end_turn' })
})

test('a parked request mirrors the turn failure it steered', async () => {
  const t = await busy()
  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)

  const error = { code: -32603, message: 'turn failed' }
  await t.answer({ jsonrpc: '2.0', id: 1, error })
  await until(() => t.outbound.length === 2)

  assert.deepEqual(t.outbound.find((message) => message.id === 2).error, error)
})

test('once the turn ends the session admits a fresh prompt again', async () => {
  const t = await busy()
  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })

  t.send(prompt(3, '新一轮'))
  await until(() => t.forwarded.length === 2)
  assert.equal(t.forwarded[1].id, 3)
  assert.equal(t.steered.length, 0)
})

test('an image steered mid-turn is stored and carried as an image block', async () => {
  const t = harness({ services: imageCapable() })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.steered.length === 1)

  assert.deepEqual(t.steered[0].content, [
    { type: 'image', attachment: { id: 'attachment-0', mediaType: 'image/png' } },
  ])
})

test('text and images keep their wire order in the steered content', async () => {
  const t = harness({ services: imageCapable() })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [
    { type: 'text', text: '照这张图改：' },
    { type: 'image', data: IMAGE_DATA, mimeType: 'image/webp' },
    { type: 'text', text: '改完就收工。' },
  ]))
  await until(() => t.steered.length === 1)

  assert.deepEqual(t.steered[0].content, [
    { type: 'text', text: '照这张图改：' },
    { type: 'image', attachment: { id: 'attachment-0', mediaType: 'image/webp' } },
    { type: 'text', text: '改完就收工。' },
  ])
})

test('a resource link is rendered exactly as the idle path renders it', async () => {
  const t = await busy()

  t.send(blockPrompt(2, [
    { type: 'text', text: '看这个文件' },
    { type: 'resource_link', name: '报告.md', uri: 'file:///tmp/report.md' },
  ]))
  await until(() => t.steered.length === 1)

  assert.deepEqual(t.steered[0].content, [
    { type: 'text', text: '看这个文件\n[resource_link name="报告.md" uri="file:///tmp/report.md"]\n' },
  ])
})

test('an image is refused when the current route declares no image input', async () => {
  const services = imageCapable()
  services.llm.resolveModelInfo = async () => ({ inputModalities: ['text'] })
  const t = harness({ services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /does not declare image input/)
  assert.equal(t.steered.length, 0)
})

test('an image is refused when the route cannot be resolved at all', async () => {
  const services = imageCapable()
  delete services.llm
  const t = harness({ services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /could not be resolved for image input/)
  assert.equal(t.steered.length, 0)
})

test('an image is refused when no attachment store is mounted', async () => {
  const t = await busy()

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /no attachment store is mounted/)
  assert.equal(t.steered.length, 0)
})

test('a rejected attachment is reported as the caller error it is', async () => {
  const services = imageCapable()
  services.attachments.saveImages = async () => {
    const error = new Error('image exceeds the size limit')
    error.name = 'AttachmentError'
    throw error
  }
  const t = harness({ services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.equal(t.outbound[0].error.message, 'image exceeds the size limit')
})

test('a failed attachment write is reported as an internal failure', async () => {
  const services = imageCapable()
  services.attachments.saveImages = async () => { throw new Error('disk went away') }
  const t = harness({ services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32603)
  assert.match(t.outbound[0].error.message, /unable to persist the prompt image batch/)
})

test('an image with a non-raster mime type is refused before anything is written', async () => {
  const services = imageCapable()
  let writes = 0
  services.attachments.saveImages = async (images) => { writes += 1; return images }
  const t = harness({ services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/tiff' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /image mimeType must be/)
  assert.equal(writes, 0)
})

test('an image with non-canonical base64 is refused', async () => {
  const t = harness({ services: imageCapable() })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: 'AA-_', mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /image data must be canonical base64/)
})

test('audio is refused mid-turn just as it is on the idle path', async () => {
  const t = await busy()

  t.send(blockPrompt(2, [{ type: 'audio', data: IMAGE_DATA, mimeType: 'audio/wav' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /audio prompt content is not supported/)
  assert.equal(t.steered.length, 0)
})

test('an embedded resource is refused mid-turn just as it is on the idle path', async () => {
  const t = await busy()

  t.send(blockPrompt(2, [{ type: 'resource', resource: { uri: 'file:///tmp/a.md', text: 'x' } }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /embedded resource prompt content is not supported/)
  assert.equal(t.steered.length, 0)
})

test('steering carrying neither text nor an image is refused', async () => {
  const t = await busy()

  t.send(prompt(2, '   '))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /requires text or image content/)
  assert.equal(t.steered.length, 0)
})

test('every other inbound method passes through while a turn runs', async () => {
  const t = await busy()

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
  const t = await busy()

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
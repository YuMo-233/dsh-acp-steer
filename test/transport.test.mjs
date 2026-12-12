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
  /** What the fake agent reports as its phase, so a test can end a turn by hand. */
  const agentState = { status: options.status, seq: options.seq }
  const agents = {
    get: (sessionId) => sessionId === 'live'
      ? {
        steer: (message) => {
          if (options.onSteer !== undefined) return options.onSteer(message)
          steered.push(message)
        },
        model: { current: () => options.route ?? { provider: 'test-provider', model: 'test-model' } },
        get status() { return agentState.status },
        session: { get seq() { return agentState.seq } },
      }
      : undefined,
  }

  const ctx = { agents, get: (service) => services[service] }
  const createUserMessage = (input) => ({ ...input, built: true })
  const transport = createTransport(ctx, createUserMessage, {
    stdin,
    stdout,
    isImageAdmissionError: (error) => error?.name === 'AttachmentError',
    ...(options.transport ?? {}),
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
  /** Close the client's end of the wire, as a caller that is done sending would. */
  const close = () => { stdin.end() }
  /** Answer one request as the server would. */
  const writer = transport.writable.getWriter()
  const answer = (message) => writer.write(message)

  return { send, sendRaw, close, answer, forwarded, outbound, steered, agentState }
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
 * @param options - passed to the harness, for tests that change the agent or timings.
 * A turn in flight means the agent is running, so that is the default here.
 * @param options - passed to the harness, for tests that change the agent or timings.
 */
async function busy(options = {}) {
  const t = harness({ status: 'running', ...options })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)
  return t
}

/** Host services good enough to admit an image. */
const imageCapable = () => ({
  attachments: {
    imageLimits: { mediaTypes: ['image/png', 'image/jpeg', 'image/webp'] },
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
  assert.equal(t.outbound.length, 0, 'the transport never answers a request it let through')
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
  const t = harness({ status: 'running', services: imageCapable() })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.steered.length === 1)

  assert.deepEqual(t.steered[0].content, [
    { type: 'image', attachment: { id: 'attachment-0', mediaType: 'image/png' } },
  ])
})

test('text and images keep their wire order in the steered content', async () => {
  const t = harness({ status: 'running', services: imageCapable() })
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

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /does not declare image input/)
  assert.equal(t.steered.length, 0)
})

test('an image is refused when the route cannot be resolved at all', async () => {
  // A session whose agent has no model route yet: nothing to ask about image input.
  const t = harness({ status: 'running', services: imageCapable(), route: {} })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /could not be resolved for image input/)
  assert.equal(t.steered.length, 0)
})

test('an image is refused when no attachment store is mounted', async () => {
  const t = await busy()

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /no attachment store is mounted/)
  assert.equal(t.steered.length, 0)
})

test('an image is refused when the connection never advertised image prompts', async () => {
  // The store offers no raster format, so `initialize` told the client `image: false`.
  // A mid-turn image must be refused for the same reason the idle path refuses it.
  const services = imageCapable()
  services.attachments.imageLimits = { mediaTypes: ['text/plain'] }
  const t = harness({ services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /not advertised by this connection/)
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

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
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

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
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

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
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

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /image data must be canonical base64/)
})

test('audio is refused mid-turn just as it is on the idle path', async () => {
  const t = await busy()

  t.send(blockPrompt(2, [{ type: 'audio', data: IMAGE_DATA, mimeType: 'audio/wav' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /audio prompt content is not supported/)
  assert.equal(t.steered.length, 0)
})

test('an embedded resource is refused mid-turn just as it is on the idle path', async () => {
  const t = await busy()

  t.send(blockPrompt(2, [{ type: 'resource', resource: { uri: 'file:///tmp/a.md', text: 'x' } }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /embedded resource prompt content is not supported/)
  assert.equal(t.steered.length, 0)
})

test('steering carrying neither text nor an image is refused', async () => {
  const t = await busy()

  t.send(prompt(2, '   '))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /empty prompt/)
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

test('a frame that is not JSON is refused with a parse error', async () => {
  const t = await busy()
  // A malformed frame must not poison the buffer that follows it, and the caller
  // must hear that its frame was refused.
  t.sendRaw('{ not json\n')
  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)

  assert.equal(t.forwarded.length, 1)
  assert.equal(t.outbound.length, 1)
  assert.equal(t.outbound[0].error.code, -32700)
  assert.equal(t.outbound[0].id, null)
})

test('a frame that is not an object is refused rather than forwarded', async () => {
  const t = harness()

  t.sendRaw('42\n')
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].error.code, -32600)
  assert.equal(t.forwarded.length, 0)
})

test('a final frame without a newline still reaches the server', async () => {
  const t = harness()

  t.sendRaw(JSON.stringify(prompt(1, '开始干活')))
  t.close()
  await until(() => t.forwarded.length === 1)

  assert.equal(t.forwarded[0].id, 1)
})

/**
 * Services whose image write waits until the test lets it through, so a slow
 * admission can be observed in the middle.
 * @returns the gate to open, and the host services using it.
 */
function gatedImages() {
  let open
  const gate = new Promise((settle) => { open = settle })
  /** Counts entries into the write, so a test can prove an admission is in flight. */
  const state = { entered: 0 }
  return {
    open,
    state,
    services: {
      attachments: {
        imageLimits: { mediaTypes: ['image/png', 'image/jpeg', 'image/webp'] },
        saveImages: async (images) => {
          state.entered += 1
          await gate
          return images.map((image, index) => ({ id: `attachment-${index}`, mediaType: image.mediaType }))
        },
      },
      llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
    },
  }
}

test('a prompt held for a slow admission settles when the turn ends first', async () => {
  const gated = gatedImages()
  const t = harness({ services: gated.services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  // The turn is busy, so this image prompt is held while its bytes are written.
  t.send(blockPrompt(2, [{ type: 'image', mimeType: 'image/png', data: IMAGE_DATA }]))
  await new Promise((settle) => setTimeout(settle, 20))

  // The turn ends before the write does: the request must not be orphaned.
  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
  gated.open()
  await until(() => t.forwarded.some((message) => message.id === 2))

  // Nothing is steered into a turn that is gone, and the caller is not answered
  // twice: the forwarded prompt owns the single response it will get.
  assert.equal(t.steered.length, 0)
  assert.equal(t.outbound.filter((message) => message.id === 2).length, 0)
})

test('a cancel is forwarded while a steering admission is still pending', async () => {
  const gated = gatedImages()
  const t = harness({ services: gated.services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', mimeType: 'image/png', data: IMAGE_DATA }]))
  await new Promise((settle) => setTimeout(settle, 20))
  t.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'live' } })

  // The cancel must not queue behind the image write.
  await until(() => t.forwarded.some((message) => message.method === 'session/cancel'))
  assert.equal(t.steered.length, 0)
  gated.open()
})

test('a prompt sent right after a cancel becomes a fresh turn, not steering', async () => {
  const t = await busy()

  t.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'live' } })
  t.send(prompt(2, '换个方向'))
  await until(() => t.forwarded.some((message) => message.method === 'session/cancel'))

  assert.equal(t.steered.length, 0)
  assert.equal(t.forwarded.some((message) => message.id === 2), false)

  // The cancelled turn ends: the held prompt takes the slot it frees.
  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'cancelled' } })
  await until(() => t.forwarded.some((message) => message.id === 2))

  // It is a real prompt now: it gets no answer from the transport, and it is not
  // described to its caller as the cancellation of the turn it replaced.
  assert.equal(t.outbound.filter((message) => message.id === 2).length, 0)
})
test('a freed prompt waits while the agent still reports a running turn', async () => {
  // Right after a cancelled turn answers, the agent is still unwinding. Handing the
  // replacement over inside that window is how a client ends up never hearing back.
  const t = await busy({ status: 'running', transport: { forwardIdleDelayMs: 5, forwardIdleAttempts: 40, strandedMs: 60000 } })

  t.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'live' } })
  t.send(prompt(2, '换个方向'))
  await until(() => t.forwarded.some((message) => message.method === 'session/cancel'))
  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'cancelled' } })

  await new Promise((settle) => setTimeout(settle, 40))
  assert.equal(t.forwarded.some((message) => message.id === 2), false)

  t.agentState.status = 'idle'
  await until(() => t.forwarded.some((message) => message.id === 2))
})

test('a forwarded prompt the agent never started is answered instead of left hanging', async () => {
  const t = harness({ status: 'idle', transport: { strandedMs: 20, strandedPollMs: 5 } })

  t.send(prompt(1, '干一半就不见人影的活'))
  await until(() => t.forwarded.some((message) => message.id === 1))
  await until(() => t.outbound.some((message) => message.id === 1))

  const [reply] = t.outbound.filter((message) => message.id === 1)
  assert.equal(reply.error.code, -32603)
  assert.match(reply.error.message, /never started this prompt/)
  // Nothing else answers it: giving up is a decision, not a second chance to guess.
  assert.equal(t.outbound.filter((message) => message.id === 1).length, 1)
})

test('a slow turn is left alone while the agent is still running', async () => {
  const t = harness({ status: 'running', transport: { strandedMs: 20, strandedPollMs: 5 } })

  t.send(prompt(1, '慢慢来'))
  await until(() => t.forwarded.some((message) => message.id === 1))
  await new Promise((settle) => setTimeout(settle, 80))

  assert.equal(t.outbound.filter((message) => message.id === 1).length, 0)
})

test('a duplicate request id is refused instead of answered twice', async () => {
  const t = await busy()

  t.send(prompt(1, '再说一遍'))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].id, 1, 'the duplicate is refused under its own id')
  assert.equal(t.outbound[0].error.code, -32600)
  assert.equal(t.steered.length, 0)
})

test('closing a session settles everything still held on it', async () => {
  const gated = gatedImages()
  const t = harness({ services: gated.services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', mimeType: 'image/png', data: IMAGE_DATA }]))
  await until(() => gated.state.entered === 1)
  t.send({ jsonrpc: '2.0', method: 'session/close', params: { sessionId: 'live' } })
  await until(() => t.outbound.some((message) => message.id === 2))

  const answer = t.outbound.find((message) => message.id === 2)
  assert.equal(answer.error.code, -32603)
  assert.match(answer.error.message, /session was closed/)
  gated.open()
})

test('after a cancelled turn the session still takes a fresh prompt', async () => {
  // Cancelling must not leave the session in the parking state forever: if the
  // cancel flag outlives its turn, every later prompt is held and never forwarded.
  const t = await busy()

  t.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'live' } })
  t.send(prompt(2, '换个方向'))
  await until(() => t.forwarded.some((message) => message.method === 'session/cancel'))
  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'cancelled' } })
  await until(() => t.forwarded.some((message) => message.id === 2))

  await t.answer({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } })
  t.send(prompt(3, '再来一轮'))
  await until(() => t.forwarded.some((message) => message.id === 3))

  assert.equal(t.steered.length, 0, 'the third prompt is a new turn, not steering')
})

test('two prompts steered into one turn are answered once each, in order', async () => {
  const t = await busy()

  t.send(prompt(2, '先这样'))
  await until(() => t.steered.length === 1)
  t.send(prompt(3, '再这样'))
  await until(() => t.steered.length === 2)

  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
  await until(() => t.outbound.filter((message) => message.id === 2 || message.id === 3).length === 2)

  assert.deepEqual(t.outbound.map((message) => message.id), [1, 2, 3], 'one answer per request, in wire order')
  assert.deepEqual(t.steered.map((message) => message.content[0].text), ['先这样', '再这样'])
})

test('a steered request mirrors the turn stop reason instead of assuming end_turn', async () => {
  const t = await busy()

  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)

  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'max_tokens' } })
  await until(() => t.outbound.some((message) => message.id === 2))

  assert.deepEqual(t.outbound.find((message) => message.id === 2).result, { stopReason: 'max_tokens' })
})

test('a refused steering prompt leaves no trace behind', async () => {
  const t = await busy()

  t.send(blockPrompt(2, [{ type: 'audio', data: IMAGE_DATA, mimeType: 'audio/wav' }]))
  await until(() => t.outbound.length === 1)
  assert.equal(t.outbound[0].error.code, -32602)

  // A request that already has an answer frees its id again.
  t.send(prompt(2, '重新发一次'))
  await until(() => t.steered.length === 1)

  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
  await until(() => t.outbound.some((message) => message.id === 1))

  assert.equal(t.forwarded.filter((message) => message.id === 2).length, 0, 'a refused prompt is never forwarded later')
  assert.equal(t.outbound.filter((message) => message.id === 2).length, 2, 'one refusal, one answer to the resend')
})

test('an admission that finishes after the turn ended is not steered into it', async () => {
  const gated = gatedImages()
  const t = harness({ services: gated.services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', mimeType: 'image/png', data: IMAGE_DATA }]))
  await until(() => gated.state.entered === 1)

  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
  gated.open()
  await until(() => t.forwarded.some((message) => message.id === 2))
  // Drain the admission continuation instead of sleeping a guessed number of ms.
  await new Promise((settle) => setImmediate(settle))

  assert.equal(t.steered.length, 0, 'a turn that already ended cannot take steering')
  assert.equal(t.outbound.filter((message) => message.id === 2).length, 0)
})

test('an image whose base64 does not round-trip is refused', async () => {
  // `AB==` is well-formed base64, but it decodes to one byte and re-encodes as
  // `AA==`: only a round-trip check catches a caller that mis-encodes an image.
  const services = imageCapable()
  const t = harness({ services })
  t.send(prompt(1, '开始干活'))
  await until(() => t.forwarded.length === 1)

  t.send(blockPrompt(2, [{ type: 'image', data: 'AB==', mimeType: 'image/png' }]))
  await until(() => t.outbound.length === 1)

  assert.equal(t.outbound[0].id, 2, 'the refusal must answer the request that asked')
  assert.equal(t.outbound[0].error.code, -32602)
  assert.match(t.outbound[0].error.message, /canonical base64/)
})

test('closing a session answers a prompt still queued for a settled agent', async () => {
  const t = await busy({
    status: 'running',
    transport: { forwardIdleDelayMs: 5, forwardIdleAttempts: 400, strandedMs: 60_000 },
  })

  t.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'live' } })
  t.send(prompt(2, '换个方向'))
  await until(() => t.forwarded.some((message) => message.method === 'session/cancel'))
  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'cancelled' } })
  await until(() => t.outbound.some((message) => message.id === 1))

  t.send({ jsonrpc: '2.0', method: 'session/close', params: { sessionId: 'live' } })
  await until(() => t.outbound.some((message) => message.id === 2))

  const [reply] = t.outbound.filter((message) => message.id === 2)
  assert.equal(reply.error.code, -32603)
  assert.match(reply.error.message, /session was closed/)
})

test('a prompt sent after its session closed is not steered into it', async () => {
  const t = await busy()

  t.send({ jsonrpc: '2.0', method: 'session/close', params: { sessionId: 'live' } })
  await until(() => t.forwarded.some((message) => message.method === 'session/close'))

  t.send(prompt(5, '关掉之后又发'))
  await until(() => t.forwarded.some((message) => message.id === 5) || t.steered.length > 0)

  assert.equal(t.steered.length, 0, 'a closed session must not take steering')
  assert.equal(t.forwarded.some((message) => message.id === 5), true, 'the stock server decides, not the wrapper')
})

test('a steering call that fails is reported instead of being dropped', async () => {
  const t = await busy({
    status: 'running',
    onSteer: () => { throw new Error('this agent cannot be steered right now') },
  })

  t.send(prompt(2, '改方向'))
  await until(() => t.outbound.some((message) => message.id === 2))

  const [reply] = t.outbound.filter((message) => message.id === 2)
  assert.equal(reply.error.code, -32603)
  assert.match(reply.error.message, /steering was not queued/)
  assert.equal(reply.error.data, undefined, 'the host error text stays on stderr, not on the wire')
})

test('a session whose log moved on is never given up on', async () => {
  // A root turn that went idle while its subagents keep working looks exactly like a
  // prompt nobody started. The session's own sequence number tells them apart.
  const t = await busy({ status: 'running', seq: 7, transport: { strandedMs: 20, strandedPollMs: 5 } })

  t.agentState.status = 'idle'
  t.agentState.seq = 9
  await new Promise((settle) => setTimeout(settle, 80))

  assert.equal(t.outbound.filter((message) => message.id === 1).length, 0)
})

test('giving up on a stranded prompt settles what was parked on its turn', async () => {
  const t = await busy({
    status: 'running',
    transport: { strandedMs: 20, strandedPollMs: 5, forwardIdleAttempts: 1 },
  })

  t.send(prompt(2, '改方向'))
  await until(() => t.steered.length === 1)
  t.agentState.status = 'idle'

  await until(() => t.outbound.some((message) => message.id === 2))
  const [reply] = t.outbound.filter((message) => message.id === 2)
  assert.equal(reply.error.code, -32603)
  assert.match(reply.error.message, /never started/)
  await until(() => t.outbound.some((message) => message.id === 1))
})

test('a prompt for a busy session whose turn already ended becomes a turn of its own', async () => {
  const t = await busy({ status: 'running', transport: { strandedMs: 60000 } })

  t.agentState.status = 'idle'
  t.send(prompt(2, '改方向'))

  await until(() => t.forwarded.some((message) => message.id === 2))
  assert.equal(t.steered.length, 0, 'steering into no running turn would open an unowned one')
})

test('text content without a string text is refused rather than steered as undefined', async () => {
  const t = await busy({ status: 'running' })

  t.send(blockPrompt(2, [{ type: 'text' }]))
  await until(() => t.outbound.some((message) => message.id === 2))

  const [reply] = t.outbound.filter((message) => message.id === 2)
  assert.equal(reply.error.code, -32602)
  assert.match(reply.error.message, /string text/)
  assert.equal(t.steered.length, 0)
})

test('a resource link without a uri is refused', async () => {
  const t = await busy({ status: 'running' })

  t.send(blockPrompt(2, [{ type: 'resource_link', name: 'notes.md' }]))
  await until(() => t.outbound.some((message) => message.id === 2))

  const [reply] = t.outbound.filter((message) => message.id === 2)
  assert.equal(reply.error.code, -32602)
  assert.match(reply.error.message, /name and uri/)
  assert.equal(t.steered.length, 0)
})
test('a server that never writes through the transport is reported', async () => {
  // A runtime that stops honouring `config.stream` leaves a working bridge and a
  // silently dead transport; that must not look like "nobody ever steered".
  const captured = []
  const original = console.error
  console.error = (...parts) => { captured.push(parts.join(' ')) }
  try {
    const t = harness({ status: 'running', transport: { seamMs: 20 } })
    t.send(prompt(1, '开始干活'))
    await until(() => t.forwarded.length === 1)
    await new Promise((settle) => setTimeout(settle, 60))

    assert.equal(
      captured.some((line) => /has not written through this transport/.test(line)),
      true,
      'silence must be reported, not assumed healthy',
    )
  } finally {
    console.error = original
  }
})

/**
 * One steering extension call, as a client that knows the extension sends it.
 * @param id - the request id.
 * @param text - the text to put into the running turn.
 * @param sessionId - the session to steer.
 */
const steeringCall = (id, text, sessionId = 'live') => ({
  jsonrpc: '2.0',
  id,
  method: '_session/steering',
  params: { sessionId, prompt: [{ type: 'text', text }] },
})

test('a steering extension call puts the text into the running turn', async () => {
  const t = await busy({ status: 'running' })

  t.send(steeringCall(9, '改方向'))

  await until(() => t.outbound.some((message) => message.id === 9))
  const [reply] = t.outbound.filter((message) => message.id === 9)
  assert.deepEqual(reply.result, { outcome: 'injected' })
  assert.equal(t.steered.length, 1)
  assert.equal(t.steered[0].content[0].text, '改方向')
  assert.equal(t.forwarded.length, 1, 'the extension must not reach the server that has no such method')
})

test('a steering extension call with no running turn asks for a prompt instead', async () => {
  const t = harness({ status: 'idle' })

  t.send(steeringCall(9, '改方向'))

  await until(() => t.outbound.some((message) => message.id === 9))
  const [reply] = t.outbound.filter((message) => message.id === 9)
  assert.deepEqual(reply.result, { outcome: 'promptRequired' })
  assert.equal(t.steered.length, 0, 'steering into no running turn would open an unowned one')
})

test('a steering extension call the agent refuses is reported as failed', async () => {
  const t = await busy({
    status: 'running',
    onSteer: () => {
      throw new Error('refused')
    },
  })

  t.send(steeringCall(9, '改方向'))

  await until(() => t.outbound.some((message) => message.id === 9))
  const [reply] = t.outbound.filter((message) => message.id === 9)
  assert.deepEqual(reply.result, { outcome: 'failed' }, 'a refusal must not be reported as delivered')
})

test('a steering extension call for a session with no agent is reported as failed', async () => {
  const t = harness({ status: 'running' })

  t.send(steeringCall(9, '改方向', 'gone'))

  await until(() => t.outbound.some((message) => message.id === 9))
  const [reply] = t.outbound.filter((message) => message.id === 9)
  assert.deepEqual(reply.result, { outcome: 'failed' })
})

test('a steering extension call while the turn is being cancelled asks for a prompt', async () => {
  const t = await busy({ status: 'running' })

  t.send({ jsonrpc: '2.0', id: 2, method: 'session/cancel', params: { sessionId: 'live' } })
  t.send(steeringCall(9, '改方向'))

  await until(() => t.outbound.some((message) => message.id === 9))
  const [reply] = t.outbound.filter((message) => message.id === 9)
  assert.deepEqual(reply.result, { outcome: 'promptRequired' })
  assert.equal(t.steered.length, 0, 'the turn it would steer is on its way out')
})

test('the initialize answer says this agent can steer a running turn', async () => {
  const t = harness({ status: 'idle' })

  t.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
  await until(() => t.forwarded.length === 1)
  await t.answer({
    jsonrpc: '2.0',
    id: 1,
    result: { protocolVersion: 1, agentInfo: { name: 'dsh', version: '0.0.0' } },
  })

  await until(() => t.outbound.length === 1)
  assert.deepEqual(t.outbound[0].result, {
    protocolVersion: 1,
    agentInfo: { name: 'dsh', version: '0.0.0' },
    _meta: { steering: { supported: true } },
  })
})

test('only the initialize answer carries the steering claim', async () => {
  const t = await busy({ status: 'running' })

  await t.answer({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })

  await until(() => t.outbound.some((message) => message.id === 1))
  const [reply] = t.outbound.filter((message) => message.id === 1)
  assert.deepEqual(reply.result, { stopReason: 'end_turn' })
})
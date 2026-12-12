/**
 * Steering-aware transport for the ACP server.
 *
 * The stock server admits exactly one prompt per session. A second
 * `session/prompt` that arrives while a turn is running is refused outright, so
 * a caller that wants to change direction mid-run has to cancel the turn and
 * start over — losing the work already done in it.
 *
 * This module mounts the stock server unchanged, but hands it a wrapped
 * transport instead of raw stdio. A prompt that arrives while the session
 * already has one in flight is delivered to the live agent as steering, which
 * the running turn consumes at its next step boundary. The request itself stays
 * open until that turn ends and then answers with the turn's own stop reason, so
 * the caller's "prompt returned means the work is done" contract is preserved.
 *
 * Steering content is admitted by the same rules the baseline bridge applies to
 * a fresh prompt — text, resource links and inline images, with the same
 * rejection of audio and embedded resources — so a caller that can send
 * something on the idle path can send the same thing mid-turn.
 *
 * Everything else — permission requests flowing back to the client, session
 * updates, cancellation, progress notifications — passes through untouched,
 * because only one inbound method is inspected.
 *
 * @module dsh-acp-steer
 */

import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable, Writable } from 'node:stream'

export const name = 'dsh-acp-steer'

/** The service set the wrapped server requires. */
export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions']

/** JSON-RPC error code for a request the caller can fix by resending. */
const INVALID_PARAMS = -32602

/** JSON-RPC error code for a failure on this side of the wire. */
const INTERNAL_ERROR = -32603

/** Raster formats shared by ACP image blocks and the core attachment vocabulary. */
const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** Canonical RFC 4648 base64, excluding whitespace and URL-safe aliases. */
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * Build one wire failure.
 * @param code - JSON-RPC error code.
 * @param message - safe protocol-facing detail without inline binary data.
 * @returns the failure to answer the request with.
 */
function failure(code, message) {
  return { error: { code, message } }
}

/**
 * Locate the module root that ships the official packages.
 *
 * The packages this plugin is mounted alongside are not dependencies of the
 * profile, so a bare specifier would not resolve from here. Node reads straight
 * through the installation archive, so a file URL is stable; what varies is how
 * the caller was started. A wrapper that spawns the CLI from its own service
 * does not always publish an installation hint, so the running entry script —
 * which lives inside the installation, beside the packages — is the fallback.
 * @returns the directory that holds `@deepseek-ai`.
 */
function moduleRoot() {
  const candidates = []
  const installation = process.env.DSH_INSTALL_DIR
  if (installation !== undefined && installation.length > 0) {
    // The variable names the `dsh` package itself; two levels up is the module root.
    candidates.push(resolve(installation, '..', '..'))
  }
  const entry = process.argv[1]
  if (entry !== undefined && entry.length > 0) {
    for (let directory = dirname(entry); ; directory = dirname(directory)) {
      if (basename(directory) === 'node_modules') candidates.push(directory)
      if (dirname(directory) === directory) break
    }
  }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, '@deepseek-ai', 'dsh-acp', 'lib', 'index.js'))) return candidate
  }
  throw new Error(
    `acp steering transport: cannot find the installation modules; looked in ${[...new Set(candidates)].join(', ')}`,
  )
}

/**
 * Address a module that ships inside the installation archive.
 * @param segments - path segments below the module root.
 * @returns the file URL to import.
 */
function shippedModule(...segments) {
  return pathToFileURL(join(moduleRoot(), ...segments)).href
}

/**
 * Narrow a wire MIME string to the durable raster vocabulary.
 * @param value - the block's declared MIME type.
 * @returns the accepted media type, or undefined for anything else.
 */
function imageMediaType(value) {
  return IMAGE_MEDIA_TYPES.includes(value) ? value : undefined
}

/**
 * Strictly decode one inline image without accepting base64 aliases.
 * @param block - the inbound ACP image block.
 * @returns the decoded bytes and media type, or the failure to answer with.
 */
function decodeImage(block) {
  const mediaType = imageMediaType(block.mimeType)
  if (mediaType === undefined) {
    return failure(INVALID_PARAMS, 'image mimeType must be image/png, image/jpeg, image/webp, or image/gif')
  }
  if (typeof block.data !== 'string' || !CANONICAL_BASE64.test(block.data)) {
    return failure(INVALID_PARAMS, 'image data must be canonical base64')
  }
  const data = Buffer.from(block.data, 'base64')
  if (data.toString('base64') !== block.data) {
    return failure(INVALID_PARAMS, 'image data must be canonical base64')
  }
  return { image: { data, mediaType } }
}

/**
 * Render one resource link into the core's text vocabulary.
 *
 * The baseline bridge brackets the link so the model can tell a link apart from
 * surrounding prose; steering has to use the same rendering, or a caller gets a
 * different prompt depending on whether the turn happened to be busy.
 * @param block - the inbound ACP resource link block.
 * @returns the text the link contributes.
 */
function resourceLinkText(block) {
  return `\n[resource_link name=${JSON.stringify(block.name)} uri=${JSON.stringify(block.uri)}]\n`
}

/**
 * Require the exact current route to declare image input.
 * @param ctx - plugin context carrying the model service.
 * @param route - the agent's model selection at steering time.
 * @returns the failure to answer with, or undefined when images are admissible.
 */
async function assertImageRoute(ctx, route) {
  const provider = route?.provider
  const model = route?.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    return failure(INVALID_PARAMS, 'the current model route could not be resolved for image input')
  }
  let info
  try {
    info = await llm.resolveModelInfo(provider, model)
  } catch (error) {
    return failure(INTERNAL_ERROR, `the current model route could not be verified for image input: ${String(error)}`)
  }
  if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
    return failure(INVALID_PARAMS, `model "${model}" does not declare image input`)
  }
  return undefined
}

/**
 * Admit one steering prompt into ordered core content.
 *
 * The rules are the baseline bridge's own: every block is validated before any
 * image is written, so a rejected prompt never leaves a half-queued message,
 * and a prompt that arrives mid-turn is refused for exactly the same content the
 * idle path would refuse.
 * @param ctx - plugin context carrying the attachment and model services.
 * @param route - the agent's model selection at steering time.
 * @param prompt - untrusted ACP prompt blocks in wire order.
 * @param isImageAdmissionError - host predicate separating caller mistakes from store failures.
 * @returns the content to steer with, or the failure to answer with.
 */
async function admitSteering(ctx, route, prompt, isImageAdmissionError) {
  const blocks = Array.isArray(prompt) ? prompt : []
  const images = []
  for (const block of blocks) {
    switch (block?.type) {
      case 'text':
      case 'resource_link':
        break
      case 'image': {
        const decoded = decodeImage(block)
        if (decoded.error !== undefined) return decoded
        images.push(decoded.image)
        break
      }
      case 'audio':
        return failure(INVALID_PARAMS, 'audio prompt content is not supported')
      case 'resource':
        return failure(INVALID_PARAMS, 'embedded resource prompt content is not supported')
      default:
        return failure(INVALID_PARAMS, 'unsupported ACP prompt content')
    }
  }

  let refs = []
  if (images.length > 0) {
    const attachments = ctx.get('attachments')
    if (attachments === undefined) return failure(INVALID_PARAMS, 'no attachment store is mounted')
    const routeFailure = await assertImageRoute(ctx, route)
    if (routeFailure !== undefined) return routeFailure
    try {
      refs = await attachments.saveImages(images)
    } catch (error) {
      return isImageAdmissionError(error)
        ? failure(INVALID_PARAMS, String(error.message))
        : failure(INTERNAL_ERROR, 'unable to persist the prompt image batch')
    }
  }

  const content = []
  let pendingText = ''
  let imageIndex = 0
  const flushText = () => {
    if (pendingText.length === 0) return
    content.push({ type: 'text', text: pendingText })
    pendingText = ''
  }
  for (const block of blocks) {
    switch (block?.type) {
      case 'text':
        pendingText += block.text
        break
      case 'resource_link':
        pendingText += resourceLinkText(block)
        break
      case 'image':
        flushText()
        content.push({ type: 'image', attachment: refs[imageIndex++] })
        break
      default:
        break
    }
  }
  flushText()
  if (!content.some((block) => block.type === 'image' || (block.type === 'text' && block.text.trim().length > 0))) {
    return failure(INVALID_PARAMS, 'steering while a turn is running requires text or image content')
  }
  return { content }
}

/**
 * Build the transport handed to the wrapped server.
 * @param ctx - plugin context carrying the live agent registry.
 * @param createUserMessage - message factory from the model-facing package.
 * @param options - transport endpoints and the host's image-failure predicate.
 * @returns the message-level stream the server connects to.
 */
export function createTransport(ctx, createUserMessage, options = {}) {
  const source = options.stdin ?? process.stdin
  const sinkStream = options.stdout ?? process.stdout
  const isImageAdmissionError = options.isImageAdmissionError ?? (() => false)

  /** Sessions whose prompt request has been forwarded and not yet answered. */
  const active = new Map()
  /** Forwarded request id to the session that prompt belongs to. */
  const owner = new Map()
  /** Per session, request ids parked until the running turn finishes. */
  const held = new Map()

  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const sink = Writable.toWeb(sinkStream).getWriter()
  let writing = Promise.resolve()
  let pending = ''

  /**
   * Serialize one message onto the wire after everything queued before it.
   * @param message - JSON-RPC message to send to the client.
   */
  const emit = (message) => {
    writing = writing
      .then(() => sink.write(encoder.encode(`${JSON.stringify(message)}\n`)))
      .catch((error) => {
        // The client is gone; the connection teardown owns the next move.
        console.error(`acp steering transport: write failed: ${String(error)}`)
      })
    return writing
  }

  /**
   * Deliver one prompt as steering to the running turn.
   * @param sessionId - the session the prompt targets.
   * @param params - the request's prompt parameters.
   * @returns an empty object on success, or the protocol error to answer with.
   */
  const steer = async (sessionId, params) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return failure(INVALID_PARAMS, 'no live agent owns this session')
    }
    let content
    try {
      const route = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
      const admitted = await admitSteering(ctx, route, params?.prompt, isImageAdmissionError)
      if (admitted.error !== undefined) return admitted
      content = admitted.content
    } catch (error) {
      return failure(INTERNAL_ERROR, `steering content was not admitted: ${String(error)}`)
    }
    try {
      agent.steer(createUserMessage({ content, source: { kind: 'user' } }))
    } catch (error) {
      return failure(INTERNAL_ERROR, `steering was not queued: ${String(error)}`)
    }
    return {}
  }

  /**
   * Answer every request parked on a session with the outcome of the turn they
   * steered, so each caller still learns when the work it influenced finished.
   * @param sessionId - the session that just went idle.
   * @param response - the finished prompt's response.
   */
  const release = (sessionId, response) => {
    const waiting = held.get(sessionId)
    if (waiting === undefined) return
    held.delete(sessionId)
    for (const id of waiting) {
      emit(response.error !== undefined
        ? { jsonrpc: '2.0', id, error: response.error }
        : { jsonrpc: '2.0', id, result: { stopReason: response.result?.stopReason ?? 'end_turn' } })
    }
  }

  /**
   * Notice the response that ends a turn and release anything waiting on it.
   * @param message - message leaving the server towards the client.
   */
  const observe = (message) => {
    const id = message?.id
    if (id === undefined) return
    if (message.result === undefined && message.error === undefined) return
    const sessionId = owner.get(id)
    if (sessionId === undefined) return
    owner.delete(id)
    const running = active.get(sessionId)
    if (running === undefined) return
    running.delete(id)
    if (running.size > 0) return
    active.delete(sessionId)
    release(sessionId, message)
  }

  /**
   * Decide whether one inbound message reaches the server.
   *
   * A prompt arriving with no turn in flight is forwarded and recorded. A prompt
   * arriving while a turn runs is turned into steering and withheld, because
   * forwarding it would only reach the one-prompt admission slot.
   * @param message - message travelling from the client towards the server.
   * @returns whether to forward it.
   */
  const accept = async (message) => {
    if (message?.method !== 'session/prompt') return true
    if (message.id === undefined) return true
    const sessionId = message.params?.sessionId
    if (typeof sessionId !== 'string') return true

    const running = active.get(sessionId)
    if (running === undefined || running.size === 0) {
      const tracking = running ?? new Set()
      tracking.add(message.id)
      active.set(sessionId, tracking)
      owner.set(message.id, sessionId)
      return true
    }

    const outcome = await steer(sessionId, message.params)
    if (outcome.error !== undefined) {
      emit({ jsonrpc: '2.0', id: message.id, error: outcome.error })
      return false
    }
    const waiting = held.get(sessionId) ?? []
    waiting.push(message.id)
    held.set(sessionId, waiting)
    return false
  }

  const readable = Readable.toWeb(source).pipeThrough(new TransformStream({
    async transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      let boundary = pending.indexOf('\n')
      while (boundary >= 0) {
        const line = pending.slice(0, boundary).trim()
        pending = pending.slice(boundary + 1)
        boundary = pending.indexOf('\n')
        if (line.length === 0) continue
        let message
        try {
          message = JSON.parse(line)
        } catch (error) {
          console.error(`acp steering transport: dropping unparsable frame: ${String(error)}`)
          continue
        }
        if (await accept(message)) controller.enqueue(message)
      }
    },
  }))

  const writable = new WritableStream({
    write(message) {
      const delivered = emit(message)
      observe(message)
      return delivered
    },
  })

  return { readable, writable }
}

/**
 * Mount the ACP server against the steering-aware transport.
 * @param ctx - plugin context.
 * @param config - the row configuration forwarded from the profile patch.
 */
export async function apply(ctx, config) {
  const [server, model, attachment] = await Promise.all([
    import(shippedModule('@deepseek-ai', 'dsh-acp', 'lib', 'index.js')),
    import(shippedModule('@deepseek-ai', 'dsh-llm', 'lib', 'index.js')),
    import(shippedModule('@deepseek-ai', 'dsh-attachment', 'lib', 'index.js')),
  ])
  const transport = createTransport(ctx, model.createUserMessage, {
    isImageAdmissionError: attachment.isImageAdmissionError,
  })
  await server.apply(ctx, { ...config, stream: transport })
}

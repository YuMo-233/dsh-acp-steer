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
 * Everything else — permission requests flowing back to the client, session
 * updates, cancellation, progress notifications — passes through untouched,
 * because only one inbound method is inspected.
 *
 * @module dsh-acp-steer
 */

import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable, Writable } from 'node:stream'

export const name = 'dsh-acp-steer'

/** The service set the wrapped server requires. */
export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions']

/** JSON-RPC error code for a request the caller can fix by resending. */
const INVALID_PARAMS = -32602

/** JSON-RPC error code for a failure on this side of the wire. */
const INTERNAL_ERROR = -32603

/**
 * Locate a module that ships inside the installation archive.
 *
 * The package that this plugin is mounted alongside is not a dependency of the
 * profile, so a bare specifier would not resolve from here. The installation
 * root is published in the environment, and Node reads straight through the
 * archive, so the file URL is stable.
 * @param segments - path segments below the installation's module root.
 * @returns the file URL to import.
 */
function shippedModule(...segments) {
  const installation = process.env.DSH_INSTALL_DIR
  if (installation === undefined || installation.length === 0) {
    throw new Error('acp steering transport: DSH_INSTALL_DIR is not set')
  }
  // The variable names the `dsh` package itself; two levels up is the module root.
  return pathToFileURL(join(resolve(installation, '..', '..'), ...segments)).href
}

/**
 * Read the text a steering prompt carries.
 *
 * Steering lands inside a step that is already committed to a model request, so
 * it can only be text. A prompt carrying anything else is refused rather than
 * silently stripped: dropping an image the caller believes it sent is worse than
 * telling it the request was not accepted.
 * @param prompt - the request's prompt blocks.
 * @returns the text, or a protocol error to answer with.
 */
function steeringText(prompt) {
  const blocks = Array.isArray(prompt) ? prompt : []
  let text = ''
  for (const block of blocks) {
    if (block?.type === 'text') text += block.text
    else if (block?.type === 'resource_link') text += block.name ?? block.uri ?? ''
    else return { error: { code: INVALID_PARAMS, message: 'steering while a turn is running accepts text content only' } }
  }
  if (text.trim().length === 0) {
    return { error: { code: INVALID_PARAMS, message: 'steering while a turn is running requires text content' } }
  }
  return { text }
}

/**
 * Build the transport handed to the wrapped server.
 * @param ctx - plugin context carrying the live agent registry.
 * @param createUserMessage - message factory from the model-facing package.
 * @param options - transport endpoints; both default to the process streams.
 * @returns the message-level stream the server connects to.
 */
export function createTransport(ctx, createUserMessage, options = {}) {
  const source = options.stdin ?? process.stdin
  const sinkStream = options.stdout ?? process.stdout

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
  const steer = (sessionId, params) => {
    const extracted = steeringText(params?.prompt)
    if (extracted.error !== undefined) return extracted
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return { error: { code: INVALID_PARAMS, message: 'no live agent owns this session' } }
    }
    try {
      agent.steer(createUserMessage({ content: [{ type: 'text', text: extracted.text }], source: { kind: 'user' } }))
    } catch (error) {
      return { error: { code: INTERNAL_ERROR, message: `steering was not queued: ${String(error)}` } }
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
  const accept = (message) => {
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

    const outcome = steer(sessionId, message.params)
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
    transform(chunk, controller) {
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
        if (accept(message)) controller.enqueue(message)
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
  const [server, model] = await Promise.all([
    import(shippedModule('@deepseek-ai', 'dsh-acp', 'lib', 'index.js')),
    import(shippedModule('@deepseek-ai', 'dsh-llm', 'lib', 'index.js')),
  ])
  const transport = createTransport(ctx, model.createUserMessage)
  await server.apply(ctx, { ...config, stream: transport })
}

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

/** JSON-RPC error code for a frame that is not a request at all. */
const INVALID_REQUEST = -32600

/** JSON-RPC error code for a frame that does not parse. */
const PARSE_ERROR = -32700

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
  // A hint that points nowhere is a stale install left in the environment; a hint
  // that cannot be confirmed is still the operator's word, so it beats failing.
  if (installation !== undefined && installation.length > 0) return resolve(installation, '..', '..')
  throw new Error(
    `acp steering transport: cannot find the installation modules; looked in ${[...new Set(candidates)].join(', ') || 'nothing'}`,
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
  if (provider === undefined || model === undefined) {
    return failure(INVALID_PARAMS, 'the current model route could not be resolved for image input')
  }
  // `llm` is in this module's inject list, so the mount would not have run without it.
  const llm = ctx.get('llm')
  let info
  try {
    info = await llm.resolveModelInfo(provider, model)
  } catch (error) {
    // The detail goes to the log; the caller gets a fixed sentence, as the
    // baseline bridge does, so no raw host text leaks out of the transport.
    console.error(`acp steering transport: image route verification failed: ${String(error)}`)
    return failure(INTERNAL_ERROR, 'the current model route could not be verified for image input')
  }
  if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
    return failure(INVALID_PARAMS, `model "${model}" does not declare image input`)
  }
  return undefined
}

/**
 * Require this connection to admit raster images at all.
 *
 * The baseline bridge decides once, at initialization, whether it may advertise
 * image prompts: the store has to offer a raster format and the route has to
 * accept image input. A client told `image: false` must not discover that an
 * image gets through merely because it was sent mid-turn.
 * @param ctx - plugin context carrying the attachment service.
 * @returns the failure to answer with, or undefined when the store admits rasters.
 */
function assertImageStore(ctx) {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) return failure(INVALID_PARAMS, 'no attachment store is mounted')
  const mediaTypes = attachments.imageLimits?.mediaTypes
  if (!Array.isArray(mediaTypes) || !mediaTypes.some((mediaType) => IMAGE_MEDIA_TYPES.includes(mediaType))) {
    return failure(INVALID_PARAMS, 'inline image prompts were not advertised by this connection')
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
        if (typeof block.text !== 'string') return failure(INVALID_PARAMS, 'text content requires a string text')
        break
      case 'resource_link':
        if (typeof block.name !== 'string' || typeof block.uri !== 'string') {
          return failure(INVALID_PARAMS, 'resource_link content requires string name and uri')
        }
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
    const storeFailure = assertImageStore(ctx)
    if (storeFailure !== undefined) return storeFailure
    const attachments = ctx.get('attachments')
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
    return failure(INVALID_PARAMS, 'empty prompt')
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
  // How long a prompt may wait for the agent to stop reporting a running turn
  // before it is forwarded anyway, and how long an unanswered forwarded prompt may
  // outlive an idle agent before the transport stops pretending it started.
  const forwardIdleDelayMs = options.forwardIdleDelayMs ?? 100
  const forwardIdleAttempts = options.forwardIdleAttempts ?? 20
  const strandedMs = options.strandedMs ?? 15000
  const strandedPollMs = options.strandedPollMs ?? 500
  // How long the wrapped server may stay silent after the client's first request
  // before the transport stops assuming it was given this stream at all.
  const seamMs = options.seamMs ?? 10000
  /** Whether the wrapped server itself has written through this transport. */
  let serverWroteThroughTransport = false
  let seamCheckArmed = false
  /** Sessions whose prompt request has been forwarded and not yet answered. */
  const active = new Map()
  /** Forwarded request id to the session that prompt belongs to. */
  const owner = new Map()
  /** Per session, request ids parked until the running turn finishes. */
  const held = new Map()
  /** Every request id this transport is sitting on, for duplicate detection. */
  const parkedIds = new Set()
  /** Sessions whose running turn the client has asked to cancel. */
  const cancelling = new Set()
  /** The inbound controller, so a held prompt can be forwarded once a slot frees. */
  let inbound
  /** Request ids waiting for the agent to settle before they go out, by session. */
  const queued = new Map()
  /** Initialize request ids, so the answer can say this transport steers. */
  const initializeIds = new Set()

  // Off by default: one line per decision, so a client-side hang can be told apart
  // from a server-side one without a debugger. `DSH_ACP_STEER_TRACE=1` turns it on.
  const tracing = process.env.DSH_ACP_STEER_TRACE === '1'
  /**
   * Note what the transport decided, when tracing is on.
   * @param parts - words to join into one line.
   */
  const trace = (...parts) => {
    if (tracing) process.stderr.write(`acp steering transport: ${parts.join(' ')}\n`)
  }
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
   * Complain once if the server never writes through the stream it was handed.
   *
   * The whole transport rests on one unexported seam: the server reading
   * `config.stream`. A runtime that stops honouring it leaves the bridge working
   * while steering silently does nothing, which looks identical to "no client ever
   * sent a mid-turn prompt". One line on stderr is the difference.
   */
  const armSeamCheck = () => {
    if (seamCheckArmed) return
    seamCheckArmed = true
    const timer = setTimeout(() => {
      if (serverWroteThroughTransport) return
      console.error('acp steering transport: the server has not written through this transport since the first request; if this repeats, the runtime is not using the stream it was given and steering is inactive')
    }, seamMs)
    timer.unref?.()
  }

  /**
   * Record a prompt as forwarded, so its response can end the turn it owns.
   * @param id - the request id.
   * @param sessionId - the session the prompt targets.
   */
  const register = (id, sessionId) => {
    armSeamCheck()
    const tracking = active.get(sessionId) ?? new Set()
    tracking.add(id)
    active.set(sessionId, tracking)
    owner.set(id, sessionId)
  }

  /**
   * Hold one request instead of letting the admission slot refuse it.
   * @param sessionId - the session the request targets.
   * @param id - the request id.
   * @param entry - how the hold resolves: steered into the turn, or deferred.
   */
  const park = (sessionId, id, entry) => {
    const waiting = held.get(sessionId) ?? []
    waiting.push({ id, ...entry })
    held.set(sessionId, waiting)
    parkedIds.add(id)
  }

  /** Remove one held request. */
  const unpark = (sessionId, id) => {
    parkedIds.delete(id)
    const waiting = held.get(sessionId)
    if (waiting === undefined) return
    const remaining = waiting.filter((entry) => entry.id !== id)
    if (remaining.length === 0) held.delete(sessionId)
    else held.set(sessionId, remaining)
  }

  /**
   * Admit one prompt's content as steering material.
   *
   * This is the only part of the inbound path that may wait on something slow —
   * saving image bytes is real I/O — so it runs off the pipeline, never inside it.
   * @param sessionId - the session the prompt targets.
   * @param params - the request's prompt parameters.
   * @returns the admitted content, or the protocol error to answer with.
   */
  const admit = async (sessionId, params) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return failure(INVALID_PARAMS, 'no live agent owns this session')
    }
    try {
      const route = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
      return await admitSteering(ctx, route, params?.prompt, isImageAdmissionError)
    } catch (error) {
      // A throw here is a defect, not a caller mistake: keep the detail in the log
      // and give the caller the same shape of answer the baseline bridge would.
      console.error(`acp steering transport: steering content admission failed: ${String(error)}`)
      return failure(INTERNAL_ERROR, 'steering content was not admitted')
    }
  }

  /**
   * Hand admitted content to the turn that is still running.
   * @param sessionId - the session the prompt targets.
   * @param content - admitted content blocks.
   * @returns the protocol error to answer with, or undefined on success.
   */
  const deliver = (sessionId, content) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      trace('deliver', sessionId, 'no agent')
      return failure(INVALID_PARAMS, 'no live agent owns this session')
    }
    try {
      agent.steer(createUserMessage({ content, source: { kind: 'user' } }))
      trace('steer', sessionId, 'delivered')
    } catch (error) {
      console.error(`acp steering transport: steering delivery failed: ${String(error)}`)
      return failure(INTERNAL_ERROR, 'steering was not queued')
    }
    return undefined
  }

  /**
   * Put one prompt on the wire towards the server.
   * @param message - the original request, forwarded unchanged.
   */
  const forward = (message) => {
    const sessionId = message.params.sessionId
    register(message.id, sessionId)
    trace('forward', message.id, sessionId)
    try {
      inbound?.enqueue(message)
    } catch (error) {
      active.get(sessionId)?.delete(message.id)
      owner.delete(message.id)
      emit({
        jsonrpc: '2.0',
        id: message.id,
        error: failure(INTERNAL_ERROR, `the prompt could not be forwarded: ${String(error)}`).error,
      })
      return
    }
    watchStranded(message)
  }

  /**
   * Whether the session's agent says a turn is still running.
   *
   * `status` is the agent loop's own phase, and it lags the response the client
   * sees: right after a cancelled turn answers, the agent is still unwinding. A
   * prompt handed over inside that window can be neither steered nor started, so
   * the transport waits for the agent to stop saying `running` before it forwards.
   * An agent that has no such property is treated as settled.
   * @param sessionId - the session to ask about.
   * @returns whether a turn is still running there.
   */
  const stillRunning = (sessionId) => ctx.agents.get(sessionId)?.status === 'running'

  /**
   * How far the session's own event log has advanced, when it is readable.
   *
   * The agent's phase alone cannot tell a stranded prompt from a finished one: the
   * baseline bridge waits for the subagent tree after the root turn goes idle, so
   * `status` reads `idle` for as long as children keep working while its prompt is
   * still in flight. An event appended past this mark means the prompt was taken up.
   * @param sessionId - the session to ask about.
   * @returns the session's sequence number, or undefined when it is not exposed.
   */
  const sessionSeq = (sessionId) => {
    const seq = ctx.agents.get(sessionId)?.session?.seq
    return typeof seq === 'number' ? seq : undefined
  }

  /**
   * Stop waiting on a request and tell the client it was never started.
   *
   * Only called when the agent reports no running turn and the request is still
   * unanswered, which cannot be a slow turn: nothing is turning.
   * @param sessionId - the session the request belongs to.
   * @param id - the request id to give up on.
   */
  const abandon = (sessionId, id) => {
    queued.delete(id)
    owner.delete(id)
    const running = active.get(sessionId)
    running?.delete(id)
    if (running !== undefined && running.size === 0) {
      active.delete(sessionId)
      cancelling.delete(sessionId)
    }
    trace('abandon', id, sessionId)
    emit({
      jsonrpc: '2.0',
      id,
      error: failure(INTERNAL_ERROR, 'the session never started this prompt; send it again').error,
    })
    // Nothing will ever release what was parked on that turn, so it is settled here
    // in the same way a finished turn would have settled it.
    const waiting = held.get(sessionId)
    if (waiting === undefined) return
    held.delete(sessionId)
    trace('abandon', sessionId, 'settling held', waiting.map((entry) => `${entry.id}:${entry.delivered === true ? 'steered' : 'deferred'}`).join(','))
    for (const entry of waiting) {
      parkedIds.delete(entry.id)
      if (entry.delivered !== true) {
        forwardWhenSettled(entry.message)
        continue
      }
      emit({
        jsonrpc: '2.0',
        id: entry.id,
        error: failure(INTERNAL_ERROR, 'the turn this request was steered into never started; send it again').error,
      })
    }
  }

  /**
   * Watch one forwarded prompt for the case where the server never took it up.
   *
   * A wedged request is indistinguishable from a slow turn by time alone, so the
   * evidence used here is the agent's own phase: an unanswered prompt plus an
   * agent that reports no running turn means the prompt is stranded. Answering it
   * is what turns a client's eternal spinner into something it can retry.
   * @param message - the request that was just forwarded.
   */
  const watchStranded = (message) => {
    const sessionId = message.params.sessionId
    const forwardedAt = Date.now()
    const seqAt = sessionSeq(sessionId)
    const timer = setInterval(() => {
      if (!owner.has(message.id)) {
        clearInterval(timer)
        return
      }
      if (Date.now() - forwardedAt < strandedMs) return
      const seqNow = sessionSeq(sessionId)
      if (seqAt !== undefined && seqNow !== undefined && seqNow !== seqAt) {
        // The session moved on, so the prompt was taken up somewhere; a subagent
        // tree still working looks exactly like this and must not be given up on.
        trace('watch', message.id, sessionId, 'session moved on', seqAt, '->', seqNow)
        clearInterval(timer)
        return
      }
      if (stillRunning(sessionId)) return
      clearInterval(timer)
      if (!owner.has(message.id)) return
      abandon(sessionId, message.id)
    }, strandedPollMs)
    timer.unref?.()
  }

  /**
   * Forward a prompt once the agent for its session has stopped reporting a turn.
   * @param message - the request to forward.
   * @param attempt - how many times the wait has already been retried.
   */
  const forwardWhenSettled = (message, attempt = 0) => {
    if (stillRunning(message.params.sessionId) && attempt < forwardIdleAttempts) {
      queued.set(message.id, message.params.sessionId)
      const timer = setTimeout(() => forwardWhenSettled(message, attempt + 1), forwardIdleDelayMs)
      timer.unref?.()
      return
    }
    if (!queued.delete(message.id) && attempt > 0) return
    forward(message)
  }

  /**
   * Admit and steer one held prompt, off the inbound pipeline.
   *
   * The request is already parked when this starts, so a turn that ends while the
   * content is being admitted still settles it instead of orphaning it.
   * @param sessionId - the session the prompt targets.
   * @param message - the held request.
   */
  const settle = (sessionId, message) => {
    void (async () => {
      const admitted = await admit(sessionId, message.params)
      if (admitted.error !== undefined) {
        unpark(sessionId, message.id)
        emit({ jsonrpc: '2.0', id: message.id, error: admitted.error })
        return
      }
      // The turn may have ended while the content was being admitted: then this
      // request was already answered, or forwarded as a fresh prompt.
      if (!parkedIds.has(message.id)) return
      // A busy session whose agent already reports no running turn has nothing to
      // steer: handing the content to `steer()` there opens an unowned turn. It
      // becomes a prompt of its own instead, the same answer `release()` gives a
      // request that arrived a moment later.
      if (!stillRunning(sessionId)) {
        trace('settle', message.id, sessionId, 'turn already over; forwarding instead of steering')
        unpark(sessionId, message.id)
        forwardWhenSettled(message)
        return
      }
      const rejected = deliver(sessionId, admitted.content)
      if (rejected !== undefined) {
        unpark(sessionId, message.id)
        emit({ jsonrpc: '2.0', id: message.id, error: rejected.error })
        return
      }
      const waiting = held.get(sessionId)
      const entry = waiting?.find((candidate) => candidate.id === message.id)
      if (entry !== undefined) entry.delivered = true
    })()
  }

  /**
   * Settle everything parked on a session once its turn is over.
   *
   * A request whose content reached the turn answers with the turn's outcome, so
   * the caller still learns when the work it influenced finished. A request that
   * never reached it — held for a cancelling turn, or still admitting content —
   * becomes a prompt of its own, because the slot is free by now.
   * @param sessionId - the session that just went idle.
   * @param response - the finished prompt's response.
   */
  const release = (sessionId, response) => {
    cancelling.delete(sessionId)
    const waiting = held.get(sessionId)
    if (waiting === undefined) return
    held.delete(sessionId)
    trace('release', sessionId, 'stopReason=', response.result?.stopReason ?? response.error?.message, 'held=', waiting.map((entry) => `${entry.id}:${entry.delivered === true ? 'steered' : 'deferred'}`).join(','))
    for (const entry of waiting) {
      parkedIds.delete(entry.id)
      if (entry.delivered !== true) {
        forwardWhenSettled(entry.message)
        continue
      }
      emit(response.error !== undefined
        ? { jsonrpc: '2.0', id: entry.id, error: response.error }
        : { jsonrpc: '2.0', id: entry.id, result: { stopReason: response.result?.stopReason ?? 'end_turn' } })
    }
  }

  /**
   * Drop every trace of a session the client is done with.
   * @param sessionId - the closed session.
   */
  const forget = (sessionId) => {
    if (typeof sessionId !== 'string') return
    cancelling.delete(sessionId)
    for (const id of active.get(sessionId) ?? []) owner.delete(id)
    active.delete(sessionId)
    for (const entry of held.get(sessionId) ?? []) {
      parkedIds.delete(entry.id)
      emit({
        jsonrpc: '2.0',
        id: entry.id,
        error: failure(INTERNAL_ERROR, 'the session was closed before this request settled').error,
      })
    }
    held.delete(sessionId)
    for (const [id, target] of queued) {
      if (target !== sessionId) continue
      queued.delete(id)
      emit({
        jsonrpc: '2.0',
        id,
        error: failure(INTERNAL_ERROR, 'the session was closed before this request settled').error,
      })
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
    if (running.size > 0) {
      trace('response', id, sessionId, 'turn still busy, left', running.size)
      return
    }
    active.delete(sessionId)
    trace('response', id, sessionId, 'turn over')
    release(sessionId, message)
  }

  /**
   * Work out what to answer one steering extension call with.
   *
   * `injected` means the text is in the running turn. `promptRequired` means there
   * was no turn to put it in — including a turn already on its way out — so the
   * client should send it as a prompt of its own. `failed` means the agent refused
   * it; the caller still holds the text and decides what to do next.
   * @param sessionId - the session the client named.
   * @param prompt - the content blocks the client wants in the turn.
   * @returns the outcome word to report.
   */
  const steeringOutcome = async (sessionId, prompt) => {
    if (typeof sessionId !== 'string') return 'failed'
    if (ctx.agents.get(sessionId) === undefined) return 'failed'
    if (cancelling.has(sessionId)) return 'promptRequired'
    if (!stillRunning(sessionId)) return 'promptRequired'
    const admitted = await admit(sessionId, { prompt })
    if (admitted.error !== undefined) return 'failed'
    // The turn may have ended while the content was being admitted.
    if (!stillRunning(sessionId)) return 'promptRequired'
    return deliver(sessionId, admitted.content) === undefined ? 'injected' : 'failed'
  }

  /**
   * Answer one steering extension call from the client.
   *
   * Nothing here is forwarded: the wrapped server has no such method, so a
   * forwarded call would come back -32601 and the client would call steering
   * unsupported on an agent that in fact steers.
   * @param message - the extension request.
   */
  const answerSteering = async (message) => {
    const sessionId = message.params?.sessionId
    const outcome = await steeringOutcome(sessionId, message.params?.prompt)
    trace('steering-extension', message.id, sessionId, outcome)
    emit({ jsonrpc: '2.0', id: message.id, result: { outcome } })
  }

  /**
   * Say on the initialize answer that this transport can steer a running turn.
   *
   * A client that knows the extension only offers steering to agents that claim
   * it, and the claim rides on `_meta` of the initialize result. Anything else on
   * that result is left exactly as the server sent it.
   * @param message - message leaving the server towards the client.
   */
  const announceSteering = (message) => {
    const id = message?.id
    if (id === undefined || !initializeIds.has(id)) return
    initializeIds.delete(id)
    const result = message.result
    if (typeof result !== 'object' || result === null) return
    const meta = typeof result._meta === 'object' && result._meta !== null ? result._meta : {}
    result._meta = { ...meta, steering: { supported: true } }
    trace('initialize', id, 'advertised steering')
  }

  /**
   * Decide whether one inbound message reaches the server.
   *
   * A prompt arriving with no turn in flight is forwarded and recorded. A prompt
   * arriving while a turn runs is turned into steering and withheld, because
   * forwarding it would only reach the one-prompt admission slot. A prompt
   * arriving while a running turn is being cancelled is held without steering:
   * it is a fresh turn, and the turn it would steer is on its way out.
   *
   * Deciding is synchronous on purpose. Anything that waits here would stall the
   * rest of the inbound direction, including the cancel that unblocks it.
   * @param message - message travelling from the client towards the server.
   * @returns whether to forward it.
   */
  const accept = (message) => {
    const method = message?.method
    if (method === 'initialize') {
      if (message.id !== undefined) initializeIds.add(message.id)
      return true
    }
    // The client's own steering extension: answer it here, never forward it. A stock
    // server has no such method and would reply -32601.
    if (method === '_session/steering') {
      if (message.id !== undefined) void answerSteering(message)
      return false
    }
    if (method === 'session/cancel') {
      const target = message.params?.sessionId
      if (typeof target === 'string' && (active.get(target)?.size ?? 0) > 0) {
        trace('cancel', target, 'marked')
        cancelling.add(target)
      } else {
        trace('cancel', target, 'nothing running')
      }
      return true
    }
    if (method === 'session/close') {
      forget(message.params?.sessionId)
      return true
    }
    if (method !== 'session/prompt') return true
    if (message.id === undefined) return true
    const sessionId = message.params?.sessionId
    if (typeof sessionId !== 'string') return true
    if (owner.has(message.id) || parkedIds.has(message.id) || queued.has(message.id)) {
      emit({
        jsonrpc: '2.0',
        id: message.id,
        error: failure(INVALID_REQUEST, 'duplicate request id').error,
      })
      return false
    }
    const cancellingTurn = cancelling.has(sessionId)
    const running = active.get(sessionId)
    if (!cancellingTurn && (running === undefined || running.size === 0)) {
      trace('admit-as-turn', message.id, sessionId)
      register(message.id, sessionId)
      watchStranded(message)
      return true
    }
    if (cancellingTurn) {
      trace('park', message.id, sessionId, 'deferred (turn is being cancelled)')
      park(sessionId, message.id, { deferred: true, message })
      return false
    }
    trace('park', message.id, sessionId, 'steering')
    park(sessionId, message.id, { delivered: false, message })
    settle(sessionId, message)
    return false
  }

  /**
   * Turn one inbound line into a forwarded frame, or say why it cannot be one.
   * @param line - one trimmed line from the client.
   * @param controller - the inbound controller.
   */
  const admitLine = (line, controller) => {
    let message
    try {
      message = JSON.parse(line)
    } catch (error) {
      emit({
        jsonrpc: '2.0',
        id: null,
        error: failure(PARSE_ERROR, `the frame does not parse: ${String(error)}`).error,
      })
      return
    }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      emit({ jsonrpc: '2.0', id: null, error: failure(INVALID_REQUEST, 'the frame is not an object').error })
      return
    }
    if (accept(message)) controller.enqueue(message)
  }

  const readable = Readable.toWeb(source).pipeThrough(new TransformStream({
    start(controller) {
      inbound = controller
    },
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      let boundary = pending.indexOf('\n')
      while (boundary >= 0) {
        const line = pending.slice(0, boundary).trim()
        pending = pending.slice(boundary + 1)
        boundary = pending.indexOf('\n')
        if (line.length === 0) continue
        admitLine(line, controller)
      }
    },
    // A client that closes its end on a frame without a trailing newline still
    // means that frame; dropping it would lose the only prompt it ever sent.
    flush(controller) {
      pending += decoder.decode()
      const line = pending.trim()
      pending = ''
      if (line.length === 0) return
      admitLine(line, controller)
    },
  }))

  const writable = new WritableStream({
    write(message) {
      serverWroteThroughTransport = true
      announceSteering(message)
      const delivered = emit(message)
      observe(message)
      return delivered
    },
  })

  return { readable, writable }
}

/**
 * How long a failed mount waits for the client's first frame before giving up.
 * The caller is already sitting in silence; a long wait helps nobody.
 */
const STARTUP_FAILURE_WINDOW_MS = 10000

/**
 * Tell the client that this process will never serve it.
 *
 * With no ACP service mounted nothing ever answers `initialize`, so a caller can
 * only conclude that the agent is slow and waits out its own timeout. One error
 * frame on stdout turns that silence into a diagnosis the caller can act on.
 * @param error - what stopped the mount.
 */
async function reportStartupFailure(error) {
  const message = `acp steering transport failed to start: ${String(error?.message ?? error)}`
  process.stderr.write(`${message}\n`)
  const stdin = process.stdin
  if (stdin === undefined || stdin === null || stdin.readableEnded === true) return

  const frame = await new Promise((settle) => {
    let pending = ''
    const finish = (value) => {
      clearTimeout(timer)
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      stdin.off('error', onEnd)
      settle(value)
    }
    const onData = (chunk) => {
      pending += chunk.toString('utf8')
      const boundary = pending.indexOf('\n')
      if (boundary >= 0) finish(pending.slice(0, boundary))
    }
    const onEnd = () => finish(undefined)
    const timer = setTimeout(() => finish(undefined), STARTUP_FAILURE_WINDOW_MS)
    stdin.on('data', onData)
    stdin.on('end', onEnd)
    stdin.on('error', onEnd)
    stdin.resume()
  })
  if (frame === undefined) return

  let id = null
  try {
    const parsed = JSON.parse(frame)
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed) === false) id = parsed.id ?? null
  } catch {
    // A frame we cannot read still belongs to a caller waiting for one answer.
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: INTERNAL_ERROR, message } })}\n`)
}
/**
 * Check that the shipped server still looks like the one this wrapper mounts.
 *
 * The wrapper reaches into the installed server rather than a published API, so an
 * upgrade can rename what it depends on and leave the process answering nothing.
 * These checks are cheap and exact: every name tested here is something the mount
 * would fail on anyway, only now the reason is stated instead of inferred.
 * @param server - the imported server module.
 * @param model - the imported model module.
 * @param attachment - the imported attachment module.
 */
function assertShippedShape(server, model, attachment) {
  const missing = []
  for (const [label, module, member] of [
    ['dsh-acp apply', server, 'apply'],
    ['dsh-llm createUserMessage', model, 'createUserMessage'],
    ['dsh-attachment isImageAdmissionError', attachment, 'isImageAdmissionError'],
  ]) {
    if (typeof module?.[member] !== 'function') missing.push(label)
  }
  // The mounted server lists the services it needs; this wrapper must already be
  // holding all of them, or the row would activate without them.
  const required = Array.isArray(server?.inject) ? server.inject : []
  for (const service of required) {
    if (!inject.includes(service)) missing.push(`service ${service} (add it to this module's inject list)`)
  }
  if (missing.length > 0) {
    throw new Error(`the installed dsh no longer matches what this transport mounts: missing ${missing.join(', ')}`)
  }
}

/**
 * Mount the ACP server against the steering-aware transport.
 * @param ctx - plugin context.
 * @param config - the row configuration forwarded from the profile patch.
 */
export async function apply(ctx, config) {
  try {
    const [server, model, attachment] = await Promise.all([
      import(shippedModule('@deepseek-ai', 'dsh-acp', 'lib', 'index.js')),
      import(shippedModule('@deepseek-ai', 'dsh-llm', 'lib', 'index.js')),
      import(shippedModule('@deepseek-ai', 'dsh-attachment', 'lib', 'index.js')),
    ])
    assertShippedShape(server, model, attachment)
    // A profile that configured a gateway on the stock `acp` row keeps that config on
    // a row that is now disabled. Nothing fails; the answers just come from the stock
    // route. Say so once, so it can be noticed.
    if (config?.provider === 'deepseek-official' && config?.model === 'deepseek-v4-flash') {
      process.stderr.write(
        'acp steering transport: mounting with the stock default route deepseek-official/deepseek-v4-flash; a provider/model configured on the disabled "acp" row does not apply here\n',
      )
    }
    const transport = createTransport(ctx, model.createUserMessage, {
      isImageAdmissionError: attachment.isImageAdmissionError,
    })
    await server.apply(ctx, { ...config, stream: transport })
  } catch (error) {
    await reportStartupFailure(error)
    throw error
  }
}

/**
 * Host half of the livegrep bundle: one POST route that greps the compressed
 * Session logs the caller names.
 *
 * The Client decides which Sessions are in scope (archive set, blank rows, and
 * subagent children live in its session list); this half maps ids to log paths
 * through `sessionPersistence` and runs ripgrep over those files. Matching is
 * literal and anchored right after the `"type":"user/message"` event header, so
 * tool results, reasoning, and stream chunks can never match.
 *
 * ripgrep streams one JSON record per matching event. This half parses that
 * stream line by line, counts every matching message, and keeps only the fifty
 * most recent ones — memory stays bounded by the answer, not by the corpus.
 */
import { spawn } from 'node:child_process'

/** Cordis function-plugin name. */
export const name = 'dsh-livegrep'
/** Route carrier, trust fence, and the Session store that reports log locations. */
export const inject = ['webServer', 'connection', 'sessionPersistence']

/** Exact path the Client posts activity requests to. */
export const ACTIVITY_PATH = '/livegrep/activity'
/** Exact path the Client posts refine requests to. */
export const REFINE_PATH = '/livegrep/refine'
/** Activity rail covers this window, ending at the request time. */
const ACTIVITY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000

/** Request bodies carry a query and a bounded id list; anything larger is hostile. */
const MAX_BODY_BYTES = 256 * 1024
/** One request may name at most this many Sessions. */
const MAX_SESSIONS = 500
/** Refine accepts at most this many keywords. */
const MAX_REFINE_KEYWORDS = 10

/**
 * Build the ripgrep pattern for one literal query.
 * @param query - user text, never treated as a pattern.
 * @returns the anchored, regex-escaped pattern.
 */

/** Escape a literal so ripgrep reads it as text. */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** JSON response helper. */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling (stream drained). */
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/**
 * Collect human user-message timestamps inside the activity window.
 * @param paths - absolute `session*.jsonl.zstd` paths.
 * @param idsByPath - path to Session id.
 * @param cutoff - earliest accepted timestamp.
 * @param signal - aborts the read and kills the child process.
 * @returns Map from Session id to ascending timestamps.
 */
export function runActivity(paths, idsByPath, cutoff, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'rg',
      ['--no-config', '-z', '--no-messages', '--json', '-e', '^\\{"type":"user/message"', ...paths],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const activity = new Map()
    let buffer = ''
    let stderr = ''
    let settled = false
    const finish = (operation, value) => {
      if (settled) return
      settled = true
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      operation(value)
    }
    const onAbort = () => {
      child.kill('SIGKILL')
      finish(reject, new Error('activity aborted'))
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        child.kill('SIGKILL')
        finish(reject, new Error('activity aborted'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const consume = (line) => {
      if (line === '') return
      let record
      try {
        record = JSON.parse(line)
      } catch {
        return
      }
      if (record?.type !== 'match') return
      const path = record.data?.path?.text
      const raw = record.data?.lines?.text
      if (typeof path !== 'string' || typeof raw !== 'string') return
      const sessionId = idsByPath.get(path)
      if (sessionId === undefined) return
      let event
      try {
        event = JSON.parse(raw)
      } catch {
        return
      }
      if (event?.data?.source?.kind !== 'user') return
      const time = event.time
      if (typeof time !== 'number' || time < cutoff) return
      const times = activity.get(sessionId)
      if (times === undefined) activity.set(sessionId, [time])
      else times.push(time)
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        consume(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => { finish(reject, error) })
    child.on('close', (code) => {
      consume(buffer.trim())
      if (code === 1) return finish(resolve, activity)
      if (code !== 0) return finish(reject, new Error(stderr.trim() === '' ? `rg exited ${code}` : stderr.trim()))
      finish(resolve, activity)
    })
  })
}

/** Run ripgrep and return its stdout; a missing match is an empty string. */
function rgStdout(args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn('rg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (operation, value) => {
      if (settled) return
      settled = true
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      operation(value)
    }
    const onAbort = () => {
      child.kill('SIGKILL')
      finish(reject, new Error('refine aborted'))
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        child.kill('SIGKILL')
        finish(reject, new Error('refine aborted'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => { finish(reject, error) })
    child.on('close', (code) => {
      if (code === 1) return finish(resolve, '')
      // A Session log appended while ripgrep reads it leaves a torn zstd tail:
      // ripgrep still prints every readable match and then exits 2. Those lines
      // are real, so take them; only an empty result means the pass truly failed.
      if (code === 2 && stdout !== '') return finish(resolve, stdout)
      if (code !== 0) return finish(reject, new Error(stderr.trim() === '' ? `rg exited ${code}` : stderr.trim()))
      finish(resolve, stdout)
    })
  })
}

/**
 * Timestamps of the messages carrying one keyword, as `path:time` pairs.
 * ripgrep prints only the captured timestamp, never the message text.
 */
async function keywordTimes(paths, keyword, signal) {
  const textBody = `.*"type":"text","text":"(?:[^"\\\\]|\\\\.)*${escapeRegex(keyword)}`
  // A human user message must also carry its source marker; an assistant reply
  // carries `role`. Both arms capture their own timestamp, so `$1$2` prints one
  // time per matching line whatever arm matched.
  const arm = (kind, tail) => `^\\{"type":"${kind}","seq":[0-9]+,"time":([0-9]+),${textBody}${tail}`
  const pattern = `(?:${arm('user/message', '.*"source":\\{"kind":"user"')})|(?:${arm('assistant/message', '')})`
  const stdout = await rgStdout(
    ['--no-config', '-z', '--no-messages', '-H', '-o', '-r', '$1$2', '-i', '-e', pattern, ...paths],
    signal,
  )
  const times = new Map()
  for (const line of stdout.split('\n')) {
    if (line === '') continue
    const split = line.lastIndexOf(':')
    if (split <= 0) continue
    const time = Number.parseInt(line.slice(split + 1), 10)
    if (!Number.isFinite(time)) continue
    const path = line.slice(0, split)
    const list = times.get(path)
    if (list === undefined) times.set(path, [time])
    else list.push(time)
  }
  return times
}

/**
 * Refine candidate Sessions by keywords split across their human user messages
 * and assistant replies: a Session qualifies when every keyword appears
 * somewhere in it, in any message.
 *
 * One pass per keyword over the files the previous pass matched, each printing
 * only `path:time`, so the cost follows the matches instead of the corpus and
 * no message text ever leaves ripgrep.
 * @returns Map from Session id to its keyword times and the union of them.
 */
export async function runRefine(paths, idsByPath, keywords, signal) {
  let candidates = paths
  const perKeyword = new Map()
  for (let index = 0; index < keywords.length; index += 1) {
    const found = await keywordTimes(candidates, keywords[index], signal)
    if (found.size === 0) return new Map()
    candidates = [...found.keys()]
    for (const [path, times] of found) {
      const lists = perKeyword.get(path)
      if (lists === undefined) perKeyword.set(path, [times])
      else lists.push(times)
    }
  }
  const matched = new Map()
  for (const path of candidates) {
    const sessionId = idsByPath.get(path)
    const lists = perKeyword.get(path)
    if (sessionId === undefined || lists === undefined) continue
    const times = lists.flat().sort((a, b) => a - b)
    matched.set(sessionId, { times, perKeyword: lists.map(list => list.sort((a, b) => a - b)) })
  }
  return matched
}

/** Resolve the log path of each named Session; unknown or pathless ids drop out. */
async function resolvePaths(sessionPersistence, ids) {
  const resolved = []
  for (const id of ids) {
    let snapshot
    try {
      snapshot = await sessionPersistence.stat(id)
    } catch {
      continue
    }
    const path = snapshot?.location?.path
    if (typeof path === 'string' && path !== '') resolved.push({ id, path })
  }
  return resolved
}

/**
 * Register the search route.
 * @param ctx - Host plugin context.
 */
export function apply(ctx) {
  const connection = Reflect.get(ctx, 'connection')

  /** Answer an untrusted or unauthenticated request; true when it was rejected. */
  const rejected = (req, res) => {
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
    sendJson(res, rejection, { code: 'rejected', message: 'request was not admitted' })
    return true
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ACTIVITY_PATH,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'POST')
        res.end()
        return
      }
      const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { code: 'unsupported-media-type', message: 'content-type must be application/json' })
        return
      }
      let text
      try {
        text = await readBoundedBody(req)
      } catch {
        sendJson(res, 400, { code: 'bad-request', message: 'request body unreadable' })
        return
      }
      if (text === null) {
        sendJson(res, 413, { code: 'payload-too-large', message: 'request body is too large' })
        return
      }
      let body
      try {
        body = JSON.parse(text)
      } catch {
        sendJson(res, 400, { code: 'bad-request', message: 'request body must be JSON' })
        return
      }
      const sessions = body?.sessions
      if (!Array.isArray(sessions) || sessions.length > MAX_SESSIONS || sessions.some(id => typeof id !== 'string')) {
        sendJson(res, 400, { code: 'bad-request', message: 'sessions must be a list of Session ids' })
        return
      }

      const targets = await resolvePaths(ctx.sessionPersistence, sessions)
      if (targets.length === 0) {
        sendJson(res, 200, { activity: {}, elapsedMs: 0 })
        return
      }

      const started = Date.now()
      const idsByPath = new Map(targets.map(target => [target.path, target.id]))
      const controller = new AbortController()
      const onClose = () => { controller.abort() }
      res.on('close', onClose)
      let activity
      try {
        activity = await runActivity(
          targets.map(target => target.path),
          idsByPath,
          Date.now() - ACTIVITY_WINDOW_MS,
          controller.signal,
        )
      } catch (error) {
        res.off('close', onClose)
        if (controller.signal.aborted) return
        sendJson(res, 500, { code: 'activity-failed', message: error instanceof Error ? error.message : String(error) })
        return
      }
      res.off('close', onClose)
      sendJson(res, 200, { activity: Object.fromEntries(activity), elapsedMs: Date.now() - started })
    },
  }), `livegrep: POST ${ACTIVITY_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: REFINE_PATH,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'POST')
        res.end()
        return
      }
      const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { code: 'unsupported-media-type', message: 'content-type must be application/json' })
        return
      }
      let text
      try {
        text = await readBoundedBody(req)
      } catch {
        sendJson(res, 400, { code: 'bad-request', message: 'request body unreadable' })
        return
      }
      if (text === null) {
        sendJson(res, 413, { code: 'payload-too-large', message: 'request body is too large' })
        return
      }
      let body
      try {
        body = JSON.parse(text)
      } catch {
        sendJson(res, 400, { code: 'bad-request', message: 'request body must be JSON' })
        return
      }
      const sessions = body?.sessions
      const keywords = typeof body?.query === 'string'
        ? body.query.trim().split(/\s+/).filter(keyword => keyword !== '')
        : []
      if (!Array.isArray(sessions) || sessions.length > MAX_SESSIONS || sessions.some(id => typeof id !== 'string')) {
        sendJson(res, 400, { code: 'bad-request', message: 'sessions must be a list of Session ids' })
        return
      }
      if (keywords.length === 0 || keywords.length > MAX_REFINE_KEYWORDS) {
        sendJson(res, 400, { code: 'bad-request', message: 'query must name one to ten keywords' })
        return
      }

      const targets = await resolvePaths(ctx.sessionPersistence, sessions)
      if (targets.length === 0) {
        sendJson(res, 200, { results: [], elapsedMs: 0 })
        return
      }

      const started = Date.now()
      const idsByPath = new Map(targets.map(target => [target.path, target.id]))
      const controller = new AbortController()
      const onClose = () => { controller.abort() }
      res.on('close', onClose)
      let matched
      try {
        matched = await runRefine(
          targets.map(target => target.path),
          idsByPath,
          keywords,
          controller.signal,
        )
      } catch (error) {
        res.off('close', onClose)
        if (controller.signal.aborted) return
        sendJson(res, 500, { code: 'refine-failed', message: error instanceof Error ? error.message : String(error) })
        return
      }
      res.off('close', onClose)
      const results = [...matched].map(([id, value]) => ({
        id,
        times: value.times,
        perKeyword: value.perKeyword,
      }))
      sendJson(res, 200, { results, elapsedMs: Date.now() - started })
    },
  }), `livegrep: POST ${REFINE_PATH}`)
}

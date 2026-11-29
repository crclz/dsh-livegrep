/**
 * Host half of the livegrep bundle: one POST route that runs ripgrep over the
 * compressed Session logs the caller names.
 *
 * The Client decides which Sessions are in scope (archive set, blank rows, and
 * subagent children live in its session list); this half only maps ids to log
 * paths through `sessionPersistence` and greps those files. Matching is literal:
 * the query is regex-escaped and anchored right after the `"type":"user/message"`
 * event header, so tool results, reasoning, and stream chunks can never match,
 * and one matching event line counts once.
 */
import { spawn } from 'node:child_process'

/** Cordis function-plugin name. */
export const name = 'dsh-livegrep'
/** Route carrier, trust fence, and the Session store that reports log locations. */
export const inject = ['webServer', 'connection', 'sessionPersistence']

/** Exact path the Client posts to. */
export const SEARCH_PATH = '/livegrep/search'

/** Request bodies carry a query and a bounded id list; anything larger is hostile. */
const MAX_BODY_BYTES = 256 * 1024
/** One request may name at most this many Sessions. */
const MAX_SESSIONS = 500
/** Longest accepted query, in code points. */
const MAX_QUERY_CODE_POINTS = 200

/**
 * Build the ripgrep pattern for one literal query.
 * @param query - user text, never treated as a pattern.
 * @returns the anchored, regex-escaped pattern.
 */
export function buildPattern(query) {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return `^\\{"type":"user/message".*${escaped}`
}

/** RFC 8259 JSON escaping for our own error text is unnecessary; this is a plain payload. */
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

/** Parse `path:count` lines from `rg -c`. */
export function parseCounts(stdout) {
  const counts = new Map()
  for (const line of stdout.split('\n')) {
    if (line === '') continue
    const split = line.lastIndexOf(':')
    if (split <= 0) continue
    const count = Number.parseInt(line.slice(split + 1), 10)
    if (!Number.isFinite(count) || count <= 0) continue
    counts.set(line.slice(0, split), count)
  }
  return counts
}

/**
 * Run ripgrep over the given log files.
 * @param paths - absolute `session*.jsonl.zstd` paths.
 * @param query - literal user text; at least 2 code points.
 * @param signal - aborts the read and kills the child process.
 * @returns path to matching user-message count.
 */
export function runSearch(paths, query, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'rg',
      ['--no-config', '-z', '--no-messages', '-c', '-e', buildPattern(query), ...paths],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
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
      finish(reject, new Error('search aborted'))
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        child.kill('SIGKILL')
        finish(reject, new Error('search aborted'))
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
      // 1 means "no matching lines"; that is an empty result, not a failure.
      if (code === 1) return finish(resolve, new Map())
      if (code !== 0) return finish(reject, new Error(stderr.trim() === '' ? `rg exited ${code}` : stderr.trim()))
      finish(resolve, parseCounts(stdout))
    })
  })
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
    path: SEARCH_PATH,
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
      const query = body?.query
      const sessions = body?.sessions
      if (typeof query !== 'string' || Array.from(query.trim()).length < 2 || Array.from(query).length > MAX_QUERY_CODE_POINTS) {
        sendJson(res, 400, { code: 'bad-request', message: 'query must be a literal of 2 to 200 characters' })
        return
      }
      if (!Array.isArray(sessions) || sessions.length > MAX_SESSIONS || sessions.some(id => typeof id !== 'string')) {
        sendJson(res, 400, { code: 'bad-request', message: 'sessions must be a list of Session ids' })
        return
      }

      const targets = await resolvePaths(ctx.sessionPersistence, sessions)
      if (targets.length === 0) {
        sendJson(res, 200, { results: [], elapsedMs: 0 })
        return
      }

      const started = Date.now()
      // The response closing before the search settles means the caller went
      // away; the signal kills ripgrep so a superseded query costs nothing.
      const controller = new AbortController()
      const onClose = () => { controller.abort() }
      res.on('close', onClose)
      let counts
      try {
        counts = await runSearch(targets.map(target => target.path), query.trim(), controller.signal)
      } catch (error) {
        res.off('close', onClose)
        if (controller.signal.aborted) return
        sendJson(res, 500, { code: 'search-failed', message: error instanceof Error ? error.message : String(error) })
        return
      }
      res.off('close', onClose)
      const results = []
      for (const target of targets) {
        const count = counts.get(target.path)
        if (count !== undefined) results.push({ id: target.id, count })
      }
      results.sort((a, b) => b.count - a.count)
      sendJson(res, 200, { results, elapsedMs: Date.now() - started })
    },
  }), `livegrep: POST ${SEARCH_PATH}`)
}

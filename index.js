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

/** Exact path the Client posts searches to. */
export const SEARCH_PATH = '/livegrep/search'
/** Exact path the Client posts activity requests to. */
export const ACTIVITY_PATH = '/livegrep/activity'
/** Exact path the Client posts refine requests to. */
export const REFINE_PATH = '/livegrep/refine'
/** Activity rail covers this window, ending at the request time. */
const ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** Rows kept (and rendered) at most; the response still reports the full count. */
export const MAX_ROWS = 50
/** Context characters returned before the first match in a message. */
export const CONTEXT_BEFORE_CHARS = 150
/** Context characters returned after the first match; the tail is where answers usually are. */
export const CONTEXT_AFTER_CHARS = 450
/** Request bodies carry a query and a bounded id list; anything larger is hostile. */
const MAX_BODY_BYTES = 256 * 1024
/** One request may name at most this many Sessions. */
const MAX_SESSIONS = 500
/** Refine accepts at most this many keywords. */
const MAX_REFINE_KEYWORDS = 10
/** Longest accepted query, in code points. */
const MAX_QUERY_CODE_POINTS = 200

/**
 * Build the ripgrep pattern for one literal query.
 * @param query - user text, never treated as a pattern.
 * @returns the anchored, regex-escaped pattern.
 */
/** Supported livegrep modes. */
export const MODES = Object.freeze(['space', 'literal', 'regex'])
/** Shortest accepted query, in code points. */
export const MIN_QUERY_CODE_POINTS = 2

/** Escape a literal so ripgrep reads it as text. */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Escape exactly the characters JSON encoding turns into an escape sequence. */
function jsonEscape(text) {
  return text.replace(/[\\"]/g, match => '\\' + match)
}

/** Whitespace-separated terms of the space mode. */
function spaceTokens(query) {
  return query.split(/\s+/).filter(token => token !== '')
}

/** Longest term, used as the ripgrep prefilter because it is the most selective. */
function prefilterToken(query) {
  let best = ''
  for (const token of spaceTokens(query)) {
    if (Array.from(token).length > Array.from(best).length) best = token
  }
  return best
}

/**
 * Build the ripgrep pattern that prefilters one query.
 * @param query - raw user text; the literal and regex modes are never trimmed.
 * @param mode - space, literal, or regex.
 */
export function buildPattern(query, mode) {
  let body
  if (mode === 'regex') body = query
  else if (mode === 'space') body = escapeRegex(jsonEscape(prefilterToken(query)))
  else body = escapeRegex(jsonEscape(query))
  return `^\\{"type":"user/message".*${body}`
}

/**
 * Compile the decoded-text matcher for one query.
 * @returns an object whose `locate(text)` returns the leftmost match span, or null.
 * @throws when the regex mode pattern is invalid.
 */
export function compileMatcher(query, mode) {
  if (mode === 'regex') {
    const regex = new RegExp(query, 'i')
    return {
      locate(text) {
        const match = regex.exec(text)
        return match === null ? null : { index: match.index, length: match[0].length }
      },
    }
  }
  if (mode === 'literal') {
    const needle = query.toLowerCase()
    return {
      locate(text) {
        const index = text.toLowerCase().indexOf(needle)
        return index < 0 ? null : { index, length: needle.length }
      },
    }
  }
  const tokens = spaceTokens(query).map(token => token.toLowerCase())
  return {
    locate(text) {
      const haystack = text.toLowerCase()
      let best = null
      for (const token of tokens) {
        const index = haystack.indexOf(token)
        if (index < 0) return null
        if (best === null || index < best.index) best = { index, length: token.length }
      }
      return best
    },
  }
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

/** Collapse every whitespace run so a snippet stays on one rendered line. */
function collapse(value) {
  return value.replace(/\s+/g, ' ')
}

/** Concatenate the text blocks of one message. */
function textBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * The searchable text of one refined message: a human user message or an
 * assistant reply. Injected user messages, tool calls, reasoning, system and
 * developer messages all answer ''.
 */
function refineText(event) {
  if (event?.type === 'user/message') {
    return event.data?.source?.kind === 'user' ? textBlocks(event.data?.content) : ''
  }
  if (event?.type === 'assistant/message') {
    return event.data?.message?.role === 'assistant' ? textBlocks(event.data.message.content) : ''
  }
  return ''
}

/** Concatenate the text blocks of one user message. */
function messageText(event) {
  const content = event?.data?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Build one result row from a matched event line.
 * @returns the row, or null when the decoded text does not carry the literal
 *   (the JSON encoding can separate characters ripgrep matched).
 */
export function buildRow(event, sessionId, matcher) {
  const text = messageText(event)
  if (text === '') return null
  const found = matcher.locate(text)
  if (found === null) return null
  const start = found.index
  const end = start + found.length
  return {
    id: sessionId,
    time: typeof event.time === 'number' ? event.time : 0,
    before: collapse(text.slice(Math.max(0, start - CONTEXT_BEFORE_CHARS), start)),
    match: collapse(text.slice(start, end)),
    after: collapse(text.slice(end, end + CONTEXT_AFTER_CHARS)),
  }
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

/**
 * Refine candidate Sessions by keywords split across their human user messages
 * and assistant replies: a Session qualifies when every keyword appears
 * somewhere in it, in any message.
 * @returns Map from Session id to the ascending times of messages carrying any keyword.
 */
export function runRefine(paths, idsByPath, keywords, signal) {
  return new Promise((resolve, reject) => {
    const lowered = keywords.map(keyword => keyword.toLowerCase())
    const alternatives = keywords.map(keyword => escapeRegex(keyword)).join('|')
    const pattern = `^\\{"type":"(?:user/message|assistant/message)".*(?:${alternatives})`
    const child = spawn(
      'rg',
      ['--no-config', '-z', '--no-messages', '--json', '-i', '-e', pattern, ...paths],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const state = new Map()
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
      const text = refineText(event)
      if (text === '') return
      const haystack = text.toLowerCase()
      let entry = state.get(sessionId)
      if (entry === undefined) {
        entry = { times: [], covered: new Set(), counts: lowered.map(() => 0) }
        state.set(sessionId, entry)
      }
      let hit = false
      for (let index = 0; index < lowered.length; index += 1) {
        if (haystack.includes(lowered[index])) {
          // One message counts once per keyword, however often the word repeats.
          entry.covered.add(index)
          entry.counts[index] += 1
          hit = true
        }
      }
      if (hit) entry.times.push(typeof event.time === 'number' ? event.time : 0)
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
      if (code === 1) return finish(resolve, new Map())
      if (code !== 0) return finish(reject, new Error(stderr.trim() === '' ? `rg exited ${code}` : stderr.trim()))
      const matched = new Map()
      for (const [sessionId, entry] of state) {
        if (entry.covered.size !== lowered.length) continue
        matched.set(sessionId, { times: entry.times.sort((a, b) => a - b), counts: entry.counts })
      }
      finish(resolve, matched)
    })
  })
}

/** Keep the fifty most recent rows, newest first. */
function insertRow(rows, row) {
  if (rows.length >= MAX_ROWS && row.time <= rows[rows.length - 1].time) return
  let index = rows.length
  while (index > 0 && rows[index - 1].time < row.time) index--
  rows.splice(index, 0, row)
  if (rows.length > MAX_ROWS) rows.pop()
}

/**
 * Run ripgrep over the given log files and fold its JSON stream into rows.
 * @param paths - absolute `session*.jsonl.zstd` paths.
 * @param idsByPath - path to Session id, for the rows' identity.
 * @param query - literal user text; at least 2 code points.
 * @param signal - aborts the read and kills the child process.
 * @returns `{ total, rows }` where total counts every matching message.
 */
export function runSearch(paths, idsByPath, query, mode, signal) {
  return new Promise((resolve, reject) => {
    const matcher = compileMatcher(query, mode)
    const child = spawn(
      'rg',
      ['--no-config', '-z', '--no-messages', '--json', '-i', '-e', buildPattern(query, mode), ...paths],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const rows = []
    let total = 0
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
      // Only text the human typed: DSH also stores injected context (skill
      // bodies, AGENTS.md, time context, agent messages) as user messages.
      if (event?.data?.source?.kind !== 'user') return
      const row = buildRow(event, sessionId, matcher)
      if (row === null) return
      total += 1
      insertRow(rows, row)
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
      // 1 means "no matching lines"; that is an empty result, not a failure.
      if (code === 1) return finish(resolve, { total: 0, rows: [] })
      if (code !== 0) return finish(reject, new Error(stderr.trim() === '' ? `rg exited ${code}` : stderr.trim()))
      finish(resolve, { total, rows })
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
      const mode = body?.mode === undefined ? 'space' : body.mode
      const sessions = body?.sessions
      if (typeof query !== 'string' || Array.from(query.trim()).length < MIN_QUERY_CODE_POINTS || Array.from(query).length > MAX_QUERY_CODE_POINTS) {
        sendJson(res, 400, { code: 'bad-request', message: 'query must be 2 to 200 characters' })
        return
      }
      if (!MODES.includes(mode)) {
        sendJson(res, 400, { code: 'bad-request', message: 'mode must be space, literal, or regex' })
        return
      }
      try {
        compileMatcher(query, mode)
      } catch {
        sendJson(res, 400, { code: 'bad-regex', message: 'the regular expression is invalid' })
        return
      }
      if (!Array.isArray(sessions) || sessions.length > MAX_SESSIONS || sessions.some(id => typeof id !== 'string')) {
        sendJson(res, 400, { code: 'bad-request', message: 'sessions must be a list of Session ids' })
        return
      }

      const targets = await resolvePaths(ctx.sessionPersistence, sessions)
      if (targets.length === 0) {
        sendJson(res, 200, { total: 0, rows: [], elapsedMs: 0 })
        return
      }

      const started = Date.now()
      const idsByPath = new Map(targets.map(target => [target.path, target.id]))
      // The response closing before the search settles means the caller went
      // away; the signal kills ripgrep so a superseded query costs nothing.
      const controller = new AbortController()
      const onClose = () => { controller.abort() }
      res.on('close', onClose)
      let found
      try {
        found = await runSearch(targets.map(target => target.path), idsByPath, query, mode, controller.signal)
      } catch (error) {
        res.off('close', onClose)
        if (controller.signal.aborted) return
        // `spawn rg ENOENT` names the symptom and hides the remedy; a missing
        // binary is the one failure the user can fix without our help.
        const missing = typeof error === 'object' && error !== null && error.code === 'ENOENT'
        const message = missing
          ? 'rg (ripgrep) not found on PATH — install ripgrep'
          : error instanceof Error ? error.message : String(error)
        sendJson(res, 500, { code: 'search-failed', message })
        return
      }
      res.off('close', onClose)
      sendJson(res, 200, { total: found.total, rows: found.rows, elapsedMs: Date.now() - started })
    },
  }), `livegrep: POST ${SEARCH_PATH}`)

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
      const results = [...matched].map(([id, value]) => ({ id, times: value.times, counts: value.counts }))
      sendJson(res, 200, { results, elapsedMs: Date.now() - started })
    },
  }), `livegrep: POST ${REFINE_PATH}`)
}

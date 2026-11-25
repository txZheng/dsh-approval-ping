/**
 * Approval ping — Host half.
 *
 * In-page approval cards and browser notifications are invisible while DSH is
 * not the frontmost app. This half adds a system-level surface: the Client posts
 * to `/approval-ping/ask`, this side shows a native macOS dialog with
 * "Reject" / "Allow once" and returns the pressed button, and the Client hands
 * that answer to the one pending approval request. The dialog never owns the
 * decision: whichever surface answers first makes the other disappear.
 *
 * Every path here only shows a dialog or a notification. There is no outbound
 * network access, no reading of user files, and no change to approval policy.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Client entry point. */
const ASK_ROUTE = '/approval-ping/ask'
/** Probe the Client fires once it is loaded; confirms the browser half is up. */
const PING_ROUTE = '/approval-ping/ping'
/** Request body ceiling; anything larger is refused. */
const MAX_BODY = 16 * 1024
/** Diagnostic log. Only written when the row sets `debug: true`. */
const LOG_FILE = join(tmpdir(), 'dsh-approval-ping.log')
/** Rewrite the log once it grows past this size. */
const LOG_LIMIT = 200 * 1024
/** The only platform with system dialogs this plugin knows how to drive. */
const MACOS = process.platform === 'darwin'

/**
 * Dialog text per language. The buttons are matched literally when the answer
 * comes back, so each language keeps its own pair.
 *
 * These live in the Host process and cannot be shared with `client.js`; keep the
 * two dictionaries in step when a wording changes.
 */
const TEXT = {
  en: {
    title: 'DSH needs approval: ',
    session: 'Session: ',
    deny: 'Auto review denied this call (you can still allow it)',
    none: 'Not auto-reviewed',
    allow: 'Allow once',
    reject: 'Reject',
    tool: 'unknown tool',
  },
  zh: {
    title: 'DSH 需要审批：',
    session: '会话：',
    deny: '自动审查已拒绝本次调用（你仍可放行）',
    none: '未经自动审查',
    allow: '允许一次',
    reject: '拒绝',
    tool: '未知工具',
  },
}

/** Diagnostic logging is off unless the row turns it on. */
let logEnabled = false

/**
 * Append one diagnostic line (the native dialog is hard to inspect otherwise).
 * Never receives session titles, command text, or arguments.
 * @param line - one short line.
 */
function debug(line) {
  if (!logEnabled) return
  try {
    let size = 0
    try { size = statSync(LOG_FILE).size } catch (error) { size = 0 }
    const text = `${new Date().toISOString()} ${line}\n`
    if (size > LOG_LIMIT) writeFileSync(LOG_FILE, text)
    else appendFileSync(LOG_FILE, text)
  } catch (error) { /* a failing log must not affect the feature */ }
}

/**
 * Pick the dialog language. Only the two shipped languages are supported; the
 * Client sends whatever locale is active, so anything else falls back to English.
 * @param value - locale id reported by the Client.
 * @returns `zh` or `en`.
 */
function languageOf(value) {
  return typeof value === 'string' && value.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/** Need `webServer` to register the routes. */
export const inject = ['webServer']

/**
 * The AppleScript that shows the dialog. Title and body arrive as argv, so no
 * escaping problem can exist.
 *
 * No `giving up after`: it raises -128, which is indistinguishable from the user
 * cancelling. The timeout is a Node-side timer that kills the child instead.
 * The rejection button is both the default and the cancel button, so Return,
 * Esc and a closing window all fail closed.
 * @param labels - the language's button captions.
 * @returns the script for `osascript -e`.
 */
function alertScript(labels) {
  return [
    'on run argv',
    '  try',
    `    display alert (item 1 of argv) message (item 2 of argv) buttons {"${labels.reject}", "${labels.allow}"} default button "${labels.reject}" cancel button "${labels.reject}"`,
    '    return button returned of result',
    '  on error errMessage number errNum',
    `    if errNum is -128 then return "${labels.reject}"`,
    '    return "error:" & (errNum as text) & " " & errMessage',
    '  end try',
    'end run',
  ].join('\n')
}

/**
 * A plain Notification Center banner, no buttons.
 * @returns the script for `osascript -e`.
 */
function bannerScript() {
  return [
    'on run argv',
    '  display notification (item 2 of argv) with title (item 1 of argv)',
    '  return "sent"',
    'end run',
  ].join('\n')
}

/**
 * Run `osascript` once and collect what it printed.
 * @param script - AppleScript source.
 * @param args - passed as argv, never spliced into the source.
 * @param options - timeout and a child callback (used to cancel on disconnect).
 * @returns stdout, whether the timer killed the child, and whether the dialog
 *   could not run at all (missing binary, spawn failure).
 */
function runOsascript(script, args, options) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('/usr/bin/osascript', ['-e', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      debug(`spawn threw ${error?.message}`)
      resolve({ out: '', timedOut: false, failed: true })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const finish = (value, timedOut, failed = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options?.onChild?.(null)
      debug(`finish out=${JSON.stringify(value)} timedOut=${timedOut} failed=${failed} err=${JSON.stringify(err.slice(0, 300))}`)
      resolve({ out: value, timedOut, failed })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch (error) { /* already gone */ }
      debug('timeout, killing osascript')
      finish('', true)
    }, options?.timeoutMs ?? 150000)
    options?.onChild?.(child)
    child.stdout?.on('data', (chunk) => { out += String(chunk) })
    child.stderr?.on('data', (chunk) => { err += String(chunk) })
    child.on('error', (error) => { debug(`child error ${error?.code} ${error?.message}`); finish('', false, true) })
    child.on('close', () => finish(out.trim(), false))
  })
}

/**
 * Translate the dialog's return value into an answer the Client understands.
 * @param raw - the button caption `osascript` printed.
 * @param timedOut - whether the Node timer killed the child.
 * @param labels - the same captions the dialog was built with.
 * @param failed - the dialog never ran.
 * @returns `allow`, `reject`, `timeout`, or `none`.
 */
function parseAlertResult(raw, timedOut, labels, failed) {
  if (failed) return 'none'
  if (timedOut) return 'timeout'
  const text = raw.trim()
  if (text === labels.allow) return 'allow'
  if (text === labels.reject) return 'reject'
  if (text.startsWith('error:')) return 'none'
  return text === '' ? 'timeout' : 'none'
}

/**
 * Trim an untrusted string so it cannot blow up the dialog.
 * @param value - any value.
 * @param limit - character ceiling.
 * @returns clean text.
 */
function clip(value, limit) {
  const text = typeof value === 'string' ? value : ''
  const flat = text.replace(/\r\n/g, '\n').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

/**
 * Write a JSON response.
 * @param res - HTTP response.
 * @param status - status code.
 * @param value - response body.
 */
function sendJson(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

/**
 * Read a small JSON body.
 * @param req - HTTP request.
 * @returns the parsed object.
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

/**
 * Accept only calls from this machine's own page.
 * @param req - HTTP request.
 * @returns whether to proceed.
 */
function trusted(req) {
  const address = req.socket?.remoteAddress ?? ''
  const loopback = address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
  if (!loopback) return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    const host = new URL(origin).hostname
    return host === '127.0.0.1' || host === '::1' || host === 'localhost'
  } catch (error) {
    return false
  }
}

/**
 * Install the routes.
 * @param ctx - Host context.
 * @param config - the row's config.
 */
export function apply(ctx, config = {}) {
  const mode = config.mode === 'off' || config.mode === 'banner' ? config.mode : 'alert'
  const rawTimeout = Number(config.timeoutSeconds)
  const timeoutSeconds = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(Math.max(Math.round(rawTimeout), 5), 600)
    : 90

  logEnabled = config.debug === true
  debug(`host apply mode=${mode} timeout=${timeoutSeconds} platform=${process.platform} log=${LOG_FILE}`)

  /**
   * Client probe: a single log line that proves the browser half loaded.
   * @param req - HTTP request.
   * @param res - response writer.
   */
  const pingHandler = async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false })
      return
    }
    if (!trusted(req)) {
      sendJson(res, 403, { ok: false })
      return
    }
    let body = {}
    try { body = await readJson(req) } catch (error) { body = {} }
    // Log only the known probe fields: no request body is copied into the log.
    const tools = Array.isArray(body?.tools) ? body.tools.join(',') : '-'
    debug(`client ping event=${String(body?.event ?? '?')} tools=${tools} detached=${body?.detached === true}`)
    sendJson(res, 200, { ok: true })
  }

  /**
   * One "should a system dialog appear?" request.
   * @param req - HTTP request.
   * @param res - response writer.
   */
  const handler = async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { answer: 'none', reason: 'method' })
      return
    }
    if (!trusted(req)) {
      sendJson(res, 403, { answer: 'none', reason: 'peer' })
      return
    }
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      sendJson(res, 400, { answer: 'none', reason: 'body' })
      return
    }
    if (mode === 'off') {
      sendJson(res, 200, { answer: 'none', reason: 'off' })
      return
    }
    if (!MACOS) {
      // The Client falls back to a browser notification; the corner card always works.
      debug('non-macOS host, no system dialog')
      sendJson(res, 200, { answer: 'none', reason: 'platform' })
      return
    }

    const lang = languageOf(body?.locale)
    const labels = TEXT[lang]
    const tool = clip(body?.tool, 60) || labels.tool
    const session = clip(body?.session, 80)
    const detail = clip(body?.detail, 400)
    const hint = clip(body?.hint, 120)
    const verdict = body?.verdict === 'deny' ? 'deny' : 'none'

    // The dialog is not an approval detail page: order the lines by how much
    // they help someone decide without switching back to DSH.
    const title = `${labels.title}${tool}`
    const message = [
      session ? `${labels.session}${session}` : '',
      verdict === 'deny' ? labels.deny : labels.none,
      detail,
      hint,
    ].filter(Boolean).join('\n')

    debug(`ask tool=${tool} verdict=${verdict} lang=${lang} sessionChars=${session.length}`)

    // The page closed or another surface answered first: stop waiting on the dialog.
    let child = null
    let aborted = false
    res.on('close', () => {
      if (res.writableEnded) return
      aborted = true
      try { child?.kill('SIGTERM') } catch (error) { /* already gone */ }
      debug('client closed the request')
    })

    if (mode === 'banner') {
      await runOsascript(bannerScript(), [title, message], {
        timeoutMs: 10000,
        onChild: (spawned) => { child = spawned },
      })
      if (!aborted) sendJson(res, 200, { answer: 'none', reason: 'banner' })
      return
    }

    const result = await runOsascript(alertScript(labels), [title, message], {
      timeoutMs: (timeoutSeconds + 15) * 1000,
      onChild: (spawned) => { child = spawned },
    })
    if (aborted) return
    sendJson(res, 200, { answer: parseAlertResult(result.out, result.timedOut, labels, result.failed) })
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: ASK_ROUTE, handler }),
    'approval-ping: native ask route',
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: PING_ROUTE, handler: pingHandler }),
    'approval-ping: client ping route',
  )
}

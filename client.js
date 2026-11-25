/**
 * Approval ping — Client half.
 *
 * Subscribes to `ctx.uiSession.sessionStatus`. When any session gets an approval
 * pending:
 *  1. window not in front (another app, minimized) → ask the Host for a native
 *     system dialog; the answer applies immediately;
 *  2. window in front but the request belongs to another session → full corner
 *     card, browser notification and a quiet chime;
 *  3. window in front and the request belongs to the session you are viewing →
 *     only a clickable line that jumps there, because the composer already shows
 *     the built-in approval card.
 *
 * Every surface answers the same pending request: answering once makes the other
 * surfaces disappear.
 *
 * All visible text goes through the Client locale service, so the plugin follows
 * the DSH language setting instead of shipping Chinese-only labels.
 */
window.__ModuleLoader__.load({
  id: 'dsh-approval-ping',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /* ------------------------------------------------------------------ *
     * Dictionaries (registered into the Client locale service in apply)
     * ------------------------------------------------------------------ */
    const DICT = {
      en: {
        'card.aria': 'Approval needed',
        'card.title': 'Waiting for approval',
        'card.verdictDeny': 'Auto review denied this call (you can still allow it)',
        'card.verdictNone': 'Not auto-reviewed',
        'card.hintReadonly': 'This is a read-only operation.',
        'card.hintExec': 'This runs a command or code.',
        'card.hintWrite': 'This writes files or session state.',
        'card.hintUnknown': 'The operation type is unknown.',
        'card.reject': 'Reject',
        'card.allow': 'Allow once',
        'card.sending': 'Submitting…',
        'card.sent': 'Submitted, waiting for the session…',
        'card.stale': 'This request is no longer valid.',
        'card.failed': 'Could not submit; handle it in the session.',
        'card.notifyPermission': 'Enable notifications',
        'pill.prefix': 'Approval pending: ',
        'pill.action': 'open the session',
        'notify.title': 'DSH needs approval',
        'session.untitled': 'Untitled session',
      },
      zh: {
        'card.aria': '待审批提醒',
        'card.title': '等待审批',
        'card.verdictDeny': '自动审查已拒绝本次调用（你仍可放行）',
        'card.verdictNone': '未经自动审查',
        'card.hintReadonly': '这是只读操作。',
        'card.hintExec': '这会执行命令或代码。',
        'card.hintWrite': '这会修改文件或会话状态。',
        'card.hintUnknown': '操作类型未知。',
        'card.reject': '拒绝',
        'card.allow': '允许一次',
        'card.sending': '正在提交…',
        'card.sent': '已提交，等待会话确认…',
        'card.stale': '这条请求已经失效。',
        'card.failed': '提交失败，请到会话里处理。',
        'card.notifyPermission': '开启系统通知',
        'pill.prefix': '审批中：',
        'pill.action': '打开会话处理',
        'notify.title': 'DSH 需要审批',
        'session.untitled': '未命名会话',
      },
    }

    /** Replaced in apply by the locale-bound translator. */
    let t = (key) => DICT.en[key] ?? key
    /** Locale subscription pair, installed in apply (bound to the service instance). */
    let localeSubscribe = null
    let localeSnapshot = null

    /* ------------------------------------------------------------------ *
     * Tool classes: a hint only, never a substitute for the user's judgment
     * ------------------------------------------------------------------ */
    const READONLY_TOOLS = new Set([
      'read', 'read_image', 'glob', 'grep', 'lsp',
      'web_search', 'web_fetch',
      'list_agents', 'list_subagent_models', 'job_list', 'job_output', 'get_goal',
      'session_search', 'session_trace',
      'session_event_read', 'session_event_search', 'session_event_trace',
      'cordis_inspect_list', 'cordis_inspect_query', 'cordis_inspect_self',
    ])
    const WRITE_TOOLS = new Set([
      'write', 'edit', 'apply_patch',
      'create_goal', 'update_goal', 'todo_write',
      'schedule_create', 'schedule_edit', 'schedule_delete',
      'present',
    ])
    const EXEC_TOOLS = new Set([
      'bash', 'pwsh', 'run_code',
      'terminal_open', 'terminal_signal',
      'cordis_define', 'cordis_run', 'cordis_undefine', 'cordis_stop',
    ])

    function toolHint(toolName) {
      if (READONLY_TOOLS.has(toolName)) return t('card.hintReadonly')
      if (EXEC_TOOLS.has(toolName)) return t('card.hintExec')
      if (WRITE_TOOLS.has(toolName)) return t('card.hintWrite')
      return t('card.hintUnknown')
    }

    /* ------------------------------------------------------------------ *
     * Split the request's own reason into "verdict" and "the requester's words"
     *
     * - Auto review denial: displayReason looks like
     *   "Auto review denied this call: <reason>"; that is a hard denial, not a
     *   suggestion, and the card must not soften it;
     * - other sources (sandbox escalation and so on): displayReason / reason is
     *   the requester's own explanation and is shown verbatim.
     * ------------------------------------------------------------------ */
    function describe(pending) {
      const display = pending.displayReason
      const localized = display ? String(display.zh || display.en || '') : ''
      const audit = typeof pending.reason === 'string' ? pending.reason : ''
      const all = `${localized}\n${audit}`
      const isReview = /auto review|自动审查|自動認可/i.test(all)

      const afterColon = (text) => {
        const index = text.search(/[：:]/u)
        return index >= 0 ? text.slice(index + 1).trim() : ''
      }

      if (isReview) {
        let detail = afterColon(localized)
        if (!detail) detail = afterColon(audit)
        if (!detail) {
          detail = audit
            .split(';')
            .slice(1)
            .join(';')
            .replace(/^\s*its body was not executed[:\s]*/i, '')
            .trim()
        }
        return { review: true, detail }
      }

      return { review: false, detail: localized || audit }
    }

    return {
      inject: ['slots', 'uiSession', 'sessions', 'layout', 'locale'],
      apply(ctx) {
        const uiSession = ctx.uiSession
        const sessions = ctx.sessions
        const locale = ctx.locale

        /* -------------------------------------------------------------- *
         * Localization: register both shipped languages, then bind
         * -------------------------------------------------------------- */
        localeSubscribe = (fn) => locale.subscribe(fn)
        localeSnapshot = () => locale.getSnapshot()
        ctx.effect(
          () => locale.register('approvalPing', { en: DICT.en, zh: DICT.zh }),
          'approval-ping: locale dictionaries',
        )
        const translate = locale.bind('approvalPing')
        t = (key) => {
          try {
            return translate(key) || DICT.en[key] || key
          } catch (error) {
            return DICT.en[key] || key
          }
        }
        /** Active locale id, forwarded to the Host so the dialog matches. */
        const activeLocale = () => {
          try { return locale.getLocale().active } catch (error) { return 'en' }
        }

        /* -------------------------------------------------------------- *
         * Tiny external store: subscribed in apply, read with useSyncExternalStore
         * -------------------------------------------------------------- */
        const listeners = new Set()
        let items = []
        const store = {
          subscribe(fn) {
            listeners.add(fn)
            return () => { listeners.delete(fn) }
          },
          getSnapshot() {
            return items
          },
        }
        const emit = () => {
          for (const fn of [...listeners]) {
            try { fn() } catch (error) { console.error('[approval-ping] subscriber failed', error) }
          }
        }

        const rowOf = (sessionId) => {
          try {
            return sessions.list.getSnapshot().byId[sessionId]
          } catch (error) {
            return undefined
          }
        }

        const titleOf = (sessionId) => {
          const row = rowOf(sessionId)
          if (row && typeof row.displayTitle === 'string' && row.displayTitle) return row.displayTitle
          return t('session.untitled')
        }

        const isActive = (sessionId) => {
          const row = rowOf(sessionId)
          return !!row && (row.retainedBy?.mainView ?? 0) > 0
        }

        /* -------------------------------------------------------------- *
         * Chime: two quiet notes; silently skipped without an audio channel
         * -------------------------------------------------------------- */
        const beep = () => {
          try {
            const AudioCtor = window.AudioContext || window.webkitAudioContext
            if (!AudioCtor) return
            const audio = new AudioCtor()
            const now = audio.currentTime
            for (const [offset, frequency] of [[0, 880], [0.18, 1174.66]]) {
              const osc = audio.createOscillator()
              const gain = audio.createGain()
              osc.type = 'sine'
              osc.frequency.value = frequency
              gain.gain.setValueAtTime(0.0001, now + offset)
              gain.gain.exponentialRampToValueAtTime(0.09, now + offset + 0.02)
              gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.16)
              osc.connect(gain)
              gain.connect(audio.destination)
              osc.start(now + offset)
              osc.stop(now + offset + 0.18)
            }
            window.setTimeout(() => { try { audio.close() } catch (error) { /* ignore */ } }, 800)
          } catch (error) { /* no audio channel: stay silent */ }
        }

        /* -------------------------------------------------------------- *
         * Native dialog: delegated to the Host while the window is in the background
         * -------------------------------------------------------------- */
        const nativeAsks = new Map()

        const askNative = async (entry, described) => {
          const controller = new AbortController()
          nativeAsks.set(entry.pending.key, controller)
          try {
            const response = await fetch('/approval-ping/ask', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                tool: entry.pending.toolName,
                session: entry.title,
                verdict: described.review ? 'deny' : 'none',
                detail: described.detail,
                hint: toolHint(entry.pending.toolName),
                locale: activeLocale(),
              }),
            })
            if (!response.ok) return 'unavailable'
            const data = await response.json()
            return typeof data?.answer === 'string' ? data.answer : 'unavailable'
          } catch (error) {
            return controller.signal.aborted ? 'aborted' : 'unavailable'
          } finally {
            nativeAsks.delete(entry.pending.key)
          }
        }

        /* -------------------------------------------------------------- *
         * Browser notification
         * -------------------------------------------------------------- */
        const notify = (item, described) => {
          try {
            if (typeof Notification === 'undefined') return
            if (Notification.permission !== 'granted') return
            const verdict = described.review ? t('card.verdictDeny') : t('card.verdictNone')
            const lines = [`${item.title} · ${item.pending.toolName}`, verdict]
            if (described.detail) lines.push(described.detail)
            const notification = new Notification(t('notify.title'), {
              body: lines.join('\n'),
              tag: item.pending.key,
              renotify: true,
            })
            notification.onclick = () => {
              try { window.focus() } catch (error) { /* ignore */ }
              try { notification.close() } catch (error) { /* ignore */ }
            }
          } catch (error) { console.error('[approval-ping] notification failed', error) }
        }

        /* -------------------------------------------------------------- *
         * State sync
         * -------------------------------------------------------------- */
        const readItems = () => {
          const next = []
          let map
          try { map = uiSession.sessionStatus.getSnapshot() } catch (error) { return next }
          for (const [sessionId, status] of map) {
            const pending = status && status.pendingInteraction
            if (!pending || pending.kind !== 'approval') continue
            next.push({
              sessionId,
              pending,
              title: titleOf(sessionId),
              active: isActive(sessionId),
            })
          }
          return next
        }

        const detached = () => {
          try { return document.hidden || !document.hasFocus() } catch (error) { return false }
        }

        const announced = new Set()
        let soundGate = 0

        /**
         * A new request arrived.
         * @returns whether a chime should play (the native dialog has its own sound).
         */
        const announceOne = (entry) => {
          const described = describe(entry.pending)
          if (detached()) {
            void askNative(entry, described).then((answer) => {
              if (answer === 'allow' || answer === 'reject') {
                if (entry.pending.answerable === false) return
                entry.pending
                  .answer(answer === 'allow' ? 'allowed-once' : 'rejected')
                  .catch(() => {})
                return
              }
              // Timeout, failure, unsupported platform: leave at least a notification
              // so it does not look like nothing happened.
              if (answer !== 'aborted') notify(entry, described)
            })
            return false
          }
          // Foreground: the composer already shows the built-in card for this session.
          if (!entry.active) notify(entry, described)
          return !entry.active
        }

        const sync = () => {
          const next = readItems()
          const same = next.length === items.length && next.every((entry, index) => entry.pending === items[index].pending)
          if (same) return
          items = next
          emit()

          const alive = new Set(items.map(entry => entry.pending.key))
          for (const key of [...announced]) if (!alive.has(key)) announced.delete(key)
          for (const [key, controller] of [...nativeAsks]) {
            if (alive.has(key)) continue
            controller.abort()
            nativeAsks.delete(key)
          }

          let chime = false
          let fresh = 0
          const freshTools = []
          for (const entry of items) {
            if (announced.has(entry.pending.key)) continue
            announced.add(entry.pending.key)
            fresh += 1
            freshTools.push(`${entry.pending.toolName}${entry.active ? '(active)' : ''}`)
            if (announceOne(entry)) chime = true
          }
          if (fresh > 0) {
            const now = Date.now()
            if (chime && now - soundGate > 1500) {
              soundGate = now
              beep()
            }
            // Probe: lets the Host confirm the browser half really saw a pending
            // approval (one log line, no request content).
            try {
              fetch('/approval-ping/ping', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ event: 'pending', tools: freshTools, detached: detached() }),
              }).catch(() => {})
            } catch (error) { /* ignore */ }
          }
        }

        /* -------------------------------------------------------------- *
         * Card styles (theme tokens only)
         * ------------------------------------------------------------------ */
        const CSS = `
.dap-root { position: fixed; right: 16px; bottom: 16px; z-index: 70; display: flex; flex-direction: column; gap: 8px; width: 344px; max-width: calc(100vw - 32px); max-height: 60vh; overflow-y: auto; }
.dap-card { background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.18); padding: 12px 14px; font-size: 13px; line-height: 1.5; }
.dap-head { display: flex; align-items: center; gap: 8px; }
.dap-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary); flex: none; animation: dap-pulse 1.6s ease-in-out infinite; }
@keyframes dap-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.dap-heading { font-weight: 600; }
.dap-tool { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dap-session { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dap-badge { display: inline-block; margin-top: 8px; padding: 1px 8px; border-radius: 999px; font-size: 12px; border: 1px solid var(--dsw-alias-border-l2); }
.dap-badge-deny { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.dap-badge-none { color: var(--dsw-alias-label-secondary); }
.dap-detail { margin: 6px 0 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; white-space: pre-wrap; }
.dap-note { margin: 6px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dap-error { margin: 6px 0 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.dap-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 10px; }
.dap-link { border: none; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; cursor: pointer; padding: 2px 4px; border-radius: 6px; margin-right: auto; }
.dap-link:hover { background: var(--dsw-alias-bg-layer-2); }
.dap-btn { font-size: 13px; padding: 5px 14px; border-radius: 8px; cursor: pointer; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); }
.dap-btn:hover { background: var(--dsw-alias-bg-layer-2); }
.dap-btn-allow { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: #fff; }
.dap-btn-allow:hover { opacity: 0.9; background: var(--dsw-alias-brand-primary); }
.dap-btn:disabled { opacity: 0.55; cursor: default; }
.dap-pill { display: flex; align-items: center; gap: 8px; background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-secondary); border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; padding: 6px 12px; font-size: 12px; cursor: pointer; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.12); text-align: left; }
.dap-pill:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
`

        const Styles = () => h('style', { 'data-dsh-approval-ping': 'styles' }, CSS)

        /* -------------------------------------------------------------- *
         * Components
         * -------------------------------------------------------------- */
        const useItems = typeof React.useSyncExternalStore === 'function'
          ? () => React.useSyncExternalStore(store.subscribe, store.getSnapshot)
          : () => {
            const [value, setValue] = React.useState(store.getSnapshot())
            React.useEffect(() => store.subscribe(() => setValue(store.getSnapshot())), [])
            return value
          }

        /** Re-render when the user switches language, so labels follow. */
        const useLocale = () => {
          if (typeof React.useSyncExternalStore === 'function' && localeSubscribe && localeSnapshot) {
            React.useSyncExternalStore(localeSubscribe, localeSnapshot)
          }
        }

        const needsPermission = () => {
          try { return typeof Notification !== 'undefined' && Notification.permission === 'default' } catch (error) { return false }
        }

        const Card = ({ entry }) => {
          const [phase, setPhase] = React.useState('idle')
          const [error, setError] = React.useState('')
          const [permission, setPermission] = React.useState(needsPermission())
          const pending = entry.pending
          const described = describe(pending)

          const decide = (outcome) => async () => {
            if (phase !== 'idle') return
            setPhase('sending')
            setError('')
            try {
              if (pending.answerable === false) {
                setPhase('stale')
                return
              }
              await pending.answer(outcome)
              setPhase('sent')
            } catch (failure) {
              setPhase('failed')
              setError(t('card.failed'))
            }
          }

          const askPermission = () => {
            try {
              Notification.requestPermission().then(() => setPermission(needsPermission()), () => setPermission(false))
            } catch (error) { setPermission(false) }
          }

          const statusLine = phase === 'sending' ? t('card.sending')
            : phase === 'sent' ? t('card.sent')
              : phase === 'stale' ? t('card.stale')
                : ''

          return h('div', { className: 'dap-card', role: 'group', 'aria-label': t('card.aria') },
            h('div', { className: 'dap-head' },
              h('span', { className: 'dap-dot' }),
              h('span', { className: 'dap-heading' }, t('card.title')),
              h('span', { className: 'dap-tool', title: pending.toolName }, pending.toolName),
            ),
            h('div', { className: 'dap-session', title: entry.title }, entry.title),
            h('span', {
              className: described.review ? 'dap-badge dap-badge-deny' : 'dap-badge dap-badge-none',
            }, described.review ? t('card.verdictDeny') : t('card.verdictNone')),
            described.detail
              ? h('p', { className: 'dap-detail' }, described.detail)
              : h('p', { className: 'dap-note' }, toolHint(pending.toolName)),
            statusLine ? h('p', { className: 'dap-note' }, statusLine) : null,
            error ? h('p', { className: 'dap-error' }, error) : null,
            h('div', { className: 'dap-actions' },
              permission
                ? h('button', { className: 'dap-link', type: 'button', onClick: askPermission }, t('card.notifyPermission'))
                : null,
              h('button', {
                className: 'dap-btn',
                type: 'button',
                disabled: phase !== 'idle',
                onClick: decide('rejected'),
              }, t('card.reject')),
              h('button', {
                className: 'dap-btn dap-btn-allow',
                type: 'button',
                disabled: phase !== 'idle',
                onClick: decide('allowed-once'),
              }, t('card.allow')),
            ),
          )
        }

        /**
         * The pending request belongs to the session on screen: the composer
         * already renders the built-in card, so this is only a line that jumps
         * there. A second pair of Approve/Reject buttons would compete with it.
         */
        const Pill = ({ entry }) => h('button', {
          className: 'dap-pill',
          type: 'button',
          onClick: () => {
            try { ctx.layout.selectPanel('conversation') } catch (error) { /* ignore */ }
          },
        },
          h('span', { className: 'dap-dot' }),
          h('span', null, `${t('pill.prefix')}${entry.pending.toolName} · ${t('pill.action')}`),
        )

        const Overlay = () => {
          const list = useItems()
          useLocale()
          if (list.length === 0) return null
          return h('div', { className: 'dap-root' },
            h(Styles),
            list.map(entry => entry.active
              ? h(Pill, { key: entry.pending.key, entry })
              : h(Card, { key: entry.pending.key, entry })),
          )
        }

        /* -------------------------------------------------------------- *
         * Lifecycle
         * -------------------------------------------------------------- */
        ctx.effect(() => {
          const stop = uiSession.sessionStatus.subscribe(sync)
          sync()
          return () => {
            stop()
            listeners.clear()
            items = []
            for (const controller of nativeAsks.values()) controller.abort()
            nativeAsks.clear()
            announced.clear()
          }
        }, 'approval-ping: session status')

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'approval-ping',
          order: 900,
          label: () => t('card.title'),
        }, Overlay))

        // Probe: tell the Host the browser half loaded (one log line, no content).
        try {
          fetch('/approval-ping/ping', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ at: Date.now() }),
          }).catch(() => {})
        } catch (error) { /* ignore */ }
      },
    }
  },
})

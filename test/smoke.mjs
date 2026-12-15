/**
 * Smoke test for the browser half, without a browser.
 *
 * The module is a plain `window.__ModuleLoader__.load({ id, factory })` factory, so it can be
 * executed in Node with a minimal React stub and fake Client services. The test proves that:
 *  - the module registers both locale dictionaries and binds a translator;
 *  - apply() wires the pendingInteractions subscription and the slot without throwing;
 *  - a pending approval in a background window is relayed to the Host and its answer applied;
 *  - the overlay renders the card with localized text.
 *
 * The uiSession stub mirrors DSH 0.3.0-rc.2: `pendingInteractions` maps session ids directly to
 * pending-interaction objects; there is no `sessionStatus` / `pendingInteraction` wrapper.
 *
 * It does not test real rendering, CSS, or the Host.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'client.js'), 'utf8')

/* Minimal React: enough for hooks used by the card. */
const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

let moduleDefinition = null
globalThis.window = {
  __ModuleLoader__: { load: (definition) => { moduleDefinition = definition } },
  setTimeout: (fn) => fn(),
  focus: () => {},
  AudioContext: undefined,
}

/* Background window: the dialog path is taken. */
globalThis.document = { hidden: true, hasFocus: () => false }

const requests = []
globalThis.fetch = async (url, init) => {
  requests.push({ url, body: init?.body ? JSON.parse(init.body) : null })
  if (url === '/approval-ping/ask') {
    return { ok: true, json: async () => ({ answer: 'allow' }) }
  }
  return { ok: true, json: async () => ({ ok: true }) }
}

/* Execute the factory module. */
new Function('require', `${source}\n//# sourceURL=client.js`)((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})

assert.ok(moduleDefinition, 'the module must register itself with the loader')
assert.equal(moduleDefinition.id, 'dsh-approval-ping')
assert.equal(typeof moduleDefinition.factory, 'function')

const client = moduleDefinition.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})
assert.deepEqual(client.inject, ['slots', 'uiSession', 'sessions', 'layout', 'locale'])

/* Fake Client services (DSH 0.3.0-rc.2 uiSession shape). */
const pendingListeners = new Set()
const pending = new Map()
const registrations = []
const dictionaries = []
let registeredSlot = null

const ctx = {
  uiSession: {
    // 0.3.0-rc.2 removed sessionStatus; fail loudly if the client still touches it.
    get sessionStatus() { throw new Error('legacy uiSession.sessionStatus accessed') },
    pendingInteractions: {
      getSnapshot: () => pending,
      subscribe: (fn) => { pendingListeners.add(fn); return () => pendingListeners.delete(fn) },
    },
  },
  sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
  layout: { selectPanel: () => {} },
  locale: {
    register: (ns, dicts) => { dictionaries.push([ns, dicts]); return () => {} },
    bind: (ns) => {
      const dicts = dictionaries.find(([name]) => name === ns)?.[1]
      return (key) => dicts?.zh?.[key] ?? key
    },
    getLocale: () => ({ active: 'zh' }),
    getSnapshot: () => ({ active: 'zh', locales: [], revision: 0 }),
    subscribe: () => () => {},
  },
  slots: {
    inject: (key, callback) => callback(),
    register: (options, component) => { registeredSlot = { options, component }; return () => {} },
  },
  effect: (fn) => { fn() },
}

client.apply(ctx)

assert.equal(dictionaries.length, 1, 'one locale dictionary registration')
assert.equal(dictionaries[0][0], 'approvalPing')
assert.ok(dictionaries[0][1].en['card.allow'], 'English dictionary present')
assert.ok(dictionaries[0][1].zh['card.allow'], 'Chinese dictionary present')
assert.equal(Object.keys(dictionaries[0][1].en).length, Object.keys(dictionaries[0][1].zh).length)
assert.ok(registeredSlot, 'the overlay is registered')
assert.equal(registeredSlot.options.name, 'shell.overlay')
assert.equal(registeredSlot.options.id, 'approval-ping')
assert.ok(pendingListeners.size > 0, 'pendingInteractions is subscribed')

/* A pending approval arrives while the window is in the background. */
let answered = null
pending.set('session-1', {
  kind: 'approval',
  toolName: 'bash',
  reason: 'Auto review denied this tool call; its body was not executed: rm -rf /tmp/x',
  displayReason: { zh: 'Auto review 拒绝了此调用：危险命令', en: 'Auto review denied this call: dangerous command' },
  key: 'pending-1',
  answerable: true,
  answer: async (outcome) => { answered = outcome },
})
for (const listener of pendingListeners) listener()
await new Promise((resolve) => setTimeout(resolve, 0))
await new Promise((resolve) => setTimeout(resolve, 0))

const ask = requests.find((request) => request.url === '/approval-ping/ask')
assert.ok(ask, 'a background request must ask the Host for a dialog')
assert.equal(ask.body.tool, 'bash')
assert.equal(ask.body.verdict, 'deny')
assert.equal(ask.body.locale, 'zh')
assert.ok(ask.body.detail.includes('危险命令'), 'the reviewer reason is forwarded')
assert.ok(ask.body.hint.length > 0, 'a tool-class hint is forwarded')
assert.equal(answered, 'allowed-once', 'the dialog answer is applied to the pending request')

/* The overlay renders the card with translated text. */
const tree = registeredSlot.component({})
const text = []
const walk = (node) => {
  if (node === null || node === undefined || node === false) return
  if (typeof node === 'string' || typeof node === 'number') { text.push(String(node)); return }
  if (Array.isArray(node)) { node.forEach(walk); return }
  if (typeof node.type === 'function') { walk(node.type(node.props)); return }
  if (node.children) node.children.forEach(walk)
}
walk(tree)
const rendered = text.join(' | ')
assert.ok(rendered.includes('等待审批'), `card renders the heading, got: ${rendered}`)
assert.ok(rendered.includes('bash'), 'card renders the tool name')
assert.ok(rendered.includes('允许一次'), 'card renders the allow button')
assert.ok(rendered.includes('拒绝'), 'card renders the reject button')
assert.ok(rendered.includes('自动审查已拒绝本次调用'), 'card renders the verdict')

console.log('client smoke OK')

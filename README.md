# dsh-approval-ping

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![system dialog: macOS](https://img.shields.io/badge/system%20dialog-macOS-lightgrey.svg)

Approval prompts in DeepSeek Harness live in the composer of the session that asked. While
you are working in another app — or in another session — the request is invisible and the
run simply waits. This plugin gives the **same** pending request three more places to be
seen, including a native system dialog on macOS, and shows the auto-review verdict next to
the decision so you know what you are overriding.

English | [中文](README.zh.md)

## What happens

| Situation | You get | Can you answer there? |
| --- | --- | --- |
| DSH is not the frontmost app (another app, minimized, `Cmd+H`) | Native macOS alert: `DSH needs approval: <tool>`, body with session, auto-review verdict, the reason the request carries, and a one-line tool hint; buttons **Reject** / **Allow once** | Yes — the answer applies immediately |
| DSH is in front, but the request belongs to another session | Full corner card (tool, session, verdict, Reject / Allow once), a browser notification and a quiet two-note chime | Yes |
| DSH is in front and the request belongs to the session you are reading | A single line in the corner: `Approval pending: bash · open the session` | No — it switches to the conversation panel, where the composer already has the built-in card |
| No DSH page open | Nothing | No — DSH itself has no client to deliver to, and the request keeps waiting |

Every surface answers the same pending request. Answer in the dialog and the in-page card
disappears; answer in the page and the dialog is killed. Two conflicting decisions cannot
happen.

## Auto-review verdict

With the auto-review permission preset, a prompt only appears when auto review **denied** a
call. The verdict and the reviewer's reason travel inside the request, and both the dialog
and the card print **Auto review denied this call (you can still allow it)** followed by the
reviewer's own text. The wording is deliberately not softened: this is a hard denial, and
the plugin only makes it easy to override knowingly.

A session without auto review has no verdict: the surfaces say **Not auto-reviewed** and, when
the request carries no other explanation, add a one-line hint about the tool class (read-only /
writes files / runs commands). That hint is guidance, not a recommendation.

The body of the dialog and the card repeats the reason text that came with the request: for an
auto-review denial that is the reviewer's reason, for a sandbox escalation (justification and so
on) it is the requester's own note.

## Requirements

- DeepSeek Harness Desktop with the plugin manager (bundles are installed from the
  **Plugins** page).
- macOS. The native dialog is the only surface that reaches you while DSH sits behind another
  app. On Windows and Linux the Host skips the dialog step and the plugin degrades to in-page
  surfaces, which are only visible while the DSH window is.
- Browser notifications need permission granted in advance; the **Enable notifications**
  link on the corner card asks for it, and the card is only visible while the window is.
- This package is distributed from this repository only. It is not published to npm, so an
  install from a package name is not expected to find it.

## Install

1. Clone or download this repository.
2. In DSH open **Plugins**, choose **Add plugin**, and pick the directory that contains
   `package.json` (this repository root). **Add plugin** also accepts a GitHub repository URL.
3. Restart DSH once. The Host half registers its routes when the bundle activates; the
   browser half loads with the page.
4. Check that **Plugins** lists **Approval ping** with its bell icon.

An update may need a restart before the new Host code is the one answering; a page refresh
(`Cmd+R`) is enough only for changes confined to `client.js`.

## Configuration

Defaults live in this bundle's own patch, so it works without any profile edit. To change
behaviour, add a row with the same id to the profile's `cordis.patch.yml`. A matching
override replaces the **complete** `config` object, so repeat every field you care about:

```yaml
- id: approval-ping
  config:
    mode: alert          # alert | banner | off
    timeoutSeconds: 90   # 5-600
    debug: false         # write a diagnostic log
```

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `alert` | `alert`: native dialog with buttons while DSH is not in front. `banner`: only a Notification Center banner, no buttons — answer in the page. `off`: no system surface at all; corner card and browser notification only. |
| `timeoutSeconds` | `90` | How long the dialog stays up. The Host adds 15 s of slack before it kills the `osascript` process; a dialog that expires is reported as `timeout` and leaves a browser notification behind. |
| `debug` | `false` | Write `dsh-approval-ping.log` into the OS temp directory (`$TMPDIR` on macOS). One line per apply, client probe, ask and dialog result; tool names only. |

The plugin follows the DSH language setting: dialog, card, notification and button labels
ship in English and Chinese.

## Security and privacy

- The two HTTP routes reject non-loopback peers and check the `Origin` header when the browser
  sends one; the body is capped at 16 KiB. The listen address itself belongs to the DSH
  profile, so a profile that binds the web server to a non-loopback host serves these routes
  there too. A local process that omits `Origin` is not authenticated; the worst case is
  dialog noise, because every decision still runs through the page's pending request.
- No outbound network requests, no file reads, no writes outside the optional debug log, and
  no change to approval policy or permission presets.
- The debug log is off by default and records tool names and outcomes only — never command
  text, arguments, or session titles.
- Answering from the dialog goes through the single pending request object in the page, so the
  page applies it exactly as if the composer button had been clicked. Both offer
  **Reject** / **Allow once**; a persistent grant (`Always allow`) exists only in the
  composer's built-in card.

## How it decides

The plugin does not subscribe to the Host `approval/request` waterfall. Claiming that event
would let the Host answer first and leave the browser's built-in card behind as a zombie
request that nothing can settle. Instead the Host only relays a button press: the Client owns
the one pending approval object, and the dialog is a second set of buttons for it.

The `detached` check (`document.hidden || !document.hasFocus()`) is evaluated when the request
arrives — and again for requests that already existed when the page loaded. A request raised
while DSH was focused is answered in the page.

## Troubleshooting

Set `debug: true`, reproduce, then read `dsh-approval-ping.log` in the OS temp directory.

| Symptom | Likely cause |
| --- | --- |
| Nothing happens while the window is hidden | The window was focused when the request was raised, the DSH page is closed, or the pending item is not an approval. |
| Card appears, no dialog | Platform is not macOS, `mode` is not `alert`, or `osascript` is unavailable. |
| Dialog flashes and closes | `timeoutSeconds` elapsed, or the page went away and cancelled the request. |
| Two dialogs for one request | More than one DSH page is open; each connected page can ask the Host. Answer either one. |
| No browser notification | Notification permission for the local origin was not granted; the card offers **Enable notifications**. |

## Limitations

- The native dialog needs macOS `osascript`. Elsewhere the step is skipped and only in-page
  surfaces remain, which requires the window to be visible.
- The dialog takes focus. `Return`, `Esc` and the cancel button all count as **Reject** (fail
  closed).
- Neither the dialog nor the card offers **Always allow**; grant a persistent permission from
  the composer's built-in card.
- The dialog shows the tool name and reason but **not the full arguments**: an approval
  request carries only a `callId`, so showing arguments would require reading the session log
  in the Host. Deferred.
- The corner card is a fixed 344 px panel pinned bottom-right, styled from DSH theme tokens
  (its shadows and the primary button colour are fixed). It does not follow the chat column
  width.
- Nothing here changes which operations need approval; that stays with the permission preset
  and the approval policy.

## Project layout

```
index.js           Host half: routes, osascript dialog, platform and locale handling
client.js          Browser half: shell.overlay card/pill, session status, locale dictionaries
cordis.patch.yml   Default plugin row and config defaults
locale/*.json      Plugin Manager title and description
icon.svg           Plugin list icon
test/smoke.mjs     Browser-half smoke test: loads, applies, relays, renders
```

`node test/smoke.mjs` runs the smoke test with a stubbed React and stubbed Client services —
no browser needed. CI runs it on every push, together with a syntax and manifest check.

The browser half is a plain `window.__ModuleLoader__.load({ id, factory })` module — no build
step, no dependencies. React comes from the page's module table. Changing slot names or Client
services means matching the installed DSH release, so check the plugin documentation that ships
with your build.

## Uninstall

Remove the bundle in **Plugins**. The card, the line, the notification, the chime and the
dialog all disappear; the built-in approval card is unaffected.

## License

[MIT](LICENSE). Security reports: see [SECURITY.md](SECURITY.md).

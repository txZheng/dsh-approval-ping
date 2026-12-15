# Changelog

## Unreleased

- 0.3.0-rc.2 compatibility: `uiSession.sessionStatus` is gone; the plugin now reads
  `uiSession.pendingInteractions`, whose map values are the pending interactions themselves
  (no `pendingInteraction` wrapper).

## 0.2.0

Public-release preparation.

- English and Chinese dialog, card, notification and button text, registered through the
  DSH Client locale service; the active locale is forwarded to the Host so the native dialog
  matches the page.
- Package renamed to `dsh-approval-ping`; the Client module id and the row's package name
  follow. The loader row id stays `approval-ping`, so existing config overrides keep working.
- The diagnostic log is opt-in (`debug: true`) and lives in the OS temp directory instead of
  a fixed `/tmp` path. It records tool names and outcomes only.
- Non-macOS hosts answer `platform` immediately instead of attempting `osascript`; the page
  card and browser notification keep working.
- The native dialog now sets Reject as the default button, so `Return`, `Esc` and the cancel
  button all fail closed.
- A missing or broken `osascript` is reported as `none` instead of looking like a timeout;
  non-macOS hosts answer `platform` immediately.
- Client probes are logged field by field; the route no longer copies the request body into the
  log.
- README rewritten for people who are not the author, including the macOS-only guarantee, the
  15 s timeout slack and the missing `Always allow` option; added LICENSE, SECURITY, CHANGELOG
  and a syntax check workflow.
- Added `test/smoke.mjs`: the browser half is loaded, applied and rendered in Node with a
  stubbed React and stubbed Client services, and CI runs it on every push.

## 0.1.0

Initial version.

- Native macOS dialog (Reject / Allow once) while DSH is not in front, with the auto-review
  verdict, the requester's own words and a tool-class hint.
- Corner card for approvals that belong to another session, browser notification and chime.
- A single jump line when the request belongs to the session on screen, so there is never a
  second pair of Approve/Reject buttons.
- `mode` (`alert` / `banner` / `off`) and `timeoutSeconds` configuration.

# Security policy

`dsh-approval-ping` is a convenience layer over DeepSeek Harness's own approval flow. It never
grants a permission by itself: a decision taken in the native dialog or the corner card is handed
to the single pending approval request the DSH page already owns, and the page applies it. It is
not a security boundary, and it does not change which operations need approval.

## What it does on the machine

- Registers two HTTP routes on the DSH web server: `POST /approval-ping/ask` and
  `POST /approval-ping/ping`. Both reject peers that are not loopback and check the `Origin`
  header when the browser sends one.
- Runs `/usr/bin/osascript` to show a dialog or a notification.
- Makes no outbound network requests, reads no user files, and writes nothing except an
  optional diagnostic log (`debug: true`) in the OS temp directory. The log holds tool names
  and outcomes, not command text, arguments, or session titles.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting on this repository instead of a public
issue. Useful details:

- the DSH version and platform;
- which surface was involved (native dialog, corner card, notification, HTTP route);
- what the plugin did versus what the approval flow should have done;
- whether any operation was approved without a human decision.

The interesting classes of bug here are: a route accepting a non-loopback peer, an answer being
applied without the pending request, the dialog defaulting to "Allow once", or the debug log
collecting content it promises not to collect.

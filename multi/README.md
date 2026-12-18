# Mission Control — multi-project shell

A zero-dependency Node server that shows every beads project on one machine in a single page.
Each project gets a tab hosting the regular bd-mission-control panel (`../dist/orchestration.html`),
fed by a fresh `bd export` of that project's tracker.

The page text is currently in Italian.

## What it shows

- **Overview**: every project that has a beads tracker under the configured `scanRoots`, plus any
  project with a live Claude Code session. A switch hides the projects without an open session.
- **Project tabs**: one per project with a session, pinned in the config, or opened from the overview.
- **Epic filter**: a menu on each tab restricts the panel to one epic (hierarchical ids plus
  transitive parent-child links).

- **Animations switch**: `animazioni: on/off` in the header. Panels open with the full graphics. Off
  serves the same panel with animations, blur and shadows removed, which uses noticeably less RAM
  (mostly GPU-process memory). The choice is remembered per browser. Only the panel of the visible
  tab stays loaded; the others are unloaded when you switch.

Session data comes from the Claude Code session registry (`sessions/<pid>.json` under each profile).

## Run

Requires Node 18+ and `bd` on `PATH`. Build the panel once from the repository root (`npm run build`)
so `dist/orchestration.html` exists.

```
node multi/server.mjs
```

On Windows, `start-mission-control.cmd` starts the server hidden (if it is not already running) and
opens the browser; `stop-mission-control.cmd` stops it. Both scripts assume port 8766 on 127.0.0.1:
change them if your config uses another port.

`start-mission-control.cmd` also starts `tray.ps1`, a notification-area icon (Windows PowerShell 5.1,
WinForms, no dependencies, one instance per port). What it does:

- shows an amber dot and a Windows notification when a session starts waiting for input;
- a left click opens a native summary of projects, sessions and bead counts;
- a double click on a project opens its tab in the browser;
- the menu toggles notifications, quits, or quits and stops the server.

`stop-mission-control.cmd` closes the icon too. To run it alone:
`powershell -NoProfile -ExecutionPolicy Bypass -File multi/tray.ps1 [-Port 8766]`. Without `-Port` it
reads `port` from the config, falling back to 4747.

## Configure

Copy `mission-control.config.example.json` to `mission-control.config.json` (ignored by Git: it holds
paths and addresses of one machine). Every key is optional; the defaults are at the top of `server.mjs`.

| Key | Meaning |
|---|---|
| `port`, `host` | Where to listen. `host` may be a list; add a LAN address to share the page on the network. |
| `pinned` | Project folders that always get a tab. |
| `scanRoots`, `scanDepth` | Folders searched for beads trackers. |
| `scanExclude` | Tracker folders never shown, even with an open session. |
| `trackers` | Map "folder where sessions open" → "folder that contains `.beads`". |
| `labels` | Map slug → displayed name. |
| `hideSessions` | `true` hides paths, sessions and the machine name from `/api/state`. |
| `bd` | Path of the `bd` executable. |
| `permessi` | `false` turns off answering permission requests and questions from the page (see below). Always off with `hideSessions`. |
| `permessiAttesaMs` | How long a request stays in the page before it is left to the terminal only. Default 0 = no limit: it stays as long as the terminal would wait. |
| `lite` | `true` serves panels without animations, blur and shadows by default, also for direct panel URLs (`?full=1` overrides). The page switch always sets one mode explicitly. |

Listening on a LAN address exposes project names, bead titles and (unless `hideSessions` is on)
local paths and session names to anyone on that network. There is no authentication.

## Answer permission requests from the page

With a `PermissionRequest` hook, a Claude Code session also sends its permission requests (Bash,
file edits, ...) and its `AskUserQuestion` questions to the page. They appear in an amber band at the
top: **Approva** / **Nega** for a tool, the options plus a free "Altro" field for a question, and
**Rispondi nel terminale** to leave it to the terminal. The terminal asks at the same time, so the
first answer wins. Claude Code does not stop the hook when you answer in the terminal, so the server
watches the session file: once the session was "waiting" and is no longer, the card disappears. It also
disappears when the session's process is gone (session closed). A new request from the same session replaces its older card:
usually the older one was already answered in the terminal; if not, it stays answerable there. With `permessiAttesaMs` above 0 the card
disappears after that time anyway and only the terminal is left; with the default 0 it waits like the
terminal. Dropping the card when you answer in the terminal needs the request to be linked to its session
file (same session id, one file only): when it is not, the card stays until you answer from the page or the
hook stops by itself. The hook stops by itself just under its 24 h `timeout` (86400 s): Claude Code documents a 600 s
default but no maximum.
`ExitPlanMode` stays in the terminal. There is no "always allow".

Hook entry for the Claude Code settings of a profile (or a file passed with `claude --settings`):

```json
{"hooks":{"PermissionRequest":[{"matcher":"*","hooks":[{"type":"command",
  "command":"node \"C:/Progetti/bd-mission-control/multi/permesso-hook.mjs\" 8766","timeout":86400}]}]}}
```

The argument is the port of the page. Any problem (server off or not the real one, wrong key, timeout)
means no decision: the hook prints nothing and the terminal asks as usual. It never approves on its own.

**Enable a browser once:** tray menu → "Abilita approvazioni in questo browser". It opens the page with
the page key after `#chiave=`; the page keeps it in that browser and removes it from the address bar.
Without it the page only shows how many requests are waiting.

Security:

- the server creates two random keys once, in `%LOCALAPPDATA%\mission-control\permessi-<port>.json`
  (outside the repo, kept across restarts): one for the hook, one for the page;
- before sending anything the hook checks that the server on the port is the real one (HMAC of a random
  challenge with the hook key), so another program that takes the port does not get the command; the hook
  key never travels: the request is signed, and the decision must come back signed for that request;
- the routes `/api/permessi*` answer only on a loopback connection with `Host` `127.0.0.1` or
  `localhost` and the right port, even when `host` also lists a LAN address; a foreign `Origin` is
  refused; reading the requests and deciding need the page key, a decision also needs an `Origin` header;
- every response forbids framing by other sites (`frame-ancestors 'self'`, `X-Frame-Options`);
- the card shows all tool parameters; a request longer than 20000 characters can only be denied or
  left to the terminal; questions over the same total size, with duplicate texts or over-long labels
  stay in the terminal; each card shows the session profile and full folder;
- projects in `scanExclude` never send their requests to the page;
- an existing but invalid key file is never overwritten: approvals stay off until you fix or delete it;
- requests never appear in `/api/state`, because a command or a file can contain secrets;
- limit: a program running as the same Windows user can read the key file and answer;
- limit (until local HTTPS, bead bmc-2yj): while the server is off, a program of another Windows account
  that takes the port can read the page key from an open tab or from the browser (same origin).

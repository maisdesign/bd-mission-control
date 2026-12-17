#!/usr/bin/env node
// Hook PermissionRequest di Claude Code (bmc-kve): manda la richiesta di permesso al pannello Mission Control
// e aspetta Approva/Nega. Uso nelle impostazioni di Claude Code:
//   {"hooks":{"PermissionRequest":[{"matcher":"*","hooks":[{"type":"command",
//     "command":"node \"C:/Progetti/bd-mission-control/multi/permesso-hook.mjs\" 8766","timeout":120}]}]}}
// Argomento: la porta del pannello (default 8766). La chiave la legge da
// %LOCALAPPDATA%\mission-control\permessi-<porta>.json, scritto dal server all'avvio.
// Regola: qualunque problema (server spento, chiave mancante, tempo scaduto, risposta strana) = nessuna
// decisione: l'hook esce senza scrivere niente e Claude Code chiede nel terminale come sempre.
// Non approva mai da solo.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const port = Number(process.argv[2]) || 8766;
// ExitPlanMode per essere approvato vuole updatedInput: resta al terminale. AskUserQuestion passa:
// il pannello raccoglie le risposte e qui diventano updatedInput.answers ({ "testo domanda": "risposta" }).
const SKIP = new Set(["ExitPlanMode"]);
const quiet = () => process.exit(0);
setTimeout(quiet, 115000).unref();

function decide(behavior, input, answers) {
  let decision;
  if (input.tool_name === "AskUserQuestion") {
    if (behavior !== "allow" || !answers || typeof answers !== "object") return quiet();
    decision = { behavior: "allow", updatedInput: { ...input.tool_input, answers } };
  } else {
    decision = behavior === "allow"
      ? { behavior: "allow" }
      : { behavior: "deny", message: "Negato da Marco dal pannello Mission Control." };
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } }));
  process.exit(0);
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("error", quiet);
process.stdin.on("end", () => {
  let input, key;
  try { input = JSON.parse(raw); } catch { return quiet(); }
  if (!input || SKIP.has(input.tool_name)) return quiet();
  try {
    const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "mission-control");
    key = JSON.parse(fs.readFileSync(path.join(dir, `permessi-${port}.json`), "utf8"));
  } catch { return quiet(); }
  if (!key || typeof key.token !== "string" || !key.token) return quiet();

  const body = JSON.stringify({
    session_id: input.session_id, cwd: input.cwd, permission_mode: input.permission_mode,
    tool_name: input.tool_name, tool_input: input.tool_input,
  });
  const req = http.request({
    host: "127.0.0.1", port, path: "/api/permessi/chiedi", method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "X-MC-Token": key.token },
  }, (res) => {
    let out = "";
    res.setEncoding("utf8");
    res.on("data", (c) => { out += c; });
    res.on("end", () => {
      if (res.statusCode !== 200) return quiet();
      let r;
      try { r = JSON.parse(out); } catch { return quiet(); }
      if (r && (r.behavior === "allow" || r.behavior === "deny")) return decide(r.behavior, input, r.answers);
      return quiet();
    });
    res.on("error", quiet);
  });
  req.on("error", quiet);
  req.end(body);
});

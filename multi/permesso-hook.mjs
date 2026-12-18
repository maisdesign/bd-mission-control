#!/usr/bin/env node
// Hook PermissionRequest di Claude Code (bmc-kve): manda la richiesta di permesso (o la domanda di
// AskUserQuestion) al pannello Mission Control e aspetta la risposta. Uso nelle impostazioni di Claude Code:
//   {"hooks":{"PermissionRequest":[{"matcher":"*","hooks":[{"type":"command",
//     "command":"node \"C:/Progetti/bd-mission-control/multi/permesso-hook.mjs\" 8766","timeout":86400}]}]}}
// Argomento: la porta del pannello (default 8766). La chiave la legge da
// %LOCALAPPDATA%\mission-control\permessi-<porta>.json, creato dal server.
// Prima di mandare il comando verifica che sulla porta ci sia davvero quel server: gli manda una sfida
// casuale e controlla l'HMAC con la chiave (un altro programma sulla porta non la conosce). La chiave non
// viaggia mai: la richiesta e' firmata e la decisione deve tornare firmata dal server.
// Regola: qualunque problema (server spento o diverso, chiave mancante, tempo scaduto, risposta strana,
// eccezione) = nessuna decisione: l'hook esce 0 senza scrivere niente e Claude Code chiede nel terminale.
// Non approva mai da solo.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const MAX_IN = 1024 * 1024;
const MAX_OUT = 256 * 1024;
const quiet = () => process.exit(0);
process.on("uncaughtException", quiet);
process.on("unhandledRejection", quiet);
// Limite di sicurezza: poco meno del timeout di 86400 s nelle impostazioni. L'attesa vera la decide il server
// (permessiAttesaMs; 0 = finche' qualcuno risponde, dal pannello o dal terminale).
setTimeout(quiet, 86340000).unref();

const port = /^\d{1,5}$/.test(process.argv[2] || "") ? Number(process.argv[2]) : 8766;
if (port < 1 || port > 65535) quiet();
// ExitPlanMode per essere approvato vuole updatedInput: resta al terminale. AskUserQuestion passa:
// il pannello raccoglie le risposte e qui diventano updatedInput.answers ({ "testo domanda": "risposta" }).
const SKIP = new Set(["ExitPlanMode"]);

// timeoutMs: per la sfida iniziale. Un servizio che accetta la connessione e tace non deve tenere l'hook
// fermo fino al limite di sicurezza: dopo il tempo la richiesta si chiude e decide il terminale.
function post(pathname, body, headers = {}, timeoutMs = 0) {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1", port, path: pathname, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers },
    }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { out += c; if (out.length > MAX_OUT) { req.destroy(); resolve(null); } });
      res.on("end", () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(out)); } catch { resolve(null); }
      });
      res.on("error", () => resolve(null));
    });
    req.on("error", () => resolve(null));
    // Tempo assoluto, non di inattivita': anche una risposta che arriva a pezzi lenti si ferma.
    if (timeoutMs) {
      const t = setTimeout(() => { req.destroy(); resolve(null); }, timeoutMs);
      req.on("close", () => clearTimeout(t));
    }
    req.end(body);
  });
}

function answersFor(input, answers) {
  const qs = Array.isArray(input.tool_input?.questions) ? input.tool_input.questions : [];
  if (!qs.length || !answers || typeof answers !== "object" || Array.isArray(answers)) return null;
  const out = {};
  for (const q of qs) {
    const v = typeof q?.question === "string" && Object.hasOwn(answers, q.question) ? answers[q.question] : undefined;
    if (typeof v !== "string" || !v.trim()) return null;
    out[q.question] = v;
  }
  return out;
}

async function main(raw) {
  const input = JSON.parse(raw);
  if (!input || typeof input !== "object" || typeof input.tool_name !== "string" || SKIP.has(input.tool_name)) return;
  const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "mission-control");
  const key = JSON.parse(fs.readFileSync(path.join(dir, `permessi-${port}.json`), "utf8"));
  if (!key || typeof key.hookKey !== "string" || !/^[0-9a-f]{64}$/.test(key.hookKey)) return;

  const nonce = crypto.randomBytes(24).toString("hex");
  const hello = await post("/api/permessi/ciao", JSON.stringify({ nonce }), {}, 10000);
  const want = crypto.createHmac("sha256", key.hookKey).update(`mc-server:${nonce}`).digest();
  const got = hello && typeof hello.proof === "string" && /^[0-9a-f]{64}$/.test(hello.proof) ? Buffer.from(hello.proof, "hex") : null;
  if (!got || !crypto.timingSafeEqual(got, want)) return;

  // La chiave non viaggia: il corpo (con un nonce nuovo) e' firmato; la decisione torna firmata dal server
  // con lo stesso nonce, cosi' vale solo per questa richiesta e solo se viene da chi conosce la chiave.
  const nonce2 = crypto.randomBytes(24).toString("hex");
  const body = JSON.stringify({
    nonce: nonce2, session_id: input.session_id, cwd: input.cwd, permission_mode: input.permission_mode,
    tool_name: input.tool_name, tool_input: input.tool_input,
  });
  const auth = crypto.createHmac("sha256", key.hookKey).update(`mc-hook:${body}`).digest("hex");
  const r = await post("/api/permessi/chiedi", body, { "X-MC-Auth": auth });
  if (!r || (r.behavior !== "allow" && r.behavior !== "deny") || typeof r.mac !== "string" || !/^[0-9a-f]{64}$/.test(r.mac)) return;
  const signed = r.answers !== undefined ? { behavior: r.behavior, answers: r.answers } : { behavior: r.behavior };
  const macWant = crypto.createHmac("sha256", key.hookKey).update(`mc-decisione:${nonce2}:${JSON.stringify(signed)}`).digest();
  if (!crypto.timingSafeEqual(Buffer.from(r.mac, "hex"), macWant)) return;

  let decision;
  if (input.tool_name === "AskUserQuestion") {
    const answers = r.behavior === "allow" ? answersFor(input, r.answers) : null;
    if (!answers) return;
    decision = { behavior: "allow", updatedInput: { ...input.tool_input, answers } };
  } else {
    decision = r.behavior === "allow"
      ? { behavior: "allow" }
      : { behavior: "deny", message: "Negato da Marco dal pannello Mission Control." };
  }
  const out = JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
  await new Promise((done) => process.stdout.write(out, done));
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; if (raw.length > MAX_IN) quiet(); });
process.stdin.on("error", quiet);
process.stdin.on("end", () => { main(raw).then(quiet, quiet); });

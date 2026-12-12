// Probe the Stream API with the LOCAL key at ~/.opensea/api_key (never printed).
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const p = path.join(os.homedir(), ".opensea", "api_key");
const key = fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : "";
if (!key) { console.log("NO_LOCAL_KEY"); process.exit(1); }

const ws = new WebSocket("wss://stream-api.opensea.io/subscribe?events=item_sold", {
  headers: { "X-API-KEY": key },
});
const done = (m) => { console.log(m); try { ws.terminate(); } catch (_) {} process.exit(0); };
ws.on("open", () => done("OPEN"));
ws.on("unexpected-response", (_r, r) => done("HTTP_" + r.statusCode));
ws.on("error", (e) => done("ERR_" + String(e.message).slice(0, 40)));
setTimeout(() => done("TIMEOUT"), 15000);

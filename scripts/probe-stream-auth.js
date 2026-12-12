// Try the three documented auth methods for the Stream API. Prints statuses only.
const WebSocket = require("ws");

(async () => {
  const base = "https://raen-library.fly.dev";
  const tok = await (await fetch(base + "/auth/token?agent_id=hermes", { method: "POST" })).json();
  const res = await (
    await fetch(base + "/mcp/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + tok.access_token },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "credential_get", arguments: { name: "opensea_api_key_new" } },
      }),
    })
  ).json();
  const key = res && res.result && res.result.value;
  if (!key) { console.log("NO_KEY"); process.exit(1); }

  const ep = "wss://stream-api.opensea.io/subscribe?events=item_sold";
  const tries = [
    ["header", () => new WebSocket(ep, { headers: { "X-API-KEY": key } })],
    ["subprotocol", () => new WebSocket(ep, ["os.v2.jsonl", "os.key." + key])],
    ["query_token", () => new WebSocket(ep + "&token=" + encodeURIComponent(key))],
  ];
  for (const [name, make] of tries) {
    const out = await new Promise((resolve) => {
      const ws = make();
      const done = (m) => { try { ws.terminate(); } catch (_) {} resolve(m); };
      ws.on("open", () => done("OPEN"));
      ws.on("unexpected-response", (_r, r) => done("HTTP_" + r.statusCode));
      ws.on("error", (e) => done("ERR_" + String(e.message).slice(0, 40)));
      setTimeout(() => done("TIMEOUT"), 12000);
    });
    console.log(name + ": " + out);
  }
  process.exit(0);
})();

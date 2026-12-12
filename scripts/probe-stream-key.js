// Read-only probe: checks whether the Library's OpenSea key is accepted by the
// Stream API. Prints only a status word - never the key.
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
  if (!key) {
    console.log("NO_KEY");
    process.exit(1);
  }
  const ws = new WebSocket("wss://stream-api.opensea.io/subscribe?events=item_sold", {
    headers: { "X-API-KEY": key },
  });
  fetch("https://api.opensea.io/api/v2/collections?limit=1", { headers: { "X-API-KEY": key } })
    .then((r) => console.log("REST_" + r.status))
    .catch((e) => console.log("REST_ERR_" + String(e.message).slice(0, 40)));
  const done = (msg) => {
    console.log(msg);
    try { ws.terminate(); } catch (_) {}
    process.exit(0);
  };
  ws.on("open", () => done("OPEN"));
  ws.on("unexpected-response", (_req, r) => done("HTTP_" + r.statusCode));
  ws.on("error", (e) => done("ERR_" + (e && e.message ? e.message.slice(0, 60) : "unknown")));
  setTimeout(() => done("TIMEOUT"), 20000);
})();

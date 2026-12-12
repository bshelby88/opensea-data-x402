# opensea-stream-x402

Subscribes to the OpenSea Stream API v2, buffers events in memory, and serves
them through paid x402 endpoints (USDC on Base, `eip155:8453`).

## Run

```bash
npm install
OPENSEA_API_KEY=... PORT=3000 node index.js
```

The stream connects only when `OPENSEA_API_KEY` is set. Without it the HTTP
surface still runs and the buffer stays empty.

## Endpoints

| Route | Price | Description |
|---|---|---|
| `GET /health` | free | `{status, stream:{connected, events, last_seq, gaps}}` |
| `GET /` | free | JSON service index |
| `GET /llms.txt` | free | Plain-text route list |
| `GET /api/events?collection=&event=&since=&limit=` | $0.002 | Buffered events (`limit` default 100, max 500) |
| `GET /api/collections` | $0.002 | Per-collection event counts |

## Configuration

| Env | Default | Purpose |
|---|---|---|
| `OPENSEA_API_KEY` | - | Stream API key (`X-API-KEY`) |
| `OPENSEA_COLLECTIONS` | all | Comma-separated slugs (max 50) |
| `OPENSEA_EVENTS` | all | Comma-separated event filter |
| `DATA_DIR` | `./data` | Checkpoint directory (`checkpoint.json`) |
| `BUFFER_MAX` | `100000` | Global ring buffer cap |
| `COLLECTION_MAX` | `5000` | Per-collection cap |
| `PAY_TO` | `0x9b8a27...baf72f` | x402 treasury |
| `PRICE_USD` | `0.002` | Price per paid request |
| `FACILITATOR_URL` | `https://raen-facilitator.fly.dev` | x402 facilitator |
| `PUBLIC_BASE_URL` | `https://opensea-stream-x402.fly.dev` | Resource URL in challenges |

## Test

```bash
npm test
```

Tests use a fake WebSocket and a fake facilitator: no OpenSea connection, no
API key, no network.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..", "..");
const CANONICAL = "0x9B8a27e03CEbA490953cDa8AB1291c0E13bAf72f";
const RETIRED = "0x7861db4efc14a1ed5dd8c96c528a3796560f1393";

test("canonical treasury only: retired 0x7861 is absent from source, config and manifests", () => {
  for (const rel of [
    "fly.toml",
    "x402.json",
    "llms.txt",
    "recovered/server/src/paywall.js",
    "recovered/server/src/paywall.d.ts",
  ]) {
    const text = fs.readFileSync(path.join(repo, rel), "utf8");
    assert.ok(
      !text.toLowerCase().includes(RETIRED),
      `${rel} must not mention the retired treasury ${RETIRED}`,
    );
  }
  const toml = fs.readFileSync(path.join(repo, "fly.toml"), "utf8");
  assert.ok(toml.includes(`TREASURY = '${CANONICAL}'`), "fly.toml TREASURY must be the canonical treasury");
  const paywall = fs.readFileSync(path.join(repo, "recovered/server/src/paywall.js"), "utf8");
  assert.ok(paywall.includes(CANONICAL), "paywall.js default PAY_TO must be the canonical treasury");
  assert.ok(
    paywall.includes('ALLOWED_PAY_TO = ["0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"]'),
    "paywall.js allowlist must be canonical-only",
  );
});

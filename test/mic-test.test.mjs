import { test } from "node:test";
import assert from "node:assert/strict";
import { bridgeUrl, createMicTest } from "../tools/mic-test.mjs";
import { testConfig } from "./helpers.mjs";

test("the mic test page passes speech to the bridge with the token, and never shows the token", async () => {
  const seen = [];
  const fetchFn = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify({ heard: "hi" }), { status: 200 }); };
  const server = createMicTest(testConfig({ bridge: { host: "100.1.2.3", port: 8790 } }), fetchFn).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await (await fetch(base + "/")).text();
    assert.match(page, /Hold to talk/);
    assert.doesNotMatch(page, /glasses"|Bearer/);
    const r = await fetch(base + "/listen", { method: "POST", headers: { Origin: base }, body: JSON.stringify({ audio: "AAAA" }) });
    assert.deepEqual(await r.json(), { heard: "hi" });
    assert.equal(seen[0].url, "http://100.1.2.3:8790/app/listen");
    assert.equal(seen[0].init.headers.Authorization, "Bearer glasses");
    for (const headers of [{}, { Origin: "https://evil.test" }]) {
      assert.equal((await fetch(base + "/ask", { method: "POST", headers, body: "{}" })).status, 403, "other pages can't ask EDITH");
    }
    assert.equal(seen.length, 1);
    assert.equal((await fetch(base + "/app/todos", { method: "POST" })).status, 404, "only listen and ask");
  } finally { server.close(); }
});

test("a bridge on every address is reached on this Mac", () => {
  assert.equal(bridgeUrl({ bridge: { host: "0.0.0.0", port: 8790 } }), "http://127.0.0.1:8790");
});

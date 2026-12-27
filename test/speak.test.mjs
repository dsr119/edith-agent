import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { speak, speakable } from "../src/speak.mjs";
import { handleApp } from "../src/app-api.mjs";
import { testConfig } from "./helpers.mjs";

test("speakable drops bullets, symbols and links", () => {
  assert.equal(speakable("- **Two** to-dos\n- see https://x.test/a"), "Two to-dos see a link");
  assert.equal(speakable("   "), "");
});

test("speak hands the words to say in a file and returns the sound as base64", async () => {
  let seen;
  const fake = async (bin, args) => {
    seen = { bin, args, words: await readFile(args[args.indexOf("-f") + 1], "utf8") };
    await writeFile(args[args.indexOf("-o") + 1], Buffer.from("m4a!"));
    return { stdout: "" };
  };
  const audio = await speak({ speak: { bin: "/usr/bin/say", voice: "Ava", rate: 190 } }, "-v Bad idea, three to-dos.", fake);
  assert.equal(Buffer.from(audio, "base64").toString(), "m4a!");
  assert.equal(seen.words, "v Bad idea, three to-dos.");
  assert.deepEqual(seen.args.slice(-4), ["-v", "Ava", "-r", "190"]);
});

test("POST /app/speak returns audio, and needs text", async () => {
  const config = testConfig();
  const ok = await handleApp({ config, method: "POST", path: "/app/speak", body: { text: "Hi Doug" }, speak: async (_c, t) => `audio:${t}` });
  assert.deepEqual(ok.json, { audio: "audio:Hi Doug", type: "audio/mp4" });
  const bad = await handleApp({ config, method: "POST", path: "/app/speak", body: {}, fetchFn: async () => new Response("{}") });
  assert.equal(bad.status, 400);
});

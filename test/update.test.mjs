import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = new URL("../tools/auto-update.sh", import.meta.url).pathname;
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

// A tiny "GitHub" (bare repo), the Mac's clone of it, and a second clone to push from.
function world({ testsPass = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "edith-update-"));
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, seed]);
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "x", scripts: { test: testsPass ? "true" : "false" } }));
  writeFileSync(join(seed, "a.txt"), "1");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "one");
  git(seed, "push", "-q", "origin", "main");
  const mac = join(dir, "mac");
  execFileSync("git", ["clone", "-q", origin, mac]);
  const marks = join(dir, "marks");
  mkdirSync(marks);
  const env = {
    ...process.env,
    EDITH_REPO: mac,
    EDITH_UPDATE_LOG: join(dir, "update.log"),
    EDITH_SKIP_INSTALL: "1",
    EDITH_RESTART_BRIDGE: `touch ${join(marks, "bridge")}`,
    EDITH_RESTART_GATEWAY: `touch ${join(marks, "gateway")}`,
    EDITH_ALERT: `touch ${join(marks, "alert")}`,
  };
  const push = (file, text) => {
    mkdirSync(join(seed, file, ".."), { recursive: true });
    writeFileSync(join(seed, file), text);
    git(seed, "add", ".");
    git(seed, "commit", "-qm", `change ${file}`);
    git(seed, "push", "-q", "origin", "main");
  };
  const run = () => { try { execFileSync("bash", [SCRIPT], { env, encoding: "utf8" }); return 0; } catch (e) { return e.status; } };
  const did = (m) => existsSync(join(marks, m));
  const log = () => (existsSync(env.EDITH_UPDATE_LOG) ? readFileSync(env.EDITH_UPDATE_LOG, "utf8") : "");
  return { mac, seed, push, run, did, log };
}

test("nothing new: does nothing", () => {
  const w = world();
  w.run();
  assert.equal(w.did("bridge"), false);
  assert.equal(w.log(), "");
});

test("a new commit is pulled, tested, and the bridge restarted; OpenClaw only when skills change", () => {
  const w = world();
  w.push("a.txt", "2");
  w.run();
  assert.equal(readFileSync(join(w.mac, "a.txt"), "utf8"), "2");
  assert.equal(w.did("bridge"), true);
  assert.equal(w.did("gateway"), false);
  assert.match(w.log(), /tests pass/);
  w.push("skills/edith-x/SKILL.md", "hi");
  w.run();
  assert.equal(w.did("gateway"), true);
});

test("failing tests: alert Doug, restart nothing", () => {
  const w = world({ testsPass: false });
  w.push("a.txt", "2");
  assert.equal(w.run(), 1);
  assert.equal(w.did("bridge"), false);
  assert.equal(w.did("alert"), true);
  assert.match(w.log(), /tests FAILED/);
});

test("never touches another branch or local edits", () => {
  const w = world();
  w.push("a.txt", "2");
  writeFileSync(join(w.mac, "a.txt"), "local edit");
  w.run();
  assert.equal(readFileSync(join(w.mac, "a.txt"), "utf8"), "local edit");
  assert.match(w.log(), /skip: local edits/);
  git(w.mac, "checkout", "-q", "--", "a.txt");
  git(w.mac, "checkout", "-qb", "work");
  w.run();
  assert.match(w.log(), /skip: on branch work/);
  assert.equal(readFileSync(join(w.mac, "a.txt"), "utf8"), "1");
});

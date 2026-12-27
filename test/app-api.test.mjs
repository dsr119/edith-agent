import { test } from "node:test";
import assert from "node:assert/strict";
import { handleApp } from "../src/app-api.mjs";
import { auditIdle } from "../src/audit.mjs";
import { currentScreen, setScreen } from "../src/screen.mjs";
import { createBridge } from "../bridge/server.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";
import { addProject, addTodo, updateTodo } from "../src/todo.mjs";

test("the glasses app gets open to-dos and today's finished ones, shaped for the app", async () => {
  const config = testConfig();
  const w = fakeWorld();
  const a = await addTodo(config, { title: "Order thumb tape", due: "2026-12-22", important: true, tags: "shop" }, w.fetchFn);
  const b = await addTodo(config, { title: "Call Mike" }, w.fetchFn);
  await updateTodo(config, b.id, { done: true }, w.fetchFn);
  const r = await handleApp({ config, method: "GET", path: "/app/todos", fetchFn: w.fetchFn });
  assert.equal(r.status, 200);
  const [first, second] = r.json.todos;
  assert.deepEqual({ ...first, uid: undefined }, { id: a.id, uid: undefined, title: "Order thumb tape", notes: "", due: "2026-12-22",
    time: null, important: true, tags: ["shop"], project: null, done: false });
  assert.equal(second.title, "Call Mike");
  assert.equal(second.done, true);
});

test("ticking a to-do off from the glasses updates it and is audited", async () => {
  const config = testConfig();
  const w = fakeWorld();
  const a = await addTodo(config, { title: "Restock grips" }, w.fetchFn);
  const r = await handleApp({ config, method: "POST", path: "/app/todos/done", body: { id: a.id, done: true }, fetchFn: w.fetchFn });
  assert.equal(r.status, 200);
  assert.equal(r.json.todo.done, true);
  const back = await handleApp({ config, method: "POST", path: "/app/todos/done", body: { id: a.id, done: false }, fetchFn: w.fetchFn });
  assert.equal(back.json.todo.done, false);
  await auditIdle();
  const rows = w.auditRows().filter((x) => x.source === "todo-app");
  assert.deepEqual(rows.map((x) => x.name), ["todo done", "todo undo"]);
  const missing = await handleApp({ config, method: "POST", path: "/app/todos/done", body: { id: 999 }, fetchFn: w.fetchFn });
  assert.equal(missing.status, 404);
  const bad = await handleApp({ config, method: "POST", path: "/app/todos/done", body: {}, fetchFn: w.fetchFn });
  assert.equal(bad.status, 400);
});

test("edith show sets a screen wish that goes stale after a minute", () => {
  const config = testConfig();
  const t0 = Date.parse("2026-12-20T12:00:00Z");
  assert.match(setScreen(config, "to-do list", null, t0), /to-do list/);
  assert.equal(currentScreen(config, t0 + 5000).screen, "todos");
  assert.equal(currentScreen(config, t0 + 61000).screen, null);
  setScreen(config, "spec", "Austin Smith", t0);
  assert.deepEqual([currentScreen(config, t0).screen, currentScreen(config, t0).arg], ["spec", "Austin Smith"]);
  assert.throws(() => setScreen(config, "spec", "", t0), /whose spec sheet/);
  assert.throws(() => setScreen(config, "weather", null, t0), /Unknown screen/);
});

test("the bridge answers the app with CORS, preflight included, and still checks the code", async () => {
  const config = testConfig();
  const w = fakeWorld();
  await addTodo(config, { title: "Lane oil order" }, w.fetchFn);
  const server = createBridge(config, w.fetchFn).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const pre = await fetch(`${base}/app/todos`, { method: "OPTIONS" });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
    assert.match(pre.headers.get("access-control-allow-headers"), /Authorization/);
    const no = await fetch(`${base}/app/todos`);
    assert.equal(no.status, 401);
    const ok = await fetch(`${base}/app/todos`, { headers: { Authorization: "Bearer glasses" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("access-control-allow-origin"), "*");
    assert.equal((await ok.json()).todos[0].title, "Lane oil order");
  } finally {
    server.close();
  }
});

test("the glasses board: projects by column with their tasks, loose tasks apart, and cards move", async () => {
  const config = testConfig();
  const w = fakeWorld();
  const site = await addProject(config, { title: "Proshop Website", status: "todo" }, w.fetchFn);
  const room = await addProject(config, { title: "Clean Room", status: "doing" }, w.fetchFn);
  await addProject(config, { title: "Glasses", status: "backlog" }, w.fetchFn);
  await addTodo(config, { title: "Add a search box", project: "Proshop Website" }, w.fetchFn);
  await addTodo(config, { title: "Clean Car" }, w.fetchFn);
  const r = await handleApp({ config, method: "GET", path: "/app/board", fetchFn: w.fetchFn });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.projects.map((p) => [p.title, p.status]),
    [["Glasses", "backlog"], ["Proshop Website", "todo"], ["Clean Room", "doing"]]);
  assert.deepEqual(r.json.projects[1].tasks.map((t) => t.title), ["Add a search box"]);
  assert.deepEqual(r.json.tasks.map((t) => t.title), ["Clean Car"]);

  const moved = await handleApp({ config, method: "POST", path: "/app/projects/move", body: { id: site.id, status: "doing" }, fetchFn: w.fetchFn });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.project.status, "doing");
  const after = await handleApp({ config, method: "GET", path: "/app/board", fetchFn: w.fetchFn });
  // A moved card lands on top of its new column.
  assert.deepEqual(after.json.projects.filter((p) => p.status === "doing").map((p) => p.id), [site.id, room.id]);
  await auditIdle();
  assert.deepEqual(w.auditRows().filter((x) => x.name === "project move").map((x) => x.output), [`#${site.id}: Proshop Website -> doing`]);

  const bad = await handleApp({ config, method: "POST", path: "/app/projects/move", body: { id: site.id, status: "later" }, fetchFn: w.fetchFn });
  assert.equal(bad.status, 400);
  const missing = await handleApp({ config, method: "POST", path: "/app/projects/move", body: { id: 999, status: "done" }, fetchFn: w.fetchFn });
  assert.equal(missing.status, 404);
});

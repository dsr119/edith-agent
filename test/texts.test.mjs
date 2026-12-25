import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { heardDoug } from "../src/consent.mjs";
import { text } from "../src/imessage.mjs";
import { checkTexts, decodeBody, loadTexts, textsWith, unreadTexts } from "../src/texts.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

// The real thing end to end: a small Messages and Contacts database in Apple's
// layout, copied by the real program, read by the real code.
const home = mkdtempSync(join(tmpdir(), "edith-home-"));
const bin = join(home, "edith-texts");
let built = true;
try { execFileSync("cc", ["-O2", "-o", bin, new URL("../native/edith-texts.c", import.meta.url).pathname, "-lsqlite3"], { stdio: "pipe" }); } catch { built = false; }
const opts = { skip: built ? false : "no C compiler with sqlite3 here" };

const DAY = 86400000;
const NOW = new Date(Math.floor(Date.now() / DAY) * DAY + 17 * 3600000);   // midday in New York, today
const ago = (min) => BigInt(NOW.getTime() - min * 60000 - Date.UTC(2001, 0, 1)) * 1000000n;
const body = (s) => {
  const u = Buffer.from(s);
  const len = u.length < 0x80 ? Buffer.from([u.length]) : Buffer.from([0x81, u.length & 255, u.length >> 8]);
  return Buffer.concat([Buffer.from("\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+", "latin1"), len, u, Buffer.from("\x86\x84\x02iI", "latin1")]);
};

const lib = join(home, "Library");
mkdirSync(join(lib, "Messages"), { recursive: true });
mkdirSync(join(lib, "Application Support/AddressBook/Sources/A-1"), { recursive: true });
const chat = new DatabaseSync(join(lib, "Messages/chat.db"));
chat.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER, date INTEGER, is_from_me INTEGER, is_read INTEGER,
    item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0, service TEXT DEFAULT 'iMessage');
  CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
  CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, chat_identifier TEXT, display_name TEXT, style INTEGER, is_filtered INTEGER);
  CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
  INSERT INTO handle VALUES (1,'+17175550199'),(2,'+17175550123'),(3,'+18885550000');
  INSERT INTO chat VALUES (1,'+17175550199','',45,0),(2,'+17175550123','',45,0),(3,'chat99','League',43,0),(4,'+18885550000','',45,2);`);
const add = (id, chatId, handle, min, { me = 0, read = 0, text = null, blob = null, service = "iMessage", react = 0, file = 0 }) => {
  chat.prepare("INSERT INTO message VALUES (?,?,?,?,?,?,?,?,0,?,?,?)").run(id, `g${id}`, text, blob, handle, ago(min), me, read, react, file, service);
  chat.prepare("INSERT INTO chat_message_join VALUES (?,?)").run(chatId, id);
};
add(1, 1, 1, 60 * 24 * 40, { text: "too old" });
add(2, 1, 1, 50, { text: "Is my ball done?", read: 1 });
add(3, 1, 0, 40, { me: 1, blob: body("Tomorrow") });
const book = new DatabaseSync(join(lib, "Application Support/AddressBook/Sources/A-1/AddressBook-v22.abcddb"));
book.exec(`CREATE TABLE ZABCDRECORD (Z_PK INTEGER, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT);
  CREATE TABLE ZABCDPHONENUMBER (ZOWNER INTEGER, ZFULLNUMBER TEXT); CREATE TABLE ZABCDEMAILADDRESS (ZOWNER INTEGER, ZADDRESS TEXT);
  INSERT INTO ZABCDRECORD VALUES (1,'Mike','Jones',NULL),(2,'Sarah',NULL,NULL);
  INSERT INTO ZABCDPHONENUMBER VALUES (1,'(717) 555-0199'),(2,'717.555.0123');`);
const copy = () => {
  execFileSync(bin, { env: { HOME: home }, stdio: "pipe" });
  utimesSync(join(config.home, "texts.db"), NOW, NOW);
};
const config = testConfig({ home: join(home, ".edith") });
mkdirSync(config.home);
const echo = async (_c, { content }) => JSON.parse(content).map((t) => `${t.from}${t.group ? `@${t.group}` : ""}: ${t.text}`).join(" / ");

test("Apple's serialized text, short and long", () => {
  assert.equal(decodeBody(body("Café $35")), "Café $35");
  assert.equal(decodeBody(body("x".repeat(300))).length, 300);
  assert.equal(decodeBody(null), "");
  assert.equal(decodeBody(Buffer.from("junk")), "");
});

test("copy, names, unread, one person, and who to answer", opts, async () => {
  copy();
  assert.equal(statSync(join(config.home, "texts.db")).mode & 0o777, 0o600);
  assert.equal(await unreadTexts(config, { now: NOW, ask: echo }), "No unread texts.");
  assert.equal(await checkTexts(config, { now: NOW, ask: echo }), null, "the first look only notes where things stand");

  add(4, 1, 1, 10, { blob: body("Need it by 5 today") });
  add(5, 3, 2, 9, { text: "Bowling tonight?" });
  add(6, 4, 3, 8, { text: "You won a prize" });
  add(7, 1, 1, 7, { text: "Loved “Tomorrow”", react: 2000 });
  add(8, 2, 2, 0, { text: "hi" });
  add(9, 2, 0, 30, { me: 1, text: "ok", service: "SMS" });
  copy();
  assert.equal(await unreadTexts(config, { now: NOW, ask: echo }), "Mike Jones: Need it by 5 today / Sarah@League: Bowling tonight? / Sarah: hi");
  assert.equal(await textsWith(config, "mike", { now: NOW, ask: echo }),
    'Mike Jones: Is my ball done? / me: Tomorrow / Mike Jones: Need it by 5 today\n(To reply: edith text "+17175550199")');
  let system;
  await textsWith(config, "Mike", { about: "when does he need it?", now: NOW, ask: async (_c, q) => { system = q.system; return "By 5"; } });
  assert.match(system, /Doug asks: "when does he need it\?"/);
  assert.match(await textsWith(config, "league", { now: NOW, ask: echo }), /you can't reply/);
  assert.match(await textsWith(config, "Zed", { now: NOW, ask: echo }), /No texts with Zed/);
  assert.match(await unreadTexts(config, { now: NOW, ask: async () => { throw new Error("offline"); } }), /^3 unread from Mike Jones, League, Sarah/);
  assert.equal((await loadTexts(config, new Date(NOW.getTime() + 10 * 60000))).stale, true);
});

test("only important ones alert, once, and a failure is tried again", opts, async () => {
  const got = [];
  const w = fakeWorld({ ntfy: (b) => { got.push(b); return {}; } });
  let asked;
  const ask = async (_c, { content }) => { asked = JSON.parse(content).texts; return JSON.stringify({ texts: asked.map((t) => ({ id: t.id, important: t.id === 4, gist: "needs his ball by 5", todo: "" })) }); };
  await assert.rejects(checkTexts(config, { now: NOW, fetchFn: w.fetchFn, ask: async () => { throw new Error("offline"); } }), /offline/);
  const quiet = new Date(NOW.getTime() + 13 * 3600000);
  assert.equal(await checkTexts(config, { now: quiet, fetchFn: w.fetchFn, ask }), null, "not at night");
  assert.equal(await checkTexts({ ...config, alerts: { details: false } }, { now: NOW, fetchFn: w.fetchFn, ask }), "2 new, 1 important");
  assert.deepEqual(got, ['An important text. Say "Hey Even, read my texts".']);
  assert.deepEqual(asked.map((t) => t.id), [4, 5], "not the spam, the reaction, or one that just came in");
  assert.deepEqual(asked[0].before.map((t) => t.text), ["Is my ball done?", "Tomorrow"]);
  assert.equal(await checkTexts(config, { now: NOW, fetchFn: w.fetchFn, ask }), null);
  assert.equal(await checkTexts(config, { now: new Date(NOW.getTime() + 60000), fetchFn: w.fetchFn, ask }), "1 new, 0 important");
});

test("a reply to a number shows the name, and goes back the way they were last reached", opts, async () => {
  const sent = [];
  const noContactsApp = async () => { throw new Error("asked the Contacts app"); };
  assert.match(await text(config, "mike", "Ready", { run: noContactsApp }), /To Mike Jones \(\+17175550199\)/);
  assert.match(await text(config, "Zed", "Ready", { run: noContactsApp }), /can't find Zed/);
  const run = async (_s, args) => { sent.push(args); return "sent"; };
  assert.match(await text(config, "+17175550123", "On my way", { run }), /To Sarah \(\+17175550123\): "On my way"/);
  heardDoug(config, "yes", Date.now() + 5);
  await text(config, "+17175550123", "On my way", { run, yes: true, now: Date.now() + 10 });
  assert.equal(sent[0][2], "iMessage", "her newest was an iMessage");
});

test("a text that asks for something becomes a to-do once, even if Doug already read it", opts, async () => {
  const w = fakeWorld({ ntfy: () => ({}) });
  const todos = () => w.db.prepare("SELECT title, tags, notes FROM todos WHERE deleted_at IS NULL").all();
  let asked;
  const ask = async (_c, { content }) => {
    asked = JSON.parse(content);
    return JSON.stringify({ texts: asked.texts.map((t) => ({ id: t.id, important: false, gist: "",
      todo: /plug/.test(t.text) && !asked.openTodos.includes("Plug Mike's thumb hole") ? "Plug Mike's thumb hole" : "" })) });
  };
  const t0 = new Date(NOW.getTime() + 5 * 60000);
  await checkTexts(config, { now: t0, fetchFn: w.fetchFn, ask });   // catches up on the earlier ones
  add(20, 1, 1, -4, { text: "Can you plug my thumb hole this week?", read: 1 });
  copy();
  assert.equal(await checkTexts(config, { now: t0, fetchFn: w.fetchFn, ask }), "0 new, 0 important, 1 to-do added");
  assert.deepEqual(todos().map((t) => [t.title, t.tags]), [["Plug Mike's thumb hole", '["from-text"]']]);
  assert.match(todos()[0].notes, /^From a text from Mike Jones, /);
  assert.doesNotMatch(todos()[0].notes, /thumb/, "the note doesn't copy the text");

  add(21, 1, 1, -5, { text: "the plug one, not the other ball" });
  copy();
  const t1 = new Date(t0.getTime() + 60000);
  assert.equal(await checkTexts(config, { now: t1, fetchFn: w.fetchFn, ask }), "1 new, 0 important");
  assert.deepEqual(asked.openTodos, ["Plug Mike's thumb hole"]);
  assert.equal(todos().length, 1, "the rest of the conversation adds nothing");
});

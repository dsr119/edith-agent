// The only thing on the Mac that may open Messages (Full Disk Access). It
// copies the last 30 days of texts, and the names in Contacts, into a small
// database in ~/.edith that the rest of EDITH reads. It takes no arguments and
// writes nothing else, so neither OpenClaw nor node needs that permission.
//
// Run by launchd (tools/com.edith.texts-copy.plist): macOS gives a program the
// permissions of whatever started it, so running it by hand doesn't count.
// Build once (docs/mac-setup.md). Building it again means granting it again.
#include <glob.h>
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static sqlite3 *db;

static int run(const char *sql, int required) {
  char *err = NULL;
  if (sqlite3_exec(db, sql, NULL, NULL, &err) == SQLITE_OK) return 1;
  fprintf(stderr, "%s: %s\n", required ? "failed" : "skipped", err ? err : "unknown error");
  sqlite3_free(err);
  if (required) exit(1);
  return 0;
}

static int attach(const char *path, const char *name, const char *mode) {
  char uri[2048];
  // Only spaces occur in these paths; a URI needs them escaped.
  char safe[1800]; size_t n = 0;
  for (const char *p = path; *p && n < sizeof safe - 4; p++) {
    if (strchr(" ?#%", *p)) n += (size_t)snprintf(safe + n, 4, "%%%02X", (unsigned char)*p);
    else safe[n++] = *p;
  }
  safe[n] = 0;
  snprintf(uri, sizeof uri, "file:%s?mode=%s", safe, mode);
  char *sql = sqlite3_mprintf("ATTACH %Q AS %s", uri, name);
  int ok = sqlite3_exec(db, sql, NULL, NULL, NULL) == SQLITE_OK;
  if (!ok) fprintf(stderr, "can't open %s: %s\n", path, sqlite3_errmsg(db));
  sqlite3_free(sql);
  return ok;
}

int main(void) {
  const char *home = getenv("HOME");
  if (!home) return 1;
  char src[1024], out[1024], tmp[1100], books[1024];
  snprintf(src, sizeof src, "%s/Library/Messages/chat.db", home);
  snprintf(out, sizeof out, "%s/.edith/texts.db", home);
  snprintf(tmp, sizeof tmp, "%s.new", out);
  snprintf(books, sizeof books, "%s/Library/Application Support/AddressBook/Sources/*/AddressBook-v22.abcddb", home);

  umask(077);
  unlink(tmp);
  if (sqlite3_open_v2(tmp, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_URI, NULL) != SQLITE_OK) {
    fprintf(stderr, "can't write %s\n", tmp);
    return 1;
  }
  sqlite3_busy_timeout(db, 5000);
  run("PRAGMA journal_mode=OFF", 1);
  if (!attach(src, "m", "ro")) { unlink(tmp); return 1; }

  // date counts nanoseconds from 2001-01-01.
  run("BEGIN;"
      "CREATE TABLE message AS SELECT ROWID AS id, guid, text, attributedBody, handle_id, date, is_from_me, is_read,"
      "  item_type, associated_message_type, cache_has_attachments, service FROM m.message"
      "  WHERE date > (strftime('%s','now','-30 days') - 978307200) * 1000000000;"
      "CREATE TABLE handle AS SELECT ROWID AS id, id AS address FROM m.handle;"
      "CREATE TABLE chat_message AS SELECT chat_id, message_id FROM m.chat_message_join"
      "  WHERE message_id IN (SELECT id FROM message);"
      "CREATE TABLE chat AS SELECT ROWID AS id, chat_identifier, display_name, style, is_filtered FROM m.chat;"
      "CREATE TABLE contact (name TEXT, address TEXT);"
      "COMMIT", 1);
  run("DETACH m", 1);

  glob_t g;
  if (glob(books, 0, NULL, &g) == 0) {
    for (size_t i = 0; i < g.gl_pathc; i++) {
      if (!attach(g.gl_pathv[i], "b", "ro")) continue;
      run("INSERT INTO contact SELECT coalesce(nullif(trim(coalesce(r.ZFIRSTNAME,'')||' '||coalesce(r.ZLASTNAME,'')),''), r.ZORGANIZATION), x.a FROM"
          " (SELECT ZOWNER o, ZFULLNUMBER a FROM b.ZABCDPHONENUMBER UNION ALL SELECT ZOWNER, ZADDRESS FROM b.ZABCDEMAILADDRESS) x"
          " JOIN b.ZABCDRECORD r ON r.Z_PK = x.o WHERE x.a IS NOT NULL", 0);
      run("DETACH b", 0);
    }
    globfree(&g);
  }
  sqlite3_close(db);
  return rename(tmp, out) == 0 ? 0 : 1;
}

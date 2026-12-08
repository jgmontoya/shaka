import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { type PatternsConfig, validateBashCommand } from "../../../src/security/validator";

/**
 * The rules Shaka ships in defaults/system/security/patterns.yaml, checked
 * against real commands. The validator tests use fixtures; these catch a
 * shipped rule that fires on harmless text or misses what it is there for.
 */

const patternsPath = join(import.meta.dir, "../../../defaults/system/security/patterns.yaml");
const patterns = parseYaml(await Bun.file(patternsPath).text()) as PatternsConfig;

describe("shipped SQL destruction rules", () => {
  test.each([
    ['psql -c "TRUNCATE users"', "Table data destruction"],
    [
      "psql app_dev <<SQL\nBEGIN;\ntruncate table public.events;\nCOMMIT;\nSQL",
      "Table data destruction",
    ],
    ["mysql -e 'DROP TABLE IF EXISTS sessions' app", "Table destruction"],
    ["psql -c 'DROP DATABASE app_test'", "Database destruction"],
    [
      "bin/rails runner 'ActiveRecord::Base.connection.execute(\"TRUNCATE jobs\")'",
      "Table data destruction",
    ],
    // Hosted databases and warehouses, where a mistaken statement costs most.
    ["bq query --use_legacy_sql=false 'DROP TABLE analytics.events'", "Table destruction"],
    ['wrangler d1 execute app --command "DROP TABLE sessions"', "Table destruction"],
    ['echo "TRUNCATE TABLE jobs;" | python manage.py dbshell', "Table data destruction"],
  ])("ask before %j", (command, reason) => {
    const result = validateBashCommand(command, patterns);
    expect(result.action).toBe("confirm");
    expect(result.reason).toBe(reason);
  });

  test.each([
    ["truncate -s 0 app.log"],
    ["rg 'truncate' src"],
    ["rg -n 'TRUNCATE|DROP TABLE' docs"],
    ["python3 - <<'PY'\nwith open('out.txt', 'w') as f:\n    f.truncate(0)\nPY"],
    ['sqlite3 app.db "PRAGMA wal_checkpoint(TRUNCATE)"'],
    [
      "git commit -F - <<EOF\nRemove the legacy table\n\nThe migration runs DROP TABLE legacy_users.\nEOF",
    ],
    ["cat > migrate.sql <<EOF\nDROP TABLE legacy_users;\nEOF"],
  ])("leave %j alone", (command) => {
    expect(validateBashCommand(command, patterns).action).toBe("allow");
  });
});

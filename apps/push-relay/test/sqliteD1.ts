import path from "node:path";
import { d1Over, migratedDb, migrationFiles } from "../../worker-common/test/sqliteD1";

/** This Worker's D1: every migration in `../migrations`, and the triggers the deploy applies after them. */
export const openMigratedDb = migratedDb([
  ...migrationFiles(path.join(__dirname, "../migrations")),
  path.join(__dirname, "../schema/attention_triggers.sql"),
]);
export const sqliteD1 = () => d1Over(openMigratedDb());

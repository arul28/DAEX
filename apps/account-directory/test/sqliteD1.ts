import path from "node:path";
import { d1Over, migratedDb, migrationFiles } from "../../worker-common/test/sqliteD1";

/** This Worker's D1: every migration in `../migrations` on the real engine. */
export const openMigratedMemoryDb = migratedDb(migrationFiles(path.join(__dirname, "../migrations")));
export const sqliteD1 = () => d1Over(openMigratedMemoryDb());

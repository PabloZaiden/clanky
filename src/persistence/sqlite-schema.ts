import type { Database } from "bun:sqlite";
import { initializeSqliteAccounts } from "./accounts/sqlite-store";
import { createBaseSchema } from "./base-schema";
import { assertSchemaBaseline, runMigrations } from "./migrations";
import { assertSchemaInventory } from "./schema-inventory";

export function initializeSqliteSchema(database: Database, seed?: (database: Database) => void): void {
  assertSchemaBaseline(database);
  createBaseSchema(database);
  if (seed) database.transaction(() => seed(database))();
  runMigrations(database);
  initializeSqliteAccounts(database);
  assertSchemaInventory(database);
}

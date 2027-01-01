import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(THIS_DIR, '../../migrations');

function extractAlteredTables(sql: string): string[] {
  const tables = new Set<string>();
  const re = /\bALTER\s+TABLE\s+[`"\[]?([a-zA-Z0-9_]+)[`"\]]?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    tables.add(m[1]!.toLowerCase());
  }
  return Array.from(tables);
}

function extractDeclaredIndexes(sql: string): Set<string> {
  const names = new Set<string>();
  const re = /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"\[]?([a-zA-Z0-9_]+)[`"\]]?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    names.add(m[1]!.toLowerCase());
  }
  return names;
}

function extractDeclaredTriggers(sql: string): Set<string> {
  const names = new Set<string>();
  const re = /\bCREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"\[]?([a-zA-Z0-9_]+)[`"\]]?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    names.add(m[1]!.toLowerCase());
  }
  return names;
}

function checkMigrationRestatesAlteredTableObjects(priorSqls: readonly string[], candidateSql: string): string[] {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const s of priorSqls) {
    db.exec(s);
  }

  const alteredTables = extractAlteredTables(candidateSql);
  const declaredIndexes = extractDeclaredIndexes(candidateSql);
  const declaredTriggers = extractDeclaredTriggers(candidateSql);
  const missing: string[] = [];

  for (const table of alteredTables) {
    const existingIndexes = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'index' AND lower(tbl_name) = ?1 AND sql IS NOT NULL`
      )
      .all(table) as Array<{ name: string }>;
    for (const idx of existingIndexes) {
      if (!declaredIndexes.has(idx.name.toLowerCase())) {
        missing.push(`index:${table}.${idx.name}`);
      }
    }

    const existingTriggers = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'trigger' AND lower(tbl_name) = ?1 AND sql IS NOT NULL`
      )
      .all(table) as Array<{ name: string }>;
    for (const trg of existingTriggers) {
      if (!declaredTriggers.has(trg.name.toLowerCase())) {
        missing.push(`trigger:${table}.${trg.name}`);
      }
    }
  }

  db.close();
  return missing;
}

test('Incremental Core migrations (0020+) that ALTER an existing table restate all prior indexes and triggers', () => {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const sqlByFile = files.map((f) => ({
    name: f,
    sql: fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'),
  }));

  let checkedCount = 0;
  for (let i = 0; i < sqlByFile.length; i += 1) {
    const entry = sqlByFile[i]!;
    const prefixMatch = /^(\d{4})_/.exec(entry.name);
    if (!prefixMatch || Number(prefixMatch[1]) < 20) continue;

    checkedCount += 1;
    const priorSqls = sqlByFile.slice(0, i).map((x) => x.sql);
    const missing = checkMigrationRestatesAlteredTableObjects(priorSqls, entry.sql);
    assert.deepEqual(
      missing,
      [],
      `Migration ${entry.name} alters an existing table without restating its prior indexes/triggers: ${missing.join(', ')}`
    );
  }
  assert.ok(checkedCount >= 1, 'Expected at least migration 0020+ to be checked');
});

test('Migration guard fails when a new migration alters an existing table without restating its older indexes or triggers', () => {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && Number(/^(\d{4})_/.exec(f)?.[1] ?? 9999) < 20)
    .sort();
  const priorSqls = files.map((f) => fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));

  // Missing older indexes on wb_operation_journal
  const badIndexMig = `ALTER TABLE \`wb_operation_journal\` ADD COLUMN \`extra_col\` text;`;
  const missingIdx = checkMigrationRestatesAlteredTableObjects(priorSqls, badIndexMig);
  assert.ok(missingIdx.includes('index:wb_operation_journal.idx_wb_op_journal_lock'));
  assert.ok(missingIdx.includes('index:wb_operation_journal.idx_wb_op_journal_target'));
  assert.ok(missingIdx.includes('index:wb_operation_journal.uq_wb_op_journal_active_lock'));

  // Missing older trigger on wb_signing_keys
  const badTriggerMig = `ALTER TABLE \`wb_signing_keys\` ADD COLUMN \`extra_col\` text;`;
  const missingTrg = checkMigrationRestatesAlteredTableObjects(priorSqls, badTriggerMig);
  assert.ok(missingTrg.includes('trigger:wb_signing_keys.trg_wb_signing_keys_no_unrevoke'));
});

#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const pg = require('pg');

const TARGET_DATABASE_URL = process.env.DATABASE_URL || 'postgresql://localhost/cecelia';
const SOURCE_DATABASE_URL = process.env.SOURCE_DATABASE_URL || TARGET_DATABASE_URL;
const SCAN_REPO_ROOT = path.resolve(process.env.SCAN_REPO_ROOT || path.resolve(__dirname, '../..'));
const SCAN_REPO_NAME = process.env.SCAN_REPO_NAME || 'cecelia';
const SCANNER_VERSION = 'db-schema-v2';

function stableTableName(schema, table) {
  return schema === 'public' ? table : `${schema}.${table}`;
}

async function readSchema(sourcePool) {
  const { rows: tables } = await sourcePool.query(
    `SELECT table_schema, table_name
       FROM information_schema.tables
      WHERE table_type='BASE TABLE'
        AND table_schema NOT IN ('pg_catalog','information_schema')
      ORDER BY table_schema, table_name`,
  );
  // 只接纳源连接可见的基表。分组键保留 schema，避免同名表或含点的标识符串表。
  const facts = new Map();
  const key = (schema, table) => JSON.stringify([schema, table]);
  for (const { table_schema: schema, table_name: table } of tables) {
    facts.set(key(schema, table), {
      table_name: stableTableName(schema, table),
      columns: [], indexes: [], foreign_keys: [], area: schema,
    });
  }

  async function collect(field, sql) {
    const { rows } = await sourcePool.query(sql);
    for (const { table_schema, table_name, ...item } of rows) {
      facts.get(key(table_schema, table_name))?.[field].push(item);
    }
  }

  await collect('columns', `
    WITH pk AS (
      SELECT k.table_schema, k.table_name, k.column_name
        FROM information_schema.key_column_usage k
        JOIN information_schema.table_constraints tc
          USING (constraint_schema, constraint_name, table_schema, table_name)
       WHERE tc.constraint_type='PRIMARY KEY'
    )
    SELECT c.table_schema, c.table_name, c.column_name AS name, c.data_type AS type,
           c.is_nullable='YES' AS nullable, c.column_default AS default_val,
           pk.column_name IS NOT NULL AS primary_key
      FROM information_schema.columns c
      LEFT JOIN pk USING (table_schema, table_name, column_name)
     WHERE c.table_schema NOT IN ('pg_catalog','information_schema')
     ORDER BY c.table_schema, c.table_name, c.ordinal_position`);
  await collect('indexes', `
    SELECT schemaname AS table_schema, tablename AS table_name,
           indexname AS name, indexdef AS def, indexdef LIKE '%UNIQUE%' AS "unique"
      FROM pg_indexes
     WHERE schemaname NOT IN ('pg_catalog','information_schema')
     ORDER BY schemaname, tablename, indexname`);
  // 同一 schema 可有多个同名外键。按来源表及约束定位，再按序号配对复合键。
  await collect('foreign_keys', `
    SELECT k.table_schema, k.table_name, k.column_name AS col,
           ns.nspname || '.' || target.relname AS ref_table, a.attname AS ref_col
      FROM information_schema.key_column_usage k
      JOIN information_schema.table_constraints tc
        USING (constraint_schema, constraint_name, table_schema, table_name)
      JOIN pg_namespace src ON src.nspname=k.table_schema
      JOIN pg_class t ON t.relnamespace=src.oid AND t.relname=k.table_name
      JOIN pg_constraint fk ON fk.conrelid=t.oid AND fk.conname=k.constraint_name AND fk.contype='f'
      JOIN pg_class target ON target.oid=fk.confrelid
      JOIN pg_namespace ns ON ns.oid=target.relnamespace
      JOIN pg_attribute a ON a.attrelid=target.oid AND a.attnum=fk.confkey[k.ordinal_position]
     WHERE tc.constraint_type='FOREIGN KEY' AND pg_has_role(target.relowner, 'USAGE')
     ORDER BY k.table_schema, k.table_name, k.constraint_name, k.ordinal_position`);
  return [...facts.values()];
}

async function main() {
  if (!fs.existsSync(SCAN_REPO_ROOT)) throw new Error(`scanner root 不存在: ${SCAN_REPO_ROOT}`);
  const [{ replaceFactSnapshot }, { readGitRevision }] = await Promise.all([
    import('../../packages/brain/src/lib/fact-snapshot-store.js'),
    import('../../packages/brain/src/lib/git-revision.js'),
  ]);
  const targetPool = new pg.Pool({ connectionString: TARGET_DATABASE_URL });
  const sourcePool = new pg.Pool({ connectionString: SOURCE_DATABASE_URL });
  try {
    const facts = await readSchema(sourcePool);
    const sourceRevision = readGitRevision(SCAN_REPO_ROOT);
    await replaceFactSnapshot(targetPool, 'db_schema', {
      repo: SCAN_REPO_NAME,
      sourceRevision,
      scannerVersion: SCANNER_VERSION,
      rows: facts,
    });
    console.log(`db_schema_registry repo=${SCAN_REPO_NAME} rows=${facts.length} revision=${sourceRevision.slice(0, 8)}`);
  } finally {
    await Promise.all([targetPool.end(), sourcePool.end()]);
  }
}

module.exports = { readSchema };
if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });

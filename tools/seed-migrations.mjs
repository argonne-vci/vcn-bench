#!/usr/bin/env node
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Marks all 4 migrations as applied in __drizzle_migrations so runMigrations()
// is a no-op after drizzle-kit push has already applied the schema directly.
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL not set'); process.exit(1); }

const client = new pg.Client({ connectionString: url });
await client.connect();

await client.query(`
  CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
    id SERIAL PRIMARY KEY,
    hash text NOT NULL,
    created_at bigint
  )
`);

const migrations = [
  { hash: 'dd701d5a2435e6b5fbd35fcdb8ba2cf92914774dbe852c9f242b8b56b907d1f3', created_at: 1772562985251 },
  { hash: 'be7dd23bae1e4e02d3ee76f6f983a586987873e7fc8b4d181f9a039f1cbc87d8', created_at: 1773322691804 },
  { hash: '053a1d2c80b50097e3bd71ab0bf60c632e30e9aa2abca1bde634b2fe92d65829', created_at: 1781217299782 },
  { hash: '9db03da47e07a466cba0839ef5988821f82679da78c318c859566769dccf4451', created_at: 1781646086800 },
];

for (const m of migrations) {
  const existing = await client.query('SELECT 1 FROM "__drizzle_migrations" WHERE hash = $1', [m.hash]);
  if (existing.rowCount > 0) {
    console.log(`already recorded: ${m.hash.slice(0, 16)}...`);
    continue;
  }
  await client.query(
    'INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES ($1, $2)',
    [m.hash, m.created_at],
  );
  console.log(`recorded: ${m.hash.slice(0, 16)}...`);
}

await client.end();
console.log('done — all migrations marked applied');

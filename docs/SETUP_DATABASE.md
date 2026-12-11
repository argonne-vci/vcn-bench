# Database Setup: Supabase PostgreSQL

This guide sets up a persistent PostgreSQL database for VCN-BENCH on Supabase's free tier.

By default, VCN-BENCH uses `MemStorage` (in-memory, no `DATABASE_URL` required) for development and testing. Setting `DATABASE_URL` switches it to `DrizzleStorage` (PostgreSQL), which persists runs, users, and organizations across server restarts.

---

## Step 1: Create a Supabase project

1. Go to [supabase.com](https://supabase.com) and sign in or create a free account.
2. Click **New Project**.
3. Choose an organization, set a project name (e.g., `vcn-bench`), and choose a region close to you.
4. Set a strong database password. Save it; you need it in Step 3.
5. Click **Create new project** and wait ~1 minute for provisioning.

---

## Step 2: Navigate to the connection settings

1. In your project dashboard, go to **Settings** (gear icon in the left sidebar).
2. Under the **Database** section, select **Connection string**.
3. In the **Connection pooling** tab, select **Session mode** (port 6543).

---

## Step 3: Copy the connection string

The **Session pooler** connection string box shows something like:

```
postgres://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres
```

Click **Copy**. Replace `[YOUR-PASSWORD]` with the password you set in Step 1 if the placeholder appears.

The connection string should look like:

```
postgres://postgres.abcdefghijklmnop:your-password@aws-0-us-east-1.pooler.supabase.com:6543/postgres
```

---

## Step 4: Create a `.env` file

In the project root, create (or update) a `.env` file with your connection string:

```bash
DATABASE_URL=postgres://postgres.<project-ref>:<your-password>@aws-0-<region>.pooler.supabase.com:6543/postgres
```

Example:

```bash
DATABASE_URL=postgres://postgres.abcdefghijklmnop:supersecretpassword@aws-0-us-east-1.pooler.supabase.com:6543/postgres
```

`.gitignore` lists `.env`, so git won't commit it.

---

## Step 5: Apply the database schema

Run the Drizzle schema push command to create all required tables:

```bash
npm run db:push
```

Expected output:

```
Changes applied:
  - Created table `users`
  - Created table `organizations`
  - Created table `runs`
```

If you see `No changes to apply` once the tables exist, the schema is up to date.

---

## Step 6: Start the server

Start the dev server as usual:

```bash
npm run dev
```

The server detects `DATABASE_URL` at startup and logs:

```
[storage] Using DrizzleStorage (PostgreSQL)
```

Without `DATABASE_URL`, it logs:

```
[storage] Using MemStorage (in-memory)
```

---

## Step 7: Verify persistence

1. Create a user account in the dashboard (or via `POST /api/auth/register`).
2. Run a simulation. It appears in your run history.
3. Stop and restart the server (`Ctrl+C`, then `npm run dev`).
4. Reload the dashboard. Your user account and run history stay intact.

---

## Troubleshooting

### SSL connection errors

Supabase requires SSL. Most clients include `?sslmode=require` in the connection string by default. If you see `SSL SYSCALL error` or `ECONNREFUSED`, add `?sslmode=require` to the string:

```
DATABASE_URL=postgres://...@pooler.supabase.com:6543/postgres?sslmode=require
```

### Connection pool limit exceeded

Supabase free tier allows up to 60 concurrent connections. If you see `too many connections` or `PGPOOL: Max pool size exceeded`:

- Use the **Session pooler** (port 6543, not 5432), the default in this guide.
- The Transaction pooler (port 6543 for some projects) multiplexes more aggressively; if the session pooler fails, try the Transaction pooler connection string.

### Password encoding issues

If your password contains special characters (`@`, `#`, `%`, etc.), URL-encode them. For example:
- `p@ssword` becomes `p%40ssword`
- `p#ssword` becomes `p%23ssword`

Encode the password portion only (between `:` and `@`).

### `db:push` fails with "role does not exist"

Supabase requires connecting as the project's Postgres user. Ensure your connection string uses `postgres.<project-ref>` as the username (not just `postgres`).

### MemStorage vs DrizzleStorage

| Mode | When | Notes |
|------|------|-------|
| `MemStorage` | No `DATABASE_URL` | Data lost on server restart; fine for development |
| `DrizzleStorage` | `DATABASE_URL` set | Data persists; required for production |

Setting `DATABASE_URL` selects the storage backend; no code changes needed.

---

## Local PostgreSQL (alternative)

If you prefer a local database instead of Supabase, install PostgreSQL locally and set:

```bash
DATABASE_URL=postgres://postgres:password@localhost:5432/vcn-bench
```

Create the database first:

```bash
createdb vcn-bench
npm run db:push
```

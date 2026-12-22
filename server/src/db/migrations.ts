/**
 * Path: server/src/db/migrations.ts
 * Used by: server/src/db/state.ts.
 * Purpose: The main database's tables, as an ordered list of changes. A change that has shipped is never edited: add another.
 */

/**
 * A `record` column is one JSON record, checked by its schema on every read and write; the other columns are what a
 * query filters or sorts by. A `sealed` column is encrypted (vault.ts). Everything that belongs to a session goes with
 * its row.
 */
export const MIGRATIONS = [
  `
  -- Account-wide values: the GitHub identity as JSON, and each provider's model key, sealed.
  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value BLOB NOT NULL
  ) STRICT, WITHOUT ROWID;

  -- Signed-in clients, by the hash of their bearer token. The token itself is only ever in the client.
  CREATE TABLE auth_sessions (
    token_hash TEXT PRIMARY KEY,
    github_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;

  -- The app's one-time sign-in codes, by hash. A code's token is made when the code is exchanged.
  CREATE TABLE sign_in_codes (
    code_hash TEXT PRIMARY KEY,
    code_challenge TEXT NOT NULL,
    github_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;

  -- One sealed record per environment: its variables, network secrets and receipts are always read and written together.
  CREATE TABLE environments (
    name TEXT PRIMARY KEY,
    sealed BLOB NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY
  ) STRICT, WITHOUT ROWID;

  -- unsent_order is set while no message names the attachment, and says which of those is oldest.
  CREATE TABLE attachments (
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    record TEXT NOT NULL,
    unsent_order INTEGER,
    PRIMARY KEY (session_id, id)
  ) STRICT, WITHOUT ROWID;
  `,
];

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
  -- Account-wide values: this installation's ID, the GitHub identity as JSON, and each provider's model key, sealed.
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

  -- activity is what the chat list shows from Pi, copied here so that listing opens no session. awake is set while Pi may
  -- have work, so a restart goes on with it. pending_notice is server-written context the next message carries to the
  -- model. sandbox_sync is what was last applied to the session's sandbox. mirrored_entry is the last entry copied into
  -- messages.
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    record TEXT NOT NULL,
    repos TEXT NOT NULL,
    activity TEXT NOT NULL,
    archived_at TEXT AS (record ->> 'archivedAt'),
    updated_at TEXT NOT NULL AS (activity ->> 'updatedAt'),
    awake INTEGER NOT NULL DEFAULT 0,
    sandbox_sync TEXT,
    pending_notice TEXT,
    mirrored_entry INTEGER NOT NULL DEFAULT 0
  ) STRICT, WITHOUT ROWID;

  -- What the user and the agent said in each session's active conversation, copied from Pi for search.
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    entry INTEGER NOT NULL,
    text TEXT NOT NULL,
    UNIQUE (session_id, entry)
  ) STRICT;

  -- Trigrams, so a word is found inside a longer one and in languages without spaces.
  CREATE VIRTUAL TABLE messages_fts USING fts5 (text, content = 'messages', content_rowid = 'id', tokenize = 'trigram');

  CREATE TRIGGER messages_added AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
  END;

  CREATE TRIGGER messages_removed AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;

  -- What a client or the server asked of a session, each once: an operation ID names one message, cancellation or
  -- rewind. The highest seq of a kind in a conversation is its current one.
  CREATE TABLE operations (
    seq INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('message', 'cancel', 'rewind')),
    conversation_id TEXT NOT NULL,
    record TEXT NOT NULL,
    UNIQUE (session_id, id)
  ) STRICT;

  CREATE INDEX operations_current ON operations (session_id, kind, conversation_id, seq);

  -- The shell commands of tool calls, by Pi task. ended is the supervisor's last report of one that exited.
  CREATE TABLE commands (
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL,
    open INTEGER NOT NULL,
    record TEXT NOT NULL,
    ended TEXT,
    PRIMARY KEY (session_id, task_id)
  ) STRICT, WITHOUT ROWID;

  CREATE INDEX commands_open ON commands (session_id) WHERE open;

  CREATE TABLE background_commands (
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (session_id, id)
  ) STRICT, WITHOUT ROWID;

  -- What the agent asked of the user (questions and secret requests), in the order it asked. owed is set while the
  -- outcome has not reached the agent.
  CREATE TABLE follow_ups (
    seq INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('question', 'secret')),
    id TEXT NOT NULL,
    record TEXT NOT NULL,
    owed INTEGER NOT NULL,
    UNIQUE (session_id, id)
  ) STRICT;

  -- The tables below outlive their session. A creation is kept so that a late retry of one whose session was deleted
  -- since (deleted_at) can't make it again.
  CREATE TABLE creations (
    operation_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE,
    record TEXT NOT NULL,
    deleted_at TEXT
  ) STRICT, WITHOUT ROWID;

  -- The one creation that replaces each deleted sandbox.
  CREATE TABLE replacements (
    old_workspace_id TEXT PRIMARY KEY,
    record TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  -- Workspaces that may have a sandbox but no row in workspaces yet, and since when they have held a slot for it.
  CREATE TABLE provisioning (
    workspace_id TEXT PRIMARY KEY,
    since INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;

  -- Every sandbox ever made, never removed, so a sandbox at the provider with no row here is known to be an orphan.
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL AS (record ->> 'sessionId'),
    sandbox_id TEXT NOT NULL AS (record ->> 'sandboxId'),
    state TEXT NOT NULL AS (record ->> 'state'),
    record TEXT NOT NULL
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

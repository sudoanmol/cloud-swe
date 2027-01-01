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

  -- activity is what the chat list shows, kept here so that listing reads one row a chat. usage_json is what the chat has
  -- spent. guidance is what its repositories tell the agent. home_repo is the repository picked when the chat was made.
  -- awake is set while the harness may have work, so a restart goes on with it. pending_notice is server-written context
  -- the model gets with its next request. sandbox_sync is what was last applied to the chat's sandbox. The parent, role
  -- and push_allowed are for a chat another made, and owes_report is set while its parent waits to hear from it. One that
  -- works in its parent's sandbox (role 'subagent') leaves its own repos, guidance and sandbox_sync unused.
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    parent_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
    role TEXT NOT NULL DEFAULT 'main',
    push_allowed INTEGER NOT NULL DEFAULT 1,
    owes_report INTEGER NOT NULL DEFAULT 0,
    record TEXT NOT NULL,
    repos TEXT NOT NULL,
    guidance TEXT,
    home_repo TEXT,
    activity TEXT NOT NULL,
    usage_json TEXT NOT NULL,
    archived_at TEXT AS (record ->> 'archivedAt'),
    updated_at TEXT NOT NULL AS (activity ->> 'updatedAt'),
    awake INTEGER NOT NULL DEFAULT 0,
    sandbox_sync TEXT,
    pending_notice TEXT
  ) STRICT, WITHOUT ROWID;

  CREATE INDEX sessions_parent ON sessions (parent_session_id) WHERE parent_session_id IS NOT NULL;

  -- A rewind starts a new conversation that shares its parent's entries up to and including forked_after_entry_id. The model and effort are read before every model request. folded_at is the newest entry when what the model reads of old output last changed.
  CREATE TABLE conversations (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    parent_conversation_id INTEGER REFERENCES conversations (id) ON DELETE CASCADE,
    forked_after_entry_id INTEGER,
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    effort TEXT NOT NULL,
    folded_at INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX conversations_session ON conversations (session_id, id);

  -- The transcript, only ever added to. Only a tool_result names the call it answers: a call ID alone can come again in a
  -- later message. folded_text is what the model reads in place of an old tool output. search_text is what the user or
  -- the agent said, without secrets, on entries of the active conversation only.
  CREATE TABLE entries (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('user', 'assistant', 'tool_result', 'compaction', 'notice')),
    assistant_entry_id INTEGER,
    tool_call_id TEXT,
    content_json TEXT NOT NULL,
    model_meta_json TEXT,
    usage_json TEXT,
    folded_text TEXT,
    search_text TEXT,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX entries_conv ON entries (conversation_id, id);
  CREATE INDEX entries_session ON entries (session_id, id);

  CREATE UNIQUE INDEX entries_result ON entries (conversation_id, assistant_entry_id, tool_call_id)
    WHERE kind = 'tool_result';

  -- Trigrams, so a word is found inside a longer one and in languages without spaces.
  CREATE VIRTUAL TABLE entries_fts USING fts5 (
    search_text, content = 'entries', content_rowid = 'id', tokenize = 'trigram'
  );

  CREATE TRIGGER entries_fts_insert AFTER INSERT ON entries WHEN new.search_text IS NOT NULL BEGIN
    INSERT INTO entries_fts (rowid, search_text) VALUES (new.id, new.search_text);
  END;

  CREATE TRIGGER entries_fts_delete AFTER DELETE ON entries WHEN old.search_text IS NOT NULL BEGIN
    INSERT INTO entries_fts (entries_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
  END;

  -- A rewind sets search_text to NULL. Without this the old words would stay in the index for good.
  CREATE TRIGGER entries_fts_update AFTER UPDATE OF search_text ON entries BEGIN
    INSERT INTO entries_fts (entries_fts, rowid, search_text)
      SELECT 'delete', old.id, old.search_text WHERE old.search_text IS NOT NULL;
    INSERT INTO entries_fts (rowid, search_text)
      SELECT new.id, new.search_text WHERE new.search_text IS NOT NULL;
  END;

  -- Every message to the model, once per operation ID. sender_json says who it is from, and holds what only the agent
  -- reads around its text. The running ones are the current run, and share its fate. hop_count is 0 for a person's, and
  -- for another chat's how many steps it is from one. The retry columns, on a run's first input, say how often its model
  -- request has failed and when it is tried again; error_json says why it did.
  CREATE TABLE inputs (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    operation_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('reject', 'steer', 'followUp')),
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'cancelled', 'failed')),
    sender_json TEXT NOT NULL,
    hop_count INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    placed_entry_id INTEGER REFERENCES entries (id) ON DELETE SET NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    retry_at TEXT,
    error_json TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (session_id, operation_id)
  ) STRICT;

  CREATE INDEX inputs_status ON inputs (conversation_id, status, id);
  CREATE INDEX inputs_placed ON inputs (conversation_id, placed_entry_id) WHERE placed_entry_id IS NOT NULL;
  -- The deletion of an entry looks for the input that names it.
  CREATE INDEX inputs_entry ON inputs (placed_entry_id) WHERE placed_entry_id IS NOT NULL;

  -- What a client asked of a session besides a message, each once. The highest seq of a kind in a conversation is its
  -- current one. An operation ID is new in both this table and inputs.
  CREATE TABLE operations (
    seq INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cancel', 'rewind')),
    conversation_id INTEGER NOT NULL,
    record TEXT NOT NULL,
    UNIQUE (session_id, id)
  ) STRICT;

  CREATE INDEX operations_current ON operations (session_id, kind, conversation_id, seq);

  -- The shell commands of tool calls, by the message that made the call. ended is the supervisor's last report of one
  -- that exited.
  CREATE TABLE commands (
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    assistant_entry_id INTEGER NOT NULL,
    tool_call_id TEXT NOT NULL,
    open INTEGER NOT NULL,
    record TEXT NOT NULL,
    ended TEXT,
    PRIMARY KEY (session_id, assistant_entry_id, tool_call_id)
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

  -- What chats send each other, taken in once: a row is marked in the write that admits its message. The call is the
  -- parent's that waits for a report. A report is held until the subagent's commits were brought to its parent
  -- (git/handover.ts). A stop drops what is still on its way.
  CREATE TABLE thread_deliveries (
    id INTEGER PRIMARY KEY,
    operation_id TEXT NOT NULL UNIQUE,
    from_session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    to_session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('task', 'message', 'report', 'command')),
    mode TEXT NOT NULL CHECK (mode IN ('steer', 'followUp')),
    hop_count INTEGER NOT NULL,
    sender_json TEXT NOT NULL,
    text TEXT NOT NULL,
    call_entry_id INTEGER,
    call_id TEXT,
    command_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('held', 'pending', 'delivered', 'dropped')),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX thread_deliveries_to ON thread_deliveries (to_session_id, status, id);
  CREATE INDEX thread_deliveries_from ON thread_deliveries (from_session_id, kind, id);

  -- The account's MCP servers. sealed holds how to reach one and its OAuth grant: an address can hold a key too. id is
  -- new with each configuration, so what was still under way for an old one never lands in the new. tools is what the
  -- server offered when it was last asked, or NULL.
  CREATE TABLE mcp_servers (
    name TEXT PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    sealed BLOB NOT NULL,
    tools TEXT,
    updated_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  -- The whole of an MCP tool's answer that was too long for the model, which reads on in it by its ID.
  CREATE TABLE mcp_answers (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    text TEXT NOT NULL
  ) STRICT;

  CREATE INDEX mcp_answers_session ON mcp_answers (session_id);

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

  -- Workspaces that may have a sandbox but no row in workspaces yet: since when, and where it
  -- was asked for.
  CREATE TABLE provisioning (
    workspace_id TEXT PRIMARY KEY,
    since INTEGER NOT NULL,
    provider TEXT NOT NULL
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
  `
  DROP TABLE sign_in_codes;
  `,
  `
  UPDATE sessions SET record =
    json_insert(json_remove(record, '$.archivedAt'), '$.settledAt', record ->> 'archivedAt');

  ALTER TABLE sessions DROP COLUMN archived_at;
  ALTER TABLE sessions ADD COLUMN settled_at TEXT AS (record ->> 'settledAt');
  `,
  `
  -- Files the person attached that no message names yet (attachments/uploads.ts). They are of no chat. created_at is in
  -- milliseconds.
  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    record TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;

  DELETE FROM attachments WHERE unsent_order IS NOT NULL;
  ALTER TABLE attachments DROP COLUMN unsent_order;
  -- The workspace whose sandbox has the file, as far as is known (attachments/placing.ts).
  ALTER TABLE attachments ADD COLUMN placed_in TEXT;

  -- Images had no name, and a message kept only their type. What a tool returned is named by no message.
  UPDATE attachments SET record = json_set(json_remove(record, '$.sent'), '$.name', (
    SELECT 'image.' || replace(substr(
      coalesce(attachments.record ->> '$.original.mediaType', attachments.record ->> '$.model.mediaType'), 7
    ), 'jpeg', 'jpg') FROM (
      SELECT value FROM entries, json_each(entries.content_json, '$.attachments')
        WHERE entries.session_id = attachments.session_id AND entries.kind = 'user'
      UNION ALL
      SELECT value FROM inputs, json_each(inputs.attachments_json) WHERE inputs.session_id = attachments.session_id
    ) AS sent WHERE sent.value ->> 'id' = attachments.id LIMIT 1
  ));

  UPDATE entries SET content_json = json_set(content_json, '$.attachments', json((
    SELECT json_group_array(json_object(
      'id', item.value ->> 'id', 'kind', 'image', 'name', file.record ->> 'name',
      'mediaType', coalesce(file.record ->> '$.original.mediaType', file.record ->> '$.model.mediaType'),
      'bytes', coalesce(file.record ->> '$.original.bytes', file.record ->> '$.model.bytes')
    ) ORDER BY item.key)
    FROM json_each(entries.content_json, '$.attachments') AS item
    JOIN attachments AS file ON file.session_id = entries.session_id AND file.id = item.value ->> 'id'
  ))) WHERE kind = 'user' AND json_array_length(content_json, '$.attachments') > 0;

  UPDATE inputs SET attachments_json = (
    SELECT json_group_array(json_object(
      'id', item.value ->> 'id', 'kind', 'image', 'name', file.record ->> 'name',
      'mediaType', coalesce(file.record ->> '$.original.mediaType', file.record ->> '$.model.mediaType'),
      'bytes', coalesce(file.record ->> '$.original.bytes', file.record ->> '$.model.bytes')
    ) ORDER BY item.key)
    FROM json_each(inputs.attachments_json) AS item
    JOIN attachments AS file ON file.session_id = inputs.session_id AND file.id = item.value ->> 'id'
  ) WHERE json_array_length(attachments_json) > 0;
  `,
];

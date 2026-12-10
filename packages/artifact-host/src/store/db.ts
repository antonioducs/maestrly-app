import { randomBytes } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const EVENT_KINDS = "'device_added', 'access_requested', 'invite_declined', 'comment_added', 'response_submitted'"

/** One row per element of a whiteboard, deleted ones included: a tombstone keeps a late copy from reviving it. */
const BOARD_ELEMENTS = `
CREATE TABLE IF NOT EXISTS board_elements (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  by TEXT NOT NULL CHECK (by IN ('agent', 'person')),
  element_json TEXT NOT NULL,
  PRIMARY KEY (artifact_id, id)
);
CREATE INDEX IF NOT EXISTS board_elements_rev ON board_elements (artifact_id, rev);`

const TAG_COLORS_SQL = "'slate', 'blue', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'orange'"

const ORGANIZATION_TABLES = `
CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS folders_parent ON folders (parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS folders_sibling_name ON folders (COALESCE(parent_id, ''), LOWER(name));
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT 'slate' CHECK (color IN (${TAG_COLORS_SQL})),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tags_name_ci ON tags (LOWER(name));`

const ARTIFACT_TAGS_TABLE = `
CREATE TABLE IF NOT EXISTS artifact_tags (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, tag_id)
);
CREATE INDEX IF NOT EXISTS artifact_tags_tag ON artifact_tags (tag_id);`

const SCHEMA = `
CREATE TABLE IF NOT EXISTS host_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
${ORGANIZATION_TABLES}
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('local', 'device', 'bot')),
  owner_id TEXT NOT NULL,
  workspace_id TEXT,
  conversation_id TEXT,
  conversation_title TEXT,
  current_version INTEGER NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'people', 'link')),
  link_expires_at INTEGER,
  access_code_hash TEXT,
  comments_enabled INTEGER NOT NULL DEFAULT 1,
  responses_enabled INTEGER NOT NULL DEFAULT 1,
  versions_visible INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'whiteboard')),
  board_revision INTEGER NOT NULL DEFAULT 0,
  board_editors TEXT NOT NULL DEFAULT 'owner' CHECK (board_editors IN ('owner', 'people')),
  folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS artifacts_workspace ON artifacts (workspace_id, updated_at);
CREATE INDEX IF NOT EXISTS artifacts_conversation ON artifacts (conversation_id, updated_at);
CREATE TABLE IF NOT EXISTS versions (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  entry TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL CHECK (created_by IN ('agent', 'owner')),
  file_count INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, number)
);
CREATE TABLE IF NOT EXISTS version_files (
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  PRIMARY KEY (artifact_id, version, path),
  FOREIGN KEY (artifact_id, version) REFERENCES versions(artifact_id, number) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS version_files_blob ON version_files (sha256);
CREATE TABLE IF NOT EXISTS thumbnails (
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, version),
  FOREIGN KEY (artifact_id, version) REFERENCES versions(artifact_id, number) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS thumbnails_blob ON thumbnails (sha256);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  principal_id TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_artifact ON sessions (artifact_id);
CREATE INDEX IF NOT EXISTS sessions_principal ON sessions (principal_id);
CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('invited', 'approved', 'guest')),
  name TEXT NOT NULL DEFAULT '',
  invite_token_hash TEXT UNIQUE,
  invite_expires_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS principals_artifact ON principals (artifact_id);
CREATE TABLE IF NOT EXISTS access_requests (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  browser_secret_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  principal_id TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS access_requests_artifact ON access_requests (artifact_id, status);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (${EVENT_KINDS})),
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  seen_at INTEGER
);
CREATE INDEX IF NOT EXISTS events_unseen ON events (artifact_id, seen_at);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  parent_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('owner', 'agent', 'invited', 'approved', 'guest')),
  principal_id TEXT,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  anchor_json TEXT,
  suggestion_json TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS comments_artifact ON comments (artifact_id, created_at);
CREATE TABLE IF NOT EXISTS responses (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  respondent TEXT,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('owner', 'invited', 'approved', 'guest')),
  author_name TEXT NOT NULL,
  version INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (artifact_id, respondent)
);
CREATE TABLE IF NOT EXISTS owner_tickets (
  token_hash TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
${BOARD_ELEMENTS}
${ARTIFACT_TAGS_TABLE}`

/** Bumped with every change that tables created by an earlier build need applied through `MIGRATIONS`. */
export const SCHEMA_VERSION = 6

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column)

/** What brings tables created at version N - 1 to N. A new database is created current by `SCHEMA`. */
const MIGRATIONS: Record<number, string | ((db: DatabaseSync) => void)> = {
  // Responses can be turned off per artifact, and a new one is an event for the owner.
  2: `
ALTER TABLE artifacts ADD COLUMN responses_enabled INTEGER NOT NULL DEFAULT 1;
CREATE TABLE events_next (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (${EVENT_KINDS})),
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  seen_at INTEGER
);
INSERT INTO events_next (id, artifact_id, kind, data_json, created_at, seen_at)
  SELECT id, artifact_id, kind, data_json, created_at, seen_at FROM events;
DROP TABLE events;
ALTER TABLE events_next RENAME TO events;
CREATE INDEX IF NOT EXISTS events_unseen ON events (artifact_id, seen_at);`,
  // Whiteboards: an artifact's kind, its board's revision, and whether the people it is shared with may edit it.
  3: `
ALTER TABLE artifacts ADD COLUMN kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'whiteboard'));
ALTER TABLE artifacts ADD COLUMN board_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE artifacts ADD COLUMN board_editors TEXT NOT NULL DEFAULT 'owner' CHECK (board_editors IN ('owner', 'people'));
${BOARD_ELEMENTS}`,
  // Earlier versions and their comments are hidden from people the artifact is shared with by default.
  4: `
ALTER TABLE artifacts ADD COLUMN versions_visible INTEGER NOT NULL DEFAULT 0;`,
  // Comments on design prototypes can carry a structured token suggestion.
  5: (db) => {
    if (!hasColumn(db, 'comments', 'suggestion_json')) db.exec('ALTER TABLE comments ADD COLUMN suggestion_json TEXT;')
  },
  // Nested folders and colored tags organize artifacts across desktops, bots, and workspaces.
  6: (db) => {
    db.exec(`${ORGANIZATION_TABLES}${ARTIFACT_TAGS_TABLE}`)
    if (!hasColumn(db, 'artifacts', 'folder_id'))
      db.exec('ALTER TABLE artifacts ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL;')
  },
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Opens (or creates) a host database with WAL, foreign keys and the idempotent schema. */
export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  try {
    if (process.platform !== 'win32') chmodSync(file, 0o600)
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    transaction(db, () => {
      db.exec(SCHEMA)
      const row = db.prepare(`SELECT value FROM host_meta WHERE key = 'schema_version'`).get() as
        | { value: string }
        | undefined
      // Without a version, `SCHEMA` has just created every table as this build defines it.
      for (let version = row ? Number(row.value) : SCHEMA_VERSION; version < SCHEMA_VERSION; version++) {
        const step = MIGRATIONS[version + 1]!
        if (typeof step === 'string') db.exec(step)
        else step(db)
      }
      if (hasColumn(db, 'artifacts', 'folder_id'))
        db.exec('CREATE INDEX IF NOT EXISTS artifacts_folder ON artifacts (folder_id, updated_at);')
      // A database from a newer host keeps its version: this build never lowers it.
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
         WHERE CAST(host_meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`
      ).run(String(SCHEMA_VERSION))
      db.prepare('INSERT OR IGNORE INTO host_meta (key, value) VALUES (?, ?)').run(
        'capability_key',
        randomBytes(32).toString('base64')
      )
    })
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

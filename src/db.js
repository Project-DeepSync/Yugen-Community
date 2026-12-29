import { FORUM_SCHEMA } from './forum.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE,
    password_hash TEXT,
    pseudo TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'member',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(provider, provider_user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS works (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_type TEXT NOT NULL,
    source TEXT NOT NULL,
    work_key TEXT NOT NULL,
    canonical_key TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    cover_url TEXT NOT NULL DEFAULT '',
    public_url TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(media_type, source, work_key)
  )`,
  `CREATE TABLE IF NOT EXISTS threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    chapter_key TEXT NOT NULL,
    chapter_title TEXT NOT NULL DEFAULT '',
    chapter_number REAL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(work_id, chapter_key)
  )`,
  `CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
    block_index INTEGER,
    timestamp_sec INTEGER,
    page_number INTEGER,
    body TEXT NOT NULL,
    image_url TEXT NOT NULL DEFAULT '',
    spoiler INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS comment_votes (
    comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    value INTEGER NOT NULL,
    PRIMARY KEY (comment_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS comment_reactions (
    comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    PRIMARY KEY (comment_id, user_id, emoji)
  )`,
  `CREATE TABLE IF NOT EXISTS passage_reactions (
    thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    block_index INTEGER NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    PRIMARY KEY (thread_id, block_index, user_id, emoji)
  )`,
  `CREATE TABLE IF NOT EXISTS quote_cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    work_id INTEGER REFERENCES works(id) ON DELETE SET NULL,
    media_type TEXT NOT NULL DEFAULT 'NOVEL',
    source TEXT NOT NULL DEFAULT '',
    work_title TEXT NOT NULL DEFAULT '',
    author_name TEXT NOT NULL DEFAULT '',
    chapter_title TEXT NOT NULL DEFAULT '',
    cover_url TEXT NOT NULL DEFAULT '',
    quoted_text TEXT NOT NULL,
    template TEXT NOT NULL DEFAULT 'CLASSIC',
    backdrop TEXT NOT NULL DEFAULT 'AUTO',
    font_family TEXT NOT NULL DEFAULT 'SERIF',
    text_align TEXT NOT NULL DEFAULT 'LEFT',
    italic INTEGER NOT NULL DEFAULT 0,
    signature TEXT NOT NULL DEFAULT '',
    spoiler INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS social_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    work_id INTEGER REFERENCES works(id) ON DELETE SET NULL,
    quote_card_id INTEGER REFERENCES quote_cards(id) ON DELETE SET NULL,
    media_type TEXT NOT NULL DEFAULT 'NOVEL',
    text TEXT NOT NULL DEFAULT '',
    quoted_text TEXT NOT NULL DEFAULT '',
    review_text TEXT NOT NULL DEFAULT '',
    image_url TEXT NOT NULL DEFAULT '',
    spoiler INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS social_post_reactions (
    post_id INTEGER NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    PRIMARY KEY (post_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS social_post_votes (
    post_id INTEGER NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    value INTEGER NOT NULL,
    PRIMARY KEY (post_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS social_post_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    spoiler INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT,
    UNIQUE(work_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS follows (
    follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    following_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (follower_id, following_id)
  )`,
  `CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chapter_key TEXT NOT NULL DEFAULT '',
    tag TEXT NOT NULL DEFAULT '',
    position_ms INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_kind TEXT NOT NULL,
    target_id INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mime_type TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_threads_work ON threads(work_id)`,
  `CREATE INDEX IF NOT EXISTS idx_comments_thread ON comments(thread_id, parent_id, block_index)`,
  `CREATE INDEX IF NOT EXISTS idx_posts_created ON social_posts(id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_quotes_user ON quote_cards(user_id, id DESC)`,
];

function toTursoArg(val) {
  if (val === null || val === undefined) return { type: 'null' };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { type: 'integer', value: String(val) } : { type: 'float', value: val };
  }
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return { type: 'blob', base64: Buffer.from(val).toString('base64') };
  }
  return { type: 'text', value: String(val) };
}

function fromTursoVal(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer') return Number(cell.value);
  if (cell.type === 'float') return Number(cell.value);
  if (cell.type === 'blob') return Buffer.from(cell.base64, 'base64');
  return cell.value;
}

function createTursoAdapter(rawUrl, authToken) {
  const endpoint = rawUrl.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '') + '/v2/pipeline';

  async function execute(sql, params = []) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        requests: [
          { type: 'execute', stmt: { sql, args: params.map(toTursoArg) } },
          { type: 'close' },
        ],
      }),
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Turso HTTP ${res.status}: ${txt}`);
    }
    const data = await res.json();
    const first = data.results?.[0];
    if (first?.type === 'error') {
      throw new Error(first.error?.message || 'Turso query error');
    }
    const result = first?.response?.result;
    const cols = (result?.cols || []).map((c) => c.name);
    const rows = (result?.rows || []).map((r) => {
      const obj = {};
      cols.forEach((col, i) => {
        obj[col] = fromTursoVal(r[i]);
      });
      return obj;
    });
    return {
      rows,
      lastInsertRowid: result?.last_insert_rowid ? Number(result.last_insert_rowid) : 0,
      changes: result?.affected_row_count ?? 0,
    };
  }

  return {
    async get(sql, ...params) {
      const r = await execute(sql, params);
      return r.rows[0] || undefined;
    },
    async all(sql, ...params) {
      const r = await execute(sql, params);
      return r.rows;
    },
    async run(sql, ...params) {
      const r = await execute(sql, params);
      return { lastInsertRowid: r.lastInsertRowid, changes: r.changes };
    },
    async exec(sql) {
      await execute(sql, []);
    },
    async close() {},
  };
}

function createSqliteAdapter(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  raw.exec('PRAGMA foreign_keys = ON;');

  return {
    async get(sql, ...params) {
      return raw.prepare(sql).get(...params);
    },
    async all(sql, ...params) {
      return raw.prepare(sql).all(...params);
    },
    async run(sql, ...params) {
      return raw.prepare(sql).run(...params);
    },
    async exec(sql) {
      raw.exec(sql);
    },
    async close() {
      raw.close();
    },
  };
}

export async function openDatabase(dbPath = process.env.DATABASE_PATH || './data/yugen-community.db') {
  const tursoUrl = process.env.TURSO_DATABASE_URL;
  const tursoToken = process.env.TURSO_AUTH_TOKEN;
  const db = dbPath !== ':memory:' && tursoUrl && tursoToken
    ? createTursoAdapter(tursoUrl, tursoToken)
    : createSqliteAdapter(dbPath);

  for (const stmt of [...SCHEMA_STATEMENTS, ...FORUM_SCHEMA]) {
    await db.exec(stmt);
  }
  const dmColumns = await db.all('PRAGMA table_info(direct_messages)');
  if (!dmColumns.some(column => column.name === 'parent_id')) {
    await db.exec('ALTER TABLE direct_messages ADD COLUMN parent_id INTEGER REFERENCES direct_messages(id) ON DELETE SET NULL');
  }
  await db.exec('CREATE INDEX IF NOT EXISTS direct_parent ON direct_messages(parent_id)');
  const quoteColumns = await db.all('PRAGMA table_info(quote_cards)');
  if (!quoteColumns.some(column => column.name === 'blur_radius')) {
    await db.exec('ALTER TABLE quote_cards ADD COLUMN blur_radius REAL NOT NULL DEFAULT 0');
  }
  try {
    await db.exec("ALTER TABLE social_posts ADD COLUMN media_type TEXT NOT NULL DEFAULT 'NOVEL'");
  } catch {
    // Column already exists
  }
  return db;
}

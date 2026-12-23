import { createServer } from 'node:http';
import { URL } from 'node:url';
import {
  exchangeGitHubCode,
  exchangeGoogleCode,
  hashPassword,
  signToken,
  upsertOAuthUser,
  verifyGitHubAccessToken,
  verifyGoogleIdToken,
  verifyPassword,
  verifyToken,
} from './auth.js';

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  });
  res.end(body);
}

function sendRedirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
  }
}

function normalizeUrlPath(raw) {
  if (!raw) return '/';
  return String(raw)
    .replace(/^https?:\/\/[^/]+/i, '')
    .split('#')[0]
    .replace(/\/+$/, '') || '/';
}

function normalizeMediaType(raw) {
  const upper = String(raw || 'NOVEL').trim().toUpperCase();
  if (upper === 'ANIME' || upper === 'MANGA' || upper === 'NOVEL') return upper;
  return 'NOVEL';
}

function formatUser(user) {
  return {
    id: user.id,
    email: user.email || '',
    pseudo: user.pseudo,
    bio: user.bio || '',
    avatarUrl: user.avatar_url || '',
    role: user.role || 'member',
  };
}

function getAuthUser(req, db) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const payload = verifyToken(auth.slice(7).trim());
  if (!payload?.sub) return null;
  return db.prepare('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE id = ?').get(payload.sub) || null;
}

function resolveOrCreateWork(db, { mediaType, source, workKey, canonicalKey, title, coverUrl, publicUrl }) {
  const mt = normalizeMediaType(mediaType);
  const src = String(source || 'yugen').trim().toLowerCase().slice(0, 80) || 'yugen';
  const wk = normalizeUrlPath(workKey || publicUrl || title || 'default');
  const existing = db.prepare(
    'SELECT * FROM works WHERE media_type = ? AND source = ? AND work_key = ?'
  ).get(mt, src, wk);
  if (existing) {
    if ((title && !existing.title) || (coverUrl && !existing.cover_url)) {
      db.prepare('UPDATE works SET title = COALESCE(NULLIF(?, \'\'), title), cover_url = COALESCE(NULLIF(?, \'\'), cover_url) WHERE id = ?')
        .run(title || '', coverUrl || '', existing.id);
    }
    return existing;
  }
  const info = db.prepare(
    'INSERT INTO works (media_type, source, work_key, canonical_key, title, cover_url, public_url) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(mt, src, wk, canonicalKey || '', title || '', coverUrl || '', publicUrl || '');
  return db.prepare('SELECT * FROM works WHERE id = ?').get(info.lastInsertRowid);
}

function resolveOrCreateThread(db, workId, { chapterKey, chapterTitle, chapterNumber }) {
  const ck = normalizeUrlPath(chapterKey || chapterTitle || 'default');
  const existing = db.prepare('SELECT * FROM threads WHERE work_id = ? AND chapter_key = ?').get(workId, ck);
  if (existing) return existing;
  const info = db.prepare(
    'INSERT INTO threads (work_id, chapter_key, chapter_title, chapter_number) VALUES (?, ?, ?, ?)'
  ).run(workId, ck, chapterTitle || '', chapterNumber ?? null);
  return db.prepare('SELECT * FROM threads WHERE id = ?').get(info.lastInsertRowid);
}

function hydrateComment(db, row, viewerId) {
  const author = db.prepare('SELECT id, pseudo, avatar_url FROM users WHERE id = ?').get(row.user_id);
  const voteRow = db.prepare('SELECT COALESCE(SUM(value), 0) AS score FROM comment_votes WHERE comment_id = ?').get(row.id);
  const myVote = viewerId
    ? db.prepare('SELECT value FROM comment_votes WHERE comment_id = ? AND user_id = ?').get(row.id, viewerId)?.value || 0
    : 0;
  const reactionRows = db.prepare(
    'SELECT emoji, COUNT(*) AS count FROM comment_reactions WHERE comment_id = ? GROUP BY emoji'
  ).all(row.id);
  const myReactions = viewerId
    ? db.prepare('SELECT emoji FROM comment_reactions WHERE comment_id = ? AND user_id = ?').all(row.id, viewerId).map((r) => r.emoji)
    : [];

  return {
    id: row.id,
    threadId: row.thread_id,
    userId: row.user_id,
    pseudo: author?.pseudo || 'Reader',
    avatarUrl: author?.avatar_url || '',
    parentId: row.parent_id,
    blockIndex: row.block_index,
    timestampSec: row.timestamp_sec,
    pageNumber: row.page_number,
    body: row.deleted ? '' : row.body,
    imageUrl: row.deleted ? '' : (row.image_url || ''),
    spoiler: Boolean(row.spoiler),
    deleted: Boolean(row.deleted),
    score: voteRow?.score || 0,
    myVote,
    reactions: reactionRows.map((r) => ({ emoji: r.emoji, count: r.count, reacted: myReactions.includes(r.emoji) })),
    createdAt: row.created_at,
    updatedAt: row.updated_at || null,
    replies: [],
  };
}

function formatQuoteCard(row) {
  return {
    id: row.id,
    userId: row.user_id,
    workId: row.work_id,
    mediaType: row.media_type,
    source: row.source,
    workTitle: row.work_title,
    authorName: row.author_name,
    chapterTitle: row.chapter_title,
    coverUrl: row.cover_url,
    quotedText: row.quoted_text,
    template: row.template,
    backdrop: row.backdrop,
    fontFamily: row.font_family,
    textAlign: row.text_align,
    italic: Boolean(row.italic),
    signature: row.signature,
    spoiler: Boolean(row.spoiler),
    createdAt: row.created_at,
  };
}

export function createCommunityServer(db, options = {}) {
  const oauthHandlers = {
    verifyGoogleIdToken: options.verifyGoogleIdToken || verifyGoogleIdToken,
    exchangeGoogleCode: options.exchangeGoogleCode || exchangeGoogleCode,
    verifyGitHubAccessToken: options.verifyGitHubAccessToken || verifyGitHubAccessToken,
    exchangeGitHubCode: options.exchangeGitHubCode || exchangeGitHubCode,
  };

  return createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      });
      return res.end();
    }

    try {
      const baseUrl = `http://${req.headers.host || 'localhost'}`;
      const url = new URL(req.url || '/', baseUrl);
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const method = req.method || 'GET';
      const user = getAuthUser(req, db);

      // Health & server info
      if (method === 'GET' && (path === '/health' || path === '/api/health' || path === '/api/info')) {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'yugen-community-server',
          version: '1.0.0',
          mediaTypes: ['ANIME', 'MANGA', 'NOVEL'],
          universalSources: true,
          authProviders: {
            email: true,
            google: Boolean(process.env.GOOGLE_CLIENT_ID),
            github: Boolean(process.env.GITHUB_CLIENT_ID),
          },
        });
      }

      // --- AUTH: EMAIL REGISTER & LOGIN ---
      if (method === 'POST' && path === '/api/auth/register') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const pseudo = String(body.pseudo || email.split('@')[0] || 'Reader').trim().slice(0, 40);
        if (!email || !email.includes('@')) return sendJson(res, 400, { error: 'Valid email is required.' });
        if (password.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
        const exists = db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email);
        if (exists) return sendJson(res, 409, { error: 'An account with this email already exists.' });
        const info = db.prepare('INSERT INTO users (email, password_hash, pseudo) VALUES (?, ?, ?)')
          .run(email, hashPassword(password), pseudo || 'Reader');
        const created = db.prepare('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE id = ?').get(info.lastInsertRowid);
        return sendJson(res, 201, { token: signToken(created), pseudo: created.pseudo, user: formatUser(created) });
      }

      if (method === 'POST' && path === '/api/auth/login') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const found = db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(email);
        if (!found || !verifyPassword(password, found.password_hash)) {
          return sendJson(res, 401, { error: 'Invalid email or password.' });
        }
        return sendJson(res, 200, { token: signToken(found), pseudo: found.pseudo, user: formatUser(found) });
      }

      // --- AUTH: GOOGLE ---
      if (method === 'POST' && path === '/api/auth/google') {
        const body = await readJsonBody(req);
        const profile = body.idToken
          ? await oauthHandlers.verifyGoogleIdToken(body.idToken)
          : await oauthHandlers.exchangeGoogleCode(body.code, body.redirectUri || `${baseUrl}/api/auth/google/callback`);
        const account = upsertOAuthUser(db, profile);
        return sendJson(res, 200, { token: signToken(account), pseudo: account.pseudo, user: formatUser(account) });
      }

      if (method === 'GET' && path === '/api/auth/google/start') {
        const clientId = process.env.GOOGLE_CLIENT_ID;
        if (!clientId) return sendJson(res, 501, { error: 'Google OAuth is not configured on this server.' });
        const appRedirect = url.searchParams.get('app_redirect') || 'yugen://auth/callback';
        const callbackUrl = process.env.GOOGLE_REDIRECT_URI || `${baseUrl}/api/auth/google/callback`;
        const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', callbackUrl);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', 'openid email profile');
        authUrl.searchParams.set('state', appRedirect);
        return sendRedirect(res, authUrl.toString());
      }

      if (method === 'GET' && path === '/api/auth/google/callback') {
        const code = url.searchParams.get('code');
        const appRedirect = url.searchParams.get('state') || 'yugen://auth/callback';
        if (!code) return sendJson(res, 400, { error: 'Missing Google OAuth code.' });
        const callbackUrl = process.env.GOOGLE_REDIRECT_URI || `${baseUrl}/api/auth/google/callback`;
        const profile = await oauthHandlers.exchangeGoogleCode(code, callbackUrl);
        const account = upsertOAuthUser(db, profile);
        const token = signToken(account);
        const target = new URL(appRedirect);
        target.searchParams.set('token', token);
        target.searchParams.set('pseudo', account.pseudo);
        target.searchParams.set('provider', 'google');
        return sendRedirect(res, target.toString());
      }

      // --- AUTH: GITHUB ---
      if (method === 'POST' && path === '/api/auth/github') {
        const body = await readJsonBody(req);
        const profile = body.accessToken
          ? await oauthHandlers.verifyGitHubAccessToken(body.accessToken)
          : await oauthHandlers.exchangeGitHubCode(body.code, body.redirectUri || `${baseUrl}/api/auth/github/callback`);
        const account = upsertOAuthUser(db, profile);
        return sendJson(res, 200, { token: signToken(account), pseudo: account.pseudo, user: formatUser(account) });
      }

      if (method === 'GET' && path === '/api/auth/github/start') {
        const clientId = process.env.GITHUB_CLIENT_ID;
        if (!clientId) return sendJson(res, 501, { error: 'GitHub OAuth is not configured on this server.' });
        const appRedirect = url.searchParams.get('app_redirect') || 'yugen://auth/callback';
        const callbackUrl = process.env.GITHUB_REDIRECT_URI || `${baseUrl}/api/auth/github/callback`;
        const authUrl = new URL('https://github.com/login/oauth/authorize');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', callbackUrl);
        authUrl.searchParams.set('scope', 'read:user user:email');
        authUrl.searchParams.set('state', appRedirect);
        return sendRedirect(res, authUrl.toString());
      }

      if (method === 'GET' && path === '/api/auth/github/callback') {
        const code = url.searchParams.get('code');
        const appRedirect = url.searchParams.get('state') || 'yugen://auth/callback';
        if (!code) return sendJson(res, 400, { error: 'Missing GitHub OAuth code.' });
        const callbackUrl = process.env.GITHUB_REDIRECT_URI || `${baseUrl}/api/auth/github/callback`;
        const profile = await oauthHandlers.exchangeGitHubCode(code, callbackUrl);
        const account = upsertOAuthUser(db, profile);
        const token = signToken(account);
        const target = new URL(appRedirect);
        target.searchParams.set('token', token);
        target.searchParams.set('pseudo', account.pseudo);
        target.searchParams.set('provider', 'github');
        return sendRedirect(res, target.toString());
      }

      if (method === 'POST' && path === '/api/auth/logout') {
        return sendJson(res, 200, { ok: true });
      }

      // --- UNIVERSAL THREAD RESOLUTION (ALL YUGEN SOURCES + ANIME/MANGA/NOVEL) ---
      if (method === 'POST' && path === '/api/threads/resolve') {
        const body = await readJsonBody(req);
        const work = resolveOrCreateWork(db, {
          mediaType: body.mediaType,
          source: body.source,
          workKey: body.workKey || body.publicUrl,
          canonicalKey: body.canonicalKey,
          title: body.workTitle,
          coverUrl: body.coverUrl,
          publicUrl: body.publicUrl,
        });
        const thread = resolveOrCreateThread(db, work.id, {
          chapterKey: body.chapterKey,
          chapterTitle: body.chapterTitle,
          chapterNumber: body.chapterNumber,
        });
        const count = db.prepare('SELECT COUNT(*) AS c FROM comments WHERE thread_id = ? AND block_index IS NULL').get(thread.id)?.c || 0;
        return sendJson(res, 200, {
          workId: work.id,
          threadId: thread.id,
          mediaType: work.media_type,
          source: work.source,
          commentCount: count,
        });
      }

      // Legacy Novel Realm compatibility endpoints (auto-registering works & chapters!)
      if (method === 'POST' && path === '/api/sheets/lookup') {
        const body = await readJsonBody(req);
        const first = Array.isArray(body.entries) ? body.entries[0] : null;
        if (!first) return sendJson(res, 400, { error: 'Missing entries' });
        const work = resolveOrCreateWork(db, {
          mediaType: 'NOVEL',
          source: first.source || 'yugen',
          workKey: first.address || '/',
          title: first.title || '',
        });
        return sendJson(res, 200, [{ editionId: work.id, source: work.source, address: work.work_key }]);
      }

      if (method === 'POST' && path === '/api/editions/chapters') {
        const body = await readJsonBody(req);
        const editions = Array.isArray(body.editions) ? body.editions : [];
        const results = editions.map((ed) => {
          const rows = db.prepare('SELECT id, chapter_key AS address, chapter_title AS title FROM threads WHERE work_id = ? AND id > ? ORDER BY id ASC LIMIT 200')
            .all(ed.editionId, ed.afterChapterId || 0);
          return { editionId: ed.editionId, chapters: rows, more: rows.length === 200 };
        });
        return sendJson(res, 200, results);
      }

      // --- COMMENTS (THREADS & CHAPTERS ALIAS) ---
      let match;
      if ((match = path.match(/^\/api\/(?:threads|chapters)\/(\d+)\/comments$/))) {
        const threadId = Number(match[1]);
        if (method === 'GET') {
          const page = Math.max(0, Number(url.searchParams.get('page') || 0));
          const size = Math.min(50, Math.max(1, Number(url.searchParams.get('size') || 20)));
          const total = db.prepare(
            'SELECT COUNT(*) AS c FROM comments WHERE thread_id = ? AND parent_id IS NULL AND block_index IS NULL'
          ).get(threadId)?.c || 0;
          const rows = db.prepare(
            'SELECT * FROM comments WHERE thread_id = ? AND parent_id IS NULL AND block_index IS NULL ORDER BY id DESC LIMIT ? OFFSET ?'
          ).all(threadId, size, page * size);
          const content = rows.map((row) => {
            const hydrated = hydrateComment(db, row, user?.id);
            const replies = db.prepare(
              'SELECT * FROM comments WHERE parent_id = ? ORDER BY id ASC'
            ).all(row.id);
            hydrated.replies = replies.map((r) => hydrateComment(db, r, user?.id));
            return hydrated;
          });
          return sendJson(res, 200, { content, totalElements: total, page, size });
        }
        if (method === 'POST') {
          if (!user) return sendJson(res, 401, { error: 'Sign in to post a comment.' });
          const body = await readJsonBody(req);
          const text = String(body.body || '').trim();
          const imageUrl = String(body.imageUrl || '').trim();
          if (!text && !imageUrl) return sendJson(res, 400, { error: 'Comment cannot be empty.' });
          const info = db.prepare(
            'INSERT INTO comments (thread_id, user_id, parent_id, block_index, timestamp_sec, page_number, body, image_url, spoiler) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).run(
            threadId,
            user.id,
            body.parentId ?? null,
            body.blockIndex ?? null,
            body.timestampSec ?? null,
            body.pageNumber ?? null,
            text,
            imageUrl,
            body.spoiler ? 1 : 0,
          );
          const created = db.prepare('SELECT * FROM comments WHERE id = ?').get(info.lastInsertRowid);
          return sendJson(res, 201, hydrateComment(db, created, user.id));
        }
      }

      if ((match = path.match(/^\/api\/comments\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const commentId = Number(match[1]);
        const existing = db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId);
        if (!existing) return sendJson(res, 404, { error: 'Comment not found.' });
        if (existing.user_id !== user.id) return sendJson(res, 403, { error: 'Not allowed.' });
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const text = String(body.body || '').trim();
          if (!text) return sendJson(res, 400, { error: 'Comment cannot be empty.' });
          db.prepare("UPDATE comments SET body = ?, updated_at = datetime('now') WHERE id = ?").run(text, commentId);
          return sendJson(res, 200, hydrateComment(db, db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId), user.id));
        }
        if (method === 'DELETE') {
          db.prepare('UPDATE comments SET deleted = 1, body = \'\' WHERE id = ?').run(commentId);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/comments\/(\d+)\/vote$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const commentId = Number(match[1]);
        const body = await readJsonBody(req);
        const val = Number(body.value || 0);
        if (val === 0) {
          db.prepare('DELETE FROM comment_votes WHERE comment_id = ? AND user_id = ?').run(commentId, user.id);
        } else {
          const clamped = val > 0 ? 1 : -1;
          db.prepare('INSERT OR REPLACE INTO comment_votes (comment_id, user_id, value) VALUES (?, ?, ?)').run(commentId, user.id, clamped);
        }
        const score = db.prepare('SELECT COALESCE(SUM(value), 0) AS s FROM comment_votes WHERE comment_id = ?').get(commentId)?.s || 0;
        return sendJson(res, 200, { score, myVote: val === 0 ? 0 : (val > 0 ? 1 : -1) });
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/comments\/(\d+)\/reactions$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const commentId = Number(match[1]);
        const body = await readJsonBody(req);
        const emoji = String(body.emoji || '').trim().slice(0, 16);
        if (!emoji) return sendJson(res, 400, { error: 'Emoji is required.' });
        const exists = db.prepare('SELECT 1 FROM comment_reactions WHERE comment_id = ? AND user_id = ? AND emoji = ?').get(commentId, user.id, emoji);
        if (exists) {
          db.prepare('DELETE FROM comment_reactions WHERE comment_id = ? AND user_id = ? AND emoji = ?').run(commentId, user.id, emoji);
        } else {
          db.prepare('INSERT INTO comment_reactions (comment_id, user_id, emoji) VALUES (?, ?, ?)').run(commentId, user.id, emoji);
        }
        return sendJson(res, 200, { ok: true, reacted: !exists });
      }

      // --- PASSAGE COMMENTS & REACTIONS (NOVEL REALM) ---
      if (method === 'GET' && (match = path.match(/^\/api\/(?:threads|chapters)\/(\d+)\/passages\/(\d+)\/comments$/))) {
        const threadId = Number(match[1]);
        const block = Number(match[2]);
        const rows = db.prepare(
          'SELECT * FROM comments WHERE thread_id = ? AND block_index = ? AND parent_id IS NULL ORDER BY id DESC'
        ).all(threadId, block);
        return sendJson(res, 200, { content: rows.map((r) => hydrateComment(db, r, user?.id)) });
      }

      if (method === 'POST' && (match = path.match(/^\/api\/(?:threads|chapters)\/(\d+)\/passages\/comments$/))) {
        if (!user) return sendJson(res, 401, { error: 'Sign in to comment on a passage.' });
        const threadId = Number(match[1]);
        const body = await readJsonBody(req);
        const text = String(body.body || '').trim();
        const blockIndex = Number(body.blockIndex);
        if (!text || !Number.isFinite(blockIndex)) return sendJson(res, 400, { error: 'Invalid passage comment.' });
        const info = db.prepare(
          'INSERT INTO comments (thread_id, user_id, block_index, body, spoiler) VALUES (?, ?, ?, ?, ?)'
        ).run(threadId, user.id, blockIndex, text, body.spoiler ? 1 : 0);
        return sendJson(res, 201, hydrateComment(db, db.prepare('SELECT * FROM comments WHERE id = ?').get(info.lastInsertRowid), user.id));
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/(?:threads|chapters)\/(\d+)\/passages\/reactions$/))) {
        if (!user) return sendJson(res, 401, { error: 'Sign in to react.' });
        const threadId = Number(match[1]);
        const body = await readJsonBody(req);
        const blockIndex = Number(body.blockIndex);
        const emoji = String(body.emoji || '').trim().slice(0, 16);
        if (!emoji || !Number.isFinite(blockIndex)) return sendJson(res, 400, { error: 'Invalid reaction.' });
        const exists = db.prepare(
          'SELECT 1 FROM passage_reactions WHERE thread_id = ? AND block_index = ? AND user_id = ? AND emoji = ?'
        ).get(threadId, blockIndex, user.id, emoji);
        if (exists) {
          db.prepare('DELETE FROM passage_reactions WHERE thread_id = ? AND block_index = ? AND user_id = ? AND emoji = ?')
            .run(threadId, blockIndex, user.id, emoji);
        } else {
          db.prepare('INSERT INTO passage_reactions (thread_id, block_index, user_id, emoji) VALUES (?, ?, ?, ?)')
            .run(threadId, blockIndex, user.id, emoji);
        }
        const counts = db.prepare(
          'SELECT emoji, COUNT(*) AS count FROM passage_reactions WHERE thread_id = ? AND block_index = ? GROUP BY emoji'
        ).all(threadId, blockIndex);
        return sendJson(res, 200, { blockIndex, reactions: counts });
      }

      // --- QUOTE CARDS (NOVEL REALM) ---
      if (method === 'GET' && path === '/api/me/quotes') {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const rows = db.prepare('SELECT * FROM quote_cards WHERE user_id = ? ORDER BY id DESC').all(user.id);
        return sendJson(res, 200, { items: rows.map(formatQuoteCard) });
      }

      if (method === 'POST' && path === '/api/quotes') {
        if (!user) return sendJson(res, 401, { error: 'Sign in to save quote cards.' });
        const body = await readJsonBody(req);
        const quotedText = String(body.quotedText || '').trim();
        if (!quotedText) return sendJson(res, 400, { error: 'Quoted text is required.' });
        let workId = body.workId ?? null;
        if (!workId && body.source && body.workKey) {
          workId = resolveOrCreateWork(db, {
            mediaType: body.mediaType || 'NOVEL',
            source: body.source,
            workKey: body.workKey,
            title: body.workTitle || '',
            coverUrl: body.coverUrl || '',
          }).id;
        }
        const info = db.prepare(`
          INSERT INTO quote_cards (
            user_id, work_id, media_type, source, work_title, author_name, chapter_title, cover_url,
            quoted_text, template, backdrop, font_family, text_align, italic, signature, spoiler
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          user.id,
          workId,
          normalizeMediaType(body.mediaType || 'NOVEL'),
          String(body.source || ''),
          String(body.workTitle || ''),
          String(body.authorName || ''),
          String(body.chapterTitle || ''),
          String(body.coverUrl || ''),
          quotedText,
          String(body.template || 'CLASSIC'),
          String(body.backdrop || 'AUTO'),
          String(body.fontFamily || 'SERIF'),
          String(body.textAlign || 'LEFT'),
          body.italic ? 1 : 0,
          String(body.signature || user.pseudo || ''),
          body.spoiler ? 1 : 0,
        );
        const card = db.prepare('SELECT * FROM quote_cards WHERE id = ?').get(info.lastInsertRowid);
        if (body.shareToFeed) {
          db.prepare(
            'INSERT INTO social_posts (user_id, work_id, quote_card_id, text, quoted_text, spoiler) VALUES (?, ?, ?, ?, ?, ?)'
          ).run(user.id, workId, card.id, String(body.caption || ''), quotedText, body.spoiler ? 1 : 0);
        }
        return sendJson(res, 201, formatQuoteCard(card));
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/quotes\/(\d+)\/card$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const id = Number(match[1]);
        const existing = db.prepare('SELECT * FROM quote_cards WHERE id = ? AND user_id = ?').get(id, user.id);
        if (!existing) return sendJson(res, 404, { error: 'Quote card not found.' });
        const body = await readJsonBody(req);
        db.prepare(`
          UPDATE quote_cards SET
            template = COALESCE(?, template),
            backdrop = COALESCE(?, backdrop),
            font_family = COALESCE(?, font_family),
            text_align = COALESCE(?, text_align),
            italic = COALESCE(?, italic),
            signature = COALESCE(?, signature)
          WHERE id = ?
        `).run(
          body.template ?? null,
          body.backdrop ?? null,
          body.fontFamily ?? null,
          body.textAlign ?? null,
          body.italic === undefined ? null : (body.italic ? 1 : 0),
          body.signature ?? null,
          id,
        );
        return sendJson(res, 200, formatQuoteCard(db.prepare('SELECT * FROM quote_cards WHERE id = ?').get(id)));
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/quotes\/(\d+)\/spoiler$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const id = Number(match[1]);
        const body = await readJsonBody(req);
        db.prepare('UPDATE quote_cards SET spoiler = ? WHERE id = ? AND user_id = ?').run(body.spoiler ? 1 : 0, id, user.id);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'DELETE' && (match = path.match(/^\/api\/quotes\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const id = Number(match[1]);
        db.prepare('DELETE FROM quote_cards WHERE id = ? AND user_id = ?').run(id, user.id);
        return sendJson(res, 200, { ok: true });
      }

      // --- SOCIAL FEED ---
      if (method === 'GET' && path === '/api/social/feed') {
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 20)));
        const cursor = Number(url.searchParams.get('cursor') || 0);
        const rows = cursor > 0
          ? db.prepare('SELECT * FROM social_posts WHERE deleted = 0 AND id < ? ORDER BY id DESC LIMIT ?').all(cursor, limit)
          : db.prepare('SELECT * FROM social_posts WHERE deleted = 0 ORDER BY id DESC LIMIT ?').all(limit);

        const items = rows.map((post) => {
          const author = db.prepare('SELECT id, pseudo, avatar_url FROM users WHERE id = ?').get(post.user_id);
          const quoteCard = post.quote_card_id
            ? db.prepare('SELECT * FROM quote_cards WHERE id = ?').get(post.quote_card_id)
            : null;
          const reactionCount = db.prepare('SELECT COUNT(*) AS c FROM social_post_reactions WHERE post_id = ?').get(post.id)?.c || 0;
          const myReaction = user
            ? db.prepare('SELECT emoji FROM social_post_reactions WHERE post_id = ? AND user_id = ?').get(post.id, user.id)?.emoji || ''
            : '';
          const replyCount = db.prepare('SELECT COUNT(*) AS c FROM social_post_replies WHERE post_id = ? AND deleted = 0').get(post.id)?.c || 0;
          return {
            id: post.id,
            author: { id: author?.id || 0, pseudo: author?.pseudo || 'Reader', avatarUrl: author?.avatar_url || '' },
            spoiler: Boolean(post.spoiler),
            deleted: Boolean(post.deleted),
            content: {
              text: post.text || '',
              quotedText: post.quoted_text || '',
              reviewText: post.review_text || '',
              imageUrl: post.image_url || '',
            },
            quoteCard: quoteCard ? formatQuoteCard(quoteCard) : null,
            reactionCount,
            myReaction,
            replyCount,
            createdAt: post.created_at,
          };
        });
        const nextCursor = rows.length === limit ? String(rows[rows.length - 1].id) : '';
        return sendJson(res, 200, { items, nextCursor });
      }

      if (method === 'POST' && path === '/api/social/posts') {
        if (!user) return sendJson(res, 401, { error: 'Sign in to post.' });
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        const imageUrl = String(body.imageUrl || '').trim();
        if (!text && !imageUrl && !body.quoteCardId) return sendJson(res, 400, { error: 'Post text or image is required.' });
        const info = db.prepare(
          'INSERT INTO social_posts (user_id, work_id, quote_card_id, text, quoted_text, review_text, image_url, spoiler) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
          user.id,
          body.workId ?? null,
          body.quoteCardId ?? null,
          text,
          String(body.quotedText || ''),
          String(body.reviewText || ''),
          imageUrl,
          body.spoiler ? 1 : 0,
        );
        return sendJson(res, 201, { id: info.lastInsertRowid });
      }

      // --- MEDIA UPLOAD & SERVE ---
      if (method === 'POST' && path === '/api/media/upload') {
        if (!user) return sendJson(res, 401, { error: 'Sign in to upload images.' });
        const body = await readJsonBody(req);
        const rawB64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
        const mimeType = String(body.mimeType || 'image/jpeg').slice(0, 64);
        if (!rawB64 || !mimeType.startsWith('image/')) return sendJson(res, 400, { error: 'Valid image is required.' });
        const buf = Buffer.from(rawB64, 'base64');
        if (buf.length > 750 * 1024) return sendJson(res, 413, { error: 'Image too large (max 750KB).' });
        const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        db.prepare('INSERT INTO media (id, user_id, mime_type, data) VALUES (?, ?, ?, ?)').run(id, user.id, mimeType, buf);
        return sendJson(res, 201, { id, url: `/api/media/${id}` });
      }

      if (method === 'GET' && (match = path.match(/^\/api\/media\/([a-zA-Z0-9_-]+)$/))) {
        const mediaRow = db.prepare('SELECT mime_type, data FROM media WHERE id = ?').get(match[1]);
        if (!mediaRow) return sendJson(res, 404, { error: 'Media not found.' });
        const buf = Buffer.from(mediaRow.data);
        res.writeHead(200, {
          'Content-Type': mediaRow.mime_type,
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(buf);
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/social\/posts\/(\d+)\/reaction$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const postId = Number(match[1]);
        const body = await readJsonBody(req);
        const emoji = String(body.emoji || '❤️').slice(0, 16);
        db.prepare('INSERT OR REPLACE INTO social_post_reactions (post_id, user_id, emoji) VALUES (?, ?, ?)').run(postId, user.id, emoji);
        return sendJson(res, 200, { ok: true, emoji });
      }

      if (method === 'DELETE' && (match = path.match(/^\/api\/social\/posts\/(\d+)\/reaction$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const postId = Number(match[1]);
        db.prepare('DELETE FROM social_post_reactions WHERE post_id = ? AND user_id = ?').run(postId, user.id);
        return sendJson(res, 200, { ok: true });
      }

      if ((match = path.match(/^\/api\/social\/posts\/(\d+)\/replies$/))) {
        const postId = Number(match[1]);
        if (method === 'GET') {
          const rows = db.prepare('SELECT r.*, u.pseudo, u.avatar_url FROM social_post_replies r JOIN users u ON u.id = r.user_id WHERE r.post_id = ? AND r.deleted = 0 ORDER BY r.id ASC').all(postId);
          return sendJson(res, 200, { items: rows });
        }
        if (method === 'POST') {
          if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
          const body = await readJsonBody(req);
          const text = String(body.body || '').trim();
          if (!text) return sendJson(res, 400, { error: 'Reply cannot be empty.' });
          const info = db.prepare('INSERT INTO social_post_replies (post_id, user_id, body) VALUES (?, ?, ?)').run(postId, user.id, text);
          return sendJson(res, 201, { id: info.lastInsertRowid, body: text, pseudo: user.pseudo });
        }
      }

      // --- REVIEWS ---
      if ((match = path.match(/^\/api\/works\/(\d+)\/reviews$/))) {
        const workId = Number(match[1]);
        if (method === 'GET') {
          const rows = db.prepare('SELECT rv.*, u.pseudo, u.avatar_url FROM reviews rv JOIN users u ON u.id = rv.user_id WHERE rv.work_id = ? ORDER BY rv.id DESC').all(workId);
          return sendJson(res, 200, { items: rows });
        }
        if (method === 'PUT') {
          if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
          const body = await readJsonBody(req);
          const rating = Math.min(5, Math.max(1, Number(body.rating || 5)));
          db.prepare(`
            INSERT INTO reviews (work_id, user_id, rating, title, body, spoiler)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(work_id, user_id) DO UPDATE SET
              rating = excluded.rating,
              title = excluded.title,
              body = excluded.body,
              spoiler = excluded.spoiler,
              updated_at = datetime('now')
          `).run(workId, user.id, rating, String(body.title || ''), String(body.body || ''), body.spoiler ? 1 : 0);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (method === 'GET' && (match = path.match(/^\/api\/works\/(\d+)\/reviews\/summary$/))) {
        const workId = Number(match[1]);
        const summary = db.prepare('SELECT COUNT(*) AS count, COALESCE(AVG(rating), 0) AS average FROM reviews WHERE work_id = ?').get(workId);
        return sendJson(res, 200, { count: summary.count, average: Number(summary.average.toFixed(2)) });
      }

      // --- CLOUD NOTES (ANIME / MANGA / NOVEL) ---
      if ((match = path.match(/^\/api\/works\/(\d+)\/notes$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const workId = Number(match[1]);
        if (method === 'GET') {
          const items = db.prepare('SELECT * FROM notes WHERE work_id = ? AND user_id = ? ORDER BY id DESC').all(workId, user.id);
          return sendJson(res, 200, { items });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim();
          if (!text) return sendJson(res, 400, { error: 'Note text is required.' });
          const info = db.prepare(
            'INSERT INTO notes (work_id, user_id, chapter_key, tag, position_ms, text) VALUES (?, ?, ?, ?, ?, ?)'
          ).run(workId, user.id, String(body.chapterKey || ''), String(body.tag || ''), Number(body.positionMs || 0), text);
          return sendJson(res, 201, db.prepare('SELECT * FROM notes WHERE id = ?').get(info.lastInsertRowid));
        }
      }

      if (method === 'DELETE' && (match = path.match(/^\/api\/notes\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        db.prepare('DELETE FROM notes WHERE id = ? AND user_id = ?').run(Number(match[1]), user.id);
        return sendJson(res, 200, { ok: true });
      }

      // --- USER PROFILE & FOLLOWS ---
      if (path === '/api/users/me') {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (method === 'GET') return sendJson(res, 200, formatUser(user));
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const pseudo = body.pseudo !== undefined ? String(body.pseudo).trim().slice(0, 40) : user.pseudo;
          const bio = body.bio !== undefined ? String(body.bio).trim().slice(0, 300) : user.bio;
          db.prepare('UPDATE users SET pseudo = ?, bio = ? WHERE id = ?').run(pseudo || user.pseudo, bio, user.id);
          return sendJson(res, 200, formatUser(db.prepare('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE id = ?').get(user.id)));
        }
      }

      if (method === 'GET' && (match = path.match(/^\/api\/members\/(\d+)\/profile$/))) {
        const id = Number(match[1]);
        const target = db.prepare('SELECT id, pseudo, bio, avatar_url, created_at FROM users WHERE id = ?').get(id);
        if (!target) return sendJson(res, 404, { error: 'Member not found.' });
        const followers = db.prepare('SELECT COUNT(*) AS c FROM follows WHERE following_id = ?').get(id)?.c || 0;
        const following = db.prepare('SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?').get(id)?.c || 0;
        const quotes = db.prepare('SELECT COUNT(*) AS c FROM quote_cards WHERE user_id = ?').get(id)?.c || 0;
        return sendJson(res, 200, { ...target, avatarUrl: target.avatar_url, followers, following, quotes });
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/me\/following\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const targetId = Number(match[1]);
        if (targetId !== user.id) {
          db.prepare('INSERT OR IGNORE INTO follows (follower_id, following_id) VALUES (?, ?)').run(user.id, targetId);
        }
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'DELETE' && (match = path.match(/^\/api\/me\/following\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        db.prepare('DELETE FROM follows WHERE follower_id = ? AND following_id = ?').run(user.id, Number(match[1]));
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: 'Endpoint not found.' });
    } catch (err) {
      const status = err.status || 500;
      return sendJson(res, status, { error: err.message || 'Internal server error' });
    }
  });
}

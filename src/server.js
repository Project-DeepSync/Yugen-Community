import { owner, publicRole } from './moderation.js';
import { hostingPolicy, paused, saveMedia, mediaAllowance } from './hosting.js';
import { gzipSync } from 'node:zlib';
import { handleForum, notifyDiscussion, attachPolls, pollOptions } from './forum.js';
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
  let body = Buffer.from(JSON.stringify(data));
  const compress = res.compressFeed && status === 200 && body.length >= 1024;
  if (compress) body = gzipSync(body, { level: 1 });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'private, no-store',
    'Vary': 'Accept-Encoding',
    ...(compress ? { 'Content-Encoding': 'gzip' } : {}),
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
  if (upper === 'ANIME' || upper === 'MANGA' || upper === 'NOVEL' || upper === 'MOVIES') return upper;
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

async function getAuthUser(req, db) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const payload = verifyToken(auth.slice(7).trim());
  if (!payload?.sub) return null;
  const user = await db.get('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE id = ?', payload.sub);
  if (user && owner && payload.githubId === owner && await db.get(
    "SELECT 1 FROM oauth_accounts WHERE provider='github' AND provider_user_id=? AND user_id=?",owner,user.id
  )) user.role = 'admin';
  return user || null;
}

async function resolveOrCreateWork(db, { mediaType, source, workKey, canonicalKey, title, coverUrl, publicUrl }, readOnly = false) {
  const mt = normalizeMediaType(mediaType);
  const src = String(source || 'yugen').trim().toLowerCase().slice(0, 80) || 'yugen';
  const wk = normalizeUrlPath(workKey || publicUrl || title || 'default');
  const existing = await db.get(
    'SELECT * FROM works WHERE media_type = ? AND source = ? AND work_key = ?',
    mt, src, wk,
  );
  if (existing) {
    if (readOnly) return existing;
    if ((title && !existing.title) || (coverUrl && !existing.cover_url)) {
      await db.run(
        "UPDATE works SET title = COALESCE(NULLIF(?, ''), title), cover_url = COALESCE(NULLIF(?, ''), cover_url) WHERE id = ?",
        title || '', coverUrl || '', existing.id,
      );
    }
    return existing;
  }
  if (readOnly) throw paused();
  const info = await db.run(
    'INSERT INTO works (media_type, source, work_key, canonical_key, title, cover_url, public_url) VALUES (?, ?, ?, ?, ?, ?, ?)',
    mt, src, wk, canonicalKey || '', title || '', coverUrl || '', publicUrl || '',
  );
  return db.get('SELECT * FROM works WHERE id = ?', info.lastInsertRowid);
}

async function resolveOrCreateThread(db, workId, { chapterKey, chapterTitle, chapterNumber }, readOnly = false) {
  const ck = normalizeUrlPath(chapterKey || chapterTitle || 'default');
  const existing = await db.get('SELECT * FROM threads WHERE work_id = ? AND chapter_key = ?', workId, ck);
  if (existing) return existing;
  if (readOnly) throw paused();
  const info = await db.run(
    'INSERT INTO threads (work_id, chapter_key, chapter_title, chapter_number) VALUES (?, ?, ?, ?)',
    workId, ck, chapterTitle || '', chapterNumber ?? null,
  );
  return db.get('SELECT * FROM threads WHERE id = ?', info.lastInsertRowid);
}

async function loadCommentsPage(db, threadId, viewerId, page = 0, size = 20, sort = 'new', blockIndex = null) {
  const [sourceRef, totalRow, topRows, earliest] = await Promise.all([
    db.get(`SELECT w.source, w.work_key AS workKey, w.title AS workTitle, w.media_type AS mediaType,
                   t.chapter_key AS chapterKey, t.chapter_title AS chapterTitle
            FROM threads t JOIN works w ON w.id=t.work_id WHERE t.id=?`, threadId),
    db.get('SELECT COUNT(*) AS c FROM comments WHERE thread_id = ? AND parent_id IS NULL AND (? IS NULL OR block_index = ?) AND user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?)', threadId, blockIndex, blockIndex, viewerId || 0),
    db.all(
      `SELECT c.*, ${publicRole}, u.pseudo AS author_pseudo, u.avatar_url AS author_avatar
       FROM comments c
       LEFT JOIN users u ON u.id = c.user_id
       WHERE c.thread_id = ? AND c.parent_id IS NULL AND (? IS NULL OR c.block_index = ?)
         AND c.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id = ?)
       ORDER BY ${sort === 'top' ? '(SELECT COALESCE(SUM(value),0) FROM comment_votes WHERE comment_id = c.id) DESC,' : ''} c.id DESC LIMIT ? OFFSET ?`,
      threadId, blockIndex, blockIndex, viewerId || 0, size, page * size,
    ),
    // Keep original places stable across sorting, pagination, blocks and deletions.
    db.all('SELECT id FROM comments WHERE thread_id = ? AND parent_id IS NULL AND (? IS NULL OR block_index = ?) ORDER BY id LIMIT 3', threadId, blockIndex, blockIndex),
  ]);
  const totalElements = totalRow?.c || 0;
  if (topRows.length === 0) return { content: [], totalElements, page, size, sourceRef };

  const topIds = topRows.map((r) => r.id);
  const topPlaceholders = topIds.map(() => '?').join(',');
  const replyRows = await db.all(
    `WITH RECURSIVE tree(id) AS (
       SELECT id FROM comments WHERE parent_id IN (${topPlaceholders})
       UNION SELECT c.id FROM comments c JOIN tree ON c.parent_id = tree.id
     )
     SELECT c.*, ${publicRole}, u.pseudo AS author_pseudo, u.avatar_url AS author_avatar
     FROM comments c LEFT JOIN users u ON u.id = c.user_id
     WHERE c.id IN (SELECT id FROM tree)
       AND c.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id = ?)
     ORDER BY c.id ASC`,
    ...topIds, viewerId || 0,
  );

  const allIds = [...topIds, ...replyRows.map((r) => r.id)];
  const allPlaceholders = allIds.map(() => '?').join(',');
  const [voteRows, reactionRows] = await Promise.all([
    db.all(`SELECT comment_id, user_id, value FROM comment_votes WHERE comment_id IN (${allPlaceholders})`, ...allIds),
    db.all(`SELECT comment_id, user_id, emoji FROM comment_reactions WHERE comment_id IN (${allPlaceholders})`, ...allIds),
  ]);

  const voteScores = new Map();
  const myVotes = new Map();
  for (const v of voteRows) {
    voteScores.set(v.comment_id, (voteScores.get(v.comment_id) || 0) + Number(v.value || 0));
    if (viewerId && v.user_id === viewerId) myVotes.set(v.comment_id, Number(v.value || 0));
  }

  const reactionMap = new Map();
  for (const r of reactionRows) {
    let byEmoji = reactionMap.get(r.comment_id);
    if (!byEmoji) {
      byEmoji = new Map();
      reactionMap.set(r.comment_id, byEmoji);
    }
    const entry = byEmoji.get(r.emoji) || { emoji: r.emoji, count: 0, reacted: false };
    entry.count += 1;
    if (viewerId && r.user_id === viewerId) entry.reacted = true;
    byEmoji.set(r.emoji, entry);
  }

  const formatRow = (row) => ({
    id: row.id,
    threadId: row.thread_id,
    userId: row.user_id,
    role: row.role,
    pseudo: row.author_pseudo || 'Reader',
    avatarUrl: row.author_avatar || '',
    parentId: row.parent_id,
    blockIndex: row.block_index,
    timestampSec: row.timestamp_sec,
    pageNumber: row.page_number,
    body: row.deleted ? '' : row.body,
    imageUrl: row.deleted ? '' : (row.image_url || ''),
    spoiler: Boolean(row.spoiler),
    deleted: Boolean(row.deleted),
    score: voteScores.get(row.id) || 0,
    myVote: myVotes.get(row.id) || 0,
    reactions: Array.from(reactionMap.get(row.id)?.values() || []),
    createdAt: row.created_at,
    updatedAt: row.updated_at || null,
    replies: [],
  });

  const items = [...topRows, ...replyRows].map(formatRow);
  for (const item of items.slice(0, topRows.length)) {
    const place = earliest.findIndex(row => row.id === item.id);
    if (!item.deleted && place >= 0) item.arrivalRank = place + 1;
  }
  await attachPolls(db, items, viewerId, 'chapter');
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items.slice(topRows.length)) byId.get(item.parentId)?.replies.push(item);
  const content = items.slice(0, topRows.length);

  return { content, totalElements, page, size, sourceRef };
}

async function hydrateComment(db, row, viewerId) {
  const author = await db.get('SELECT id, pseudo, avatar_url FROM users WHERE id = ?', row.user_id);
  const voteRow = await db.get('SELECT COALESCE(SUM(value), 0) AS score FROM comment_votes WHERE comment_id = ?', row.id);
  const myVote = viewerId
    ? (await db.get('SELECT value FROM comment_votes WHERE comment_id = ? AND user_id = ?', row.id, viewerId))?.value || 0
    : 0;
  const reactionRows = await db.all(
    'SELECT emoji, COUNT(*) AS count FROM comment_reactions WHERE comment_id = ? GROUP BY emoji',
    row.id,
  );
  const myReactions = viewerId
    ? (await db.all('SELECT emoji FROM comment_reactions WHERE comment_id = ? AND user_id = ?', row.id, viewerId)).map((r) => r.emoji)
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

const quoteBlur = value => Math.max(0, Math.min(25, Number(value) || 0));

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
    blurRadius: quoteBlur(row.blur_radius),
    fontFamily: row.font_family,
    textAlign: row.text_align,
    italic: Boolean(row.italic),
    signature: row.signature,
    spoiler: Boolean(row.spoiler),
    createdAt: row.created_at,
  };
}

export function createCommunityServer(db, options = {}) {
  const policy = options.policy ?? hostingPolicy(process.env.YUGEN_HOSTING);
  const allowDownload = mediaAllowance(policy);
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
      const reqHost = req.headers.host || 'localhost';
      const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const proto = fwdProto || (reqHost.startsWith('localhost') || reqHost.startsWith('127.0.0.1') ? 'http' : 'https');
      const baseUrl = `${proto}://${reqHost}`;
      const url = new URL(req.url || '/', baseUrl);
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const method = req.method || 'GET';
      const lookup = method === 'POST' && [
        '/api/threads/resolve', '/api/sheets/lookup', '/api/editions/chapters', '/api/auth/login',
      ].includes(path);
      if (policy.readOnly && !lookup && (method !== 'GET' || path.startsWith('/api/auth/'))) throw paused();
      // Compress lists only. Never compress login responses or tokens.
      res.compressFeed = method === 'GET' && (path.startsWith('/api/forum/') || path.endsWith('/comments') || path === '/api/social/feed')
        && (req.headers['accept-encoding'] || '').split(',').some(v => v.trim().toLowerCase() === 'gzip');
      const user = path.startsWith('/api/media/') && method === 'GET' ? null : await getAuthUser(req, db);

      // Health & server info
      if (method === 'GET' && (path === '/health' || path === '/api/health' || path === '/api/info')) {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'yugen-community-server',
          version: '1.0.0',
          storage: process.env.TURSO_DATABASE_URL ? 'turso' : 'sqlite',
          mediaTypes: ['ANIME', 'MANGA', 'NOVEL'],
          universalSources: true,
          profileIdentity: true,
          readOnly: policy.readOnly,
          authProviders: {
            email: true,
            google: Boolean(process.env.GOOGLE_CLIENT_ID),
            github: Boolean(process.env.GITHUB_CLIENT_ID),
          },
        });
      }

      // --- AUTH: EMAIL REGISTER & LOGIN ---
      if (path.startsWith('/api/forum/')) {
        return await handleForum({
          db, method, url, formatQuoteCard,
          user,
          body: () => readJsonBody(req),
          send: (status, data) => sendJson(res, status, data),
        });
      }

      if (method === 'POST' && path === '/api/auth/register') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const pseudo = String(body.pseudo || email.split('@')[0] || 'Reader').trim().slice(0, 40);
        if (!email || !email.includes('@')) return sendJson(res, 400, { error: 'Valid email is required.' });
        if (password.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
        const exists = await db.get('SELECT id FROM users WHERE lower(email) = ?', email);
        if (exists) return sendJson(res, 409, { error: 'An account with this email already exists.' });
        const info = await db.run(
          'INSERT INTO users (email, password_hash, pseudo) VALUES (?, ?, ?)',
          email, hashPassword(password), pseudo || 'Reader',
        );
        const created = await db.get('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE id = ?', info.lastInsertRowid);
        return sendJson(res, 201, { token: signToken(created), pseudo: created.pseudo, user: formatUser(created) });
      }

      if (method === 'POST' && path === '/api/auth/login') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const found = await db.get('SELECT * FROM users WHERE lower(email) = ?', email);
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
        const account = await upsertOAuthUser(db, profile);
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
        const account = await upsertOAuthUser(db, profile);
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
        const account = await upsertOAuthUser(db, profile);
        const githubId = profile.provider === 'github' ? String(profile.providerUserId) : undefined;
        return sendJson(res, 200, { token: signToken(account, githubId), pseudo: account.pseudo, user: formatUser(account) });
      }

      if (method === 'GET' && path === '/api/auth/github/start') {
        const clientId = process.env.GITHUB_CLIENT_ID;
        if (!clientId) return sendJson(res, 501, { error: 'GitHub OAuth is not configured on this server.' });
        const appRedirect = url.searchParams.get('app_redirect') || 'yugen://auth/callback';
        if (appRedirect !== 'yugen://auth/callback') return sendJson(res, 400, { error: 'Invalid app redirect.' });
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
        if (appRedirect !== 'yugen://auth/callback') return sendJson(res, 400, { error: 'Invalid app redirect.' });
        if (!code) return sendJson(res, 400, { error: 'Missing GitHub OAuth code.' });
        const callbackUrl = process.env.GITHUB_REDIRECT_URI || `${baseUrl}/api/auth/github/callback`;
        const profile = await oauthHandlers.exchangeGitHubCode(code, callbackUrl);
        const account = await upsertOAuthUser(db, profile);
        const token = signToken(account, profile.provider === 'github' ? String(profile.providerUserId) : undefined);
        const target = new URL(appRedirect);
        target.searchParams.set('token', token);
        target.searchParams.set('pseudo', account.pseudo);
        target.searchParams.set('avatarUrl', account.avatar_url || '');
        target.searchParams.set('provider', 'github');
        return sendRedirect(res, target.toString());
      }

      if (method === 'POST' && path === '/api/auth/logout') {
        return sendJson(res, 200, { ok: true });
      }

      // --- UNIVERSAL THREAD RESOLUTION ---
      if (method === 'POST' && path === '/api/threads/paragraph-counts') {
        const body = await readJsonBody(req);
        if (!body.workKey || !body.chapterKey) return sendJson(res, 400, { error: 'Missing chapter.' });
        const rows = await db.all(
          `SELECT c.block_index AS blockIndex, COUNT(*) AS count
           FROM works w JOIN threads t ON t.work_id=w.id JOIN comments c ON c.thread_id=t.id
           WHERE w.media_type='NOVEL' AND w.source=? AND w.work_key=? AND t.chapter_key=?
             AND c.parent_id IS NULL AND c.block_index IS NOT NULL
             AND c.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?)
           GROUP BY c.block_index ORDER BY c.block_index`,
          String(body.source || 'novel').trim().toLowerCase().slice(0,80),
          normalizeUrlPath(body.workKey), normalizeUrlPath(body.chapterKey), user?.id || 0,
        );
        return sendJson(res, 200, { items: rows });
      }

      if (method === 'POST' && path === '/api/threads/resolve') {
        const body = await readJsonBody(req);
        const work = await resolveOrCreateWork(db, {
          mediaType: body.mediaType,
          source: body.source,
          workKey: body.workKey || body.publicUrl,
          canonicalKey: body.canonicalKey,
          title: body.workTitle,
          coverUrl: body.coverUrl,
          publicUrl: body.publicUrl,
        }, policy.readOnly);
        const thread = await resolveOrCreateThread(db, work.id, {
          chapterKey: body.chapterKey,
          chapterTitle: body.chapterTitle,
          chapterNumber: body.chapterNumber,
        }, policy.readOnly);
        if (body.includeComments) {
          const commentsPage = await loadCommentsPage(db, thread.id, user?.id, 0, Math.min(50, Math.max(1, Number(body.size || 20))));
          return sendJson(res, 200, {
            workId: work.id,
            threadId: thread.id,
            mediaType: work.media_type,
            source: work.source,
            commentCount: commentsPage.totalElements,
            comments: commentsPage,
          });
        }
        const count = (await db.get('SELECT COUNT(*) AS c FROM comments WHERE thread_id = ? AND parent_id IS NULL AND user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?)', thread.id, user?.id || 0))?.c || 0;
        return sendJson(res, 200, {
          workId: work.id,
          threadId: thread.id,
          mediaType: work.media_type,
          source: work.source,
          commentCount: count,
        });
      }

      if (method === 'POST' && path === '/api/sheets/lookup') {
        const body = await readJsonBody(req);
        const first = Array.isArray(body.entries) ? body.entries[0] : null;
        if (!first) return sendJson(res, 400, { error: 'Missing entries' });
        const work = await resolveOrCreateWork(db, {
          mediaType: 'NOVEL',
          source: first.source || 'yugen',
          workKey: first.address || '/',
          title: first.title || '',
        }, policy.readOnly);
        return sendJson(res, 200, [{ editionId: work.id, source: work.source, address: work.work_key }]);
      }

      if (method === 'POST' && path === '/api/editions/chapters') {
        const body = await readJsonBody(req);
        const editions = Array.isArray(body.editions) ? body.editions : [];
        const results = await Promise.all(editions.map(async (ed) => {
          const rows = await db.all(
            'SELECT id, chapter_key AS address, chapter_title AS title FROM threads WHERE work_id = ? AND id > ? ORDER BY id ASC LIMIT 200',
            ed.editionId, ed.afterChapterId || 0,
          );
          return { editionId: ed.editionId, chapters: rows, more: rows.length === 200 };
        }));
        return sendJson(res, 200, results);
      }

      // --- COMMENTS ---
      let match;
      if ((match = path.match(/^\/api\/(?:threads|chapters)\/(\d+)\/comments$/))) {
        const threadId = Number(match[1]);
        if (method === 'GET') {
          const page = Math.max(0, Number(url.searchParams.get('page') || 0));
          const size = Math.min(50, Math.max(1, Number(url.searchParams.get('size') || 20)));
          return sendJson(res, 200, await loadCommentsPage(db, threadId, user?.id, page, size, url.searchParams.get('sort')));
        }
        if (method === 'POST') {
          if (!user) return sendJson(res, 401, { error: 'Sign in to post a comment.' });
          const body = await readJsonBody(req);
          const text = String(body.body || '').trim();
          const imageUrl = String(body.imageUrl || '').trim();
          if (!text && !imageUrl) return sendJson(res, 400, { error: 'Comment cannot be empty.' });
          const options = pollOptions(body.poll);
          if (body.poll != null && !options) return sendJson(res, 400, { error: 'Provide 2–6 distinct options.' });
          if (body.parentId != null && !await db.get('SELECT id FROM comments WHERE id=? AND thread_id=?', body.parentId, threadId)) {
            return sendJson(res, 400, { error: 'Invalid parent comment.' });
          }
          const info = await db.run(
            'INSERT INTO comments (thread_id, user_id, parent_id, block_index, timestamp_sec, page_number, body, image_url, spoiler) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
          if (options) await db.run('INSERT INTO polls (kind,target_id,options) VALUES (?,?,?)', 'chapter', info.lastInsertRowid, JSON.stringify(options));
          const parent = body.parentId ? await db.get('SELECT user_id FROM comments WHERE id=?', body.parentId) : null;
          await notifyDiscussion(db, user.id, 'chapter', threadId, text, parent?.user_id);
          const created = await db.get('SELECT * FROM comments WHERE id = ?', info.lastInsertRowid);
          return sendJson(res, 201, await hydrateComment(db, created, user.id));
        }
      }

      if ((match = path.match(/^\/api\/comments\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const commentId = Number(match[1]);
        const existing = await db.get('SELECT * FROM comments WHERE id = ?', commentId);
        if (!existing || existing.deleted) return sendJson(res, 404, { error: 'Comment not found.' });
        if (existing.user_id !== user.id && !(method === 'DELETE' && user.role === 'admin')) return sendJson(res, 403, { error: 'Not allowed.' });
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const text = String(body.body || '').trim();
          if (!text) return sendJson(res, 400, { error: 'Comment cannot be empty.' });
          await db.run("UPDATE comments SET body = ?, updated_at = datetime('now') WHERE id = ?", text, commentId);
          return sendJson(res, 200, await hydrateComment(db, await db.get('SELECT * FROM comments WHERE id = ?', commentId), user.id));
        }
        if (method === 'DELETE') {
          await db.run("UPDATE comments SET deleted = 1, body = '' WHERE id = ?", commentId);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/comments\/(\d+)\/vote$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const commentId = Number(match[1]);
        const body = await readJsonBody(req);
        const val = Number(body.value || 0);
        if (val === 0) {
          await db.run('DELETE FROM comment_votes WHERE comment_id = ? AND user_id = ?', commentId, user.id);
        } else {
          const clamped = val > 0 ? 1 : -1;
          await db.run('INSERT OR REPLACE INTO comment_votes (comment_id, user_id, value) VALUES (?, ?, ?)', commentId, user.id, clamped);
        }
        const score = (await db.get('SELECT COALESCE(SUM(value), 0) AS s FROM comment_votes WHERE comment_id = ?', commentId))?.s || 0;
        return sendJson(res, 200, { score, myVote: val === 0 ? 0 : (val > 0 ? 1 : -1) });
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/comments\/(\d+)\/reactions$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const commentId = Number(match[1]);
        const body = await readJsonBody(req);
        const emoji = String(body.emoji || '').trim().slice(0, 16);
        if (!emoji) return sendJson(res, 400, { error: 'Emoji is required.' });
        const exists = await db.get('SELECT 1 FROM comment_reactions WHERE comment_id = ? AND user_id = ? AND emoji = ?', commentId, user.id, emoji);
        if (exists) {
          await db.run('DELETE FROM comment_reactions WHERE comment_id = ? AND user_id = ? AND emoji = ?', commentId, user.id, emoji);
        } else {
          await db.run('INSERT INTO comment_reactions (comment_id, user_id, emoji) VALUES (?, ?, ?)', commentId, user.id, emoji);
        }
        return sendJson(res, 200, { ok: true, reacted: !exists });
      }

      // --- PASSAGE COMMENTS & REACTIONS ---
      if (method === 'GET' && (match = path.match(/^\/api\/(?:threads|chapters)\/(\d+)\/passages\/(\d+)\/comments$/))) {
        const threadId = Number(match[1]);
        const block = Number(match[2]);
        return sendJson(res, 200, await loadCommentsPage(db, threadId, user?.id, 0, 500, 'new', block));
      }

      if (method === 'POST' && (match = path.match(/^\/api\/(?:threads|chapters)\/(\d+)\/passages\/comments$/))) {
        if (!user) return sendJson(res, 401, { error: 'Sign in to comment on a passage.' });
        const threadId = Number(match[1]);
        const body = await readJsonBody(req);
        const text = String(body.body || '').trim();
        const blockIndex = Number(body.blockIndex);
        if (!text || !Number.isFinite(blockIndex)) return sendJson(res, 400, { error: 'Invalid passage comment.' });
        const info = await db.run(
          'INSERT INTO comments (thread_id, user_id, block_index, body, spoiler) VALUES (?, ?, ?, ?, ?)',
          threadId, user.id, blockIndex, text, body.spoiler ? 1 : 0,
        );
        return sendJson(res, 201, await hydrateComment(db, await db.get('SELECT * FROM comments WHERE id = ?', info.lastInsertRowid), user.id));
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/(?:threads|chapters)\/(\d+)\/passages\/reactions$/))) {
        if (!user) return sendJson(res, 401, { error: 'Sign in to react.' });
        const threadId = Number(match[1]);
        const body = await readJsonBody(req);
        const blockIndex = Number(body.blockIndex);
        const emoji = String(body.emoji || '').trim().slice(0, 16);
        if (!emoji || !Number.isFinite(blockIndex)) return sendJson(res, 400, { error: 'Invalid reaction.' });
        const exists = await db.get(
          'SELECT 1 FROM passage_reactions WHERE thread_id = ? AND block_index = ? AND user_id = ? AND emoji = ?',
          threadId, blockIndex, user.id, emoji,
        );
        if (exists) {
          await db.run(
            'DELETE FROM passage_reactions WHERE thread_id = ? AND block_index = ? AND user_id = ? AND emoji = ?',
            threadId, blockIndex, user.id, emoji,
          );
        } else {
          await db.run(
            'INSERT INTO passage_reactions (thread_id, block_index, user_id, emoji) VALUES (?, ?, ?, ?)',
            threadId, blockIndex, user.id, emoji,
          );
        }
        const counts = await db.all(
          'SELECT emoji, COUNT(*) AS count FROM passage_reactions WHERE thread_id = ? AND block_index = ? GROUP BY emoji',
          threadId, blockIndex,
        );
        return sendJson(res, 200, { blockIndex, reactions: counts });
      }

      // --- QUOTE CARDS ---
      if (method === 'GET' && path === '/api/me/quotes') {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const rows = await db.all('SELECT * FROM quote_cards WHERE user_id = ? ORDER BY id DESC', user.id);
        return sendJson(res, 200, { items: rows.map(formatQuoteCard) });
      }

      if (method === 'POST' && path === '/api/quotes') {
        if (!user) return sendJson(res, 401, { error: 'Sign in to save quote cards.' });
        const body = await readJsonBody(req);
        const quotedText = String(body.quotedText || '').trim();
        if (!quotedText) return sendJson(res, 400, { error: 'Quoted text is required.' });
        let workId = body.workId ?? null;
        if (!workId && body.source && body.workKey) {
          workId = (await resolveOrCreateWork(db, {
            mediaType: body.mediaType || 'NOVEL',
            source: body.source,
            workKey: body.workKey,
            title: body.workTitle || '',
            coverUrl: body.coverUrl || '',
          })).id;
        }
        const info = await db.run(
          `INSERT INTO quote_cards (
            user_id, work_id, media_type, source, work_title, author_name, chapter_title, cover_url,
            quoted_text, template, backdrop, font_family, text_align, italic, signature, spoiler, blur_radius
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          String(body.signature ?? user.pseudo ?? ''),
          body.spoiler ? 1 : 0,
          quoteBlur(body.blurRadius),
        );
        const card = await db.get('SELECT * FROM quote_cards WHERE id = ?', info.lastInsertRowid);
        if (body.shareToFeed) {
          await db.run(
            'INSERT INTO social_posts (user_id, work_id, quote_card_id, media_type, text, quoted_text, spoiler) VALUES (?, ?, ?, ?, ?, ?, ?)',
            user.id, workId, card.id, normalizeMediaType(body.mediaType || 'NOVEL'), String(body.caption || ''), quotedText, body.spoiler ? 1 : 0,
          );
        }
        return sendJson(res, 201, formatQuoteCard(card));
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/quotes\/(\d+)\/card$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const id = Number(match[1]);
        const existing = await db.get('SELECT * FROM quote_cards WHERE id = ? AND user_id = ?', id, user.id);
        if (!existing) return sendJson(res, 404, { error: 'Quote card not found.' });
        const body = await readJsonBody(req);
        await db.run(
          `UPDATE quote_cards SET
            template = COALESCE(?, template),
            backdrop = COALESCE(?, backdrop),
            blur_radius = COALESCE(?, blur_radius),
            font_family = COALESCE(?, font_family),
            text_align = COALESCE(?, text_align),
            italic = COALESCE(?, italic),
            signature = COALESCE(?, signature)
          WHERE id = ?`,
          body.template ?? null,
          body.backdrop ?? null,
          body.blurRadius == null ? null : quoteBlur(body.blurRadius),
          body.fontFamily ?? null,
          body.textAlign ?? null,
          body.italic === undefined ? null : (body.italic ? 1 : 0),
          body.signature ?? null,
          id,
        );
        return sendJson(res, 200, formatQuoteCard(await db.get('SELECT * FROM quote_cards WHERE id = ?', id)));
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/quotes\/(\d+)\/spoiler$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const id = Number(match[1]);
        const body = await readJsonBody(req);
        await db.run('UPDATE quote_cards SET spoiler = ? WHERE id = ? AND user_id = ?', body.spoiler ? 1 : 0, id, user.id);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'DELETE' && (match = path.match(/^\/api\/quotes\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        await db.run('DELETE FROM quote_cards WHERE id = ? AND user_id = ?', Number(match[1]), user.id);
        return sendJson(res, 200, { ok: true });
      }

      // --- SOCIAL FEED ---
      if (method === 'GET' && path === '/api/social/feed') {
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 20)));
        const cursor = Number(url.searchParams.get('cursor') || 0);
        const mediaParam = url.searchParams.get('mediaType');
        const mediaType = mediaParam ? normalizeMediaType(mediaParam) : null;
        const rows = await db.all(
          `SELECT * FROM social_posts WHERE deleted=0 AND user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?)
           AND (? IS NULL OR media_type=?) AND (?=0 OR id<?) ORDER BY id DESC LIMIT ?`,
          user?.id || 0, mediaType, mediaType, cursor, cursor, limit,
        );

        const items = await Promise.all(rows.map(async (post) => {
          const author = await db.get('SELECT id, pseudo, avatar_url FROM users WHERE id = ?', post.user_id);
          const quoteCard = post.quote_card_id
            ? await db.get('SELECT * FROM quote_cards WHERE id = ?', post.quote_card_id)
            : null;
          const reactionRows = await db.all(
            'SELECT emoji, COUNT(*) AS count FROM social_post_reactions WHERE post_id = ? GROUP BY emoji',
            post.id,
          );
          const myReaction = user
            ? (await db.get('SELECT emoji FROM social_post_reactions WHERE post_id = ? AND user_id = ?', post.id, user.id))?.emoji || ''
            : '';
          const voteRows = await db.all('SELECT user_id, value FROM social_post_votes WHERE post_id = ?', post.id);
          let likes = 0;
          let dislikes = 0;
          let myVote = 0;
          for (const v of voteRows) {
            if (Number(v.value) > 0) likes++;
            else if (Number(v.value) < 0) dislikes++;
            if (user && v.user_id === user.id) myVote = Number(v.value);
          }
          const replyCount = (await db.get('SELECT COUNT(*) AS c FROM social_post_replies WHERE post_id = ? AND deleted = 0', post.id))?.c || 0;
          return {
            id: post.id,
            mediaType: post.media_type || 'NOVEL',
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
            reactionCount: reactionRows.reduce((s, r) => s + Number(r.count || 0), 0),
            reactions: reactionRows.map((r) => ({ emoji: r.emoji, count: Number(r.count || 0), reacted: r.emoji === myReaction })),
            myReaction,
            likes,
            dislikes,
            myVote,
            replyCount,
            createdAt: post.created_at,
          };
        }));
        const nextCursor = rows.length === limit ? String(rows[rows.length - 1].id) : '';
        return sendJson(res, 200, { items, nextCursor });
      }

      if (method === 'POST' && path === '/api/social/posts') {
        if (!user) return sendJson(res, 401, { error: 'Sign in to post.' });
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        const imageUrl = String(body.imageUrl || '').trim();
        if (!text && !imageUrl && !body.quoteCardId) return sendJson(res, 400, { error: 'Post text or image is required.' });
        const info = await db.run(
          'INSERT INTO social_posts (user_id, work_id, quote_card_id, media_type, text, quoted_text, review_text, image_url, spoiler) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          user.id,
          body.workId ?? null,
          body.quoteCardId ?? null,
          normalizeMediaType(body.mediaType || 'NOVEL'),
          text,
          String(body.quotedText || ''),
          String(body.reviewText || ''),
          imageUrl,
          body.spoiler ? 1 : 0,
        );
        await notifyDiscussion(db, user.id, 'social', info.lastInsertRowid, text);
        return sendJson(res, 201, { id: info.lastInsertRowid });
      }

      // --- MEDIA UPLOAD & SERVE ---
      if (method === 'POST' && (path === '/api/media/upload' || path === '/api/message-media/upload')) {
        const privateUpload = path === '/api/message-media/upload';
        if (!user) return sendJson(res, 401, { error: 'Sign in to upload images.' });
        const body = await readJsonBody(req);
        const rawB64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
        const mimeType = String(body.mimeType || 'image/jpeg').slice(0, 64);
        if (!rawB64 || !mimeType.startsWith('image/')) return sendJson(res, 400, { error: 'Valid image is required.' });
        const buf = Buffer.from(rawB64, 'base64');
        if (buf.length > 750 * 1024) return sendJson(res, 413, { error: 'Image too large (max 750KB).' });
        if (privateUpload && !/^image\/(png|jpeg|webp|gif)$/.test(mimeType)) return sendJson(res, 400, {error:'Unsupported image.'});
        const id = (privateUpload ? 'dm_' : '') + `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        await saveMedia(db, policy.media, id, user.id, mimeType, buf);
        return sendJson(res, 201, { id, url: `/api/${privateUpload ? "message-media" : "media"}/${id}` });
      }

      if (method === 'GET' && (match = path.match(/^\/api\/(?:message-media|media)\/([a-zA-Z0-9_-]+)$/))) {
        const privateImage = match[1].startsWith('dm_');
        if (privateImage !== path.startsWith('/api/message-media/')) return sendJson(res,404,{error:'Not found.'});
        if (privateImage) {
          if (!user) return sendJson(res,401,{error:'Sign in.'});
          const allowed = await db.get(`SELECT 1 FROM media m WHERE m.id=? AND (m.user_id=? OR EXISTS (
            SELECT 1 FROM direct_messages d WHERE d.sender=m.user_id AND d.recipient=? AND substr(d.body,-length(?))=?
            AND NOT EXISTS (SELECT 1 FROM forum_blocks WHERE (user_id=d.sender AND blocked_id=d.recipient) OR (user_id=d.recipient AND blocked_id=d.sender))
          ))`, match[1],user.id,user.id,'![GIF]('+path+')','![GIF]('+path+')');
          if (!allowed) return sendJson(res,404,{error:'Not found.'});
        }
        const mediaRow = await db.get('SELECT mime_type, data FROM media WHERE id = ?', match[1]);
        if (!mediaRow) return sendJson(res, 404, { error: 'Media not found.' });
        const buf = Buffer.from(mediaRow.data);
        if (!allowDownload(buf.length)) {
          res.setHeader('Retry-After', Math.ceil((86400000 - Date.now() % 86400000) / 1000));
          return sendJson(res, 429, { error: 'Daily image download limit reached. Text is still available.' });
        }
        res.writeHead(200, {
          'Content-Type': mediaRow.mime_type,
          'Content-Length': buf.length,
          'Cache-Control': privateImage ? 'private, no-store' : 'public, max-age=31536000, immutable',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(buf);
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/social\/posts\/(\d+)\/vote$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const postId = Number(match[1]);
        const body = await readJsonBody(req);
        const val = Number(body.value || 0);
        if (val === 0) {
          await db.run('DELETE FROM social_post_votes WHERE post_id = ? AND user_id = ?', postId, user.id);
        } else {
          const clamped = val > 0 ? 1 : -1;
          await db.run('INSERT OR REPLACE INTO social_post_votes (post_id, user_id, value) VALUES (?, ?, ?)', postId, user.id, clamped);
        }
        const voteRows = await db.all('SELECT value FROM social_post_votes WHERE post_id = ?', postId);
        let likes = 0;
        let dislikes = 0;
        for (const v of voteRows) {
          if (Number(v.value) > 0) likes++;
          else if (Number(v.value) < 0) dislikes++;
        }
        return sendJson(res, 200, { likes, dislikes, myVote: val === 0 ? 0 : (val > 0 ? 1 : -1) });
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/social\/posts\/(\d+)\/reaction$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const postId = Number(match[1]);
        const body = await readJsonBody(req);
        const emoji = String(body.emoji || '❤️').slice(0, 16);
        await db.run('INSERT OR REPLACE INTO social_post_reactions (post_id, user_id, emoji) VALUES (?, ?, ?)', postId, user.id, emoji);
        return sendJson(res, 200, { ok: true, emoji });
      }

      if (method === 'DELETE' && (match = path.match(/^\/api\/social\/posts\/(\d+)\/reaction$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        await db.run('DELETE FROM social_post_reactions WHERE post_id = ? AND user_id = ?', Number(match[1]), user.id);
        return sendJson(res, 200, { ok: true });
      }

      if ((match = path.match(/^\/api\/social\/posts\/(\d+)\/replies$/))) {
        const postId = Number(match[1]);
        if (method === 'GET') {
          const rows = await db.all(
            'SELECT r.*, u.pseudo, u.avatar_url FROM social_post_replies r JOIN users u ON u.id = r.user_id WHERE r.post_id = ? AND r.deleted = 0 AND r.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?) ORDER BY r.id ASC',
            postId, user?.id || 0,
          );
          return sendJson(res, 200, { items: rows });
        }
        if (method === 'POST') {
          if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
          const body = await readJsonBody(req);
          const text = String(body.body || '').trim();
          if (!text) return sendJson(res, 400, { error: 'Reply cannot be empty.' });
          const info = await db.run('INSERT INTO social_post_replies (post_id, user_id, body) VALUES (?, ?, ?)', postId, user.id, text);
          const owner = await db.get('SELECT user_id FROM social_posts WHERE id=?', postId);
          await notifyDiscussion(db, user.id, 'social', postId, text, owner?.user_id);
          return sendJson(res, 201, { id: info.lastInsertRowid, body: text, pseudo: user.pseudo });
        }
      }

      // --- REVIEWS ---
      if ((match = path.match(/^\/api\/works\/(\d+)\/reviews$/))) {
        const workId = Number(match[1]);
        if (method === 'GET') {
          const rows = await db.all(
            `SELECT rv.*, u.pseudo, u.avatar_url,
               (SELECT COALESCE(SUM(value),0) FROM review_votes WHERE item_id = rv.id) AS score,
               (SELECT value FROM review_votes WHERE item_id = rv.id AND user_id = ?) AS my_vote,
               (SELECT COUNT(*) FROM review_replies WHERE review_id = rv.id) AS reply_count
             FROM reviews rv JOIN users u ON u.id = rv.user_id
             WHERE rv.work_id = ? AND rv.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id = ?)
             ORDER BY score DESC, rv.id DESC`,
            user?.id || 0, workId, user?.id || 0,
          );
          return sendJson(res, 200, { items: rows });
        }
        if (method === 'PUT') {
          if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
          const body = await readJsonBody(req);
          const rating = Math.min(5, Math.max(1, Number(body.rating || 5)));
          await db.run(
            `INSERT INTO reviews (work_id, user_id, rating, title, body, spoiler)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(work_id, user_id) DO UPDATE SET
              rating = excluded.rating,
              title = excluded.title,
              body = excluded.body,
              spoiler = excluded.spoiler,
              updated_at = datetime('now')`,
            workId, user.id, rating, String(body.title || ''), String(body.body || ''), body.spoiler ? 1 : 0,
          );
          const review = await db.get('SELECT id FROM reviews WHERE work_id=? AND user_id=?', workId, user.id);
          await notifyDiscussion(db, user.id, 'review', review.id, body.body);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (method === 'GET' && (match = path.match(/^\/api\/works\/(\d+)\/reviews\/summary$/))) {
        const summary = await db.get('SELECT COUNT(*) AS count, COALESCE(AVG(rating), 0) AS average FROM reviews WHERE work_id = ?', Number(match[1]));
        return sendJson(res, 200, { count: summary.count, average: Number(Number(summary.average).toFixed(2)) });
      }

      // --- CLOUD NOTES ---
      if ((match = path.match(/^\/api\/works\/(\d+)\/notes$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const workId = Number(match[1]);
        if (method === 'GET') {
          const items = await db.all('SELECT * FROM notes WHERE work_id = ? AND user_id = ? ORDER BY id DESC', workId, user.id);
          return sendJson(res, 200, { items });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim();
          if (!text) return sendJson(res, 400, { error: 'Note text is required.' });
          const info = await db.run(
            'INSERT INTO notes (work_id, user_id, chapter_key, tag, position_ms, text) VALUES (?, ?, ?, ?, ?, ?)',
            workId, user.id, String(body.chapterKey || ''), String(body.tag || ''), Number(body.positionMs || 0), text,
          );
          return sendJson(res, 201, await db.get('SELECT * FROM notes WHERE id = ?', info.lastInsertRowid));
        }
      }

      if (method === 'DELETE' && (match = path.match(/^\/api\/notes\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        await db.run('DELETE FROM notes WHERE id = ? AND user_id = ?', Number(match[1]), user.id);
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
          const avatarUrl = body.avatarUrl !== undefined ? String(body.avatarUrl).trim().slice(0, 500) : user.avatar_url;
          await db.run('UPDATE users SET pseudo = ?, bio = ?, avatar_url = ? WHERE id = ?', pseudo || user.pseudo, bio, avatarUrl, user.id);
          return sendJson(res, 200, formatUser(await db.get('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE id = ?', user.id)));
        }
      }

      if (method === 'GET' && (match = path.match(/^\/api\/members\/(\d+)\/profile$/))) {
        const id = Number(match[1]);
        if (user && await db.get('SELECT 1 FROM forum_blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)',user.id,id,id,user.id)) return sendJson(res,404,{error:'Member unavailable.'});
        const target = await db.get('SELECT id, pseudo, bio, avatar_url, created_at FROM users WHERE id = ?', id);
        if (!target) return sendJson(res, 404, { error: 'Member not found.' });
        const followers = (await db.get('SELECT COUNT(*) AS c FROM follows WHERE following_id = ?', id))?.c || 0;
        const following = (await db.get('SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?', id))?.c || 0;
        const quotes = (await db.get('SELECT COUNT(*) AS c FROM quote_cards WHERE user_id = ?', id))?.c || 0;
        return sendJson(res, 200, { ...target, avatarUrl: target.avatar_url, followers, following, quotes });
      }

      if (method === 'PUT' && (match = path.match(/^\/api\/me\/following\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        const targetId = Number(match[1]);
        if (await db.get('SELECT 1 FROM forum_blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)',user.id,targetId,targetId,user.id)) return sendJson(res,404,{error:'Member unavailable.'});
        if (targetId !== user.id) {
          await db.run('INSERT OR IGNORE INTO follows (follower_id, following_id) VALUES (?, ?)', user.id, targetId);
        }
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'DELETE' && (match = path.match(/^\/api\/me\/following\/(\d+)$/))) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        await db.run('DELETE FROM follows WHERE follower_id = ? AND following_id = ?', user.id, Number(match[1]));
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: 'Endpoint not found.' });
    } catch (err) {
      const status = err.status || 500;
      return sendJson(res, status, { error: err.message || 'Internal server error' });
    }
  });
}

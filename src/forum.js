// Communities, posts, nested comments, votes, saves, reports and moderation under /api/forum
const now = "TEXT NOT NULL DEFAULT (datetime('now'))";
const uid = 'INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE';
const link = (name, a, b, extra = '') => `CREATE TABLE IF NOT EXISTS ${name} (${a} INTEGER NOT NULL, ${b} INTEGER NOT NULL, ${extra} PRIMARY KEY (${a}, ${b}))`;

import { editContent, adminRoutes, publicRole } from './moderation.js';
import { profileSchema, profileRoutes } from './profiles.js';
export const FORUM_SCHEMA = [
  ...profileSchema,
  'CREATE TABLE IF NOT EXISTS forum_settings(id INTEGER PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0)',
  `CREATE TABLE IF NOT EXISTS community_preferences (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, replies INTEGER NOT NULL DEFAULT 1, mentions INTEGER NOT NULL DEFAULT 1, discoverable INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS community_alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id ${uid}, actor_id ${uid}, kind TEXT NOT NULL, target_id INTEGER NOT NULL, event TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, created_at ${now})`,
  'CREATE INDEX IF NOT EXISTS social_reply_counts ON social_post_replies(post_id,deleted)',
  'CREATE INDEX IF NOT EXISTS latest_visible_comment ON comments(thread_id,deleted,id)',
  'CREATE INDEX IF NOT EXISTS community_alert_recipient ON community_alerts(user_id,id)',
  `CREATE TABLE IF NOT EXISTS content_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target_id INTEGER NOT NULL, user_id ${uid}, reason TEXT NOT NULL, created_at ${now}, UNIQUE(kind,target_id,user_id))`,
  `CREATE TABLE IF NOT EXISTS polls (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target_id INTEGER NOT NULL, options TEXT NOT NULL, UNIQUE(kind,target_id))`,
  `CREATE TABLE IF NOT EXISTS poll_votes (poll_id INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE, user_id ${uid}, choice INTEGER NOT NULL, PRIMARY KEY(poll_id,user_id))`,
  `CREATE TABLE IF NOT EXISTS communities (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', rules TEXT NOT NULL DEFAULT '', work_id INTEGER, owner_id ${uid}, created_at ${now})`,
  `CREATE TABLE IF NOT EXISTS forum_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, user_id ${uid}, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '', flair TEXT NOT NULL DEFAULT '', spoiler INTEGER NOT NULL DEFAULT 0, nsfw INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, created_at ${now})`,
  `CREATE TABLE IF NOT EXISTS forum_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL REFERENCES forum_posts(id) ON DELETE CASCADE, user_id ${uid}, parent_id INTEGER, body TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, created_at ${now})`,
  link('forum_members', 'community_id', 'user_id', 'mod INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0,'),
  link('forum_post_votes', 'item_id', 'user_id', 'value INTEGER NOT NULL,'),
  link('forum_comment_votes', 'item_id', 'user_id', 'value INTEGER NOT NULL,'),
  link('forum_saves', 'post_id', 'user_id'),
  link('forum_blocks', 'user_id', 'blocked_id'),
  link('review_votes', 'item_id', 'user_id', 'value INTEGER NOT NULL,'),
  `CREATE TABLE IF NOT EXISTS review_replies (id INTEGER PRIMARY KEY AUTOINCREMENT, review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE, user_id ${uid}, body TEXT NOT NULL, created_at ${now})`,
  'CREATE INDEX IF NOT EXISTS forum_comment_counts ON forum_comments(post_id,deleted)',
  'CREATE INDEX IF NOT EXISTS review_reply_counts ON review_replies(review_id)',
  `CREATE TABLE IF NOT EXISTS forum_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL, post_id INTEGER NOT NULL, comment_id INTEGER, user_id ${uid}, reason TEXT NOT NULL, created_at ${now})`,
  `CREATE TABLE IF NOT EXISTS forum_notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id ${uid}, actor_id ${uid}, post_id INTEGER NOT NULL, comment_id INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, created_at ${now})`,
];

const text = (v, max) => String(v ?? '').trim().slice(0, max);
const score = (kind, alias) => `(SELECT COALESCE(SUM(value),0) FROM forum_${kind}_votes WHERE item_id=${alias}.id)`;

export function pollOptions(value) {
  if (!Array.isArray(value) || value.length < 2 || value.length > 6) return null;
  const options = value.map(v => typeof v === 'string' ? v.trim() : '');
  if (options.some(v => !v || v.length > 100) || new Set(options.map(v => v.toLowerCase())).size !== options.length) return null;
  return options;
}

export async function attachPolls(db, items, viewer, kind) {
  for (const type of kind ? [kind] : ['post', 'chapter']) {
    const targets = new Map(items.filter(x => !x.deleted && (kind || x.kind === type))
      .map(x => [x.comment_id ?? x.id, x]));
    if (!targets.size) continue;
    const rows = await db.all(`SELECT p.*, v.choice, COUNT(v.user_id) AS votes, MAX(v.user_id=?) AS mine
      FROM polls p LEFT JOIN poll_votes v ON v.poll_id=p.id
      WHERE p.kind=? AND p.target_id IN (${Array(targets.size).fill('?').join(',')})
      GROUP BY p.id, v.choice`, viewer || 0, type, ...targets.keys());
    for (const row of rows) {
      const item = targets.get(row.target_id);
      const options = JSON.parse(row.options);
      const poll = item.poll ??= { id: row.id, options, counts: options.map(() => 0), choice: -1 };
      if (row.choice != null) poll.counts[row.choice] = row.votes;
      if (row.mine) poll.choice = row.choice;
    }
  }
}

// A picked mention includes the account ID because display names are not unique.
export async function notifyDiscussion(db, actor, kind, target, message, replyTo = null) {
  const recipients = new Map();
  if (replyTo) recipients.set(Number(replyTo), 'reply');
  const tags = [...new Set(String(message).match(/(?:^|\s)@[\p{L}\p{N}_.-]+(?:#\d+)?/gu) || [])].slice(0, 10);
  for (const tag of tags) {
    const [handle, id] = tag.trim().slice(1).split('#');
    const users = await db.all(`SELECT u.id,u.pseudo,h.username FROM users u LEFT JOIN profile_identity h ON h.user_id=u.id LEFT JOIN community_preferences p ON p.user_id=u.id
      WHERE COALESCE(p.discoverable,1)=1 AND (${id ? 'u.id=?' : 'h.username=? OR u.pseudo=? COLLATE NOCASE'}) ORDER BY CASE WHEN h.username=? THEN 0 ELSE 1 END LIMIT 2`, ...(id ? [id,handle] : [handle,handle,handle]));
    if (!users.length) continue;
    if (users[0].username !== handle.toLowerCase() && (users.length !== 1 || users[0].pseudo.replace(/[^\p{L}\p{N}_.-]/gu, '_').toLowerCase() !== handle.toLowerCase())) continue;
    recipients.set(users[0].id, 'mention');
  }
  for (const [recipient, event] of recipients) {
    if (recipient === actor) continue;
    const pref = await db.get('SELECT * FROM community_preferences WHERE user_id=?', recipient);
    if (pref && !(event === 'reply' ? pref.replies : pref.mentions)) continue;
    if (await db.get('SELECT 1 FROM forum_blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)', recipient, actor, actor, recipient)) continue;
    await db.run('INSERT INTO community_alerts (user_id,actor_id,kind,target_id,event) VALUES (?,?,?,?,?)', recipient, actor, kind, target, event);
  }
}

export async function handleForum({ db, method, url, user, body, send, formatQuoteCard }) {
  const path = url.pathname.replace(/\/+$/, '').slice('/api/forum'.length);
  const q = url.searchParams;
  const me = user?.id ?? 0;
  const offset = Math.max(0, Number(q.get('offset')) || 0);
  const fail = (status, error) => send(status, { error });
  if (method !== 'GET' && !user) return fail(401, 'Sign in to continue.');
  if (path.startsWith('/profile/')) return profileRoutes({db,method,path:path.slice(8),user,send,body,url,formatQuoteCard});
  const input = method === 'GET' || method === 'DELETE' ? {} : await body();
  if (path === '/admin' || path.startsWith('/admin/')) return adminRoutes(db,path,method,input,user,send);
  const edit = path.match(/^\/edit\/([a-z-]+)\/(\d+)$/);
  if (edit && ['GET','PATCH'].includes(method)) return editContent(db,edit[1],edit[2],me,method,input,send);
  if (method === 'POST' && (path === '/posts' || /^\/posts\/\d+\/comments$/.test(path)) &&
      user.role !== 'admin' && (await db.get('SELECT paused FROM forum_settings WHERE id=1'))?.paused)
    return fail(403,'Forum posting is temporarily paused.');
  const member = (cid) => db.get('SELECT * FROM forum_members WHERE community_id=? AND user_id=?', cid, me);
  const isMod = async (cid) => user?.role === 'admin' || !!(await member(cid))?.mod;
  const getPost = (id) => db.get('SELECT * FROM forum_posts WHERE id=? AND deleted=0', id);

  const listPosts = async (where, params, order) => {
    const items = await db.all(`SELECT p.*, c.slug, ${publicRole}, u.pseudo, u.avatar_url, ${score('post', 'p')} AS score,
      (SELECT value FROM forum_post_votes WHERE item_id=p.id AND user_id=?) AS my_vote,
      EXISTS(SELECT 1 FROM forum_saves WHERE post_id=p.id AND user_id=?) AS saved,
      (SELECT COUNT(*) FROM forum_comments WHERE post_id=p.id AND deleted=0) AS comment_count
      FROM forum_posts p JOIN communities c ON c.id=p.community_id JOIN users u ON u.id=p.user_id
      WHERE p.deleted=0 AND p.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?) ${where}
      ORDER BY ${order} LIMIT 25 OFFSET ?`, me, me, me, ...params, offset);
    await attachPolls(db, items, me, 'post');
    return send(200, { items, nextOffset: items.length === 25 ? offset + 25 : null });
  };
  let m;

  if ((m = path.match(/^\/polls\/(\d+)\/vote$/)) && method === 'PUT') {
    const poll = await db.get('SELECT * FROM polls WHERE id=?', m[1]);
    if (!poll) return fail(404, 'Poll not found.');
    const table = { post: 'forum_posts', chapter: 'comments', comment: 'forum_comments' }[poll.kind];
    const target = await db.get(`SELECT id FROM ${table} WHERE id=? AND deleted=0`, poll.target_id);
    if (!target) return fail(404, 'Poll not found.');
    const choice = input.choice;
    if (!Number.isInteger(choice) || choice < 0 || choice >= JSON.parse(poll.options).length) return fail(400, 'Invalid option.');
    await db.run('INSERT INTO poll_votes (poll_id,user_id,choice) VALUES (?,?,?) ON CONFLICT(poll_id,user_id) DO UPDATE SET choice=excluded.choice', poll.id, me, choice);
    await attachPolls(db, [target], me, poll.kind);
    return send(200, target.poll);
  }
  if ((m = path.match(/^\/(review-replies|social-replies)\/(\d+)$/)) && method === 'DELETE') {
    const review = m[1] === 'review-replies';
    const table = review ? 'review_replies' : 'social_post_replies';
    const row = await db.get(`SELECT user_id FROM ${table} WHERE id=?`, m[2]);
    if (!row) return fail(404, 'Reply not found.');
    if (row.user_id !== me && user.role !== 'admin') return fail(403, 'Not allowed.');
    await db.run(review ? 'DELETE FROM review_replies WHERE id=?' : "UPDATE social_post_replies SET deleted=1, body='' WHERE id=?", m[2]);
    return send(200, { ok: true });
  }
  if ((m = path.match(/^\/(chapter-comments|reviews|review-replies|social|social-replies|comments)\/(\d+)\/report$/)) && method === 'POST') {
    const tables = { 'chapter-comments': 'comments', reviews: 'reviews', 'review-replies': 'review_replies', social: 'social_posts', 'social-replies': 'social_post_replies', comments: 'forum_comments' };
    const row = await db.get(`SELECT * FROM ${tables[m[1]]} WHERE id=?`, m[2]);
    if (!row || row.deleted) return fail(404, 'Not found.');
    const reason = text(input.reason, 500);
    if (!reason) return fail(400, 'Give a reason.');
    if (m[1] === 'comments') {
      const post = await getPost(row.post_id);
      if (!post) return fail(404, 'Post not found.');
      await db.run('INSERT INTO forum_reports (community_id,post_id,comment_id,user_id,reason) VALUES (?,?,?,?,?)', post.community_id, post.id, row.id, me, reason);
    } else {
      await db.run('INSERT INTO content_reports (kind,target_id,user_id,reason) VALUES (?,?,?,?) ON CONFLICT(kind,target_id,user_id) DO UPDATE SET reason=excluded.reason', m[1], row.id, me, reason);
    }
    return send(201, { ok: true });
  }
  if (path === '/reports' && method === 'GET') {
    if (user?.role !== 'admin') return fail(403, 'Not allowed.');
    return send(200, { items: await db.all('SELECT * FROM content_reports ORDER BY id DESC LIMIT 100 OFFSET ?', offset) });
  }
  if (path === '/feed' && method === 'GET') {
    const where = [], params = [];
    const add = (sql, ...p) => { where.push(sql); params.push(...p); };
    const filter = q.get('filter');
    if (filter === 'following') {
      if (!me) return fail(401,'Sign in first.');
      add('feed.user_id IN (SELECT following_id FROM follows WHERE follower_id=?)',me);
    }
    if (q.get('author')) {
      add("feed.user_id=? AND kind IN ('post','social','review') AND NOT EXISTS(SELECT 1 FROM forum_blocks WHERE user_id=feed.user_id AND blocked_id=?)",Number(q.get('author')),me);
    }
    if (filter === 'posts') add("kind IN ('post','social')");
    if (filter === 'chapters') add("kind='chapter'");
    if (filter === 'reviews') add("kind='review'");
    if (q.get('mediaType')) add('(media_type=? OR media_type IS NULL)', q.get('mediaType').toUpperCase());
    if (q.get('workId')) add('work_id=?', q.get('workId'));
    const age = "((julianday('now') - julianday(feed.created_at)) * 24 + 2)";
    const order = { new: 'feed.created_at DESC', top: 'score DESC, feed.created_at DESC' }[q.get('sort')] || `(score + 1) / (${age} * ${age}) DESC, feed.created_at DESC`;
    const visible = 'NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?)';
    const items = await db.all(`WITH feed AS (
      SELECT 'post' AS kind, p.id, p.user_id, p.title, p.body, c.work_id, w.title AS work_title, w.media_type, NULL AS thread_id, NULL AS rating, p.spoiler,
        ${score('post', 'p')} AS score, (SELECT COUNT(*) FROM forum_comments WHERE post_id=p.id AND deleted=0) AS replies, p.created_at, NULL AS timestamp_sec, NULL AS page_number, NULL AS block_index, NULL AS comment_id
      FROM forum_posts p JOIN communities c ON c.id=p.community_id LEFT JOIN works w ON w.id=c.work_id WHERE p.deleted=0 AND p.user_id ${visible}
      UNION ALL
      SELECT 'social', s.id, s.user_id, '', trim(s.text ||
          CASE WHEN s.review_text<>'' AND s.review_text<>s.text THEN char(10)||s.review_text ELSE '' END ||
          CASE WHEN s.quote_card_id IS NULL AND s.quoted_text<>'' AND s.quoted_text<>s.text THEN char(10)||s.quoted_text ELSE '' END), s.work_id, w.title, s.media_type, NULL, NULL, s.spoiler,
        ${score('social_post', 's').replace('forum_', '').replace('item_id', 'post_id')}, (SELECT COUNT(*) FROM social_post_replies WHERE post_id=s.id AND deleted=0), s.created_at, NULL, NULL, NULL, NULL
      FROM social_posts s LEFT JOIN works w ON w.id=s.work_id WHERE s.deleted=0 AND s.user_id ${visible}
      UNION ALL
      SELECT 'chapter', t.id, l.user_id, t.chapter_title, l.body, w.id, w.title, w.media_type, t.id, NULL, l.spoiler,
        (SELECT COALESCE(SUM(v.value),0) FROM comment_votes v JOIN comments x ON x.id=v.comment_id WHERE x.thread_id=t.id AND x.deleted=0),
        (SELECT COUNT(*) FROM comments WHERE thread_id=t.id AND deleted=0), l.created_at, l.timestamp_sec, l.page_number, l.block_index, l.id
      FROM threads t JOIN works w ON w.id=t.work_id
      JOIN comments l ON l.id=(SELECT MAX(id) FROM comments WHERE thread_id=t.id AND parent_id IS NULL AND deleted=0 AND user_id ${visible})
      UNION ALL
      SELECT 'review', r.id, r.user_id, r.title, r.body, w.id, w.title, w.media_type, NULL, r.rating, r.spoiler,
        ${score('post', 'r').replace('forum_post', 'review')}, (SELECT COUNT(*) FROM review_replies WHERE review_id=r.id), r.created_at, NULL, NULL, NULL, NULL
      FROM reviews r JOIN works w ON w.id=r.work_id WHERE r.user_id ${visible}
    )
    SELECT feed.*, ${publicRole}, u.pseudo, u.avatar_url,
      CASE kind WHEN 'post' THEN (SELECT image_url FROM forum_posts WHERE id=feed.id) WHEN 'social' THEN (SELECT image_url FROM social_posts WHERE id=feed.id) END AS image_url,
      CASE kind WHEN 'post' THEN (SELECT value FROM forum_post_votes WHERE item_id=feed.id AND user_id=?) WHEN 'social' THEN (SELECT value FROM social_post_votes WHERE post_id=feed.id AND user_id=?) WHEN 'review' THEN (SELECT value FROM review_votes WHERE item_id=feed.id AND user_id=?) END AS my_vote,
      (kind='post' AND EXISTS(SELECT 1 FROM forum_saves WHERE post_id=feed.id AND user_id=?)) AS saved
    FROM feed JOIN users u ON u.id=feed.user_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order} LIMIT 25 OFFSET ?`, me, me, me, me, me, me, me, me, ...params, offset);
    // Keep legacy IDs and reply threads. Fetch cards for this page in one round trip.
    const social = new Map(items.filter(x => x.kind === 'social').map(x => [x.id, x]));
    await Promise.all([
      attachPolls(db, items, me),
      social.size && db.all(`SELECT p.id AS post_id, q.* FROM social_posts p
        JOIN quote_cards q ON q.id=p.quote_card_id
        WHERE p.id IN (${Array(social.size).fill('?').join(',')})`, ...social.keys()).then(cards => {
          for (const card of cards) social.get(card.post_id).quoteCard = formatQuoteCard(card);
        }),
    ]);
    return send(200, { items, nextOffset: items.length === 25 ? offset + 25 : null });
  }
  if ((m = path.match(/^\/(reviews|social)\/(\d+)$/)) && method === 'DELETE') {
    const table = m[1] === 'reviews' ? 'reviews' : 'social_posts';
    const row = await db.get(`SELECT user_id FROM ${table} WHERE id=?`, m[2]);
    if (!row) return fail(404, 'Not found.');
    if (row.user_id !== me && user.role !== 'admin') return fail(403, 'Not allowed.');
    await db.run(table === 'reviews' ? 'DELETE FROM reviews WHERE id=?' : 'UPDATE social_posts SET deleted=1 WHERE id=?', m[2]);
    return send(200, { ok: true });
  }
  if ((m = path.match(/^\/reviews\/(\d+)\/(vote|replies)$/))) {
    if (!(await db.get('SELECT 1 FROM reviews WHERE id=?', m[1]))) return fail(404, 'Review not found.');
    if (m[2] === 'vote' && method === 'PUT') {
      const value = Number(input.value);
      if (![-1, 0, 1].includes(value)) return fail(400, 'Vote must be -1, 0 or 1.');
      await db.run('INSERT INTO review_votes (item_id,user_id,value) VALUES (?,?,?) ON CONFLICT(item_id,user_id) DO UPDATE SET value=excluded.value', m[1], me, value);
      const row = await db.get('SELECT COALESCE(SUM(value),0) AS score FROM review_votes WHERE item_id=?', m[1]);
      return send(200, { score: row.score, myVote: value });
    }
    if (m[2] === 'replies' && method === 'GET') return send(200, { items: await db.all('SELECT r.*, u.pseudo, u.avatar_url FROM review_replies r JOIN users u ON u.id=r.user_id WHERE review_id=? AND r.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?) ORDER BY r.id', m[1], me) });
    if (m[2] === 'replies' && method === 'POST') {
      const value = text(input.body, 5000);
      if (!value) return fail(400, 'Reply cannot be empty.');
      const reply = await db.get('INSERT INTO review_replies (review_id,user_id,body) VALUES (?,?,?) RETURNING *', m[1], me, value);
      const review = await db.get('SELECT user_id FROM reviews WHERE id=?', m[1]);
      await notifyDiscussion(db, me, 'review', m[1], value, review.user_id);
      return send(201, reply);
    }
  }

  if (path === '/communities') {
    if (method === 'GET') {
      const like = `%${text(q.get('q'), 50)}%`;
      return send(200, { items: await db.all('SELECT c.*, (SELECT COUNT(*) FROM forum_members WHERE community_id=c.id AND banned=0) AS members FROM communities c WHERE slug LIKE ? OR title LIKE ? ORDER BY members DESC LIMIT 50', like, like) });
    }
    if (method === 'POST') {
      const slug = text(input.slug, 40).toLowerCase();
      if (!/^[a-z0-9_]{3,40}$/.test(slug)) return fail(400, 'Name must be 3-40 letters, numbers or underscores.');
      if (await db.get('SELECT 1 FROM communities WHERE slug=?', slug)) return fail(409, 'That name is taken.');
      const row = await db.get('INSERT INTO communities (slug,title,description,rules,work_id,owner_id) VALUES (?,?,?,?,?,?) RETURNING *', slug, text(input.title, 100) || slug, text(input.description, 500), text(input.rules, 2000), Number(input.workId) || null, me);
      await db.run('INSERT INTO forum_members (community_id,user_id,mod) VALUES (?,?,1)', row.id, me);
      return send(201, row);
    }
  }
  if ((m = path.match(/^\/communities\/(\d+)\/join$/)) && (method === 'PUT' || method === 'DELETE')) {
    if (!(await db.get('SELECT 1 FROM communities WHERE id=?', m[1]))) return fail(404, 'Community not found.');
    if (method === 'PUT') await db.run('INSERT OR IGNORE INTO forum_members (community_id,user_id) VALUES (?,?)', m[1], me);
    else await db.run('DELETE FROM forum_members WHERE community_id=? AND user_id=? AND banned=0 AND mod=0', m[1], me);
    return send(200, { ok: true });
  }
  if ((m = path.match(/^\/communities\/(\d+)\/bans\/(\d+)$/)) && method === 'PUT') {
    if (!(await isMod(m[1]))) return fail(403, 'Moderators only.');
    await db.run('INSERT INTO forum_members (community_id,user_id,banned) VALUES (?,?,?) ON CONFLICT(community_id,user_id) DO UPDATE SET banned=excluded.banned WHERE mod=0', m[1], m[2], input.banned === false ? 0 : 1);
    return send(200, { ok: true });
  }
  if ((m = path.match(/^\/communities\/(\d+)\/reports$/)) && method === 'GET') {
    if (!(await isMod(m[1]))) return fail(403, 'Moderators only.');
    return send(200, { items: await db.all('SELECT * FROM forum_reports WHERE community_id=? ORDER BY id DESC LIMIT 100', m[1]) });
  }

  if (path === '/posts' && method === 'GET') {
    const where = [], params = [];
    const add = (sql, ...p) => { where.push(sql); params.push(...p); };
    if (q.get('community')) add('AND p.community_id=?', q.get('community'));
    if (q.get('home')) add('AND p.community_id IN (SELECT community_id FROM forum_members WHERE user_id=? AND banned=0)', me);
    if (q.get('saved')) add('AND p.id IN (SELECT post_id FROM forum_saves WHERE user_id=?)', me);
    if (q.get('author')) add('AND p.user_id=?', q.get('author'));
    if (q.get('q')) add('AND (p.title LIKE ? OR p.body LIKE ?)', `%${q.get('q')}%`, `%${q.get('q')}%`);
    const sorts = {
      new: 'p.id DESC',
      top: 'score DESC, p.id DESC',
      hot: "(score + 1) / (((julianday('now') - julianday(p.created_at)) * 24 + 2) * ((julianday('now') - julianday(p.created_at)) * 24 + 2)) DESC, p.id DESC",
    };
    return listPosts(where.join(' '), params, sorts[q.get('sort')] || sorts.hot);
  }
  if (path === '/posts' && method === 'POST') {
    const cid = Number(input.communityId);
    const title = text(input.title, 300);
    if (!title || !(await db.get('SELECT 1 FROM communities WHERE id=?', cid))) return fail(400, 'A title and community are required.');
    if ((await member(cid))?.banned) return fail(403, 'You are banned from this community.');
    const link_ = text(input.url, 2000);
    if (link_ && !/^https?:\/\//i.test(link_)) return fail(400, 'Links must start with http or https.');
    const options = pollOptions(input.poll);
    if (input.poll != null && !options) return fail(400, 'Provide 2–6 distinct options.');
    const row = await db.get('INSERT INTO forum_posts (community_id,user_id,title,body,url,image_url,flair,spoiler,nsfw) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *', cid, me, title, text(input.body, 20000), link_, text(input.imageUrl, 2000), text(input.flair, 40), input.spoiler ? 1 : 0, input.nsfw ? 1 : 0);
    if (options) await db.run('INSERT INTO polls (kind,target_id,options) VALUES (?,?,?)', 'post', row.id, JSON.stringify(options));
    await notifyDiscussion(db, me, 'post', row.id, row.title + ' ' + row.body);
    return send(201, row);
  }
  if ((m = path.match(/^\/(posts|comments)\/(\d+)\/vote$/)) && method === 'PUT') {
    const kind = m[1] === 'posts' ? 'post' : 'comment';
    const value = Number(input.value);
    if (![-1, 0, 1].includes(value)) return fail(400, 'Vote must be -1, 0 or 1.');
    if (!(await db.get(`SELECT 1 FROM forum_${kind}s WHERE id=? AND deleted=0`, m[2]))) return fail(404, 'Not found.');
    await db.run(`INSERT INTO forum_${kind}_votes (item_id,user_id,value) VALUES (?,?,?) ON CONFLICT(item_id,user_id) DO UPDATE SET value=excluded.value`, m[2], me, value);
    const row = await db.get(`SELECT COALESCE(SUM(value),0) AS score FROM forum_${kind}_votes WHERE item_id=?`, m[2]);
    return send(200, { score: row.score, myVote: value });
  }
  if ((m = path.match(/^\/posts\/(\d+)(\/save|\/comments|\/report)?$/))) {
    const post = await getPost(m[1]);
    if (!post) return fail(404, 'Post not found.');
    const action = m[2];
    if (!action && method === 'GET') return listPosts('AND p.id=?', [post.id], 'p.id');
    if (!action && method === 'DELETE') {
      if (post.user_id !== me && !(await isMod(post.community_id))) return fail(403, 'Not allowed.');
      await db.run('UPDATE forum_posts SET deleted=1 WHERE id=?', post.id);
      return send(200, { ok: true });
    }
    if (action === '/save' && (method === 'PUT' || method === 'DELETE')) {
      await db.run(method === 'PUT' ? 'INSERT OR IGNORE INTO forum_saves (post_id,user_id) VALUES (?,?)' : 'DELETE FROM forum_saves WHERE post_id=? AND user_id=?', post.id, me);
      return send(200, { saved: method === 'PUT' });
    }
    if (action === '/report' && method === 'POST') {
      if (input.commentId && !(await db.get('SELECT 1 FROM forum_comments WHERE id=? AND post_id=? AND deleted=0',input.commentId,post.id))) return fail(400,'Invalid comment.');
      const reason = text(input.reason, 500);
      if (!reason) return fail(400, 'Give a reason.');
      await db.run('INSERT INTO forum_reports (community_id,post_id,comment_id,user_id,reason) VALUES (?,?,?,?,?)', post.community_id, post.id, Number(input.commentId) || null, me, reason);
      return send(201, { ok: true });
    }
    if (action === '/comments' && method === 'GET') {
      const rows = await db.all(`SELECT c.*, ${publicRole}, u.pseudo, u.avatar_url, ${score('comment', 'c')} AS score,
        (SELECT value FROM forum_comment_votes WHERE item_id=c.id AND user_id=?) AS my_vote
        FROM forum_comments c JOIN users u ON u.id=c.user_id
        WHERE c.post_id=? AND c.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?) ORDER BY score DESC, c.id`, me, post.id, me);
      await attachPolls(db, rows, me, 'comment');
      const byId = new Map(rows.map((r) => [r.id, Object.assign(r, r.deleted ? { body: '', pseudo: '' } : {}, { replies: [] })]));
      const items = [];
      for (const r of rows) (r.parent_id ? byId.get(r.parent_id)?.replies : items)?.push(r);
      return send(200, { items });
    }
    if (action === '/comments' && method === 'POST') {
      if ((await member(post.community_id))?.banned) return fail(403, 'You are banned from this community.');
      const value = text(input.body, 10000);
      const parent = input.parentId ? await db.get('SELECT * FROM forum_comments WHERE id=? AND post_id=?', input.parentId, post.id) : null;
      if (!value || (input.parentId && !parent)) return fail(400, 'Invalid comment.');
      const options = pollOptions(input.poll);
      if (input.poll != null && !options) return fail(400, 'Provide 2–6 distinct options.');
      const row = await db.get('INSERT INTO forum_comments (post_id,user_id,parent_id,body) VALUES (?,?,?,?) RETURNING *', post.id, me, parent?.id ?? null, value);
      if (options) await db.run('INSERT INTO polls (kind,target_id,options) VALUES (?,?,?)', 'comment', row.id, JSON.stringify(options));
      const target = parent?.user_id ?? post.user_id;
      await notifyDiscussion(db, me, 'post', post.id, value, target);
      return send(201, row);
    }
  }
  if ((m = path.match(/^\/comments\/(\d+)$/)) && method === 'DELETE') {
    const c = await db.get('SELECT c.*, p.community_id FROM forum_comments c JOIN forum_posts p ON p.id=c.post_id WHERE c.id=?', m[1]);
    if (!c) return fail(404, 'Not found.');
    if (c.user_id !== me && !(await isMod(c.community_id))) return fail(403, 'Not allowed.');
    await db.run('UPDATE forum_comments SET deleted=1 WHERE id=?', c.id);
    return send(200, { ok: true });
  }
  if ((m = path.match(/^\/users\/(\d+)$/)) && method === 'GET') {
    const row = await db.get(`SELECT id, pseudo, bio, avatar_url,
      (SELECT COALESCE(SUM(v.value),0) FROM forum_post_votes v JOIN forum_posts p ON p.id=v.item_id WHERE p.user_id=users.id AND p.deleted=0) AS post_karma,
      (SELECT COALESCE(SUM(v.value),0) FROM forum_comment_votes v JOIN forum_comments c ON c.id=v.item_id WHERE c.user_id=users.id AND c.deleted=0) AS comment_karma
      FROM users WHERE id=?`, m[1]);
    return row ? send(200, row) : fail(404, 'User not found.');
  }
  if ((m = path.match(/^\/blocks\/(\d+)$/)) && (method === 'PUT' || method === 'DELETE')) {
    if (method === 'PUT') await db.run('DELETE FROM follows WHERE (follower_id=? AND following_id=?) OR (following_id=? AND follower_id=?)',me,m[1],me,m[1]);
    await db.run(method === 'PUT' ? 'INSERT OR IGNORE INTO forum_blocks (user_id,blocked_id) VALUES (?,?)' : 'DELETE FROM forum_blocks WHERE user_id=? AND blocked_id=?', me, m[1]);
    return send(200, { ok: true });
  }
  if ((m = path.match(/^\/targets\/(review|social)\/(\d+)$/)) && method === 'GET') {
    if (!user) return fail(401, 'Sign in first.');
    const review = m[1] === 'review';
    const row = await db.get(`SELECT t.id,t.user_id,t.created_at,t.spoiler,u.pseudo,u.avatar_url,
        ${review ? 't.body,t.title,t.rating' : 't.text AS body,t.image_url'},w.title AS work_title,
        (SELECT COUNT(*) FROM ${review ? 'review_replies WHERE review_id=t.id' : 'social_post_replies WHERE post_id=t.id AND deleted=0'}) AS replies,
        (SELECT COALESCE(SUM(value),0) FROM ${review ? 'review_votes WHERE item_id' : 'social_post_votes WHERE post_id'}=t.id) AS score,
        (SELECT value FROM ${review ? 'review_votes WHERE item_id' : 'social_post_votes WHERE post_id'}=t.id AND user_id=?) AS my_vote
      FROM ${review ? 'reviews' : 'social_posts'} t JOIN users u ON u.id=t.user_id LEFT JOIN works w ON w.id=t.work_id
      WHERE t.id=? ${review ? '' : 'AND t.deleted=0'} AND t.user_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?)`, me, m[2], me);
    return row ? send(200, { ...row, kind: m[1] }) : fail(404, 'Discussion unavailable.');
  }
  if (path === '/preferences') {
    if (!user) return fail(401, 'Sign in first.');
    if (method === 'PUT') {
      const flags = [input.replies, input.mentions, input.discoverable];
      if (flags.some(v => typeof v !== 'boolean')) return fail(400, 'Boolean settings required.');
      await db.run(`INSERT INTO community_preferences(user_id,replies,mentions,discoverable) VALUES(?,?,?,?)
        ON CONFLICT(user_id) DO UPDATE SET replies=excluded.replies,mentions=excluded.mentions,discoverable=excluded.discoverable`, me, ...flags.map(Number));
    }
    const prefs = await db.get('SELECT * FROM community_preferences WHERE user_id=?', me);
    const blocked = await db.all('SELECT u.id,u.pseudo FROM users u JOIN forum_blocks b ON b.blocked_id=u.id WHERE b.user_id=?', me);
    return send(200, { replies: !!(prefs?.replies ?? 1), mentions: !!(prefs?.mentions ?? 1), discoverable: !!(prefs?.discoverable ?? 1), blocked });
  }
  if (path === '/mentions' && method === 'GET') {
    if (!user) return fail(401, 'Sign in first.');
    const term = text(q.get('q'), 40);

    const items = await db.all(`SELECT u.id,u.pseudo,h.username,u.avatar_url FROM users u LEFT JOIN profile_identity h ON h.user_id=u.id LEFT JOIN community_preferences p ON p.user_id=u.id
      WHERE u.id<>? AND COALESCE(p.discoverable,1)=1 AND (instr(lower(u.pseudo),lower(?))>0 OR instr(h.username,lower(?))>0)
      AND NOT EXISTS (SELECT 1 FROM forum_blocks WHERE (user_id=? AND blocked_id=u.id) OR (user_id=u.id AND blocked_id=?))
      ORDER BY u.pseudo LIMIT 12`, me, term, term, me, me);
    return send(200, { items });
  }
  if (path === '/notifications') {
    if (!user) return fail(401, 'Sign in to continue.');
    if (method === 'PUT') {
      await db.run('UPDATE forum_notifications SET seen=1 WHERE user_id=?', me);
      await db.run('UPDATE community_alerts SET seen=1 WHERE user_id=?', me);
    }
    return send(200, { items: await db.all(`SELECT n.*,u.pseudo,u.avatar_url FROM (
      SELECT id,actor_id,'post' AS kind,post_id AS target_id,'reply' AS event,seen,created_at FROM forum_notifications WHERE user_id=?
      UNION ALL SELECT id,actor_id,kind,target_id,event,seen,created_at FROM community_alerts WHERE user_id=?
    ) n JOIN users u ON u.id=n.actor_id WHERE n.actor_id NOT IN (SELECT blocked_id FROM forum_blocks WHERE user_id=?)
    ORDER BY n.created_at DESC,n.id DESC LIMIT 50`, me,me,me) });
  }
  return fail(404, 'Not found.');
}

import { publicRole } from './moderation.js';
const blocked = (db,a,b) => db.get('SELECT 1 FROM forum_blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)',a,b,b,a);
export const profileSchema = [
  'CREATE TABLE IF NOT EXISTS profile_identity (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, username TEXT COLLATE NOCASE UNIQUE, pronouns TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS profile_options (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS inbox (owner INTEGER REFERENCES users(id) ON DELETE CASCADE, peer INTEGER REFERENCES users(id) ON DELETE CASCADE, state TEXT NOT NULL, last_read INTEGER DEFAULT 0, PRIMARY KEY(owner,peer))',
  "CREATE TABLE IF NOT EXISTS direct_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, sender INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, recipient INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')))",
  'CREATE INDEX IF NOT EXISTS message_pair ON direct_messages(sender,recipient,id)',
  'CREATE INDEX IF NOT EXISTS follows_reverse ON follows(following_id,follower_id)',
];
const options = async (db,id) => JSON.parse((await db.get('SELECT data FROM profile_options WHERE user_id=?', id))?.data || '{}');
export async function profileRoutes({db,method,path,user,send,body,url,formatQuoteCard}) {
  const me = user?.id || 0, get = method === 'GET';
  const ok = data => send(200,data);
  const fail = (status,error) => send(status,{error});
  const query = url.searchParams;
  const offset = Math.max(0,parseInt(query.get('offset')) || 0);
  if (!me) return fail(401,'Sign in first.');
  if (path === '/identity' && get) {
    return ok(await db.get('SELECT username,pronouns FROM profile_identity WHERE user_id=?',me) || {username:null,pronouns:''});
  }
  if (path === '/identity' && method === 'PUT') {
    const input = await body();
    if (typeof input?.username !== 'string' || typeof input?.pronouns !== 'string') return fail(400,'Provide both fields or leave them blank.');
    const username = input.username.trim().replace(/^@/,'').toLowerCase() || null;
    const pronouns = input.pronouns.trim();
    if (username && !/^[a-z0-9_]{3,24}$/.test(username)) return fail(400,'Use 3–24 letters (a–z), numbers or underscores.');
    if (pronouns.length > 32 || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(pronouns)) return fail(400,'Use one line of up to 32 characters for pronouns.');
    try {
      await db.run('INSERT INTO profile_identity(user_id,username,pronouns) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET username=excluded.username,pronouns=excluded.pronouns',me,username,pronouns);
    } catch (err) {
      if (/UNIQUE constraint failed: profile_identity.username/i.test(err.message)) return fail(409,'Username already taken.');
      throw err;
    }
    return ok({username,pronouns});
  }
  if (path === '/showcase' && method === 'PUT') {
    const input = await body();
    const banner = String(input.banner || '');
    if (banner && !/^\/api\/media\/[\w-]{1,100}$/.test(banner)) return fail(400,'Upload a banner first.');
    const titles = (source,max) => (Array.isArray(source) ? source : []).slice(0,max).map(item => ({
      mode:['Manga','Anime','Novel','TV & Movies'].includes(item?.mode) ? item.mode : '',
      title:String(item?.title || '').trim().slice(0,160),
      cover:/^https:\/\/[^\s]{1,600}$/.test(item?.cover) ? item.cover : ''
    })).filter(x => x.title);
    const data = {banner, favorites:titles(input.favorites,3), shelf:titles(input.shelf,24), color:Math.min(6,Math.max(0,parseInt(input.color)||0)),
      stats:input.stats===true,comments:input.comments===true,library:input.library===true,
      messages:input.messages!==false, pinned: Number(input.pinned)||0};
    await db.run('INSERT INTO profile_options(user_id,data) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data',me,JSON.stringify(data));
    return ok(data);
  }
  if (path === '/people' && get) {
    const id = Number(query.get('id')) || me;
    const type = query.get('type');
    const term = (query.get('q')||'').trim().slice(0,40);
    if (await blocked(db,me,id)) return fail(404,'Unavailable.');
    const filter = type==='followers' ? 'AND u.id IN (SELECT follower_id FROM follows WHERE following_id=?)'
      : type==='following' ? 'AND u.id IN (SELECT following_id FROM follows WHERE follower_id=?)'
      : 'AND u.id<>?';
    const rows = await db.all('SELECT u.id,u.pseudo,h.username,u.avatar_url,u.bio, EXISTS(SELECT 1 FROM follows WHERE follower_id=? AND following_id=u.id) AS followed, EXISTS(SELECT 1 FROM follows WHERE follower_id=u.id AND following_id=?) AS followsMe FROM users u LEFT JOIN profile_identity h ON h.user_id=u.id LEFT JOIN community_preferences p ON p.user_id=u.id WHERE COALESCE(p.discoverable,1)=1 AND (instr(lower(u.pseudo),lower(?))>0 OR instr(h.username,lower(?))>0) AND NOT EXISTS(SELECT 1 FROM forum_blocks WHERE (user_id=? AND blocked_id=u.id) OR (blocked_id=? AND user_id=u.id)) '+filter+(type==='suggested'?' AND NOT EXISTS(SELECT 1 FROM follows WHERE follower_id=? AND following_id=u.id)':'')+' ORDER BY followsMe DESC,u.id DESC LIMIT 30 OFFSET ?',me,me,term,term.replace(/^@/, ""),me,me,...(type==='suggested'?[me,me]:[id]),offset);
    return ok({items:rows});
  }
  if (path === '/inbox' && get) {
    const items = await db.all('SELECT u.id,u.pseudo,u.avatar_url,i.state, (SELECT MAX(id) FROM direct_messages WHERE (sender=i.owner AND recipient=i.peer) OR (sender=i.peer AND recipient=i.owner)) AS latest, (SELECT count(*) FROM direct_messages WHERE sender=i.peer AND recipient=i.owner AND id>i.last_read) AS unread FROM inbox i JOIN users u ON u.id=i.peer WHERE i.owner=? AND NOT EXISTS(SELECT 1 FROM forum_blocks WHERE (user_id=i.peer AND blocked_id=i.owner) OR (user_id=i.owner AND blocked_id=i.peer)) ORDER BY latest DESC LIMIT 50 OFFSET ?',me,offset);
    return ok({items});
  }
  const m = path.match(/^\/(members|following|messages)\/(\d+)$/);
  if (!m) return fail(404,'Not found.');
  const id = Number(m[2]);
  const target = await db.get(`SELECT u.id,pseudo,bio,avatar_url,created_at,h.username,h.pronouns,${publicRole} FROM users u LEFT JOIN profile_identity h ON h.user_id=u.id WHERE u.id=?`,id);
  if (!target || await blocked(db,me,id)) return fail(404,'Member unavailable.');
  const prefs = await options(db,id);
  if (m[1]==='members' && get) {
    const counts = await db.get('SELECT (SELECT COUNT(*) FROM follows WHERE following_id=?) followers,(SELECT COUNT(*) FROM follows WHERE follower_id=?) following, EXISTS(SELECT 1 FROM follows WHERE follower_id=? AND following_id=?) followed, EXISTS(SELECT 1 FROM follows WHERE follower_id=? AND following_id=?) followsMe, (SELECT COUNT(*) FROM forum_posts WHERE user_id=? AND deleted=0)+(SELECT COUNT(*) FROM social_posts WHERE user_id=? AND deleted=0) posts',id,id,me,id,id,me,id,id);
    const quotes = await db.all('SELECT DISTINCT q.* FROM quote_cards q JOIN social_posts s ON s.quote_card_id=q.id WHERE q.user_id=? AND s.user_id=? AND s.deleted=0 AND s.spoiler=0 AND q.spoiler=0 ORDER BY q.id DESC LIMIT 40',id,id);
    const comments = me===id || prefs.comments ? await db.all('SELECT c.id,c.post_id,c.body,c.created_at FROM forum_comments c JOIN forum_posts p ON p.id=c.post_id WHERE c.user_id=? AND c.deleted=0 AND p.deleted=0 AND p.spoiler=0 AND p.nsfw=0 ORDER BY c.id DESC LIMIT 30',id) : undefined;
    const stats = me===id || prefs.stats ? await db.get('SELECT (SELECT COUNT(*) FROM forum_comments WHERE user_id=? AND deleted=0) comments,(SELECT COUNT(*) FROM reviews WHERE user_id=?) reviews',id,id) : undefined;
    if (me!==id && !prefs.library) delete prefs.shelf;
    return ok({...target,...counts,canAdmin:me===id && user.role==="admin",options:prefs,comments,stats,quotes:quotes.map(q => ({...formatQuoteCard(q),work_title:q.work_title,quoted_text:q.quoted_text})),self:me===id});
  }
  if (id===me) return fail(400,'Choose another member.');
  if (m[1]==='following') {
    if (method==='PUT') {
      const result = await db.run('INSERT OR IGNORE INTO follows(follower_id,following_id) VALUES(?,?)',me,id);
      if (result.changes) {
        await db.run("DELETE FROM community_alerts WHERE user_id=? AND actor_id=? AND event='follow'",id,me);
        await db.run("INSERT INTO community_alerts(user_id,actor_id,kind,target_id,event) VALUES (?,?,'member',?,'follow')",id,me,me);
      }
    } else if (method==='DELETE') await db.run('DELETE FROM follows WHERE follower_id=? AND following_id=?',me,id);
    else return fail(405,'Unsupported action.');
    return ok({ok:true});
  }
  if (m[1]!=='messages') return fail(405,'Unsupported action.');
  const mine = await db.get('SELECT * FROM inbox WHERE owner=? AND peer=?',me,id);
  if (get) {
    const items = await db.all('SELECT id,sender,body,created_at,parent_id FROM direct_messages WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?) ORDER BY id DESC LIMIT 60 OFFSET ?',me,id,id,me,offset);
    return ok({threadedMessages:true,items:items.reverse(),state:mine?.state||'new',pseudo:target.pseudo});
  }
  const data = await body();
  if (method==='DELETE') {
    if (!Number.isSafeInteger(data.messageId)) return fail(400,'Invalid message.');
    const result = await db.run('DELETE FROM direct_messages WHERE id=? AND sender=? AND recipient=?',data.messageId,me,id);
    return result.changes ? ok({ok:true}) : fail(403,'Only your own messages can be deleted.');
  }
  if (method==='PATCH' && data.messageId !== undefined) {
    const value = typeof data.body === 'string' ? data.body.trim() : '';
    if (!Number.isSafeInteger(data.messageId) || !value || value.length>2000) return fail(400,'Invalid message.');
    const result = await db.run('UPDATE direct_messages SET body=? WHERE id=? AND sender=? AND recipient=?',value,data.messageId,me,id);
    return result.changes ? ok({ok:true}) : fail(403,'Only your own messages can be edited.');
  }
  if (method==='PATCH' && mine) {
    if (data.state==='accepted' || (data.state==='archived' && mine.state!=='request')) await db.run('UPDATE inbox SET state=? WHERE owner=? AND peer=?',data.state,me,id);
    if (Number.isSafeInteger(data.read)) await db.run('UPDATE inbox SET last_read=max(last_read,?) WHERE owner=? AND peer=?',data.read,me,id);
    return ok({ok:true});
  }
  if (method!=='POST') return fail(405,'Unsupported action.');
  const text = String(data.body||'').trim();
  if (!text || text.length>2000) return fail(400,'Write 1–2000 characters.');
  if (prefs.messages===false) return fail(403,'Messages are disabled.');
  if (mine?.state==='request') return fail(403,'Accept the request first.');
  const parent = data.parentId ?? null;
  if (parent !== null && (!Number.isSafeInteger(parent) || !await db.get(
    'SELECT 1 FROM direct_messages WHERE id=? AND ((sender=? AND recipient=?) OR (sender=? AND recipient=?))',
    parent,me,id,id,me))) return fail(400,'Reply target unavailable.');
  const peer = await db.get('SELECT state FROM inbox WHERE owner=? AND peer=?',id,me);
  if (peer?.state==='request') return fail(403,'Wait for this member to accept.');
  const known = await db.get('SELECT 1 FROM follows WHERE follower_id=? AND following_id=?',id,me);
  if (!peer) {
    const reserved = await db.run('INSERT OR IGNORE INTO inbox(owner,peer,state) VALUES(?,?,?)',id,me,known?'accepted':'request');
    if (!reserved.changes) return fail(409,'Try again.');
  }
  await db.run("INSERT INTO inbox(owner,peer,state) VALUES(?,?,'accepted') ON CONFLICT(owner,peer) DO UPDATE SET state='accepted'",me,id);
  await db.run('INSERT INTO direct_messages(sender,recipient,body,parent_id) VALUES(?,?,?,?)',me,id,text,parent);
  return ok({ok:true});
}

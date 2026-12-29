// Numeric GitHub identity, never a nickname or an email match. Forks can override or disable.
export const owner = process.env.COMMUNITY_OWNER_GITHUB_ID ?? '135054158';
export const publicRole = `CASE WHEN EXISTS(SELECT 1 FROM oauth_accounts oa
  WHERE oa.user_id=u.id AND oa.provider='github' AND oa.provider_user_id='${/^\d+$/.test(owner) ? owner : '-1'}')
  THEN 'admin' ELSE u.role END AS role`;

const types = new Map([
  ['posts', 'forum_posts'], ['comments','forum_comments'], ['chapter-comments','comments'],
  ['social','social_posts'], ['social-replies','social_post_replies'],
  ['reviews','reviews'], ['review-replies','review_replies'],
]);

export async function editContent(db, kind, id, me, method, input, send) {
  const table = types.get(kind);
  const reject = (code,error) => send(code,{error});
  if (!table) return reject(404,'Unknown content.');
  const row = await db.get(`SELECT * FROM ${table} WHERE id=?`,id);
  if (!row || row.deleted) return reject(404,'Content unavailable.');
  if (!me || row.user_id !== me) return reject(403,'Only the author can edit this.');
  const cid = row.community_id ?? (kind === 'comments' ?
    (await db.get('SELECT community_id FROM forum_posts WHERE id=? AND deleted=0',row.post_id))?.community_id : null);
  if (kind === 'comments' && !cid) return reject(404,'Post unavailable.');
  if (cid && await db.get('SELECT 1 FROM forum_members WHERE community_id=? AND user_id=? AND banned=1',cid,me))
    return reject(403,'You cannot edit in this community.');
  const column = kind === 'social' ? 'text' : 'body';
  const hasTitle = kind === 'posts' || kind === 'reviews';
  const limit = kind === 'posts' ? 20000 : kind === 'comments' ? 10000 : 5000;
  if (method === 'GET') return send(200,{body:row[column],title:hasTitle ? row.title : undefined,limit});
  const value = typeof input.body === 'string' ? input.body.trim() : '';
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (value.length > limit || title.length > 300 || (kind === 'posts' ? !title : !value))
    return reject(400,'Check the title and message length.');
  const alive = row.deleted === undefined ? '' : ' AND deleted=0';
  const args = hasTitle ? [title,value] : [value];
  const result = await db.run(`UPDATE ${table} SET ${hasTitle ? 'title=?, ' : ''}${column}=? WHERE id=? AND user_id=?${alive}`,...args,id,me);
  return result.changes ? send(200,{ok:true}) : reject(409,'Content changed. Refresh and retry.');
}

export async function adminRoutes(db,path,method,input,user,send) {
  if (user?.role !== 'admin') return send(403,{error:'Admin sign-in required.'});
  if (path === '/admin' && method === 'GET') {
    const reports = await db.all(`SELECT 'forum' AS queue,id,CASE WHEN comment_id IS NULL THEN 'posts' ELSE 'comments' END AS kind,
      COALESCE(comment_id,post_id) AS target_id, reason, created_at,community_id FROM forum_reports
      UNION ALL SELECT 'content',id,kind,target_id,reason,created_at,NULL FROM content_reports
      ORDER BY created_at DESC LIMIT 40`);
    // One query per content type rather than one remote round trip for each report.
    await Promise.all([...types].map(async ([kind,table]) => {
      const subset = reports.filter(report => report.kind === kind);
      if (!subset.length) return;
      const fields = kind === 'comments' ? ',p.community_id AS verifiedCommunity' : '';
      const join = kind === 'comments' ? ' JOIN forum_posts p ON p.id=t.post_id' : '';
      const rows = await db.all(`SELECT t.*,u.pseudo${fields} FROM ${table} t JOIN users u ON u.id=t.user_id${join}
        WHERE t.id IN (${subset.map(()=>'?').join(',')})`, ...subset.map(r => r.target_id));
      for (const report of subset) {
        const item = rows.find(row => row.id === report.target_id);
        if (!item || item.deleted) continue;
        Object.assign(report,{author:item.pseudo,authorId:item.user_id,
          community_id: item.verifiedCommunity ?? item.community_id ?? null,
          preview:[item.title,item.body ?? item.text].filter(Boolean).join(' · ').slice(0,500)});
      }
    }));
    const bans = await db.all(`SELECT m.community_id,m.user_id,u.pseudo,c.slug FROM forum_members m
      JOIN users u ON u.id=m.user_id JOIN communities c ON c.id=m.community_id WHERE m.banned=1 ORDER BY u.pseudo LIMIT 100`);
    const stats = await db.get('SELECT (SELECT COUNT(*) FROM users) members,(SELECT COUNT(*) FROM forum_posts WHERE deleted=0) posts,(SELECT COUNT(*) FROM forum_comments WHERE deleted=0) replies');
    const settings = await db.get('SELECT paused FROM forum_settings WHERE id=1');
    return send(200,{reports,bans,...stats,paused:!!settings?.paused});
  }
  if (path === '/admin/settings' && method === 'PUT' && typeof input.paused === 'boolean') {
    await db.run('INSERT INTO forum_settings(id,paused) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET paused=excluded.paused',Number(input.paused));
    return send(200,{ok:true});
  }
  const match = path.match(/^\/admin\/reports\/(forum|content)\/(\d+)$/);
  if (match && method === 'DELETE') {
    const table = match[1]==='forum' ? 'forum_reports' : 'content_reports';
    await db.run(`DELETE FROM ${table} WHERE id=?`,match[2]);
    return send(200,{ok:true});
  }
  return send(404,{error:'Unknown moderation action.'});
}

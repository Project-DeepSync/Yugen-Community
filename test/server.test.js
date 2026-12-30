import { hostingPolicy, mediaAllowance } from '../src/hosting.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createCommunityServer } from '../src/server.js';

async function withServer(fn, policy = hostingPolicy(), githubId = "gh-456") {
  const db = await openDatabase(':memory:');
  const server = createCommunityServer(db, {
    policy,
    verifyGoogleIdToken: async (idToken) => {
      assert.equal(idToken, 'mock-google-id-token');
      return {
        provider: 'google',
        providerUserId: 'google-123',
        email: 'google.user@example.com',
        pseudo: 'GoogleReader',
        avatarUrl: 'https://example.com/g.png',
      };
    },
    verifyGitHubAccessToken: async (accessToken) => {
      assert.equal(accessToken, 'mock-github-token');
      return {
        provider: 'github',
        providerUserId: githubId,
        email: 'gh.user@example.com',
        pseudo: 'GitHubReader',
        avatarUrl: 'https://example.com/gh.png',
      };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
}

async function api(baseUrl, path, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('health endpoint reports all media types and universal sources', async () => {
  await withServer(async (baseUrl) => {
    const { status, json } = await api(baseUrl, '/api/health');
    assert.equal(status, 200);
    assert.equal(json.universalSources, true);
    assert.deepEqual(json.mediaTypes, ['ANIME', 'MANGA', 'NOVEL']);
  });
});

test('supports email, google, and github sign-in', async () => {
  await withServer(async (baseUrl) => {
    const reg = await api(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { email: 'reader@yugen.app', password: 'password123', pseudo: 'YugenFan' },
    });
    assert.equal(reg.status, 201);
    assert.ok(reg.json.token);
    assert.equal(reg.json.pseudo, 'YugenFan');

    const login = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'reader@yugen.app', password: 'password123' },
    });
    assert.equal(login.status, 200);
    assert.ok(login.json.token);

    const google = await api(baseUrl, '/api/auth/google', {
      method: 'POST',
      body: { idToken: 'mock-google-id-token' },
    });
    assert.equal(google.status, 200);
    assert.equal(google.json.pseudo, 'GoogleReader');

    const github = await api(baseUrl, '/api/auth/github', {
      method: 'POST',
      body: { accessToken: 'mock-github-token' },
    });
    assert.equal(github.status, 200);
    assert.equal(github.json.pseudo, 'GitHubReader');
  });
});

test('resolves any anime, manga, or novel source and handles comments, quote cards, and feed', async () => {
  await withServer(async (baseUrl) => {
    const auth = await api(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { email: 'test@yugen.app', password: 'password123', pseudo: 'Tester' },
    });
    const token = auth.json.token;

    for (const [mediaType, source, workKey, chapterKey] of [
      ['ANIME', 'aniwatch', '/watch/frieren-123', '/watch/frieren-123?ep=1'],
      ['MANGA', 'mangadex', '/title/one-piece', '/chapter/abc-1100'],
      ['NOVEL', 'novelbin', '/b/shadow-slave', '/b/shadow-slave/chapter-1'],
    ]) {
      const resolved = await api(baseUrl, '/api/threads/resolve', {
        method: 'POST',
        body: { mediaType, source, workKey, workTitle: `${mediaType} Title`, chapterKey, chapterTitle: 'Ch 1' },
      });
      assert.equal(resolved.status, 200);
      assert.equal(resolved.json.mediaType, mediaType);
      assert.equal(resolved.json.source, source);

      const post = await api(baseUrl, `/api/threads/${resolved.json.threadId}/comments`, {
        method: 'POST',
        token,
        body: { body: `Great ${mediaType} episode/chapter!` },
      });
      assert.equal(post.status, 201);

      const list = await api(baseUrl, `/api/threads/${resolved.json.threadId}/comments`, { token });
      assert.equal(list.status, 200);
      assert.equal(list.json.totalElements, 1);
      assert.equal(list.json.sourceRef.source, source);
      assert.equal(list.json.sourceRef.mediaType, mediaType);
      assert.equal(list.json.sourceRef.chapterKey, chapterKey);
      assert.equal(list.json.sourceRef.workKey, workKey);
      assert.equal(list.json.content[0].body, `Great ${mediaType} episode/chapter!`);
      const comment = list.json.content[0];
      for (const reacted of [true, false]) {
        const toggle = await api(baseUrl, '/api/comments/' + comment.id + '/reactions', {
          method: 'PUT', token, body: { emoji: '❤️' },
        });
        assert.equal(toggle.json.reacted, reacted);
        const updated = await api(baseUrl, '/api/threads/' + resolved.json.threadId + '/comments', { token });
        assert.deepEqual(updated.json.content[0].reactions, reacted ? [{ emoji: '❤️', count: 1, reacted: true }] : []);
      }
    }

    const novel = { mediaType:'NOVEL', source:'test', workKey:'book', chapterKey:'chapter' };
    const { threadId } = (await api(baseUrl, '/api/threads/resolve', {method:'POST', token, body:novel})).json;
    const root = '/api/threads/' + threadId;
    for (const blockIndex of [0, 4]) {
      assert.equal((await api(baseUrl, root + '/passages/comments', {
        method:'POST', token, body:{blockIndex,body:'Passage ' + blockIndex},
      })).status, 201);
    }
    const chapter = (await api(baseUrl, root + '/comments', {token})).json;
    assert.equal(chapter.totalElements, 2);
    assert.deepEqual(chapter.content.map(c=>c.blockIndex), [4,0]);
    const first = (await api(baseUrl, root + '/passages/0/comments', {token})).json;
    assert.deepEqual(first.content.map(c=>c.blockIndex), [0]);
    const counts = (await api(baseUrl, '/api/threads/resolve', {method:'POST', token, body:novel})).json;
    assert.equal(counts.commentCount, 2);
    const indicators = await api(baseUrl, '/api/threads/paragraph-counts', {method:'POST', token, body:novel});
    assert.deepEqual(indicators.json.items, [{blockIndex:0,count:1},{blockIndex:4,count:1}]);
    const other = await api(baseUrl, '/api/threads/paragraph-counts', {method:'POST', token, body:{...novel, chapterKey:'missing'}});
    assert.deepEqual(other.json.items, []);

    // Quote card + social feed
    const quote = await api(baseUrl, '/api/quotes', {
      method: 'POST',
      token,
      body: {
        quotedText: 'There is nothing more pathetic than a slave who begins to trust his slaver.',
        workTitle: 'Shadow Slave',
        chapterTitle: 'Chapter 1',
        template: 'MIDNIGHT',
        backdrop: 'AURORA',
        blurRadius: 12.5, fontFamily: 'SANS', textAlign: 'RIGHT', italic: true, signature: '',
        shareToFeed: true,
        caption: 'Favorite line!',
      },
    });
    assert.equal(quote.status, 201);
    assert.equal(quote.json.template, 'MIDNIGHT');
    assert.equal(quote.json.blurRadius, 12.5);
    assert.equal(quote.json.signature, '');
    const gallery = await api(baseUrl, '/api/me/quotes', { token });
    assert.deepEqual(gallery.json.items[0], quote.json);
    const profileCard = await api(baseUrl, '/api/forum/profile/members/' + quote.json.userId, { token });
    const published = profileCard.json.quotes[0];
    for (const key of ['template','backdrop','blurRadius','fontFamily','textAlign','italic','signature']) {
      assert.equal(published[key], quote.json[key]);
    }

    const feed = await api(baseUrl, '/api/social/feed', { token });
    assert.equal(feed.status, 200);
    assert.equal(feed.json.items.length, 1);
    assert.equal(feed.json.items[0].quoteCard.quotedText, 'There is nothing more pathetic than a slave who begins to trust his slaver.');

    const legacy = feed.json.items[0];
    const reply = await api(baseUrl, '/api/social/posts/' + legacy.id + '/replies', {
      method: 'POST', token, body: { body: 'Still here' },
    });
    assert.equal(reply.status, 201);
    const merged = await api(baseUrl, '/api/forum/feed?filter=posts');
    assert.equal(merged.status, 200);
    const copy = merged.json.items.find(x => x.kind === 'social' && x.id === legacy.id);
    assert.equal(copy.replies, 1);
    assert.deepEqual(copy.quoteCard, legacy.quoteCard);
    assert.equal(copy.body, legacy.content.text);

    // Image upload + image in post
    const samplePngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const media = await api(baseUrl, '/api/media/upload', {
      method: 'POST',
      token,
      body: { dataBase64: samplePngBase64, mimeType: 'image/png' },
    });
    assert.equal(media.status, 201);
    assert.ok(media.json.url.startsWith('/api/media/'));

    const imgPost = await api(baseUrl, '/api/social/posts', {
      method: 'POST',
      token,
      body: { text: 'Look at this panel!', imageUrl: media.json.url },
    });
    assert.equal(imgPost.status, 201);

    const feed2 = await api(baseUrl, '/api/social/feed', { token });
    assert.equal(feed2.json.items[0].content.imageUrl, media.json.url);

    const imgRes = await fetch(`${baseUrl}${media.json.url}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
  });
});

test('forum: community, post, vote, nested replies, notifications, moderation', async () => {
  await withServer(async (base) => {
    const call = async (path, method = 'GET', body, token) => {
      const res = await fetch(base + '/api/' + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
      return { status: res.status, ...(await res.json()) };
    };
    const join = async (n) => (await call('auth/register', 'POST', { email: `${n}@x.com`, password: 'password123', pseudo: n })).token;
    const a = await join('alice'), b = await join('bob');
    const c = await call('forum/communities', 'POST', { slug: 'novels' }, a);
    const p = await call('forum/posts', 'POST', { communityId: c.id, title: 'Hello' }, a);
    assert.equal(p.status, 201);
    assert.equal((await call(`forum/posts/${p.id}/vote`, 'PUT', { value: 1 }, b)).score, 1);
    const one = await call(`forum/posts/${p.id}/comments`, 'POST', { body: 'one' }, b);
    await call(`forum/posts/${p.id}/comments`, 'POST', { body: 'two', parentId: one.id }, a);
    assert.equal((await call(`forum/posts/${p.id}/comments`)).items[0].replies[0].body, 'two');
    assert.equal((await call('forum/notifications', 'GET', undefined, b)).items.length, 1);
    for (const sort of ['hot', 'new', 'top']) assert.equal((await call(`forum/posts?sort=${sort}`)).items.length, 1);
    assert.equal((await call(`forum/posts/${p.id}`, 'DELETE', undefined, b)).status, 403);
    assert.equal((await call('forum/posts', 'POST', { communityId: c.id, title: 'x' })).status, 401);
  });
});

test('unified feed, nested chapter replies, review votes and replies', async () => {
  await withServer(async (base) => {
    let token;
    const call = async (path, method = 'GET', body) => {
      const res = await fetch(base + '/api/' + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
      return res.json();
    };
    token = (await call('auth/register', 'POST', { email: 'a@x.com', password: 'password123', pseudo: 'a' })).token;
    const t = await call('threads/resolve', 'POST', { mediaType: 'ANIME', source: 's', workKey: 'w', workTitle: 'W', chapterKey: '1', chapterTitle: 'Ep 1' });
    const threadId = t.threadId ?? t.id ?? t.thread?.id;
    const one = await call(`threads/${threadId}/comments`, 'POST', { body: 'one', timestampSec: 5 });
    const two = await call(`threads/${threadId}/comments`, 'POST', { body: 'two', parentId: one.id });
    await call(`threads/${threadId}/comments`, 'POST', { body: 'three', parentId: two.id });
    assert.equal((await call(`threads/${threadId}/comments?sort=top`)).content[0].replies[0].replies[0].body, 'three');
    const f = await call('forum/feed');
    assert.equal(f.items[0].comment_id, one.id);
    assert.equal(f.items[0].body, 'one');
    assert.equal(f.items[0].timestamp_sec, 5);
    assert.equal(f.items[0].replies, 3);
    const workId = f.items[0].work_id;
    await call(`works/${workId}/reviews`, 'PUT', { rating: 4, title: 'Good' });
    const review = (await call(`works/${workId}/reviews`)).items[0];
    assert.equal((await call(`forum/reviews/${review.id}/vote`, 'PUT', { value: 1 })).score, 1);
    await call(`forum/reviews/${review.id}/replies`, 'POST', { body: 'agreed' });
    await call('social/posts', 'POST', { text: 'hi', mediaType: 'ANIME' });
    const feed = (await call('forum/feed?mediaType=ANIME&sort=top')).items;
    assert.deepEqual(feed.map((i) => i.kind).sort(), ['chapter', 'review', 'social']);
    assert.equal(feed[0].kind, 'review');
    for (const body of ['second', 'third', 'fourth']) {
      await call(`threads/${threadId}/comments`, 'POST', { body });
    }
    const ranked = (await call(`threads/${threadId}/comments?sort=top`)).content;
    assert.deepEqual(ranked.map(c => c.arrivalRank), [undefined, 3, 2, 1]);
    assert.equal(ranked[3].replies[0].arrivalRank, undefined);
    assert.equal((await call(`threads/${threadId}/comments?page=1&size=2`)).content[0].arrivalRank, 2);
  });
});

test('polls, mode separation, reports, blocks and owner-only removal', async () => {
  await withServer(async base => {
    const call = async (path, token, body, method = body ? 'POST' : 'GET', expected) => {
      const res = await fetch(base + '/api/' + path, {
        method, body: body && JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      });
      const data = await res.json();
      if (expected) assert.equal(res.status, expected, path);
      else assert.ok(res.ok, path + ' ' + res.status + ' ' + data.error);
      return data;
    };
    const join = async pseudo => (await call('auth/register', null, { pseudo, email: pseudo + '@example.invalid', password: 'test-password' })).token;
    const a = await join('Maple'), b = await join('Rowan');
    const me = await call('users/me', a);
    const poll = ['Weekly', 'Monthly'];
    const communityId = (await call('forum/communities', a, { slug: 'weekly' })).id;
    await call('forum/posts', a, { communityId, title: 'Bad', poll: ['Yes', ' YES '] }, 'POST', 400);
    const post = await call('forum/posts', a, { communityId, title: 'Schedule?', poll });
    const vote = async (p, choice, who = b, expected = 200) =>
      call('forum/polls/' + p.id + '/vote', who, { choice }, 'PUT', expected);
    const first = (await call('forum/posts/' + post.id, b)).items[0].poll;
    await vote(first, 0, null, 401);
    await vote(first, 2, b, 400);
    assert.deepEqual((await vote(first, 0)).counts, [1, 0]);
    assert.deepEqual((await vote(first, 1)).counts, [0, 1]);
    await vote(first, 0, a);
    assert.deepEqual((await call('forum/feed', b)).items[0].poll.counts, [1, 1]);
    const path = 'forum/posts/' + post.id + '/comments';
    const reply = await call(path, a, { body: 'Release?', poll });
    await vote((await call(path, b)).items[0].poll, 0);
    const targets = ['forum/comments/' + reply.id];
    for (const mediaType of ['MANGA', 'ANIME', 'MOVIES', 'NOVEL']) {
      const t = await call('threads/resolve', a, { mediaType, source: 'test', workKey: 'same', workTitle: 'Same', chapterKey: '1', chapterTitle: 'First' });
      const comments = 'threads/' + t.threadId + '/comments';
      const comment = await call(comments, a, { body: mediaType, poll });
      const chapter = (await call('forum/feed?filter=chapters&mediaType=' + mediaType, b)).items;
      assert.equal(chapter.length, 1);
      assert.equal(chapter[0].body, mediaType);
      assert.equal(chapter[0].comment_id, comment.id);
      await vote(chapter[0].poll, 1);
      assert.equal((await call(comments, b)).content[0].poll.choice, 1);
      const reviewPath = 'works/' + t.workId + '/reviews';
      await call(reviewPath, a, { rating: 4, body: 'Worth it' }, 'PUT');
      const review = (await call(reviewPath, b)).items[0];
      const rr = await call('forum/reviews/' + review.id + '/replies', a, { body: 'Yes' });
      targets.push('forum/review-replies/' + rr.id, 'forum/reviews/' + review.id, 'comments/' + comment.id);
    }
    const social = await call('social/posts', a, { text: 'Hello', mediaType: 'MANGA' });
    const sr = await call('social/posts/' + social.id + '/replies', a, { body: 'Hi' });
    targets.push('forum/social-replies/' + sr.id, 'forum/social/' + social.id, 'forum/posts/' + post.id);
    await call('forum/blocks/' + me.id, b, {}, 'PUT');
    assert.equal((await call('forum/feed', b)).items.length, 0);
    await call('forum/blocks/' + me.id, b, null, 'DELETE');
    await call('forum/reports', b, null, 'GET', 403);
    for (const target of targets) {
      await call(target.replace(/^comments\//, 'forum/chapter-comments/') + '/report', b, { reason: 'Test' });
      await call(target, b, null, 'DELETE', 403);
      await call(target, a, null, 'DELETE');
    }
    await vote(first, 0, b, 404);
  });
});

test('in-app mentions, preferences, blocks and reply routing', async () => {
  await withServer(async base => {
    const call = async (path, token, data, method = data ? 'POST' : 'GET') => {
      const res = await fetch(base + '/api/' + path, { method, body: data && JSON.stringify(data),
        headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } });
      assert.ok(res.ok, path + ' ' + res.status);
      return res.json();
    };
    const join = async pseudo => (await call('auth/register', null, { pseudo, email: pseudo + '@example.invalid', password: 'test-password' })).token;
    const a = await join('Blue'), b = await join('Olive');
    const member = (await call('forum/mentions?q=Oli', a)).items[0];
    assert.equal(member.pseudo, 'Olive');
    const alerts = async () => (await call('forum/notifications', b)).items;
    const t = await call('threads/resolve', a, { mediaType: 'MANGA', source: 'test', workKey: 'story', chapterKey: '1' });
    const path = 'threads/' + t.threadId + '/comments';
    const parent = await call(path, b, { body: 'Question' });
    await call(path, a, { body: 'Hi @Olive#' + member.id, parentId: parent.id });
    assert.equal((await alerts()).length, 1);
    assert.equal((await alerts())[0].event, 'mention');
    await call('forum/notifications', b, {}, 'PUT');
    assert.equal((await alerts())[0].seen, 1);
    await call('works/' + t.workId + '/reviews', b, { rating: 4 }, 'PUT');
    const review = (await call('works/' + t.workId + '/reviews', a)).items[0];
    await call('forum/reviews/' + review.id + '/replies', a, { body: 'Agreed' });
    assert.equal((await call('forum/targets/review/' + review.id, b)).rating, 4);
    const post = await call('social/posts', a, { text: 'Hi @Olive' });
    assert.equal((await call('forum/targets/social/' + post.id, b)).kind, 'social');
    assert.equal((await alerts()).length, 3);
    await call('forum/preferences', b, { replies: false, mentions: false, discoverable: false }, 'PUT');
    assert.equal((await call('forum/mentions?q=Oli', a)).items.length, 0);
    await call(path, a, { body: 'Reply', parentId: parent.id });
    await call(path, a, { body: '@Olive' });
    assert.equal((await alerts()).length, 3);
    await call('forum/blocks/' + member.id, a, {}, 'PUT');
    assert.equal((await call('forum/preferences', a)).blocked[0].id, member.id);
  });
});

test('media quotas reject excess uploads, preserve existing images and allow text', async () => {
  const policy = hostingPolicy();
  const data = Buffer.from('sample');
  policy.media = { downloads: data.length, total: 30, daily: 30, perUserDaily: data.length };
  await withServer(async base => {
    const post = (path, body, token) => api(base, '/api/' + path, { method: 'POST', body, token });
    const { token } = (await post('auth/register', { email: 'local@example.com', password: 'local-test-only' })).json;
    const upload = () => post('media/upload', { dataBase64: data.toString('base64'), mimeType: 'image/jpeg' }, token);
    const results = await Promise.all([upload(), upload()]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 429]);
    const url = results.find(r => r.status === 201).json.url;
    assert.deepEqual(Buffer.from(await (await fetch(base + url)).arrayBuffer()), data);
    const capped = await fetch(base + url);
    assert.equal(capped.status, 429);
    assert.ok(Number(capped.headers.get('retry-after')) > 0);
    policy.media = { downloads: data.length, total: 30, daily: data.length, perUserDaily: 30 };
    assert.equal((await upload()).status, 429);
    policy.media = { downloads: data.length, total: data.length, daily: 30, perUserDaily: 30 };
    assert.equal((await upload()).status, 429);
    const c = await post('forum/communities', { slug: 'test_space', title: 'Test space' }, token);
    assert.equal(c.status, 201);
    const p = await post('forum/posts', { communityId: c.json.id, title: 'Hello', body: 'text '.repeat(400) }, token);
    assert.equal(p.status, 201);
    const path = base + '/api/forum/posts';
    const compressed = await fetch(path, { headers: { 'Accept-Encoding': 'gzip' } });
    const plain = await fetch(path, { headers: { 'Accept-Encoding': 'gzip;q=0' } });
    assert.equal(compressed.headers.get('content-encoding'), 'gzip');
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.deepEqual(await compressed.json(), await plain.json());
    assert.ok(Number(compressed.headers.get('content-length')) < Number(plain.headers.get('content-length')));
  }, policy);
});

test('read-only mode keeps existing threads accessible and rejects new content', async () => {
  const policy = hostingPolicy();
  await withServer(async base => {
    const resolve = chapterKey => api(base, '/api/threads/resolve', {
      method: 'POST', body: { mediaType: 'MANGA', source: 'test', workKey: 'book', chapterKey, includeComments: true },
    });
    const before = await resolve('one');
    assert.equal(before.status, 200);
    const replies = await api(base, `/api/threads/${before.json.threadId}/comments`);
    assert.equal(replies.json.sourceRef.source, 'test');
    assert.equal(replies.json.sourceRef.workKey, 'book');
    assert.equal(replies.json.sourceRef.chapterKey, 'one');
    Object.assign(policy, hostingPolicy('read-only'));
    assert.equal((await api(base, '/api/info')).json.readOnly, true);
    assert.deepEqual(await resolve('one'), before);
    assert.equal((await resolve('two')).status, 503);
    assert.equal((await api(base, '/api/forum/feed')).status, 200);
    assert.equal((await api(base, '/api/forum/posts', { method: 'POST' })).status, 503);
    assert.equal((await api(base, '/api/auth/github/callback')).status, 503);
    assert.equal((await api(base, '/api/auth/register', { method: 'POST' })).status, 503);
  }, policy);
});

test('image delivery resets at midnight UTC and standard mode has no quota', () => {
  const policy = hostingPolicy();
  const allow = mediaAllowance(policy);
  assert.ok(allow(policy.media.downloads, 86399999));
  assert.equal(allow(1, 86399999), false);
  assert.ok(allow(1, 86400000));
  assert.ok(mediaAllowance(hostingPolicy('standard'))(policy.media.downloads + 1));
});

test('member profile, follow alerts, message requests and blocking', async () => {
  await withServer(async base => {
    const join = async pseudo => (await api(base,'/api/auth/register',{method:'POST',body:{pseudo,email:pseudo+'@example.invalid',password:'test-password'}})).json.token;
    const a = await join('alpha'), b = await join('beta'), c = await join('gamma');
    const call = (path,token=a,method='GET',body={}) => api(base,'/api/forum/'+path,{token,method,body:method==='GET'?undefined:body});
    const id = (await call('profile/people?q=beta')).json.items[0].id;
    assert.equal((await call('profile/messages/'+id,a,'POST',{body:'hello'})).status,200);
    assert.equal((await call('profile/messages/'+id,a,'POST',{body:'again'})).status,403);
    const peer = (await call('profile/inbox',b)).json.items[0];
    assert.equal(peer.state,'request');
    assert.equal((await call('profile/messages/'+peer.id,b,'PATCH',{state:'accepted'})).status,200);
    assert.equal((await call('profile/messages/'+id,c)).json.items.length,0);
    const pathA='profile/messages/'+id, pathB='profile/messages/'+peer.id;
    const parentId=(await call(pathA,a)).json.items[0].id;
    assert.equal((await call(pathA,c,'POST',{body:'foreign',parentId})).status,400);
    assert.equal((await call(pathB,b,'POST',{body:'reply',parentId})).status,200);
    const conversation=(await call(pathA,a)).json;
    assert.equal(conversation.threadedMessages,true);
    assert.equal(conversation.items[1].parent_id,parentId);
    assert.equal((await call(pathB,b,'DELETE',{messageId:parentId})).status,403);
    assert.equal((await call(pathA,a,'DELETE',{messageId:parentId})).status,200);
    const remaining=(await call(pathB,b)).json.items;
    assert.equal(remaining.length,1);
    assert.equal(remaining[0].parent_id,null);
    assert.equal(remaining[0].body,'reply');
    const photo = await api(base,'/api/message-media/upload',{method:'POST',token:a,body:{dataBase64:'YWJj',mimeType:'image/png'}});
    assert.equal(photo.status,201);
    const url=photo.json.url;
    const view = token => fetch(base+url,{headers:{Authorization:'Bearer '+token}});
    assert.equal((await view(a)).status,200);
    assert.equal((await view(b)).status,404);
    assert.equal((await fetch(base+url.replace('message-media','media'))).status,404);
    assert.equal((await call('profile/messages/'+id,a,'POST',{body:'![GIF]('+url+')'})).status,200);
    assert.equal((await view(b)).status,200);
    assert.equal((await view(c)).status,404);
    assert.equal((await fetch(base+url)).status,401);
    for (let i=0;i<2;i++) assert.equal((await call('profile/following/'+id,a,'PUT')).status,200);
    assert.equal((await call('notifications',b)).json.items.length,1);
    assert.equal((await call('notifications',b)).json.items[0].event,'follow');
    const member = (await call('profile/members/'+id)).json;
    assert.equal(member.followers,1);
    assert.equal(member.email,undefined);
    assert.equal(member.comments,undefined);
    assert.equal((await call('profile/showcase',b,'PUT',{comments:true})).status,200);
    assert.deepEqual((await call('profile/members/'+id)).json.comments,[]);
    assert.equal((await call('blocks/'+id,a,'PUT')).status,200);
    assert.equal((await call('profile/members/'+peer.id,b)).status,404);
    assert.equal((await call('profile/messages/'+id,a,'POST',{body:'blocked'})).status,404);
    assert.equal((await view(b)).status,404);
    assert.equal((await call('profile/following/'+id,a,'PUT')).status,404);
  });
});

test('showcase privacy, four media types, follow filtering and empty mention query', async () => {
  await withServer(async base => {
    const call = async (path,token,body,method=body?'POST':'GET') => {
      const res = await api(base,'/api/'+path,{token,method,body});
      assert.ok(res.status<300, path+' '+res.status);
      return res.json;
    };
    const join = name => call('auth/register',null,{pseudo:name,email:name+'@example.invalid',password:'test-password'});
    const a=await join('readerA'), b=await join('readerB');
    const shelf=['Anime','Novel','Manga','TV & Movies'].map(mode=>({mode,title:mode}));
    const path='forum/profile/members/'+b.user.id;
    await call('forum/profile/showcase',b.token,{favorites:shelf,shelf},'PUT');
    const visitor=await call(path,a.token);
    assert.equal(visitor.options.favorites.length,3);
    assert.equal(visitor.options.shelf,undefined);
    assert.equal(visitor.stats,undefined);
    assert.deepEqual((await call(path,b.token)).options.shelf.map(x=>x.mode),shelf.map(x=>x.mode));
    await call('forum/profile/showcase',b.token,{library:true,shelf},'PUT');
    assert.equal((await call(path,a.token)).options.shelf.length,4);
    assert.equal((await call('forum/mentions?q=',a.token)).items[0].id,b.user.id);
    const {id}=await call('forum/communities',b.token,{slug:'club'});
    await call('forum/posts',b.token,{title:'A new discussion',communityId:id});
    assert.equal((await call('forum/feed?filter=following',a.token)).items.length,0);
    await call('forum/profile/following/'+b.user.id,a.token,{},'PUT');
    assert.equal((await call('forum/feed?filter=following',a.token)).items.length,1);
    await call('forum/profile/following/'+b.user.id,a.token,undefined,'DELETE');
    assert.equal((await call('forum/feed?filter=following',a.token)).items.length,0);
  });
});

test('only verified owner moderates; post and message edits stay author-only', async () => {
  await withServer(async base => {
    const call = (path,token,body,method=body?'POST':'GET') => api(base,'/api/'+path,{token,body,method});
    const owner = (await call('auth/github',null,{accessToken:'mock-github-token'})).json;
    const reader = (await call('auth/register',null,{email:'viktor-test@example.org',pseudo:'Viktor',password:'test-password'})).json;
    const a=owner.token,b=reader.token;
    assert.equal((await call('forum/admin',b)).status,403);
    assert.equal((await call('forum/admin/settings',b,{paused:true},'PUT')).status,403);
    assert.equal((await call('users/me',a)).json.role,'admin');
    assert.equal((await call('forum/profile/members/'+owner.user.id,a)).json.canAdmin,true);
    assert.equal((await call('forum/profile/members/'+owner.user.id,b)).json.canAdmin,false);
    assert.equal((await call('forum/edit/posts/1',null)).status,404);
    assert.equal((await call('forum/profile/members/'+owner.user.id,b)).json.role,'admin');
    const cid=(await call('forum/communities',a,{slug:'edit_test'})).json.id;
    const post=(await call('forum/posts',b,{communityId:cid,title:'Oops',body:'typo'})).json.id;
    const path='forum/edit/posts/'+post;
    assert.equal((await call(path,a,{title:'changed'},'PATCH')).status,403);
    assert.equal((await call(path,b,{title:'Correct',body:'fixed'},'PATCH')).status,200);
    assert.equal((await call(path,b)).json.title,'Correct');
    const comment=(await call('forum/posts/'+post+'/comments',b,{body:'original'})).json.id;
    assert.equal((await call('forum/edit/comments/'+comment,b,{body:'edit'},'PATCH')).status,200);
    await call('forum/posts/'+post+'/report',a,{reason:'test'});
    const panel=await call('forum/admin',a);
    assert.equal(panel.json.reports.length,1);
    assert.equal(panel.json.reports[0].author,'Viktor');
    assert.equal(panel.json.reports[0].preview,'Correct · fixed');
    assert.equal((await call('forum/communities/'+cid+'/bans/'+reader.user.id,a,{banned:true},'PUT')).status,200);
    assert.equal((await call(path,b,{title:'banned'},'PATCH')).status,403);
    assert.equal((await call('forum/communities/'+cid+'/bans/'+reader.user.id,a,{banned:false},'PUT')).status,200);
    const report='forum/admin/reports/forum/'+panel.json.reports[0].id;
    assert.equal((await call(report,b,null,'DELETE')).status,403);
    assert.equal((await call(report,a,null,'DELETE')).status,200);
    await call('forum/admin/settings',a,{paused:true},'PUT');
    assert.equal((await call('forum/posts',b,{communityId:cid,title:'paused'})).status,403);
    const toReader='forum/profile/messages/'+reader.user.id;
    const toOwner='forum/profile/messages/'+owner.user.id;
    await call(toReader,a,{body:'typo'});
    const messageId=(await call(toReader,a)).json.items[0].id;
    assert.equal((await call(toOwner,b,{messageId,body:'forged'},'PATCH')).status,403);
    assert.equal((await call(toReader,a,{messageId,body:'fixed'},'PATCH')).status,200);
    assert.equal((await call(toOwner,b)).json.items[0].body,'fixed');
  },hostingPolicy(),'135054158');
});

test('unique public handles and optional pronouns belong only to the signed-in member', async () => {
  await withServer(async base => {
    const register = async pseudo => (await api(base,'/api/auth/register',{method:'POST',body:{email:pseudo+'@example.com',pseudo,password:'testing123'}})).json;
    const a=await register('Alice'), b=await register('Bob');
    const call=(path,token=a.token,body)=>api(base,'/api/forum/'+path,{token,method:body?'PUT':'GET',body});
    const identity='profile/identity';
    assert.equal((await call(identity,null)).status,401);
    assert.equal((await call(identity,a.token,{username:'bad name',pronouns:''})).status,400);
    assert.equal((await call(identity,a.token,{username:'good',pronouns:'a\nb'})).status,400);
    const saved=await call(identity,a.token,{username:'@Sky_01',pronouns:'she/her',user_id:b.user.id});
    assert.deepEqual(saved.json,{username:'sky_01',pronouns:'she/her'});
    assert.equal((await call(identity,b.token,{username:'SKY_01',pronouns:''})).status,409);
    assert.equal((await call(identity,b.token)).json.username,null);
    const profile=(await call('profile/members/'+a.user.id,b.token)).json;
    assert.equal(profile.username,'sky_01');
    assert.equal(profile.pronouns,'she/her');
    assert.equal((await call('profile/people?q=@SKY',b.token)).json.items[0].id,a.user.id);
    assert.equal((await call('mentions?q=sky',b.token)).json.items[0].username,'sky_01');
    assert.equal((await call(identity,a.token,{username:'',pronouns:''})).status,200);
    assert.equal((await call(identity)).json.username,null);
  });
});

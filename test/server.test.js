import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createCommunityServer } from '../src/server.js';

async function withServer(fn) {
  const db = await openDatabase(':memory:');
  const server = createCommunityServer(db, {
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
        providerUserId: 'gh-456',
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
      assert.equal(list.json.content[0].body, `Great ${mediaType} episode/chapter!`);
    }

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
        shareToFeed: true,
        caption: 'Favorite line!',
      },
    });
    assert.equal(quote.status, 201);
    assert.equal(quote.json.template, 'MIDNIGHT');

    const feed = await api(baseUrl, '/api/social/feed', { token });
    assert.equal(feed.status, 200);
    assert.equal(feed.json.items.length, 1);
    assert.equal(feed.json.items[0].quoteCard.quotedText, 'There is nothing more pathetic than a slave who begins to trust his slaver.');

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

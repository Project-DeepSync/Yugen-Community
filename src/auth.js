import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const TOKEN_TTL_SEC = 60 * 60 * 24 * 30; // 30 days

const localSecret = randomBytes(32);
function secretKey() {
  return process.env.JWT_SECRET || localSecret;
}

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input) {
  return Buffer.from(input, 'base64url').toString('utf8');
}

export function signToken(user, githubId) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64UrlEncode(JSON.stringify({
    sub: user.id, githubId,
    pseudo: user.pseudo,
    role: user.role || 'member',
    iat: now,
    exp: now + TOKEN_TTL_SEC,
  }));
  const data = `${header}.${payload}`;
  const sig = createHmac('sha256', secretKey()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expected = createHmac('sha256', secretKey()).update(`${header}.${payload}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(payload));
    if (parsed.exp && parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function upsertOAuthUser(db, { provider, providerUserId, email, pseudo, avatarUrl }) {
  const existingLink = await db.get(
    'SELECT user_id FROM oauth_accounts WHERE provider = ? AND provider_user_id = ?',
    provider,
    String(providerUserId),
  );

  let user;
  if (existingLink) {
    user = await db.get('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE id = ?', existingLink.user_id);
  } else if (email) {
    user = await db.get('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE lower(email) = lower(?)', email);
  }

  if (!user) {
    const cleanPseudo = (pseudo || (email ? email.split('@')[0] : '') || `${provider}_reader`).slice(0, 40);
    const info = await db.run(
      'INSERT INTO users (email, pseudo, avatar_url) VALUES (?, ?, ?)',
      email || null,
      cleanPseudo,
      avatarUrl || '',
    );
    user = await db.get('SELECT id, email, pseudo, bio, avatar_url, role FROM users WHERE id = ?', info.lastInsertRowid);
  } else if (avatarUrl && !user.avatar_url) {
    await db.run('UPDATE users SET avatar_url = ? WHERE id = ?', avatarUrl, user.id);
    user.avatar_url = avatarUrl;
  }

  if (!existingLink) {
    await db.run(
      'INSERT OR IGNORE INTO oauth_accounts (user_id, provider, provider_user_id, email) VALUES (?, ?, ?, ?)',
      user.id,
      provider,
      String(providerUserId),
      email || '',
    );
  }

  return user;
}

export async function verifyGoogleIdToken(idToken) {
  if (!idToken) throw new Error('Missing Google ID token');
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  if (!res.ok) throw new Error('Invalid Google ID token');
  const data = await res.json();
  const allowedClientId = process.env.GOOGLE_CLIENT_ID;
  if (allowedClientId && data.aud !== allowedClientId) {
    throw new Error('Google token audience mismatch');
  }
  if (!data.sub) throw new Error('Google token missing subject');
  return {
    provider: 'google',
    providerUserId: data.sub,
    email: data.email || '',
    pseudo: data.name || (data.email ? data.email.split('@')[0] : 'Google Reader'),
    avatarUrl: data.picture || '',
  };
}

export async function exchangeGoogleCode(code, redirectUri) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('Google OAuth is not configured on this server (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)');
  }
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!tokenRes.ok) throw new Error('Failed to exchange Google OAuth code');
  const tokens = await tokenRes.json();
  if (tokens.id_token) {
    return verifyGoogleIdToken(tokens.id_token);
  }
  const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  if (!userRes.ok) throw new Error('Failed to fetch Google user profile');
  const data = await userRes.json();
  return {
    provider: 'google',
    providerUserId: data.sub,
    email: data.email || '',
    pseudo: data.name || 'Google Reader',
    avatarUrl: data.picture || '',
  };
}

export async function verifyGitHubAccessToken(accessToken) {
  if (!accessToken) throw new Error('Missing GitHub access token');
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Yugen-Community-Server',
  };
  const userRes = await fetch('https://api.github.com/user', { headers });
  if (!userRes.ok) throw new Error('Invalid GitHub token');
  const profile = await userRes.json();
  let email = profile.email || '';
  if (!email) {
    const emailRes = await fetch('https://api.github.com/user/emails', { headers });
    if (emailRes.ok) {
      const emails = await emailRes.json();
      const primary = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified) || emails[0];
      email = primary?.email || '';
    }
  }
  return {
    provider: 'github',
    providerUserId: String(profile.id),
    email,
    pseudo: profile.name || profile.login || 'GitHub Reader',
    avatarUrl: profile.avatar_url || '',
  };
}

export async function exchangeGitHubCode(code, redirectUri) {
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('GitHub OAuth is not configured on this server (missing GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET)');
  }
  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });
  if (!tokenRes.ok) throw new Error('Failed to exchange GitHub OAuth code');
  const tokens = await tokenRes.json();
  if (!tokens.access_token) throw new Error(tokens.error_description || 'GitHub OAuth did not return an access token');
  return verifyGitHubAccessToken(tokens.access_token);
}

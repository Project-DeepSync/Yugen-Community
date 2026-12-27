// Limits apply to stored image bytes, not HTTP egress or the provider's bill.
export function hostingPolicy(mode = 'free') {
  if (!['free', 'read-only', 'standard'].includes(mode)) throw new Error('Invalid YUGEN_HOSTING');
  return {
    mode,
    readOnly: mode === 'read-only',
    media: mode === 'standard' ? null : {
      downloads: 80 * 1024 * 1024,
      total: 256 * 1024 * 1024,
      daily: 8 * 1024 * 1024,
      perUserDaily: 2 * 1024 * 1024,
    },
  };
}

export function paused() {
  return Object.assign(new Error('Community is read-only right now. Please try again later.'), { status: 503 });
}

export async function saveMedia(db, limits, id, userId, mime, bytes) {
  const insert = 'INSERT INTO media (id, user_id, mime_type, data)';
  if (!limits) return db.run(insert + ' VALUES (?, ?, ?, ?)', id, userId, mime, bytes);

  // One statement so concurrent uploads cannot both use the last allocation.
  const result = await db.run(insert + `
    SELECT ?, ?, ?, ? FROM (
      SELECT COALESCE(SUM(length(data)), 0) AS used,
        COALESCE(SUM(length(data)) FILTER (WHERE created_at >= date('now')), 0) AS today,
        COALESCE(SUM(length(data)) FILTER (WHERE created_at >= date('now') AND user_id = ?), 0) AS personal
      FROM media
    ) WHERE used <= ? AND today <= ? AND personal <= ?`,
    id, userId, mime, bytes, userId, limits.total - bytes.length,
    limits.daily - bytes.length, limits.perUserDaily - bytes.length);
  if (!result.changes) throw Object.assign(
    new Error('Image storage or daily upload limit reached. You can still post text.'), { status: 429 });
}

// Best effort per process. Do not write to the database on every image view.
export function mediaAllowance(policy) {
  let day, served = 0;
  return (size, now = Date.now()) => {
    if (!policy.media) return true;
    const utcDay = Math.floor(now / 86400000);
    if (day !== utcDay) {
      day = utcDay;
      served = 0;
    }
    if (served + size > policy.media.downloads) return false;
    served += size;
    return true;
  };
}

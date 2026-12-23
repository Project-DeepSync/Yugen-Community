import { openDatabase } from './db.js';
import { createCommunityServer } from './server.js';

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '0.0.0.0';
const db = await openDatabase(process.env.DATABASE_PATH);
const server = createCommunityServer(db);

server.listen(port, host, () => {
  const mode = process.env.TURSO_DATABASE_URL ? 'Turso Cloud SQLite' : 'Local SQLite';
  console.log(`Yugen Community Server (${mode}) listening on http://${host}:${port}`);
});

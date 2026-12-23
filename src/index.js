import { openDatabase } from './db.js';
import { createCommunityServer } from './server.js';

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '0.0.0.0';
const db = openDatabase(process.env.DATABASE_PATH);
const server = createCommunityServer(db);

server.listen(port, host, () => {
  console.log(`Yugen Community Server listening on http://${host}:${port}`);
});

# Yugen Community Server

Universal, self-hostable community backend for **Yugen** (Anime, Manga, and Novel across all sources).

## Features
- **Zero external dependencies**: Built on Node.js 22+ (`node:http`, `node:sqlite`, `node:crypto`).
- **All Yugen Sources**: Automatically resolves and creates threads on-the-fly for any Anime, Manga, or Novel source (`POST /api/threads/resolve`) — no manual pre-indexing needed.
- **Multi-Provider Authentication**:
  - **Email & Password** (`POST /api/auth/register`, `POST /api/auth/login`)
  - **Google Sign-In** (`POST /api/auth/google`, `GET /api/auth/google/start` -> `yugen://auth/callback`)
  - **GitHub Sign-In** (`POST /api/auth/github`, `GET /api/auth/github/start` -> `yugen://auth/callback`)
- **Comments & Replies**: Threaded comments, upvotes/downvotes, emoji reactions, spoilers, anime timestamps, manga page numbers, and novel passage blocks.
- **Quote Cards & Social Feed**: Save styled quote cards (templates, backdrops, fonts, alignment, signatures), publish to the community feed, react, and reply.
- **Reviews & Cloud Notes**: Star ratings/reviews and synced notes per work.

## Quick Start
```bash
cd community-server
cp .env.example .env
npm start
```

## Docker
```bash
cd community-server
docker compose up -d --build
```

## Run Tests
```bash
cd community-server
npm test
```

## Free hosting safeguards

The default YUGEN_HOSTING=free limits media to 256 MiB stored, 8 MiB of uploads per UTC day across all accounts and 2 MiB per account per UTC day. The existing 750 KiB limit per file remains. Existing images count toward storage. Uploads over budget return HTTP 429 without deleting anything. Text remains available.

Direct image responses have an 80 MiB daily allowance per running server process. This counter resets at UTC midnight and on process restart. Cached images can still display. This does not meter JSON, headers, database traffic or other services. It is not a provider billing cap. For a zero-cost installation use free plans with paid overages disabled or no payment method, verify workspace-wide limits, and expect service interruptions if provider quotas run out.

Set YUGEN_HOSTING=read-only before startup to pause content writes, registration and OAuth while retaining existing thread lookups, email login and reads. Normal startup schema initialization still runs. This switch is manual and requires an available database. YUGEN_HOSTING=standard removes the additional media quotas for independent hosts. Large forum and comment responses support gzip in all modes.

Local tests use in-memory SQLite and never need Turso credentials.

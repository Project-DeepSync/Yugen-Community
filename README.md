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

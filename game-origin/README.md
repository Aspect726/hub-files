# Game library

The hub-games-2026-12-07 release contains the published library. Each entry in index.json maps a path to its archive number, byte offset, length, SHA-256 digest, MIME type and optional content encoding. The archive names follow hub-000.tar. Identical bytes are stored once.

For this release, index.json has SHA-256 e1111bab26dddd1f3fc5e24d2bd05890a544586655a35e0b47f8463ae5158c5e. Verify that digest and package the index alongside index.mjs and reader.mjs. The Node.js streaming handler serves allowed paths only after verifying the requested file. The viewer request function ensures partial downloads have separate cache entries. A release update requires a new index, a matching reader deployment and invalidation of changed paths.

The app, player and offline websites are under production/. Each CloudFront origin pins a commit so changes can be reviewed and promoted independently.

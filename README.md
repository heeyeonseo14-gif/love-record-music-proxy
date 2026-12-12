# LOVE RECORD Music Proxy · v1.2.0

Vercel Function proxy for GD Studio's documented public API:

`https://music-api.gdstudio.xyz/api.php`

The function uses Vercel's Fetch Web Standard handler (`export default { fetch(request) { ... } }`). Vercel Node.js Functions support this entry format. The current GD Studio documentation identifies search `id` as `track_id` and marks `url_id` as deprecated.

## Deploy

1. Replace the existing repository's `api/music.js` with this package's `api/music.js`.
2. Keep `package.json` at the project root.
3. Commit to the production branch, or import this folder as the Vercel project's root directory.
4. After deployment, test the endpoints below.

## Endpoints

Health check (tests the Vercel function only):

`https://YOUR-PROJECT.vercel.app/api/music?action=health`

Upstream diagnosis (tests search and attempts to resolve a real playback URL):

`https://YOUR-PROJECT.vercel.app/api/music?action=diagnose`

A successful `health` check does not prove GD Studio is reachable. The `diagnose` response reports `upstreamSearchReachable`, `resultCount`, and `playback.available` so search and playback resolution can be distinguished.

## Requests

- Search: `action=search&source=netease|joox|bilibili&name=...&count=...&pages=...`
- Playback URL: `action=url&source=...&id=TRACK_ID&br=128|192|320|740|999`

Search results are cached briefly (5 minutes). Playback URLs are cached for only 20 seconds because signed media URLs may expire. The proxy limits requests to 44 per IP per 5 minutes, below the provider's published 50-request ceiling.

The proxy adds the provider site's Origin/Referer headers and returns clear upstream error details. It does not relay or store audio files; the player streams the returned URL.

GD Studio states that the API is for study purposes only and not for commercial use. Keep attribution and follow the provider's terms.

# LOVE RECORD Music Proxy · v76

Use the documented public GD Studio API endpoint:

`https://music-api.gdstudio.xyz/api.php`

This version does **not** use the legacy `music.gdstudio.xyz/api.php` time-signature flow. Current GD Studio documentation identifies search result `id` as `track_id` and marks `url_id` as deprecated. Playback therefore uses `id`.

## Replace the existing Vercel function

Replace the current `api/music.js` file in the `love-record-music-proxy` GitHub repository with this package's `api/music.js`. Keep the repository's package.json at the root. If Vercel is connected to the production branch, the GitHub commit should trigger a new deployment automatically.

## Endpoints

Health check:

`https://YOUR-PROJECT.vercel.app/api/music?action=health`

Upstream diagnostic:

`https://YOUR-PROJECT.vercel.app/api/music?action=diagnose`

A successful health check means the Vercel Function is running. A successful diagnose means the GD Studio API responded. A 503 is an upstream availability issue; neither the frontend nor the proxy can force the third-party service to recover.

## Requests

- Search: `action=search&source=netease|joox|bilibili&name=...&count=...&pages=...`
- Playback URL: `action=url&source=...&id=TRACK_ID&br=128|192|320|740|999`

The provider publishes a limit of no more than 50 requests per 5 minutes. The proxy limits requests to 44 per IP per 5 minutes and caches successful responses briefly.

GD Studio states the API is for study purposes only and not for commercial use. Keep attribution and follow the provider's terms.

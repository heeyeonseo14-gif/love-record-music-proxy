# LOVE RECORD Music Proxy · v1.3.0

Vercel Function proxy for GD Studio's documented music API.

## What changed in v1.3.0

- Tries the official international API first: `https://music-api.gdstudio.xyz/api.php`.
- If the host returns a gateway/network failure (including Cloudflare 521–526), tries GD Studio's alternate official site host: `https://music.gdstudio.org/api.php`.
- Sends the matching Origin/Referer headers for each host.
- Returns which official host served the request and whether failover happened.
- Keeps search results briefly and playback URLs for only 15 seconds.
- Does not retry a provider HTTP 429 on another host; this respects the provider's published request limit.

**Important:** `.xyz` and `.org` are two official GD Studio entry points, not two independent music providers. This improves resilience to a single-domain outage, but cannot protect against a whole GD Studio outage. There is currently no verified, free, licensed third-party service that guarantees the same Netease/JOOX/Bilibili coverage.

## Deploy

1. Replace the existing Vercel project's `api/music.js` with this package's `api/music.js`.
2. Keep `package.json` at the project root.
3. Deploy to the same Vercel project so the public proxy URL does not change.
4. Test the endpoints below after deployment.

## Endpoints

Health check (tests the Vercel function only):

`https://YOUR-PROJECT.vercel.app/api/music?action=health`

Upstream diagnosis (tests search and then tries to resolve one playback URL):

`https://YOUR-PROJECT.vercel.app/api/music?action=diagnose`

The diagnostic reports search host, result count, playback availability, and whether failover was used.

## Requests

- Search: `action=search&source=netease|joox|bilibili&name=...&count=...&pages=...`
- Playback URL: `action=url&source=...&id=TRACK_ID&br=128|192|320|740|999`

The proxy keeps an in-memory cache per serverless instance; this is best-effort only because Vercel may create or recycle instances. Search responses may also be edge-cached for 60 seconds. Playback URLs are not edge-cached and are retained in memory for only 15 seconds.

The proxy counts actual outbound attempts (including fallback and retries) and enforces a per-IP in-memory ceiling of 44 outbound requests per 5 minutes, below GD Studio's published 50-request ceiling. Because Vercel serverless instances can be recycled or multiplied, this is best-effort per instance, not a global quota across every deployment instance. The proxy never relays/stores audio files; the player streams the returned URL. GD Studio states its API is for study purposes only and not for commercial use. Keep attribution and follow the provider's terms.

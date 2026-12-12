# LOVE RECORD Music Proxy · v1.3.1

Vercel Web Standard function proxy for GD Studio's public music API.

## What changed in v1.3.1

- Adds GD Studio's current signed-request protocol to **both** official hosts.
- Fetches each host's `/time` endpoint and calculates a host-bound `s` signature using the current public-client version `2026.09.25`.
- Signs search requests with the encoded keyword and playback URL requests with the encoded track ID.
- Uses the correct `.xyz` or `.org` host value when creating each signature; a signature generated for one host is not reused on the other.
- Sends the browser-style Origin, Referer, X-Requested-With, Accept, and Content-Type headers expected by the maintained GD Studio client.
- Keeps `.xyz` as the preferred host and uses `.org` only as a fallback for network/gateway failures.
- Treats HTTP 400/401/422 as request/protocol rejection and reports it clearly instead of misclassifying it as an outage.
- Keeps search results for 3 minutes and playback URLs for 15 seconds.
- Fixes the `npm test` script path.

**Important:** `.xyz` and `.org` are two GD Studio entry points, not independent providers. Host failover can help with a single-host issue, but cannot ensure availability during a GD Studio-wide outage. GD Studio's published API documentation lists Netease, JOOX, and Bilibili among its available sources, and states a request limit of 50 requests per 5 minutes. The proxy applies a best-effort per-IP/per-instance ceiling of 44 actual `api.php` calls in 5 minutes. Follow GD Studio's attribution and usage terms; its documentation describes the API as for study purposes only and not for commercial use.

## Deploy

1. Replace the existing Vercel project's `api/music.js` with this package's `api/music.js`.
2. Keep `package.json` at the project root.
3. Deploy to the same Vercel project so the public proxy URL does not change.
4. Test the endpoints below after deployment.

## Endpoints

Health check (tests the Vercel function itself and reports signing metadata):

`https://YOUR-PROJECT.vercel.app/api/music?action=health`

Upstream diagnosis (tests a signed search and then attempts a signed playback URL lookup):

`https://YOUR-PROJECT.vercel.app/api/music?action=diagnose`

The diagnostic reports search host, result count, playback availability, fallback usage, and attempted upstream failures. A successful health check alone does not prove that GD Studio is reachable.

## Requests

- Search: `action=search&source=netease|joox|bilibili&name=...&count=...&pages=...`
- Playback URL: `action=url&source=...&id=TRACK_ID&br=128|192|320|740|999`

The proxy adds the required `s` signature internally; the frontend does not need to calculate it.

The proxy keeps an in-memory cache per serverless instance; this is best-effort only because Vercel may create or recycle instances. Playback URLs are retained in memory for 15 seconds only.

The rate limiter counts actual `api.php` calls, including retries and host fallback. It does not count the `/time` synchronization endpoint. Vercel serverless instances may be recycled or multiplied, so the limiter is best-effort per instance, not a global quota across every deployment instance.

The proxy does not relay or store audio files; the player streams the returned URL. Keep GD Studio attribution and follow the provider's terms.

## Local checks

Run `npm test` in the project root. Tests verify the MD5 signature format against Node's crypto implementation, host-specific signatures, `.xyz` 521 to `.org` fallback, search plus playback resolution, health metadata, and the local request limiter.

The automated tests use mocked upstream responses. They do **not** guarantee that the real upstream service is available or that the provider has not changed its signing version. The current signing version is based on the maintained public GD Studio client implementation `2026.09.25`; update `GDSTUDIO_CLIENT_VERSION` if the provider changes its protocol.

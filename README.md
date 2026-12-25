# LOVE RECORD Music Proxy · aggregate playback v1.2.0

Vercel Web Standard function proxy for GD Studio music search and playback.

## Reliability fixes in v1.4.1

- Uses the two hosts in GD Studio's maintained public client: `music.gdstudio.xyz` first and `music.gdstudio.org` as its alternate host. The legacy `music-api.gdstudio.xyz` alias is no longer the preferred route because it was returning HTTP 521 and is not in the current maintained client's supported-host list.
- Synchronizes time from each host's `/time` endpoint and signs requests with that host's own name and the current public client version `2026.09.25`. Search signs the encoded keyword; playback signs the encoded track ID.
- Sends matching `Origin` and `Referer` headers for each official host.
- Starts the API-call timeout only after the time-sync step, so time synchronization no longer consumes the main API request's timeout budget.
- Adds short per-host cooldowns to avoid hammering a route that just failed.
- Keeps successful search metadata fresh for 3 minutes and can serve the last successful search result for up to 30 minutes during an outage. It never serves stale playback URLs; signed audio URLs are cached for 15 seconds only.
- Keeps a best-effort per-IP/per-instance ceiling of 44 upstream API calls in 5 minutes. The provider documentation describes a request limit of 50 requests per 5 minutes.

The `.xyz` and `.org` hosts belong to the same provider, so failover helps with a single-host or route issue but cannot guarantee service during a provider-wide outage. The public client implementation and host configuration were checked against the maintained GD Studio client `2026.09.25`.

## Deploy

1. Replace only the existing Vercel project's `api/music.js` with this patch's `api/music.js`.
2. Update `package.json` only if you want the displayed project version to match `1.4.1`; there are no dependency changes.
3. Deploy the same Vercel project so the existing public proxy URL stays unchanged.
4. Check `https://YOUR-PROJECT.vercel.app/api/music?action=health`. This verifies the proxy function, not upstream availability.
5. Check `https://YOUR-PROJECT.vercel.app/api/music?action=diagnose` to perform a signed search and playback-URL lookup against a live upstream.

## Endpoints

- Search: `action=search&source=netease|joox|bilibili&name=...&count=...&pages=...`
- Playback URL: `action=url&source=...&id=TRACK_ID&br=128|192|320|740|999`
- Diagnose: `action=diagnose`

The proxy adds the `s` signature internally. The frontend continues calling the same `/api/music` route; no Spotify code or frontend provider setting needs to change.

## Local checks

Run `npm test` in the project root. Tests mock the two upstreams and verify signatures, search, playback URL resolution, `.org` failover, stale-search-only fallback, and rate limiting. Mock tests do not guarantee that the live provider will be available; use the live `diagnose` URL after deployment.

GD Studio's public API is operated by a third party. Follow its attribution and usage terms; its published documentation describes the API as intended for study purposes and not commercial use.


## Aggregate playback reliability patch (1.2.0)

- Pins `@meting/core` to `1.6.2` in `package.json`; the previous project ZIP imported this dependency without declaring it, which made clean/reproducible Vercel installs unreliable.
- Tries 320, 192, then 128 kbps for each provider before declaring the source unavailable. This helps when an upstream exposes a lower quality stream but not the requested high-bitrate stream.
- Gives each upstream HTTP request 7.5 seconds and each provider's full URL resolution 16 seconds. This accounts for providers such as Tencent that make a nested song-detail / VKey request.
- Stops retrying a provider's bitrate ladder when it returns HTTP 403 or an HTML verification page; a quality change cannot resolve an access block.
- When searching fallback providers, tries `title + artist` first and then title alone, while still requiring an exact normalized title and a compatible artist before selecting a substitute.

These changes improve resolution attempts but cannot create an audio URL when the upstream returns an empty URL, blocks the request, or has no licensed stream for the track. Verify actual playback with a track that is playable in the provider's own service.

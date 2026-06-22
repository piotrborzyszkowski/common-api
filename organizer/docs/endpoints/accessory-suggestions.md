# `POST /v1/organizer/accessory-suggestions`

App-authenticated and **feature-flagged** (`OrganizerAccessorySuggestionsEnabled`,
default **off**). Returns up to **3** obvious complementary shopping suggestions
for an organizer item, as a plain array of `{ label, url }` for direct client
rendering.

## Auth, gating & rate limits

Requires a valid app key (`X-App-Key: <key>` or `Authorization: AppKey <key>`)
and an `X-Device-Id` header, with the same per-device / per-IP rate limits as the
other organizer endpoints. The endpoint is additionally gated by the S3-backed
feature flag `OrganizerAccessorySuggestionsEnabled` — see
[feature flags](../../README.md#feature-flags-s3-backed-server-side). When the
flag is off, **no** cache lookup or LLM generation runs and the request returns a
typed `403 feature_disabled` (a stable response, **not** a hidden 404, so clients
can detect availability explicitly).

## Request body

```json
{
  "itemName": "battery operated dewalt drill",
  "brand": "DeWalt",
  "category": "drill",
  "tags": ["battery", "tool", "workshop"]
}
```

| Field | Required | Notes |
|-------|----------|-------|
| `itemName` | yes | the item to suggest accessories for |
| `brand` | no | sharpens both the suggestions and the cache key |
| `category` | no | coarse type, e.g. `drill` |
| `tags` | no | string array; order/casing don't affect caching |
| `locale` | no | reserved (v1 is English-only) |
| `marketplace` | no | reserved (v1 targets the US Amazon market) |

## Response body

```json
{
  "items": [
    { "label": "Need dewalt battery?", "url": "https://www.amazon.com/s?k=dewalt+battery" },
    { "label": "Need screws?", "url": "https://www.amazon.com/s?k=screws" }
  ]
}
```

**Response rules.** `items` is always an array of length `0..3`; each item has a
human-readable `label` (CTA text, v1 format `Need {query}?`) and a direct US
Amazon search `url`. The public contract is intentionally minimal — the internal
suggestion `query`/`source` and full cost/latency telemetry stay in logs/metrics,
not the response body.

### Suggested client behavior

- treat this as optional enrichment, not core item data
- support an empty array gracefully
- render the `label` as-is and open the `url` externally
- do not infer product identity from the URL

## How it works

The request is normalized into a fingerprint (normalized item name + brand +
category + deduplicated, sorted tags). A live cached set for that fingerprint is
reused as-is (no LLM call); otherwise a cheap text LLM proposes up to 3
complementary items, which are validated (trimmed, de-duplicated, capped), cached
in NoSQL with a **30-day TTL**, and returned. Labels and URLs are derived
deterministically at response time, so changing the affiliate tag or label format
never requires a cache rebuild. An empty / failed generation is **not** cached, so
a transient model error self-heals on the next request rather than poisoning the
fingerprint for the full TTL.

## Amazon URLs

Built server-side against the US marketplace (`https://www.amazon.com/s?k=<query>`).
The affiliate `tag` param is appended **only** when
`ORGANIZER_SUGGESTIONS_AMAZON_AFFILIATE_TAG` is non-empty; with no affiliate id
the URL degrades to a plain search link.

## Error handling

| Case | Status | Code |
|------|--------|------|
| invalid payload (missing `itemName`, bad field types) | `400` | `bad_request` |
| missing/invalid app key | `401` | `unauthorized` |
| missing `X-Device-Id` | `400` | `bad_request` |
| rate limit exceeded | `429` | `rate_limited` |
| feature flag disabled | `403` | `feature_disabled` |
| LLM/provider failure | `502` | `upstream_error` |

Cache read/write failures degrade gracefully (treated as a miss / skipped write)
and never fail the response.

## Configuration

See [`.env.example`](../../.env.example) — the `ORGANIZER_SUGGESTIONS_*` block
controls the provider/model, the max suggestion count, the cache TTL, and the
Amazon search base + affiliate tag.

## Related

- Storage: [accessory-suggestion cache table](../../README.md#accessory-suggestion-cache-storage)
- Metrics: [accessory suggestions](../metrics.md#accessory-suggestions-feature-flagged)

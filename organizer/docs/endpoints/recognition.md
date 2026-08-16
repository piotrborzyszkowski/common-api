# `POST /v1/recognition/recognize`

App-authenticated. Sends a photo of a single object and returns a structured
recognition guess plus telemetry.

## Auth & rate limits

Requires a valid app key (`X-App-Key: <key>` or `Authorization: AppKey <key>`)
and an `X-Device-Id` header. Per-device and per-IP sliding-window rate limits
apply. See the [app-level authentication](../../README.md#app-level-authentication)
section for the threat model.

## Request body

```json
{ "image": "<base64 or data:image/...;base64,...>", "mimeType": "image/jpeg" }
```

| Field | Required | Notes |
|-------|----------|-------|
| `image` | yes | base64-encoded bytes; a `data:` URI prefix is accepted |
| `mimeType` | no | hint only — the image bytes are sniffed regardless |

Max upload size is `ORGANIZER_MAX_UPLOAD_BYTES` (default 10 MB).

## Response body

```json
{
  "result": {
    "recognized": true,
    "suggestedName": "Phillips screwdriver",
    "category": "tools",
    "tags": ["screwdriver", "hand tool", "phillips"],
    "certainty": 0.82
  },
  "telemetry": {
    "provider": "openai",
    "model": "gpt-5.6-luna",
    "promptTokens": 1234,
    "completionTokens": 56,
    "totalTokens": 1290,
    "estimatedCostUsd": 0.00031,
    "latencyMs": 740,
    "certainty": 0.82,
    "fallback": false,
    "retry": {
      "flagEnabled": true,
      "triggered": false,
      "resolutionPath": "first-pass",
      "firstPassMaxEdge": 384,
      "secondPassMaxEdge": null,
      "firstAttemptLatencyMs": 740,
      "retryAttemptLatencyMs": null,
      "endToEndLatencyMs": 742,
      "firstAttemptCertainty": 0.82,
      "retryAttemptCertainty": null
    }
  }
}
```

When the model is uncertain (`certainty < ORGANIZER_MIN_CERTAINTY`), it returns
`recognized: false` with null fields — taxonomy is **not** updated. Telemetry is
always present so cost/latency are observable even for non-recognitions. The
`telemetry.retry` block reports the attempt sequence (see [high-resolution
retry](../../README.md#high-resolution-retry-feature-flagged)); the top-level
telemetry fields describe the *returned* attempt.

## Error handling

| Case | Status | Code |
|------|--------|------|
| missing/empty/undecodable `image` | `400` | `bad_request` |
| image exceeds the size limit | `413` | `payload_too_large` |
| missing/invalid app key | `401` | `unauthorized` |
| missing `X-Device-Id` | `400` | `bad_request` |
| rate limit exceeded | `429` | `rate_limited` |
| vision provider failure | `502` | `upstream_error` |

## Related

- Storage: [taxonomy table](../../README.md#taxonomy-storage)
- Metrics: [recognition flow](../metrics.md#recognition-flow)

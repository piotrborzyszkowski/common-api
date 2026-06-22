# `GET /health`

Unauthenticated liveness check. No app key, device id, or rate limit applies.

## Response body

```json
{ "status": "ok", "service": "organizer-api" }
```

Returns `200` whenever the process is serving. It does **not** probe DynamoDB,
the model provider, or feature-flag config — those are best-effort at request
time and have their own fallbacks, so a dependency blip does not mark the service
unhealthy.

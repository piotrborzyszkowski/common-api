# Organizer API — Datadog metrics

Lightweight Datadog instrumentation for `organizer-api`. The goal is operational
visibility into throughput, failures, latency, and the cost-sensitive AI
recognition path — without an oversized observability framework.

## How it works

- Metrics are emitted as **DogStatsD** line-protocol packets over **UDP** to a
  Datadog agent (`services/metrics.ts`). No SDK; just a single UDP socket.
- Emission is **fire-and-forget**: errors are swallowed and a missing/overloaded
  agent can never slow or fail a request.
- **Disabled by default.** It turns on when `DD_AGENT_HOST` is set, or when
  `ORGANIZER_METRICS_ENABLED=true`. Host/port default to `127.0.0.1:8125`.
- Generic per-request metrics come from `middleware/metrics.ts`; recognition- and
  retry-specific metrics come from `services/recognitionService.ts`, which owns
  that data.

### Deployment

Point the service at a reachable DogStatsD endpoint:

- **ECS Fargate:** run the Datadog agent as a sidecar container in the same task
  and set `DD_AGENT_HOST=localhost` (or `ORGANIZER_METRICS_HOST`) on
  `organizer-api`. The agent forwards to Datadog.
- Set `DD_SERVICE`, `DD_ENV` (Datadog unified service tagging) so the global
  `service:` / `env:` tags line up with traces/logs.

## Tagging strategy

Every metric carries the global tags `service:<DD_SERVICE|organizer-api>` and
`env:<DD_ENV|NODE_ENV>`, plus any operator-supplied `ORGANIZER_METRICS_TAGS`.
Per-metric tags are kept **low-cardinality** — normalized route templates and
status classes, never raw URLs, ids, app keys, or user data.

Common per-metric tags:

| Tag               | Meaning                                                        |
| ----------------- | ------------------------------------------------------------- |
| `route`           | Express route template, e.g. `/v1/recognition/recognize`      |
| `method`          | HTTP method                                                   |
| `status_code`     | Numeric HTTP status                                           |
| `status_class`    | `2xx` / `4xx` / `5xx`                                         |
| `outcome`         | `success` / `client_error` / `error` (HTTP); or `recognized` / `not_recognized` (recognition) |
| `provider`        | Vision provider (`openai` / `mock`)                           |
| `model`           | Model id                                                      |
| `attempt`         | `first` / `retry`                                             |
| `resolution_path` | `first-pass` / `second-pass` — which attempt produced the result |
| `retried`         | Whether a high-res retry ran for this request                 |
| `flag_enabled`    | Effective value of `OrganizerRecognitionHighResRetryEnabled`  |

## Metric catalog

All names are prefixed with `organizer.` (configurable via
`ORGANIZER_METRICS_PREFIX`).

### Generic API (all routes)

| Metric                    | Type         | Tags                                              | Meaning                          |
| ------------------------- | ------------ | ------------------------------------------------- | -------------------------------- |
| `request.count`           | count        | `route,method,status_code,status_class,outcome`   | Request volume                   |
| `request.latency`         | distribution | `route,method,status_code,status_class,outcome`   | End-to-end request latency (ms)  |
| `request.error.count`     | count        | same as above                                     | Responses with status ≥ 400      |

### Recognition flow

| Metric                            | Type         | Tags                                                       | Meaning                                   |
| --------------------------------- | ------------ | ---------------------------------------------------------- | ----------------------------------------- |
| `recognition.requests.started`    | count        | `provider`                                                 | Recognition requests received             |
| `recognition.requests.completed`  | count        | `provider,model,outcome,resolution_path,retried`           | Recognition requests finished             |
| `recognition.outcome`             | count        | `outcome,provider`                                         | `recognized` vs `not_recognized`          |
| `recognition.certainty`           | distribution | `provider,model,attempt`                                   | Self-reported model certainty [0,1]       |
| `recognition.latency`             | distribution | `provider,model,resolution_path`                           | End-to-end recognition latency (ms)       |
| `recognition.attempt.latency`     | distribution | `provider,model,attempt`                                   | Per-attempt model latency (ms)            |
| `recognition.tokens.total`        | distribution | `provider,model,attempt`                                   | Total tokens per attempt                  |
| `recognition.cost_usd`            | distribution | `provider,model,attempt`                                   | Estimated USD cost per attempt            |

### High-resolution retry (feature-flagged)

| Metric                          | Type  | Tags                       | Meaning                                            |
| ------------------------------- | ----- | -------------------------- | -------------------------------------------------- |
| `recognition.retry.triggered`   | count | `provider,flag_enabled`    | A high-res (1024) retry ran after a failed 384 pass |
| `recognition.resolution`        | count | `provider,path`            | Which resolution path produced the result          |

To see whether retry **improved outcome / latency / cost**, compare
`recognition.attempt.latency`, `recognition.tokens.total`, `recognition.cost_usd`
and `recognition.certainty` split by `attempt:first` vs `attempt:retry`, and read
`recognition.resolution` by `path` for how often the second pass won. The same
split is mirrored in the structured `recognition_complete` /
`recognition_retry_triggered` logs and in the API response's `telemetry.retry`
block.

### Accessory suggestions (feature-flagged)

Endpoint `POST /v1/organizer/accessory-suggestions`. Covers cache effectiveness
and LLM economics; the `outcome` tag is the cache result.

| Metric                            | Type         | Tags                       | Meaning                                                  |
| --------------------------------- | ------------ | -------------------------- | ------------------------------------------------------- |
| `accessory.requests.started`      | count        | `provider`                 | Suggestion requests that began generation logic         |
| `accessory.requests.completed`    | count        | `provider,model,outcome`   | Suggestion requests finished                            |
| `accessory.requests.blocked`      | count        | `reason`                   | Requests short-circuited (e.g. `reason:feature_disabled`) |
| `accessory.cache`                 | count        | `provider,result`          | Cache result: `cache_hit` / `cache_miss` / `cache_refresh` |
| `accessory.latency`               | distribution | `provider,model,outcome`   | End-to-end suggestion latency (ms)                      |
| `accessory.suggestions.count`     | distribution | `provider,model,outcome`   | Number of `{label,url}` items returned (0–3)            |
| `accessory.validation.dropped`    | count        | `provider,model,outcome`   | Suggestions rejected (empty/dup/over-long/over-cap)     |
| `accessory.tokens.total`          | distribution | `provider,model,outcome`   | Total tokens for the generating call                    |
| `accessory.cost_usd`              | distribution | `provider,model,outcome`   | Estimated USD cost for the generating call              |

Cache effectiveness = `accessory.cache` split by `result`; a healthy ratio of
`cache_hit` keeps token/cost series low. `outcome:cache_hit` rows carry no token
cost (the LLM isn't called). The same data is mirrored in the structured
`accessory_suggestions_complete` log line (with the safe `fingerprintHash`).

## Adding new metrics

Keep it consistent: import the helpers from `services/metrics.ts`
(`increment`, `gauge`, `distribution`, `histogram`, `timing`), prefer
**distributions** for latency/token/cost series (global percentiles across
tasks), reuse the tag names above, and avoid high-cardinality tag values. Then
add the metric to this catalog.

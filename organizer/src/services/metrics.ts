/**
 * Lightweight Datadog (DogStatsD) metrics emitter.
 *
 * Deliberately small: a single UDP socket speaking the DogStatsD line protocol,
 * which the Datadog agent (sidecar or host) listens for on udp/8125. No SDK, no
 * batching framework — just enough to emit counters, gauges, distributions and
 * timings with tags.
 *
 * Guarantees:
 *   - Disabled by default; when disabled every call is a cheap no-op.
 *   - Fire-and-forget: emission is async UDP and errors are swallowed, so a
 *     missing/overloaded agent can never slow or fail request handling.
 *   - Global tags (service, env, …) are attached to every metric so dashboards
 *     and monitors stay consistent. See docs/metrics.md for the metric catalog.
 */
import dgram from 'dgram';
import { loadConfig } from '../config';
import { logger } from '../config/logger';

export type Tags = Record<string, string | number | boolean | null | undefined>;

type StatsdType = 'c' | 'g' | 'h' | 'd' | 'ms';

let socket: dgram.Socket | null = null;
let warnedOnce = false;

function enabled(): boolean {
  return loadConfig().metrics.enabled;
}

function getSocket(): dgram.Socket {
  if (!socket) {
    socket = dgram.createSocket('udp4');
    // Never let socket errors bubble into the process; just note once.
    socket.on('error', (err) => {
      if (!warnedOnce) {
        warnedOnce = true;
        logger.warn('metrics_socket_error', { error: err.message });
      }
    });
    socket.unref();
  }
  return socket;
}

/** Sanitizes a tag fragment — DogStatsD tags can't contain '|', ',' or '#'. */
function clean(value: string): string {
  return value.replace(/[|,#\s]+/g, '_');
}

function formatTags(tags?: Tags): string[] {
  const { globalTags } = loadConfig().metrics;
  const out = [...globalTags];
  if (tags) {
    for (const [k, v] of Object.entries(tags)) {
      if (v === null || v === undefined || v === '') continue;
      out.push(`${clean(k)}:${clean(String(v))}`);
    }
  }
  return out;
}

/** Builds a DogStatsD packet: "prefix.name:value|type|#tag1,tag2". */
export function formatMetric(
  prefix: string,
  name: string,
  value: number,
  type: StatsdType,
  tags: string[],
): string {
  const tagPart = tags.length ? `|#${tags.join(',')}` : '';
  return `${prefix}.${name}:${value}|${type}${tagPart}`;
}

function emit(name: string, value: number, type: StatsdType, tags?: Tags): void {
  if (!enabled()) return;
  const cfg = loadConfig().metrics;
  try {
    const packet = formatMetric(cfg.prefix, name, value, type, formatTags(tags));
    getSocket().send(Buffer.from(packet), cfg.port, cfg.host);
  } catch {
    // Never throw from a metrics call.
  }
}

/** Counter. */
export function increment(name: string, tags?: Tags, value = 1): void {
  emit(name, value, 'c', tags);
}

/** Gauge — last-value sample. */
export function gauge(name: string, value: number, tags?: Tags): void {
  emit(name, value, 'g', tags);
}

/**
 * Distribution — server-side aggregation across all hosts/tasks. Preferred for
 * latency, token, and cost series where global percentiles matter.
 */
export function distribution(name: string, value: number, tags?: Tags): void {
  emit(name, value, 'd', tags);
}

/** Histogram — agent-side aggregation (avg/median/p95/max) per host. */
export function histogram(name: string, value: number, tags?: Tags): void {
  emit(name, value, 'h', tags);
}

/** Timing in milliseconds (emitted as a distribution for cross-host percentiles). */
export function timing(name: string, ms: number, tags?: Tags): void {
  emit(name, ms, 'd', tags);
}

/** Test/shutdown helper — closes the socket and resets state. */
export function resetMetrics(): void {
  if (socket) {
    try {
      socket.close();
    } catch {
      // already closed
    }
    socket = null;
  }
  warnedOnce = false;
}

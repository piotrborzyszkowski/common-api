/**
 * Entity-type rules and typed projections for /v2/sync.
 *
 * Sync stores the client's own JSON in an opaque `data` envelope, so a new
 * client field never needs a server deploy. Two exceptions are deliberate:
 *
 *  - **Reserved prefixes.** A sync item's sort key is `<TYPE>#<id>`, the same
 *    keyspace the service already uses for profiles, quotas and the catalog.
 *    An unchecked type would let a client overwrite its own quota counter, so
 *    the reserved set below is rejected outright.
 *  - **Projections.** Server features written before sync existed read typed
 *    attributes (`listAreas` filters `isArchived`, the AI flow reads
 *    `PlantItem.nickname`). For the types those features know about, the
 *    allow-listed fields are mirrored to the top level on every write, so the
 *    envelope stays authoritative without breaking them.
 */

/** Client-facing type ⇢ sort-key prefix. Unknown types are envelope-only. */
export const KNOWN_ENTITY_TYPES = ['garden', 'area', 'plant'] as const;

export type KnownEntityType = (typeof KNOWN_ENTITY_TYPES)[number];

/**
 * Sort-key prefixes this service uses for non-sync items. A client type that
 * mapped onto one of these could clobber server-owned state.
 */
const RESERVED_SK_PREFIXES = new Set([
  'PROFILE',
  'SUBSCRIPTION',
  'QUOTA',
  'PENDING_AI',
  'SYNC',
  'CATALOG',
  'USER',
  'SPECIES',
]);

/** True when a sort-key prefix belongs to server-owned, non-sync state. */
export function isReservedSkPrefix(prefix: string): boolean {
  return RESERVED_SK_PREFIXES.has(prefix);
}

const TYPE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** Ids are client-generated (entities are created offline) — UUIDs in practice. */
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/** `garden` → `GARDEN`, `raised-bed` → `RAISED_BED`. */
export function typeToSkPrefix(type: string): string {
  return type.toUpperCase().replace(/-/g, '_');
}

export function skPrefixToType(prefix: string): string {
  return prefix.toLowerCase().replace(/_/g, '-');
}

/** Returns an error message, or null when the type is usable. */
export function validateEntityType(type: unknown): string | null {
  if (typeof type !== 'string' || !TYPE_PATTERN.test(type)) {
    return 'type must be lowercase letters, digits or dashes (max 32 chars)';
  }
  if (RESERVED_SK_PREFIXES.has(typeToSkPrefix(type))) {
    return `type "${type}" is reserved`;
  }
  return null;
}

/** Returns an error message, or null when the id is usable. */
export function validateEntityId(id: unknown): string | null {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return 'id must be 1–128 chars of [A-Za-z0-9_.:-]';
  }
  return null;
}

// ──────────────────────────── Projections ────────────────────────────

interface Projection {
  /** Envelope fields mirrored to top-level attributes. */
  fields: string[];
  /** Attribute holding the entity id in the legacy shape (e.g. `areaId`). */
  idAttribute: string;
  /** Fields defaulted to `false` when the envelope omits them. */
  booleanDefaults?: string[];
}

const PROJECTIONS: Record<string, Projection> = {
  area: {
    idAttribute: 'areaId',
    fields: [
      'name',
      'description',
      'location',
      'soilType',
      'phMin',
      'phMax',
      'lightCondition',
      'isArchived',
    ],
    booleanDefaults: ['isArchived'],
  },
  plant: {
    idAttribute: 'plantId',
    fields: [
      'nickname',
      'notes',
      'speciesId',
      'areaId',
      'status',
      'isArchived',
      'plantedAt',
    ],
    booleanDefaults: ['isArchived'],
  },
  garden: {
    idAttribute: 'gardenId',
    fields: ['name', 'description', 'location', 'isArchived'],
    booleanDefaults: ['isArchived'],
  },
};

/**
 * Top-level attributes to write alongside the envelope. Fields the envelope
 * omits come back as `undefined` so the caller can REMOVE them — a projection
 * must never keep a value the client has cleared.
 */
export function projectionFor(
  type: string,
  entityId: string,
  userId: string,
  data: Record<string, unknown> | undefined,
  deleted: boolean,
): Record<string, unknown> {
  const spec = PROJECTIONS[type];
  if (!spec) return {};

  const out: Record<string, unknown> = {
    [spec.idAttribute]: entityId,
    userId,
  };

  for (const field of spec.fields) {
    const value = data?.[field];
    if (value === undefined || value === null) {
      out[field] = spec.booleanDefaults?.includes(field) ? false : undefined;
    } else {
      out[field] = value;
    }
  }

  // A tombstoned entity must disappear from the pre-sync list endpoints, which
  // filter on isArchived rather than on the sync flags.
  if (deleted && spec.booleanDefaults?.includes('isArchived')) {
    out.isArchived = true;
  }

  return out;
}

/**
 * Envelope for an item that predates sync (created through the v2 CRUD routes),
 * so adopted entities reach clients with real content rather than an empty map.
 */
export function dataFromLegacyItem(
  type: string,
  item: Record<string, unknown>,
): Record<string, unknown> {
  const spec = PROJECTIONS[type];
  const data: Record<string, unknown> = {};
  if (!spec) return data;

  for (const field of [...spec.fields, 'createdAt', 'updatedAt']) {
    if (item[field] !== undefined) data[field] = item[field];
  }
  return data;
}

/**
 * Server-owned attributes echoed to clients as read-only `serverState`. The AI
 * flow writes `state` onto a plant; the client must see it without owning it,
 * or its next push would erase the analysis.
 */
const SERVER_STATE_FIELDS: Record<string, string[]> = {
  plant: ['state'],
};

export function serverStateFor(
  type: string,
  item: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const fields = SERVER_STATE_FIELDS[type];
  if (!fields) return undefined;

  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (item[field] !== undefined) out[field] = item[field];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

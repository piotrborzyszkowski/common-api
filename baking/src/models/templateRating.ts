/**
 * Request parsing + validation for template rating submissions.
 *
 * The contract is intentionally small (the app calls it once per matching
 * template version after a bake):
 *   - templateId — stable human-readable id (words-with-dashes), no whitespace
 *   - version    — template version number, integer >= 1
 *   - rating     — integer 1..5 stars
 *   - comment    — optional free-text
 *   - bakeId     — optional client-supplied idempotency key (see ratingService)
 *
 * NOTE: there is no template catalog in this service yet, so we validate the
 * SHAPE of templateId/version (not existence). When a template store lands,
 * add an existence check here and reject unknown pairs with notFound.
 */
import { ApiError } from '../errors';

export const TEMPLATE_ID_MAX_LENGTH = 100;
/** bakeId is an opaque client idempotency key — it has its own (generous) cap. */
const BAKE_ID_MAX_LENGTH = 256;

export interface TemplateRatingInput {
  templateId: string;
  version: number;
  rating: number;
  comment?: string;
  bakeId?: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseId(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw ApiError.badRequest(`${field} is required and must be a string`);
  }
  if (value.length === 0) {
    throw ApiError.badRequest(`${field} must not be empty`);
  }
  // No whitespace anywhere (including leading/trailing) — the client contract
  // treats templateId as an opaque, whitespace-free key, so we reject rather
  // than silently trim. Keep this consistent with bakeId validation below.
  if (/\s/.test(value)) {
    throw ApiError.badRequest(`${field} must not contain whitespace`);
  }
  if (value.length > TEMPLATE_ID_MAX_LENGTH) {
    throw ApiError.badRequest(`${field} must be at most ${TEMPLATE_ID_MAX_LENGTH} characters`);
  }
  return value;
}

export function parseTemplateRating(
  body: unknown,
  maxCommentLength: number,
): TemplateRatingInput {
  if (!isPlainObject(body)) {
    throw ApiError.badRequest('Request body must be a JSON object');
  }

  const templateId = parseId(body.templateId, 'templateId');

  const { version, rating, comment, bakeId } = body;

  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw ApiError.badRequest('version is required and must be an integer >= 1');
  }

  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw ApiError.badRequest('rating is required and must be an integer between 1 and 5');
  }

  let parsedComment: string | undefined;
  if (comment !== undefined && comment !== null) {
    if (typeof comment !== 'string') {
      throw ApiError.badRequest('comment must be a string when provided');
    }
    if (comment.length === 0) {
      throw ApiError.badRequest('comment must not be empty when provided');
    }
    if (comment.length > maxCommentLength) {
      throw ApiError.badRequest(`comment must be at most ${maxCommentLength} characters`);
    }
    parsedComment = comment;
  }

  let parsedBakeId: string | undefined;
  if (bakeId !== undefined && bakeId !== null) {
    if (typeof bakeId !== 'string' || bakeId.trim().length === 0) {
      throw ApiError.badRequest('bakeId must be a non-empty string when provided');
    }
    if (/\s/.test(bakeId)) {
      throw ApiError.badRequest('bakeId must not contain whitespace');
    }
    if (bakeId.length > BAKE_ID_MAX_LENGTH) {
      throw ApiError.badRequest(`bakeId must be at most ${BAKE_ID_MAX_LENGTH} characters`);
    }
    parsedBakeId = bakeId;
  }

  return {
    templateId,
    version,
    rating,
    comment: parsedComment,
    bakeId: parsedBakeId,
  };
}

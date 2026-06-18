/**
 * Persistence for template ratings.
 *
 * Storage model (single table, PAY_PER_REQUEST):
 *   PK = TEMPLATE#<templateId>#v<version>
 *   SK = RATING#<ratingId>
 *
 * Grouping every rating for a template version under one partition key means a
 * single Query (PK = TEMPLATE#id#vN) returns all ratings for that version —
 * ready for later aggregate views (average rating, count, recent comments)
 * without a table scan or a GSI.
 *
 * Idempotency / duplicate handling (upsert-overwrite):
 *   The app may rate multiple matching template versions for the same bake. To
 *   keep analytics trustworthy we treat (templateId, version, ratingId) as the
 *   identity of a rating, where ratingId is the client-supplied `bakeId` when
 *   present. Re-submitting the same bakeId for the same template version
 *   OVERWRITES the prior rating/comment (createdAt is preserved). When no bakeId
 *   is supplied we mint a fresh UUID, so each anonymous submission is its own
 *   record.
 */
import { randomUUID } from 'crypto';
import { UpdateCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { dynamoDb, RATINGS_TABLE } from '../config/dynamodb';
import { TemplateRatingInput } from '../models/templateRating';

export interface TemplateRatingRecord {
  ratingId: string;
  templateId: string;
  version: number;
  rating: number;
  /** Always present in responses: the stored comment, or null when none. */
  comment: string | null;
  createdAt: string;
  updatedAt: string;
}

function partitionKey(templateId: string, version: number): string {
  return `TEMPLATE#${templateId}#v${version}`;
}

function sortKey(ratingId: string): string {
  return `RATING#${ratingId}`;
}

/**
 * Upserts a rating and returns the stored record. The returned payload lets the
 * client confirm exactly which template version was recorded.
 *
 * Uses a single UpdateItem with `createdAt = if_not_exists(createdAt, :now)` to
 * atomically preserve the original creation timestamp on overwrites without a
 * prior GetItem (which would introduce a TOCTOU race under concurrent retries).
 */
export async function submitRating(input: TemplateRatingInput): Promise<TemplateRatingRecord> {
  const ratingId = input.bakeId ?? randomUUID();
  const now = new Date().toISOString();

  const pk = partitionKey(input.templateId, input.version);
  const sk = sortKey(ratingId);

  // `version` and `comment` are DynamoDB reserved words; alias both.
  const setExpressions = [
    'ratingId = :ratingId',
    'templateId = :templateId',
    '#version = :version',
    'rating = :rating',
    'updatedAt = :now',
    'createdAt = if_not_exists(createdAt, :now)',
  ];
  const names: Record<string, string> = {
    '#version': 'version',
    '#comment': 'comment',
  };
  const values: Record<string, unknown> = {
    ':ratingId': ratingId,
    ':templateId': input.templateId,
    ':version': input.version,
    ':rating': input.rating,
    ':now': now,
  };

  if (input.comment !== undefined) {
    setExpressions.push('#comment = :comment');
    values[':comment'] = input.comment;
  }

  // On an overwrite without a comment, remove the attribute so stale comments
  // don't linger (matching PutItem semantics for the full item).
  let updateExpression = `SET ${setExpressions.join(', ')}`;
  if (input.comment === undefined) {
    updateExpression += ' REMOVE #comment';
  }

  const result = await dynamoDb.send(
    new UpdateCommand({
      TableName: RATINGS_TABLE,
      Key: { PK: pk, SK: sk },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }),
  );

  const attrs = result.Attributes!;
  return {
    ratingId: attrs.ratingId as string,
    templateId: attrs.templateId as string,
    version: attrs.version as number,
    rating: attrs.rating as number,
    comment: (attrs.comment as string | undefined) ?? null,
    createdAt: attrs.createdAt as string,
    updatedAt: attrs.updatedAt as string,
  };
}

/**
 * Returns ratings for a given template version (test helper + future analytics
 * backing). Not yet exposed via HTTP.
 *
 * NOTE: does not paginate. DynamoDB returns at most 1 MB per Query call; a
 * high-volume template version can silently truncate results. Add a
 * LastEvaluatedKey loop before wiring this to an HTTP route.
 */
export async function listRatings(
  templateId: string,
  version: number,
): Promise<TemplateRatingRecord[]> {
  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: RATINGS_TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': partitionKey(templateId, version),
        ':sk': 'RATING#',
      },
    }),
  );

  return (result.Items || []).map((item) => ({
    ratingId: item.ratingId as string,
    templateId: item.templateId as string,
    version: item.version as number,
    rating: item.rating as number,
    comment: (item.comment as string | undefined) ?? null,
    createdAt: item.createdAt as string,
    updatedAt: item.updatedAt as string,
  }));
}

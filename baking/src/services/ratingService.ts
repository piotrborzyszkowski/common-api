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
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { dynamoDb, RATINGS_TABLE } from '../config/dynamodb';
import { TemplateRatingInput } from '../models/templateRating';

export interface TemplateRatingRecord {
  ratingId: string;
  templateId: string;
  version: number;
  rating: number;
  comment?: string;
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
 */
export async function submitRating(input: TemplateRatingInput): Promise<TemplateRatingRecord> {
  const ratingId = input.bakeId ?? randomUUID();
  const now = new Date().toISOString();

  const pk = partitionKey(input.templateId, input.version);
  const sk = sortKey(ratingId);

  // Preserve the original createdAt on overwrite; everything else is replaced.
  let createdAt = now;
  if (input.bakeId) {
    const existing = await dynamoDb.send(
      new GetCommand({ TableName: RATINGS_TABLE, Key: { PK: pk, SK: sk } }),
    );
    if (existing.Item?.createdAt) {
      createdAt = existing.Item.createdAt as string;
    }
  }

  const record: TemplateRatingRecord = {
    ratingId,
    templateId: input.templateId,
    version: input.version,
    rating: input.rating,
    comment: input.comment,
    createdAt,
    updatedAt: now,
  };

  await dynamoDb.send(
    new PutCommand({
      TableName: RATINGS_TABLE,
      Item: {
        PK: pk,
        SK: sk,
        ...record,
      },
    }),
  );

  return record;
}

/**
 * Returns every rating recorded for a given template version. Backs later
 * analytics (average, count, recent comments); not yet exposed via HTTP.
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
    comment: item.comment as string | undefined,
    createdAt: item.createdAt as string,
    updatedAt: item.updatedAt as string,
  }));
}

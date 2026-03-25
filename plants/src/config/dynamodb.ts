import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const isLocal = process.env.DYNAMODB_ENDPOINT != null;

const baseClient = new DynamoDBClient({
  region: process.env.AWS_REGION || 'us-east-1',
  ...(isLocal && {
    endpoint: process.env.DYNAMODB_ENDPOINT,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  }),
});

export const dynamoDb = DynamoDBDocumentClient.from(baseClient, {
  marshallOptions: { removeUndefinedValues: true },
});

export const MAIN_TABLE = process.env.DYNAMODB_MAIN_TABLE || 'plantera_main';
export const AI_PENDING_TABLE = process.env.DYNAMODB_AI_PENDING_TABLE || 'plantera_ai_pending';

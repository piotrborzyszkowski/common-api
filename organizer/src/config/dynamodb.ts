import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { loadConfig } from './index';

const config = loadConfig();
const isLocal = config.dynamoEndpoint != null;

const baseClient = new DynamoDBClient({
  region: config.awsRegion,
  ...(isLocal && {
    endpoint: config.dynamoEndpoint,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  }),
});

export const dynamoDb = DynamoDBDocumentClient.from(baseClient, {
  marshallOptions: { removeUndefinedValues: true },
});

export const TAXONOMY_TABLE = config.dynamoTaxonomyTable;
export const SUGGESTIONS_TABLE = config.dynamoSuggestionsTable;

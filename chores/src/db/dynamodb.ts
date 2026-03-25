import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  QueryCommand,
  DeleteCommand,
  UpdateCommand,
  ScanCommand,
  BatchWriteCommand,
  type PutCommandInput,
  type GetCommandInput,
  type QueryCommandInput,
  type DeleteCommandInput,
  type UpdateCommandInput,
  type ScanCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { loadConfig } from '../config';

let docClient: DynamoDBDocumentClient;

export function getDocClient(): DynamoDBDocumentClient {
  if (!docClient) {
    const config = loadConfig();
    const client = new DynamoDBClient({ region: config.awsRegion });
    docClient = DynamoDBDocumentClient.from(client, {
      marshallOptions: {
        removeUndefinedValues: true,
        convertEmptyValues: false,
      },
    });
  }
  return docClient;
}

export async function putItem(tableName: string, item: Record<string, unknown> | object): Promise<void> {
  const params: PutCommandInput = {
    TableName: tableName,
    Item: item,
  };
  await getDocClient().send(new PutCommand(params));
}

export async function getItem<T>(
  tableName: string,
  key: Record<string, unknown>
): Promise<T | undefined> {
  const params: GetCommandInput = {
    TableName: tableName,
    Key: key,
  };
  const result = await getDocClient().send(new GetCommand(params));
  return result.Item as T | undefined;
}

export async function queryItems<T>(
  tableName: string,
  keyConditionExpression: string,
  expressionAttributeValues: Record<string, unknown>,
  options?: {
    indexName?: string;
    filterExpression?: string;
    expressionAttributeNames?: Record<string, string>;
    expressionAttributeValues?: Record<string, unknown>;
  }
): Promise<T[]> {
  const params: QueryCommandInput = {
    TableName: tableName,
    KeyConditionExpression: keyConditionExpression,
    ExpressionAttributeValues: expressionAttributeValues,
  };

  if (options?.indexName) {
    params.IndexName = options.indexName;
  }
  if (options?.filterExpression) {
    params.FilterExpression = options.filterExpression;
  }
  if (options?.expressionAttributeValues) {
    params.ExpressionAttributeValues = {
      ...params.ExpressionAttributeValues,
      ...options.expressionAttributeValues,
    };
  }
  if (options?.expressionAttributeNames) {
    params.ExpressionAttributeNames = options.expressionAttributeNames;
  }

  const items: T[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    if (lastKey) {
      params.ExclusiveStartKey = lastKey;
    }
    const result = await getDocClient().send(new QueryCommand(params));
    if (result.Items) {
      items.push(...(result.Items as T[]));
    }
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

export async function deleteItem(
  tableName: string,
  key: Record<string, unknown>
): Promise<void> {
  const params: DeleteCommandInput = {
    TableName: tableName,
    Key: key,
  };
  await getDocClient().send(new DeleteCommand(params));
}

export async function updateItem(
  tableName: string,
  key: Record<string, unknown>,
  updateExpression: string,
  expressionAttributeValues: Record<string, unknown>,
  expressionAttributeNames?: Record<string, string>
): Promise<void> {
  const params: UpdateCommandInput = {
    TableName: tableName,
    Key: key,
    UpdateExpression: updateExpression,
    ExpressionAttributeValues: expressionAttributeValues,
  };
  if (expressionAttributeNames) {
    params.ExpressionAttributeNames = expressionAttributeNames;
  }
  await getDocClient().send(new UpdateCommand(params));
}

export async function scanItems<T>(
  tableName: string,
  filterExpression?: string,
  expressionAttributeValues?: Record<string, unknown>,
  expressionAttributeNames?: Record<string, string>
): Promise<T[]> {
  const params: ScanCommandInput = {
    TableName: tableName,
  };
  if (filterExpression) {
    params.FilterExpression = filterExpression;
  }
  if (expressionAttributeValues) {
    params.ExpressionAttributeValues = expressionAttributeValues;
  }
  if (expressionAttributeNames) {
    params.ExpressionAttributeNames = expressionAttributeNames;
  }

  const items: T[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    if (lastKey) {
      params.ExclusiveStartKey = lastKey;
    }
    const result = await getDocClient().send(new ScanCommand(params));
    if (result.Items) {
      items.push(...(result.Items as T[]));
    }
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

export async function batchDeleteItems(
  tableName: string,
  keys: Record<string, unknown>[]
): Promise<void> {
  // DynamoDB batch write supports max 25 items per request
  const chunks: Record<string, unknown>[][] = [];
  for (let i = 0; i < keys.length; i += 25) {
    chunks.push(keys.slice(i, i + 25));
  }

  for (const chunk of chunks) {
    await getDocClient().send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: chunk.map((key) => ({
            DeleteRequest: { Key: key },
          })),
        },
      })
    );
  }
}

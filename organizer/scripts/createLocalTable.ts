/**
 * Local-dev helper: create the organizer_taxonomy table (with its byCount /
 * byRecency GSIs) in a local DynamoDB.
 *
 * This is NOT used in deployed environments — there the table is provisioned by
 * Terraform (infra/terraform/modules/organizer_dynamodb). It exists so a
 * developer can stand up the exact same schema locally with one command:
 *
 *   DYNAMODB_ENDPOINT=http://localhost:8000 npx ts-node scripts/createLocalTable.ts
 *
 * It is idempotent: if the table already exists it reports and exits 0. It
 * refuses to run against real AWS (no DYNAMODB_ENDPOINT) to avoid surprises.
 */
import {
  CreateTableCommand,
  CreateTableCommandInput,
  DescribeTableCommand,
  DynamoDBClient,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import { loadConfig } from '../src/config';

async function ensureTable(
  client: DynamoDBClient,
  endpoint: string,
  input: CreateTableCommandInput,
  ttlAttribute?: string,
): Promise<void> {
  const table = input.TableName as string;
  try {
    await client.send(new DescribeTableCommand({ TableName: table }));
    console.log(`✓ Table "${table}" already exists at ${endpoint} — nothing to do.`);
    return;
  } catch (err) {
    if ((err as { name?: string }).name !== 'ResourceNotFoundException') throw err;
  }

  await client.send(new CreateTableCommand(input));

  if (ttlAttribute) {
    await client.send(
      new UpdateTimeToLiveCommand({
        TableName: table,
        TimeToLiveSpecification: { Enabled: true, AttributeName: ttlAttribute },
      }),
    );
  }

  console.log(`✓ Created table "${table}" at ${endpoint}`);
}

async function main(): Promise<void> {
  const config = loadConfig();

  if (!config.dynamoEndpoint) {
    console.error(
      'Refusing to run: DYNAMODB_ENDPOINT is not set.\n' +
        'This helper is for LOCAL DynamoDB only. In AWS the table is created by Terraform.\n' +
        'Example: DYNAMODB_ENDPOINT=http://localhost:8000 npx ts-node scripts/createLocalTable.ts',
    );
    process.exit(1);
  }

  const client = new DynamoDBClient({
    region: config.awsRegion,
    endpoint: config.dynamoEndpoint,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });

  // Taxonomy table (with byCount + byRecency GSIs).
  await ensureTable(client, config.dynamoEndpoint, {
    TableName: config.dynamoTaxonomyTable,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [
      { AttributeName: 'PK', KeyType: 'HASH' },
      { AttributeName: 'SK', KeyType: 'RANGE' },
    ],
    AttributeDefinitions: [
      { AttributeName: 'PK', AttributeType: 'S' },
      { AttributeName: 'SK', AttributeType: 'S' },
      { AttributeName: 'count', AttributeType: 'N' },
      { AttributeName: 'createdAt', AttributeType: 'S' },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'byCount',
        KeySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'count', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      },
      {
        IndexName: 'byRecency',
        KeySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'createdAt', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
  });

  // Accessory-suggestion cache table (single PK, TTL on expiresAt).
  await ensureTable(
    client,
    config.dynamoEndpoint,
    {
      TableName: config.dynamoSuggestionsTable,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'PK', AttributeType: 'S' }],
    },
    'expiresAt',
  );
}

main().catch((err) => {
  console.error('Failed to create local table:', (err as Error).message);
  process.exit(1);
});

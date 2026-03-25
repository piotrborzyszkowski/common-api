export interface Config {
  port: number;
  awsRegion: string;
  dynamodb: {
    tableFamilies: string;
    tableKids: string;
    tableChores: string;
    tableChoreInstances: string;
  };
  cognito: {
    userPoolId: string;
    clientId: string;
    jwksUrl: string;
  };
  logLevel: string;
  nodeEnv: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function loadConfig(): Config {
  const awsRegion = process.env.AWS_REGION || 'eu-central-1';
  const userPoolId = requireEnv('COGNITO_USER_POOL_ID');
  const jwksUrl =
    process.env.COGNITO_JWKS_URL ||
    `https://cognito-idp.${awsRegion}.amazonaws.com/${userPoolId}/.well-known/jwks.json`;

  return {
    port: parseInt(process.env.PORT || '8080', 10),
    awsRegion,
    dynamodb: {
      tableFamilies: requireEnv('DYNAMODB_TABLE_FAMILIES'),
      tableKids: requireEnv('DYNAMODB_TABLE_KIDS'),
      tableChores: requireEnv('DYNAMODB_TABLE_CHORES'),
      tableChoreInstances: requireEnv('DYNAMODB_TABLE_CHORE_INSTANCES'),
    },
    cognito: {
      userPoolId,
      clientId: requireEnv('COGNITO_CLIENT_ID'),
      jwksUrl,
    },
    logLevel: process.env.LOG_LEVEL || 'info',
    nodeEnv: process.env.NODE_ENV || 'development',
  };
}

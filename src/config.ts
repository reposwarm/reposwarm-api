export const config = {
  port: parseInt(process.env.PORT || '3000'),
  region: process.env.AWS_REGION || 'us-east-1',
  dynamoTable: process.env.DYNAMODB_TABLE || 'reposwarm-cache',
  dynamoEndpoint: process.env.DYNAMODB_ENDPOINT || '',
  temporalServerUrl: process.env.TEMPORAL_SERVER_URL || 'localhost:7233',
  temporalHttpUrl: process.env.TEMPORAL_HTTP_URL || 'http://localhost:8233',
  temporalNamespace: process.env.TEMPORAL_NAMESPACE || 'default',
  // Each Temporal call (HTTP or gRPC) that takes longer is given up: 503.
  temporalTimeoutMs: Math.max(1, Number(process.env.TEMPORAL_TIMEOUT_MS) || 10_000),
  // How long a start waits for another start of the same repo (lock or lease): then 503.
  startWaitMs: Math.max(1, Number(process.env.START_WAIT_MS) || 30_000),
  temporalTaskQueue: process.env.TEMPORAL_TASK_QUEUE || 'investigate-task-queue',
  cognitoUserPoolId: process.env.COGNITO_USER_POOL_ID || '',
  cognitoRegion: process.env.COGNITO_REGION || 'us-east-1',
  cognitoClientId: process.env.COGNITO_CLIENT_ID || '',
  apiBearerToken: process.env.API_BEARER_TOKEN || '',
  // Comma-separated browser origins allowed to call the API cross-origin
  // (e.g. https://ui.example.com). Empty: no cross-origin browser calls.
  corsOrigins: process.env.CORS_ORIGINS || '',
  ecsClusterName: process.env.ECS_CLUSTER_NAME || '',
  logLevel: process.env.LOG_LEVEL || 'info',
  version: process.env.npm_package_version || '1.0.0'
}

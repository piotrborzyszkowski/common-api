# Chores App Backend

Node.js + TypeScript + Fastify backend for the Kids Chores app, backed by AWS DynamoDB and secured with Amazon Cognito JWT authentication.

## Architecture

- **Runtime**: Node.js 20+ / TypeScript
- **Framework**: Fastify 5
- **Database**: AWS DynamoDB (4 tables)
- **Auth**: Amazon Cognito JWT verification
- **Deployment**: Docker container on AWS Fargate Spot behind ALB

## Project Structure

```
backend/
├── src/
│   ├── index.ts              # Entry point
│   ├── app.ts                # Fastify app setup, route registration
│   ├── config.ts             # Environment config loader
│   ├── auth/cognito.ts       # Cognito JWT verification hook
│   ├── db/dynamodb.ts        # DynamoDB client & helpers
│   ├── models/types.ts       # Domain types
│   ├── routes/               # API route handlers
│   │   ├── families.ts       # POST /families, GET /families/self
│   │   ├── kids.ts           # CRUD /kids
│   │   ├── chores.ts         # CRUD /chores
│   │   ├── today.ts          # GET /today, POST /instances/.../complete
│   │   ├── reports.ts        # GET /reports/days
│   │   ├── templates.ts      # GET /chore-templates (no auth)
│   │   └── health.ts         # GET /health (no auth)
│   └── services/             # Business logic
│       ├── familyService.ts
│       ├── kidService.ts
│       ├── choreService.ts
│       ├── instanceService.ts
│       └── reportService.ts
├── openapi.yaml              # OpenAPI 3.0.3 spec
├── Dockerfile                # Multi-stage build
├── package.json
└── tsconfig.json
```

## Local Development

### Prerequisites

- Node.js >= 20
- AWS CLI configured (for DynamoDB access)
- A running DynamoDB instance (local or remote)

### Running locally with DynamoDB Local

1. Start DynamoDB Local:
   ```bash
   docker run -p 8000:8000 amazon/dynamodb-local
   ```

2. Create tables (use the AWS CLI pointing to local):
   ```bash
   aws dynamodb create-table --table-name dev-chores-families \
     --attribute-definitions AttributeName=id,AttributeType=S AttributeName=ownerId,AttributeType=S \
     --key-schema AttributeName=id,KeyType=HASH \
     --global-secondary-indexes 'IndexName=OwnerIndex,KeySchema=[{AttributeName=ownerId,KeyType=HASH}],Projection={ProjectionType=ALL}' \
     --billing-mode PAY_PER_REQUEST \
     --endpoint-url http://localhost:8000

   aws dynamodb create-table --table-name dev-chores-kids \
     --attribute-definitions AttributeName=familyId,AttributeType=S AttributeName=id,AttributeType=S \
     --key-schema AttributeName=familyId,KeyType=HASH AttributeName=id,KeyType=RANGE \
     --billing-mode PAY_PER_REQUEST \
     --endpoint-url http://localhost:8000

   aws dynamodb create-table --table-name dev-chores-chores \
     --attribute-definitions AttributeName=familyId,AttributeType=S AttributeName=id,AttributeType=S \
     --key-schema AttributeName=familyId,KeyType=HASH AttributeName=id,KeyType=RANGE \
     --billing-mode PAY_PER_REQUEST \
     --endpoint-url http://localhost:8000

   aws dynamodb create-table --table-name dev-chores-chore-instances \
     --attribute-definitions AttributeName=familyId,AttributeType=S AttributeName=id,AttributeType=S AttributeName=kidId,AttributeType=S AttributeName=date,AttributeType=S AttributeName=choreId,AttributeType=S \
     --key-schema AttributeName=familyId,KeyType=HASH AttributeName=id,KeyType=RANGE \
     --global-secondary-indexes \
       'IndexName=KidDateIndex,KeySchema=[{AttributeName=kidId,KeyType=HASH},{AttributeName=date,KeyType=RANGE}],Projection={ProjectionType=ALL}' \
       'IndexName=ChoreDateIndex,KeySchema=[{AttributeName=choreId,KeyType=HASH},{AttributeName=date,KeyType=RANGE}],Projection={ProjectionType=ALL}' \
     --billing-mode PAY_PER_REQUEST \
     --endpoint-url http://localhost:8000
   ```

3. Copy `.env.example` to `.env` and configure:
   ```bash
   cp .env.example .env
   ```

4. Install and run:
   ```bash
   npm install
   npm run dev
   ```

### Running against remote AWS DynamoDB

Set your environment variables to point to the Terraform-provisioned tables and Cognito pool. Ensure your AWS credentials have access.

## API Endpoints

All authenticated endpoints require `Authorization: Bearer <cognito-access-token>`.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/health` | No | Health check |
| GET | `/api/v1/chore-templates` | No | List chore templates |
| POST | `/api/v1/families` | Yes | Create family + first kid |
| GET | `/api/v1/families/self` | Yes | Get current user's family |
| GET | `/api/v1/kids` | Yes | List kids |
| POST | `/api/v1/kids` | Yes | Create kid |
| PUT | `/api/v1/kids/:kidId` | Yes | Update kid |
| DELETE | `/api/v1/kids/:kidId` | Yes | Delete kid (cascade cleanup) |
| GET | `/api/v1/chores` | Yes | List chores (optional `?active=true`) |
| POST | `/api/v1/chores` | Yes | Create chore with schedule |
| PUT | `/api/v1/chores/:choreId` | Yes | Update chore |
| DELETE | `/api/v1/chores/:choreId` | Yes | Delete chore (cascade cleanup) |
| GET | `/api/v1/today` | Yes | Get today's instances (`?kidId=&date=`) |
| POST | `/api/v1/instances/:id/complete` | Yes | Toggle single-assignee completion |
| POST | `/api/v1/instances/:id/multi-complete` | Yes | Multi-assignee completion |
| GET | `/api/v1/reports/days` | Yes | Day summaries (`?kidId=&from=&limit=`) |

Full API spec: see `openapi.yaml`.

## Authentication Flow

1. Create a user in the Cognito User Pool (via AWS Console or CLI)
2. Authenticate to get an access token:
   ```bash
   aws cognito-idp initiate-auth \
     --auth-flow USER_PASSWORD_AUTH \
     --client-id <client-id> \
     --auth-parameters USERNAME=<email>,PASSWORD=<password>
   ```
3. Use the `AccessToken` from the response as `Authorization: Bearer <token>`
4. Call `POST /api/v1/families` to create your family (links your Cognito user to a family)

### Entitlements

Authenticated `/v1` routes also run `requireEntitlement('chores')` after JWT
verification (`src/auth/entitlement.ts`), matching the shared model in
`docs/USERS_API.md`. It reads the `custom:entitlements` claim onto
`request.entitlements`. Enforcement is **off by default** (missing entitlement is
allowed and logged at debug); set `ENFORCE_ENTITLEMENTS=true` to return `403`
`{ error, required: "chores" }` for tokens that lack the `chores` entitlement.

## Deployment

See `../infra/` for Terraform infrastructure. The deployment flow:

1. Build Docker image: `docker build -t chores-backend .`
2. Push to ECR
3. Update the `container_image` variable in Terraform
4. `terraform apply`

## DynamoDB Table Schema

| Table | PK | SK | GSIs |
|-------|----|----|------|
| families | `id` | - | `OwnerIndex` (ownerId) |
| kids | `familyId` | `id` | - |
| chores | `familyId` | `id` | - |
| chore_instances | `familyId` | `id` | `KidDateIndex` (kidId + date), `ChoreDateIndex` (choreId + date) |

## Out of Scope / TODOs

- [ ] Migration tool for existing on-device local data
- [ ] Remote push notifications (currently local-only)
- [ ] Multi-tenant admin tooling
- [ ] Analytics/billing/monetization hooks
- [ ] Full test suite
- [ ] CI/CD pipeline implementation (outline in `.github/workflows/`)

# users-api

Common user-management service for every app in this repo (plants, chores,
organizer, baking). Wraps AWS Cognito — clients never talk to Cognito
directly, and product APIs never manage accounts. See `docs/USERS_API.md`
for the full design (shared user pool, token contract, entitlements).

## Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/health` | — | Liveness probe |
| POST | `/v1/auth/register` | — | Create an account (email + password) |
| POST | `/v1/auth/confirm` | — | Confirm the account with the emailed code |
| POST | `/v1/auth/resend-confirmation` | — | Resend the confirmation code |
| POST | `/v1/auth/login` | — | Password login → access/id/refresh tokens |
| POST | `/v1/auth/refresh` | — | Exchange a refresh token for fresh tokens |
| POST | `/v1/auth/logout` | Bearer | Global sign-out (revokes all sessions) |
| POST | `/v1/auth/forgot-password` | — | Start a password reset |
| POST | `/v1/auth/confirm-forgot-password` | — | Finish a password reset |
| GET | `/v1/users/me` | Bearer | Current user's profile |
| PATCH | `/v1/users/me` | Bearer | Update profile (`name`) |
| DELETE | `/v1/users/me` | Bearer | Delete the account |
| GET | `/v1/users/me/entitlements` | Bearer | Products this user may use (stub for now) |

`Bearer` = Cognito **access token** in the `Authorization` header.

## Configuration

| Variable | Description |
| --- | --- |
| `PORT` | Listen port (default `3005`) |
| `AWS_REGION` / `COGNITO_REGION` | Region of the user pool |
| `COGNITO_USER_POOL_ID` | Shared user pool (`common-users-<env>`) |
| `COGNITO_CLIENT_ID` | App client of that pool |

## Development

```bash
npm ci
npm run build   # tsc
npm test        # jest — Cognito is mocked, no AWS needed
npm run dev     # ts-node src/server.ts
```

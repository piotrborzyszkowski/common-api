/**
 * Entitlements map a user to the products (apps) they may use: e.g.
 * ["plants", "chores"]. Product APIs enforce them via their own
 * requireEntitlement middleware; this service is the source of truth.
 *
 * TODO(entitlements): back this with a DynamoDB table (userId -> products)
 * plus admin grant/revoke endpoints, and mirror the list into the access
 * token via a Cognito pre-token-generation trigger (custom:entitlements
 * claim) so product APIs can enforce without a network call.
 * See docs/USERS_API.md.
 */

export interface UserEntitlements {
  userId: string;
  entitlements: string[];
}

export async function getEntitlements(userId: string): Promise<UserEntitlements> {
  // Scaffold: no store yet — every user has an empty entitlement list and
  // product APIs run with enforcement disabled.
  return { userId, entitlements: [] };
}

#!/usr/bin/env bash
# Delete stale AWS resources from old projects.
# DRY RUN by default — prints what it would do. Pass --yes to actually delete.
#
# Scope:
#   eu-central-1: how-many-days-daddy + lambda1 (Lambdas, API GW, DynamoDB,
#                 Cognito pool, Secrets Manager secret) + S3 pipeline buckets
#   eu-west-1   : node-fargate1-cluster (ECS), fargate1-vpc, ECR piotrb/countdown
set -uo pipefail

YES=0
[[ "${1:-}" == "--yes" ]] && YES=1

run() {
  if [[ "${YES}" -eq 1 ]]; then
    echo "+ $*"
    "$@" || echo "  ! command failed (continuing)"
  else
    echo "[dry-run] $*"
  fi
}

hr() { printf '\n=== %s ===\n' "$1"; }

##############################
# eu-central-1: 2022 stacks
##############################
R=eu-central-1

hr "[$R] Delete Lambda functions"
for fn in \
  lambda1-putItemFunction-XltkLIhL5w26 \
  lambda1-fortyTwoFunction-4TFgzVlYCmn3 \
  lambda1-getAllItemsFunction-WwvBZHy4ol1b \
  lambda1-getByIdFunction-cCwfNY3139Il \
  how-many-days-daddy-fireRemindersFunction-X1LOBuA8do94 \
  how-many-days-daddy-findRemindersByEventIdFunction-8WhHtEu2VtS5 \
  how-many-days-daddy-upsertEventFunction-x6yfQ3ROEhnk \
  how-many-days-daddy-fireReminderFunction-R8DLE44MZAiL \
  how-many-days-daddy-findEventsByUserIdFunction-5mFe7KOypYUj \
  how-many-days-daddy-prepareRemindersByEventIdFunct-mGdR9oriRzF2 \
  how-many-days-daddy-authorizeFunction-cfS6t0nPs7K6
do
  run aws lambda delete-function --region "$R" --function-name "$fn"
done

hr "[$R] Delete API Gateway REST APIs"
run aws apigateway delete-rest-api --region "$R" --rest-api-id 1z1d357qn5  # how-many-days-daddy
run aws apigateway delete-rest-api --region "$R" --rest-api-id xj9bxa2lve  # lambda1

hr "[$R] Delete DynamoDB tables"
for t in Users WeightEntry lambda1-SampleTable-1JQ21CHPGTMUT; do
  run aws dynamodb delete-table --region "$R" --table-name "$t"
done

hr "[$R] Delete Cognito user pool"
# Domain (if any) must be deleted first.
DOMAIN=$(aws cognito-idp describe-user-pool --region "$R" --user-pool-id eu-central-1_xTA6Y0VEB \
  --query 'UserPool.Domain' --output text 2>/dev/null)
if [[ -n "${DOMAIN}" && "${DOMAIN}" != "None" ]]; then
  run aws cognito-idp delete-user-pool-domain --region "$R" \
    --user-pool-id eu-central-1_xTA6Y0VEB --domain "${DOMAIN}"
fi
run aws cognito-idp delete-user-pool --region "$R" --user-pool-id eu-central-1_xTA6Y0VEB

hr "[$R] Force-delete Secrets Manager secret"
run aws secretsmanager delete-secret --region "$R" \
  --secret-id prod/mongoConnectionString --force-delete-without-recovery

##############################
# Global: S3 pipeline buckets
##############################
hr "[global] Empty + delete S3 pipeline buckets"
for B in \
  aws-eu-central-1-188754741626-how-many-days-daddy-pipe \
  aws-eu-central-1-188754741626-lambda1-pipe
do
  if aws s3api head-bucket --bucket "$B" 2>/dev/null; then
    run aws s3 rm "s3://$B" --recursive
    # Remove any non-current versions too.
    run aws s3api delete-bucket --bucket "$B"
  else
    echo "  bucket $B not found, skipping"
  fi
done

##############################
# eu-west-1: fargate1 + countdown
##############################
R=eu-west-1

hr "[$R] Drain + delete ECS cluster node-fargate1-cluster"
# List services and scale to zero / delete first.
SERVICES=$(aws ecs list-services --region "$R" --cluster node-fargate1-cluster \
  --query 'serviceArns[]' --output text 2>/dev/null || true)
for s in $SERVICES; do
  run aws ecs update-service --region "$R" --cluster node-fargate1-cluster \
    --service "$s" --desired-count 0
  run aws ecs delete-service --region "$R" --cluster node-fargate1-cluster \
    --service "$s" --force
done
# Stop any leftover tasks.
TASKS=$(aws ecs list-tasks --region "$R" --cluster node-fargate1-cluster \
  --query 'taskArns[]' --output text 2>/dev/null || true)
for t in $TASKS; do
  run aws ecs stop-task --region "$R" --cluster node-fargate1-cluster --task "$t"
done
run aws ecs delete-cluster --region "$R" --cluster node-fargate1-cluster

hr "[$R] Delete ECR repo piotrb/countdown"
run aws ecr delete-repository --region "$R" --repository-name piotrb/countdown --force

hr "[$R] Delete fargate1-vpc and its dependencies"
VPC=vpc-0d21acca839c3a30b

# Subnets
for sn in $(aws ec2 describe-subnets --region "$R" --filters Name=vpc-id,Values=$VPC \
              --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
  run aws ec2 delete-subnet --region "$R" --subnet-id "$sn"
done

# Internet gateways
for igw in $(aws ec2 describe-internet-gateways --region "$R" \
              --filters Name=attachment.vpc-id,Values=$VPC \
              --query 'InternetGateways[].InternetGatewayId' --output text 2>/dev/null); do
  run aws ec2 detach-internet-gateway --region "$R" --internet-gateway-id "$igw" --vpc-id "$VPC"
  run aws ec2 delete-internet-gateway --region "$R" --internet-gateway-id "$igw"
done

# Non-main route tables
for rt in $(aws ec2 describe-route-tables --region "$R" --filters Name=vpc-id,Values=$VPC \
              --query 'RouteTables[?Associations[0].Main!=`true` || Associations==`null`].RouteTableId' \
              --output text 2>/dev/null); do
  run aws ec2 delete-route-table --region "$R" --route-table-id "$rt"
done

# Non-default security groups
for sg in $(aws ec2 describe-security-groups --region "$R" --filters Name=vpc-id,Values=$VPC \
              --query 'SecurityGroups[?GroupName!=`default`].GroupId' --output text 2>/dev/null); do
  run aws ec2 delete-security-group --region "$R" --group-id "$sg"
done

# NACLs (non-default)
for nacl in $(aws ec2 describe-network-acls --region "$R" --filters Name=vpc-id,Values=$VPC \
              --query 'NetworkAcls[?IsDefault==`false`].NetworkAclId' --output text 2>/dev/null); do
  run aws ec2 delete-network-acl --region "$R" --network-acl-id "$nacl"
done

run aws ec2 delete-vpc --region "$R" --vpc-id "$VPC"

echo ""
echo "Done. Re-run ./scripts/audit-aws.sh to confirm what's left."
[[ "${YES}" -eq 0 ]] && echo "This was a DRY RUN. Re-run with --yes to actually delete."

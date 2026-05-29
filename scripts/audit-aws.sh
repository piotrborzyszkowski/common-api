#!/usr/bin/env bash
# Inventory potentially billable AWS resources across common regions.
# Read-only. Flags things that aren't part of the common-api Terraform stack.
set -uo pipefail

REGIONS=(us-east-1 eu-central-1 eu-west-1)
KEEP_TAG_VALUE="common-api"
hr() { printf '\n=== %s ===\n' "$1"; }

for R in "${REGIONS[@]}"; do
  printf '\n############ REGION: %s ############\n' "$R"

  hr "EC2 instances (any state)"
  aws ec2 describe-instances --region "$R" \
    --query 'Reservations[].Instances[].{Id:InstanceId,State:State.Name,Type:InstanceType,Launched:LaunchTime,Tags:Tags}' \
    --output table 2>/dev/null

  hr "Elastic IPs (charged \$0.005/hr when unattached)"
  aws ec2 describe-addresses --region "$R" \
    --query 'Addresses[].{IP:PublicIp,AllocId:AllocationId,AssocId:AssociationId,Instance:InstanceId}' \
    --output table 2>/dev/null

  hr "NAT Gateways (~\$32/mo each)"
  aws ec2 describe-nat-gateways --region "$R" \
    --filter "Name=state,Values=available,pending" \
    --query 'NatGateways[].{Id:NatGatewayId,State:State,VPC:VpcId,Subnet:SubnetId}' \
    --output table 2>/dev/null

  hr "Load Balancers (ALB/NLB ~\$22/mo)"
  aws elbv2 describe-load-balancers --region "$R" \
    --query 'LoadBalancers[].{Name:LoadBalancerName,Type:Type,DNS:DNSName,State:State.Code}' \
    --output table 2>/dev/null
  aws elb describe-load-balancers --region "$R" \
    --query 'LoadBalancerDescriptions[].{Name:LoadBalancerName,DNS:DNSName}' \
    --output table 2>/dev/null

  hr "Unattached EBS volumes (\$0.08-0.10/GB/mo)"
  aws ec2 describe-volumes --region "$R" \
    --filters Name=status,Values=available \
    --query 'Volumes[].{Id:VolumeId,Size:Size,Type:VolumeType,Created:CreateTime}' \
    --output table 2>/dev/null

  hr "EBS snapshots (yours only, \$0.05/GB/mo)"
  aws ec2 describe-snapshots --region "$R" --owner-ids self \
    --query 'Snapshots[].{Id:SnapshotId,Size:VolumeSize,Started:StartTime,Desc:Description}' \
    --output table 2>/dev/null

  hr "RDS instances (\$15+/mo each)"
  aws rds describe-db-instances --region "$R" \
    --query 'DBInstances[].{Id:DBInstanceIdentifier,Class:DBInstanceClass,Engine:Engine,Status:DBInstanceStatus}' \
    --output table 2>/dev/null

  hr "RDS clusters (Aurora)"
  aws rds describe-db-clusters --region "$R" \
    --query 'DBClusters[].{Id:DBClusterIdentifier,Engine:Engine,Status:Status}' \
    --output table 2>/dev/null

  hr "Unattached ENIs (no direct cost, but reveal orphaned resources)"
  aws ec2 describe-network-interfaces --region "$R" \
    --filters Name=status,Values=available \
    --query 'NetworkInterfaces[].{Id:NetworkInterfaceId,Subnet:SubnetId,Desc:Description}' \
    --output table 2>/dev/null

  hr "VPCs (free, but check for leftover ones)"
  aws ec2 describe-vpcs --region "$R" \
    --query 'Vpcs[].{Id:VpcId,Cidr:CidrBlock,Default:IsDefault,Tags:Tags}' \
    --output table 2>/dev/null

  hr "ECS clusters"
  aws ecs list-clusters --region "$R" --output text 2>/dev/null

  hr "ECR repositories"
  aws ecr describe-repositories --region "$R" \
    --query 'repositories[].{Name:repositoryName,Created:createdAt}' \
    --output table 2>/dev/null

  hr "Lambda functions"
  aws lambda list-functions --region "$R" \
    --query 'Functions[].{Name:FunctionName,Runtime:Runtime,LastMod:LastModified}' \
    --output table 2>/dev/null

  hr "DynamoDB tables"
  aws dynamodb list-tables --region "$R" --output text 2>/dev/null

  hr "Cognito user pools"
  aws cognito-idp list-user-pools --region "$R" --max-results 60 \
    --query 'UserPools[].{Id:Id,Name:Name,Created:CreationDate}' \
    --output table 2>/dev/null

  hr "API Gateway REST APIs"
  aws apigateway get-rest-apis --region "$R" \
    --query 'items[].{Id:id,Name:name,Created:createdDate}' \
    --output table 2>/dev/null

  hr "API Gateway v2 (HTTP/WS)"
  aws apigatewayv2 get-apis --region "$R" \
    --query 'Items[].{Id:ApiId,Name:Name,Protocol:ProtocolType}' \
    --output table 2>/dev/null

  hr "Secrets Manager secrets (\$0.40/secret/mo)"
  aws secretsmanager list-secrets --region "$R" \
    --query 'SecretList[].{Name:Name,Created:CreatedDate}' \
    --output table 2>/dev/null
done

# Global services
printf '\n############ GLOBAL ############\n'

hr "S3 buckets"
aws s3api list-buckets --query 'Buckets[].{Name:Name,Created:CreationDate}' --output table 2>/dev/null

hr "CloudFront distributions"
aws cloudfront list-distributions \
  --query 'DistributionList.Items[].{Id:Id,Domain:DomainName,Aliases:Aliases.Items,Enabled:Enabled}' \
  --output table 2>/dev/null

hr "Route 53 hosted zones (\$0.50/mo each)"
aws route53 list-hosted-zones --query 'HostedZones[].{Id:Id,Name:Name,Records:ResourceRecordSetCount}' --output table 2>/dev/null

hr "ACM certificates (us-east-1)"
aws acm list-certificates --region us-east-1 \
  --query 'CertificateSummaryList[].{Domain:DomainName,Status:Status,Arn:CertificateArn}' \
  --output table 2>/dev/null

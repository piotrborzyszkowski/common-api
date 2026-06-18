"""
Lambda function that updates a Route 53 A record when an ECS Fargate task
reaches RUNNING state. Triggered by EventBridge ECS Task State Change events.
"""

import json
import os
import logging

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

ecs_client = boto3.client("ecs")
ec2_client = boto3.client("ec2")
r53_client = boto3.client("route53")

HOSTED_ZONE_ID = os.environ["HOSTED_ZONE_ID"]
RECORD_NAME = os.environ["RECORD_NAME"]
DNS_TTL = int(os.environ.get("DNS_TTL", "30"))


def handler(event, context):
    logger.info("Received event: %s", json.dumps(event))

    detail = event.get("detail", {})
    task_arn = detail.get("taskArn")
    cluster_arn = detail.get("clusterArn")

    if not task_arn or not cluster_arn:
        logger.warning("Missing taskArn or clusterArn in event detail")
        return

    # Get the task's ENI to find its public IP
    try:
        resp = ecs_client.describe_tasks(cluster=cluster_arn, tasks=[task_arn])
    except Exception:
        logger.exception("Failed to describe task %s", task_arn)
        return

    tasks = resp.get("tasks", [])
    if not tasks:
        logger.warning("No task found for ARN %s", task_arn)
        return

    task = tasks[0]
    attachments = task.get("attachments", [])

    eni_id = None
    for attachment in attachments:
        if attachment.get("type") == "ElasticNetworkInterface":
            for kv in attachment.get("details", []):
                if kv.get("name") == "networkInterfaceId":
                    eni_id = kv["value"]
                    break
            break

    if not eni_id:
        logger.warning("No ENI found for task %s", task_arn)
        return

    # Look up the public IP from the ENI
    try:
        eni_resp = ec2_client.describe_network_interfaces(
            NetworkInterfaceIds=[eni_id]
        )
    except Exception:
        logger.exception("Failed to describe ENI %s", eni_id)
        return

    interfaces = eni_resp.get("NetworkInterfaces", [])
    if not interfaces:
        logger.warning("ENI %s not found", eni_id)
        return

    association = interfaces[0].get("Association", {})
    public_ip = association.get("PublicIp")

    if not public_ip:
        logger.warning("No public IP on ENI %s", eni_id)
        return

    logger.info("Updating %s -> %s (TTL %d)", RECORD_NAME, public_ip, DNS_TTL)

    # Update Route 53 record
    try:
        r53_client.change_resource_record_sets(
            HostedZoneId=HOSTED_ZONE_ID,
            ChangeBatch={
                "Comment": f"ECS task IP update for {task_arn}",
                "Changes": [
                    {
                        "Action": "UPSERT",
                        "ResourceRecordSet": {
                            "Name": RECORD_NAME,
                            "Type": "A",
                            "TTL": DNS_TTL,
                            "ResourceRecords": [{"Value": public_ip}],
                        },
                    }
                ],
            },
        )
        logger.info("DNS record updated successfully")
    except Exception:
        logger.exception("Failed to update Route 53 record")
        raise

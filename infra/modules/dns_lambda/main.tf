# Route 53 hosted zone — either reference an existing one or create a new one
data "aws_route53_zone" "existing" {
  count   = var.hosted_zone_id != "" ? 1 : 0
  zone_id = var.hosted_zone_id
}

resource "aws_route53_zone" "new" {
  count = var.hosted_zone_id == "" ? 1 : 0
  name  = var.domain_name

  tags = {
    Name = "plantera-${var.environment}-zone"
  }
}

locals {
  zone_id = var.hosted_zone_id != "" ? var.hosted_zone_id : aws_route53_zone.new[0].zone_id
  fqdn    = "${var.service_subdomain}.${var.domain_name}"
}

# DNS A record — initial placeholder, updated by Lambda
resource "aws_route53_record" "api" {
  zone_id = local.zone_id
  name    = local.fqdn
  type    = "A"
  ttl     = 30

  records = ["127.0.0.1"] # Placeholder; Lambda updates this on task start

  lifecycle {
    ignore_changes = [records]
  }
}

# Lambda function for DNS updates
data "archive_file" "dns_updater" {
  type        = "zip"
  source_file = "${path.module}/../../lambda/dns_updater.py"
  output_path = "${path.module}/dns_updater.zip"
}

resource "aws_iam_role" "dns_lambda" {
  name = "plantera-${var.environment}-dns-updater"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      Principal = {
        Service = "lambda.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy" "dns_lambda" {
  name = "plantera-${var.environment}-dns-updater-policy"
  role = aws_iam_role.dns_lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ecs:DescribeTasks",
        ]
        Resource = "*"
        Condition = {
          ArnEquals = {
            "ecs:cluster" = var.ecs_cluster_arn
          }
        }
      },
      {
        Effect = "Allow"
        Action = [
          "ec2:DescribeNetworkInterfaces",
        ]
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "route53:ChangeResourceRecordSets",
        ]
        Resource = "arn:aws:route53:::hostedzone/${local.zone_id}"
      },
      {
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "arn:aws:logs:${var.aws_region}:*:*"
      },
    ]
  })
}

resource "aws_lambda_function" "dns_updater" {
  filename         = data.archive_file.dns_updater.output_path
  function_name    = "plantera-${var.environment}-dns-updater"
  role             = aws_iam_role.dns_lambda.arn
  handler          = "dns_updater.handler"
  runtime          = "python3.12"
  source_code_hash = data.archive_file.dns_updater.output_base64sha256
  timeout          = 30

  environment {
    variables = {
      HOSTED_ZONE_ID = local.zone_id
      RECORD_NAME    = local.fqdn
      DNS_TTL        = "30"
    }
  }
}

# EventBridge rule: listen for ECS task state changes
resource "aws_cloudwatch_event_rule" "ecs_task_running" {
  name        = "plantera-${var.environment}-ecs-task-running"
  description = "Fires when a Plantera ECS task reaches RUNNING state"

  event_pattern = jsonencode({
    source      = ["aws.ecs"]
    detail-type = ["ECS Task State Change"]
    detail = {
      clusterArn    = [var.ecs_cluster_arn]
      lastStatus    = ["RUNNING"]
      desiredStatus = ["RUNNING"]
    }
  })
}

resource "aws_cloudwatch_event_target" "dns_lambda" {
  rule      = aws_cloudwatch_event_rule.ecs_task_running.name
  target_id = "dns-updater"
  arn       = aws_lambda_function.dns_updater.arn
}

resource "aws_lambda_permission" "eventbridge" {
  statement_id  = "AllowEventBridgeInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.dns_updater.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.ecs_task_running.arn
}

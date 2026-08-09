resource "aws_ecs_cluster" "main" {
  name = "common-api-${var.environment}"

  setting {
    name  = "containerInsights"
    value = "disabled"
  }

  tags = {
    Name = "common-api-${var.environment}-cluster"
  }
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name = aws_ecs_cluster.main.name

  capacity_providers = ["FARGATE_SPOT"]

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 1
    base              = 1
  }
}

resource "aws_cloudwatch_log_group" "ecs" {
  name              = "/ecs/common-api-${var.environment}"
  retention_in_days = 14

  tags = {
    Name = "common-api-${var.environment}-logs"
  }
}

resource "aws_iam_role" "ecs_execution" {
  name = "common-api-${var.environment}-ecs-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_execution" {
  role       = aws_iam_role.ecs_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role" "ecs_task" {
  name = "common-api-${var.environment}-ecs-task"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy" "ecs_task_dynamodb" {
  name = "common-api-${var.environment}-dynamodb-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
        "dynamodb:DeleteItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:BatchGetItem",
        "dynamodb:BatchWriteItem",
        "dynamodb:ConditionCheckItem",
      ]
      Resource = [
        # Plants tables
        var.dynamodb_main_table_arn,
        "${var.dynamodb_main_table_arn}/index/*",
        var.dynamodb_ai_pending_table_arn,
        "${var.dynamodb_ai_pending_table_arn}/index/*",
        # Chores tables
        var.chores_dynamodb_families_table_arn,
        "${var.chores_dynamodb_families_table_arn}/index/*",
        var.chores_dynamodb_kids_table_arn,
        "${var.chores_dynamodb_kids_table_arn}/index/*",
        var.chores_dynamodb_chores_table_arn,
        "${var.chores_dynamodb_chores_table_arn}/index/*",
        var.chores_dynamodb_instances_table_arn,
        "${var.chores_dynamodb_instances_table_arn}/index/*",
        # Organizer tables
        var.organizer_taxonomy_table_arn,
        "${var.organizer_taxonomy_table_arn}/index/*",
        var.organizer_suggestions_table_arn,
        "${var.organizer_suggestions_table_arn}/index/*",
        # Baking table
        var.baking_ratings_table_arn,
        "${var.baking_ratings_table_arn}/index/*",
      ]
    }]
  })
}

resource "aws_iam_role_policy" "ecs_task_ssm" {
  name = "common-api-${var.environment}-ssm-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "ssm:GetParameter",
        "ssm:GetParameters",
        "ssm:GetParametersByPath",
      ]
      Resource = "arn:aws:ssm:${var.aws_region}:*:parameter/common-api/${var.environment}/*"
    }]
  })
}

# The organizer task fetches the OpenAI provider key from Secrets Manager at
# runtime using its task role (not via ECS `secrets` injection), so the task
# role — not the execution role — needs GetSecretValue on that one secret.
resource "aws_iam_role_policy" "ecs_task_organizer_openai_secret" {
  name = "common-api-${var.environment}-organizer-openai-secret"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = var.organizer_openai_secret_arn
    }]
  })
}

# Same pattern for the plants AI key: the plants-api container fetches it at
# runtime from Secrets Manager via the shared task role.
resource "aws_iam_role_policy" "ecs_task_plants_openai_secret" {
  name = "common-api-${var.environment}-plants-openai-secret"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = var.plants_openai_secret_arn
    }]
  })
}

# When a feature-flag bucket is configured, the organizer task role needs read
# access to that single config object. This is operational rollout config (not a
# secret); the policy is only created when a bucket is set. When no explicit key
# is given the app derives organizer/api/<env>/feature-flags.json, so the policy
# scopes to that prefix as a wildcard fallback.
resource "aws_iam_role_policy" "ecs_task_organizer_flags_s3" {
  count = var.organizer_flags_s3_bucket == "" ? 0 : 1
  name  = "common-api-${var.environment}-organizer-flags-s3"
  role  = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["s3:GetObject"]
      Resource = var.organizer_flags_s3_key != "" ? "arn:aws:s3:::${var.organizer_flags_s3_bucket}/${var.organizer_flags_s3_key}" : "arn:aws:s3:::${var.organizer_flags_s3_bucket}/organizer/api/${var.environment}/*"
    }]
  })
}

# Synced photo blobs. The task role only ever signs URLs and heads objects for
# the caller's own prefix, so it needs no s3:DeleteObject and no ListBucket:
# blobs are immutable, and orphan cleanup is a separate maintenance concern.
resource "aws_iam_role_policy" "ecs_task_plants_sync_blobs" {
  name = "common-api-${var.environment}-plants-sync-blobs"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["s3:PutObject", "s3:GetObject"]
      Resource = "${var.plants_sync_blob_bucket_arn}/users/*"
    }]
  })
}

locals {
  log_config = {
    logDriver = "awslogs"
    options = {
      "awslogs-group"         = aws_cloudwatch_log_group.ecs.name
      "awslogs-region"        = var.aws_region
      "awslogs-stream-prefix" = "ecs"
    }
  }
}

resource "aws_ecs_task_definition" "app" {
  family                   = "common-api-${var.environment}"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([
    # nginx — public-facing router, depends on both api containers starting
    {
      name      = "nginx"
      image     = var.nginx_container_image
      essential = true

      portMappings = [
        { containerPort = 80, protocol = "tcp" }
      ]

      dependsOn = [
        { containerName = "plants-api", condition = "START" },
        { containerName = "chores-api", condition = "START" },
        { containerName = "organizer-api", condition = "START" },
        { containerName = "baking-api", condition = "START" },
      ]

      logConfiguration = local.log_config
    },

    # plants-api — listens on port 3002
    {
      name      = "plants-api"
      image     = var.plants_container_image
      essential = true

      environment = [
        { name = "NODE_ENV", value = var.environment },
        { name = "PORT", value = "3002" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "DYNAMODB_MAIN_TABLE", value = var.dynamodb_main_table_name },
        { name = "DYNAMODB_AI_PENDING_TABLE", value = var.dynamodb_ai_pending_table_name },
        { name = "COGNITO_USER_POOL_ID", value = var.plants_cognito_user_pool_id },
        { name = "COGNITO_CLIENT_ID", value = var.plants_cognito_client_id },
        { name = "COGNITO_REGION", value = var.aws_region },
        # AI endpoints (/v2/ai/*): only non-sensitive identifiers here — the
        # OpenAI key itself is fetched at runtime from Secrets Manager by the
        # task role (see ecs_task_plants_openai_secret).
        { name = "PLANTS_AI_PROVIDER", value = "openai" },
        { name = "PLANTS_AI_MODEL", value = var.plants_ai_model },
        { name = "PLANTS_AI_API_KEY_SECRET_ID", value = var.plants_openai_secret_name },
        # Cloud backup & sync (/v2/sync). Without the bucket the sync endpoints
        # still work — only the blob endpoints report 503.
        { name = "SYNC_BLOB_BUCKET", value = var.plants_sync_blob_bucket_name },
        { name = "SYNC_ENTITLEMENT_PRODUCT", value = var.plants_sync_entitlement_product },
      ]

      logConfiguration = local.log_config
    },

    # chores-api — listens on port 3001
    {
      name      = "chores-api"
      image     = var.chores_container_image
      essential = true

      environment = [
        { name = "NODE_ENV", value = var.environment },
        { name = "PORT", value = "3001" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "COGNITO_USER_POOL_ID", value = var.chores_cognito_user_pool_id },
        { name = "COGNITO_CLIENT_ID", value = var.chores_cognito_client_id },
        { name = "DYNAMODB_TABLE_FAMILIES", value = var.chores_dynamodb_families_table_name },
        { name = "DYNAMODB_TABLE_KIDS", value = var.chores_dynamodb_kids_table_name },
        { name = "DYNAMODB_TABLE_CHORES", value = var.chores_dynamodb_chores_table_name },
        { name = "DYNAMODB_TABLE_CHORE_INSTANCES", value = var.chores_dynamodb_instances_table_name },
      ]

      logConfiguration = local.log_config
    },

    # organizer-api — listens on port 3003
    {
      name      = "organizer-api"
      image     = var.organizer_container_image
      essential = true

      # Only non-sensitive identifiers here. The OpenAI key itself is fetched at
      # runtime from Secrets Manager by the app using the task role — its value
      # is never placed in the environment or task definition.
      environment = [
        { name = "NODE_ENV", value = var.environment },
        { name = "PORT", value = "3003" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "DYNAMODB_TAXONOMY_TABLE", value = var.organizer_taxonomy_table_name },
        { name = "DYNAMODB_SUGGESTIONS_TABLE", value = var.organizer_suggestions_table_name },
        { name = "ORGANIZER_APP_KEYS_SSM_PARAM", value = var.organizer_app_keys_ssm_param },
        { name = "ORGANIZER_VISION_PROVIDER", value = "openai" },
        { name = "ORGANIZER_VISION_MODEL", value = var.organizer_vision_model },
        { name = "ORGANIZER_VISION_API_KEY_SECRET_ID", value = var.organizer_openai_secret_name },

        # S3-backed feature flags. Empty bucket → app stays on safe code
        # defaults; key defaults to organizer/api/<env>/feature-flags.json.
        { name = "ORGANIZER_FLAGS_S3_BUCKET", value = var.organizer_flags_s3_bucket },
        { name = "ORGANIZER_FLAGS_S3_KEY", value = var.organizer_flags_s3_key },

        # Datadog (DogStatsD) metrics. Disabled unless explicitly enabled AND a
        # DogStatsD host is reachable (e.g. a Datadog agent sidecar).
        { name = "ORGANIZER_METRICS_ENABLED", value = tostring(var.organizer_metrics_enabled) },
        { name = "DD_AGENT_HOST", value = var.datadog_agent_host },
        { name = "DD_SERVICE", value = "organizer-api" },
        { name = "DD_ENV", value = var.environment },
      ]

      logConfiguration = local.log_config
    },

    # baking-api — listens on port 3004
    {
      name      = "baking-api"
      image     = var.baking_container_image
      essential = true

      environment = [
        { name = "NODE_ENV", value = var.environment },
        { name = "PORT", value = "3004" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "DYNAMODB_RATINGS_TABLE", value = var.baking_ratings_table_name },
        { name = "BAKING_APP_KEYS_SSM_PARAM", value = var.baking_app_keys_ssm_param },
      ]

      logConfiguration = local.log_config
    },
  ])
}

resource "aws_ecs_service" "app" {
  name            = "common-api-${var.environment}"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.app.arn
  desired_count   = 1

  capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 1
    base              = 1
  }

  network_configuration {
    subnets          = var.public_subnets
    security_groups  = [var.security_group]
    assign_public_ip = true
  }

  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
}

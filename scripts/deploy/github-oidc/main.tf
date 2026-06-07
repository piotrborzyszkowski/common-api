# GitHub Actions → AWS OIDC trust (one-time bootstrap).
#
# Apply this ONCE with admin-ish credentials, in its own local state, BEFORE the
# first CI deploy. It creates:
#   1. the GitHub OIDC identity provider (if your account doesn't already have one)
#   2. an IAM role the deploy workflow assumes — no long-lived AWS keys anywhere.
#
# Usage:
#   cd scripts/deploy/github-oidc
#   terraform init
#   terraform apply           # prints role_arn
#
# Then set the printed role_arn as the repo Actions variable AWS_DEPLOY_ROLE_ARN
# (Settings → Secrets and variables → Actions → Variables). See docs/CICD.md.

terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "github_repo" {
  description = "owner/name of the repo allowed to assume the role"
  type        = string
  default     = "piotrborzyszkowski/common-api"
}

variable "role_name" {
  type    = string
  default = "common-api-github-deploy"
}

# Branch + environment subjects the workflow runs under. The deploy job sets
# `environment: dev`, so its OIDC subject is repo:<repo>:environment:dev; the
# push trigger also produces repo:<repo>:ref:refs/heads/master. Allow both.
variable "allowed_subjects" {
  type = list(string)
  default = [
    "environment:dev",
    "ref:refs/heads/master",
  ]
}

# Reuse the OIDC provider if the account already has one; otherwise create it.
data "aws_iam_openid_connect_provider" "existing" {
  count = var.create_oidc_provider ? 0 : 1
  url   = "https://token.actions.githubusercontent.com"
}

variable "create_oidc_provider" {
  description = "Set false if an https://token.actions.githubusercontent.com provider already exists in the account."
  type        = bool
  default     = true
}

resource "aws_iam_openid_connect_provider" "github" {
  count           = var.create_oidc_provider ? 1 : 0
  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  # GitHub's OIDC thumbprint is no longer verified by AWS (it uses the JWKS),
  # but the API still requires a non-empty value.
  thumbprint_list = ["6938fd4d98bab03faadb97b34396831e3780aea1"]
}

locals {
  oidc_arn = var.create_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : data.aws_iam_openid_connect_provider.existing[0].arn
  subjects = [for s in var.allowed_subjects : "repo:${var.github_repo}:${s}"]
}

data "aws_iam_policy_document" "trust" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.oidc_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringLike"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.subjects
    }
  }
}

resource "aws_iam_role" "deploy" {
  name               = var.role_name
  assume_role_policy = data.aws_iam_policy_document.trust.json
}

# The deploy applies the whole stack — VPC, ECS, ECR, DynamoDB, Cognito, Lambda,
# IAM roles, Route 53, CloudFront, Secrets Manager. AdministratorAccess is the
# pragmatic choice for a solo account; tighten to least-privilege later if needed.
resource "aws_iam_role_policy_attachment" "admin" {
  role       = aws_iam_role.deploy.name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}

output "role_arn" {
  value       = aws_iam_role.deploy.arn
  description = "Set this as the repo Actions variable AWS_DEPLOY_ROLE_ARN."
}

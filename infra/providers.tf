terraform {
  required_version = ">= 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  # Remote state in S3 + DynamoDB lock. Declared as a *partial* backend: the
  # bucket / key / region / lock-table are supplied at `terraform init` time via
  # -backend-config (see scripts/deploy/lib.sh:tf_init), so the same code works
  # for any AWS account without editing this file. Run scripts/deploy/
  # 05-bootstrap-state.sh once to create the bucket + lock table before init.
  backend "s3" {
    encrypt = true
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "plantera"
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }
}

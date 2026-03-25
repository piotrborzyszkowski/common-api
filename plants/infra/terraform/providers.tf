terraform {
  required_version = ">= 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  # Remote state backend — uncomment once S3 bucket + DynamoDB lock table are bootstrapped
  # backend "s3" {
  #   bucket         = "plantera-terraform-state"
  #   key            = "dev/terraform.tfstate"
  #   region         = var.aws_region
  #   dynamodb_table = "plantera-terraform-locks"
  #   encrypt        = true
  # }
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

# Taxonomy table for organizer recognition: persisted categories & tags with
# occurrence counts and recency, used to steer the model toward reuse.
#
#   PK = "KIND#category" | "KIND#tag"   SK = "VALUE#<normalizedKey>"
#
# Two GSIs over PK answer the candidate queries without scans:
#   - byCount   (PK, count)     -> N most common values
#   - byRecency (PK, createdAt) -> N most recently added values
resource "aws_dynamodb_table" "taxonomy" {
  name         = var.taxonomy_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"
  range_key    = "SK"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "SK"
    type = "S"
  }

  attribute {
    name = "count"
    type = "N"
  }

  attribute {
    name = "createdAt"
    type = "S"
  }

  global_secondary_index {
    name            = "byCount"
    hash_key        = "PK"
    range_key       = "count"
    projection_type = "ALL"
  }

  global_secondary_index {
    name            = "byRecency"
    hash_key        = "PK"
    range_key       = "createdAt"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.taxonomy_table_name}-${var.environment}"
  }
}

# Cache for generated accessory-suggestion sets (organizer accessory-suggestions
# endpoint). Keyed by a normalized item fingerprint; entries expire via TTL so
# stale suggestions are regenerated on demand.
#
#   PK = "FP#<fingerprintHash>"
#
# `expiresAt` (epoch seconds) drives DynamoDB TTL; the app also treats a past
# expiry as a miss, so an un-reaped entry is still refreshed on demand.
resource "aws_dynamodb_table" "accessory_suggestions" {
  name         = var.suggestions_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.suggestions_table_name}-${var.environment}"
  }
}

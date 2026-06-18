# Template ratings table for the Bread Baking Assistant.
#
# After a bake, the app submits a rating for each matching template version.
# Items are grouped per template version so a single Query answers later
# aggregate views (average rating, count, recent comments) without a scan:
#
#   PK = "TEMPLATE#<templateId>#v<version>"   SK = "RATING#<ratingId>"
#
# ratingId is the client-supplied bakeId when present (idempotent overwrite of
# a single bake's rating for that template version), else a generated UUID.
resource "aws_dynamodb_table" "ratings" {
  name         = var.ratings_table_name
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

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.ratings_table_name}-${var.environment}"
  }
}

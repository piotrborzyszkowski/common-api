# S3 bucket for synced photo blobs (/v2/sync/blobs).
#
# Blobs are immutable and addressed as users/<userId>/blobs/<blobId>. Clients
# never hold AWS credentials: plants-api hands out presigned PUT/GET URLs scoped
# to a single key under the caller's own prefix, so the bucket stays fully
# private and no bucket policy grants any principal direct access.
#
# Versioning is deliberately OFF: objects are already write-once (a changed
# photo becomes a new blobId), so versioning would only accumulate cost. The
# durability story for blobs is S3 itself; the DynamoDB entities that reference
# them are covered by point-in-time recovery on the main table.
data "aws_caller_identity" "current" {}

locals {
  # S3 bucket names are globally unique across all of AWS, not just this
  # account, so a plain "plantera-sync-blobs-dev" collides the moment a second
  # account runs this module. Folding in the account id makes the default
  # unique without anyone having to pick a name by hand; var.bucket_name still
  # overrides it for a caller that wants a specific name.
  blobs_bucket_name = (
    var.bucket_name != null && var.bucket_name != "" ?
    var.bucket_name :
    "plantera-sync-blobs-${data.aws_caller_identity.current.account_id}-${var.environment}"
  )
}

resource "aws_s3_bucket" "blobs" {
  bucket = local.blobs_bucket_name

  tags = {
    Name = local.blobs_bucket_name
  }
}

resource "aws_s3_bucket_public_access_block" "blobs" {
  bucket = aws_s3_bucket.blobs.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "blobs" {
  bucket = aws_s3_bucket.blobs.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_ownership_controls" "blobs" {
  bucket = aws_s3_bucket.blobs.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# Presigned uploads are issued to browsers/apps on other origins, so the bucket
# has to answer their preflight itself.
resource "aws_s3_bucket_cors_configuration" "blobs" {
  bucket = aws_s3_bucket.blobs.id

  cors_rule {
    allowed_methods = ["PUT", "GET"]
    allowed_origins = var.allowed_origins
    allowed_headers = ["*"]
    expose_headers  = ["ETag"]
    max_age_seconds = 3000
  }
}

# Multipart leftovers are invisible in the console but still billed; a blob
# upload that dies mid-flight should not cost anything a week later.
resource "aws_s3_bucket_lifecycle_configuration" "blobs" {
  bucket = aws_s3_bucket.blobs.id

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

output "bucket_name" {
  value = aws_s3_bucket.blobs.bucket
}

output "bucket_arn" {
  value = aws_s3_bucket.blobs.arn
}

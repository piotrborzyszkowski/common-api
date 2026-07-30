variable "environment" {
  type = string
}

variable "bucket_name" {
  description = "Bucket name for synced photo blobs. Leave null/empty to derive a name that is unique per AWS account and environment; set explicitly only if a specific name is required."
  type        = string
  default     = null
}

variable "allowed_origins" {
  description = "Origins allowed to PUT/GET with a presigned URL. Mobile clients send no Origin, so this only matters for web/dev tooling."
  type        = list(string)
  default     = ["*"]
}

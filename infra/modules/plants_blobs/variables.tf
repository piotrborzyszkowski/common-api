variable "environment" {
  type = string
}

variable "bucket_name" {
  description = "Globally unique bucket name for synced photo blobs"
  type        = string
}

variable "allowed_origins" {
  description = "Origins allowed to PUT/GET with a presigned URL. Mobile clients send no Origin, so this only matters for web/dev tooling."
  type        = list(string)
  default     = ["*"]
}

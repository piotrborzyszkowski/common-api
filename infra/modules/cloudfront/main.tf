# CloudFront + ACM for HTTPS termination in front of the dynamic-IP Fargate task.
#
# Topology:
#   Public client ── https://api.nobssoftware.eu ──► CloudFront ── http://api-dev.nobssoftware.eu ──► Fargate task ENI
#
# The origin (api-dev.nobssoftware.eu) is the dynamic A record that the
# DNS-updater Lambda keeps in sync with the running task's public IP.
# CloudFront re-resolves it on each origin connect, with the record's 30s TTL.

resource "aws_acm_certificate" "cdn" {
  domain_name       = local.cdn_fqdn
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }

  tags = {
    Name = "common-api-${var.environment}-cdn-cert"
  }
}

resource "aws_route53_record" "cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.cdn.domain_validation_options : dvo.domain_name => {
      name   = dvo.resource_record_name
      record = dvo.resource_record_value
      type   = dvo.resource_record_type
    }
  }

  zone_id         = var.hosted_zone_id
  name            = each.value.name
  type            = each.value.type
  records         = [each.value.record]
  ttl             = 60
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "cdn" {
  certificate_arn         = aws_acm_certificate.cdn.arn
  validation_record_fqdns = [for r in aws_route53_record.cert_validation : r.fqdn]

  timeouts {
    create = "30m"
  }
}

locals {
  cdn_fqdn    = "${var.cdn_subdomain}.${var.domain_name}"
  origin_fqdn = "${var.origin_subdomain}.${var.domain_name}"
  origin_id   = "fargate-task-origin"
}

resource "aws_cloudfront_distribution" "this" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "common-api ${var.environment} HTTPS termination"
  aliases         = [local.cdn_fqdn]
  price_class     = "PriceClass_100" # US, Canada, Europe — cheapest

  origin {
    domain_name = local.origin_fqdn
    origin_id   = local.origin_id

    custom_origin_config {
      http_port                = 80
      https_port               = 443
      origin_protocol_policy   = "http-only"
      origin_ssl_protocols     = ["TLSv1.2"]
      origin_keepalive_timeout = 5
      # AI endpoints (/plants/v2/ai/*) can take tens of seconds; 60 is the max
      # without an AWS quota increase.
      origin_read_timeout      = 60
    }
  }

  default_cache_behavior {
    target_origin_id       = local.origin_id
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    # CachingDisabled managed policy — API responses should not be cached.
    cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    # AllViewerExceptHostHeader managed policy — forward Authorization, cookies,
    # query strings, and headers (except Host, which CloudFront rewrites to the origin).
    origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac"
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.cdn.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  tags = {
    Name = "common-api-${var.environment}-cdn"
  }
}

resource "aws_route53_record" "cdn_alias" {
  zone_id = var.hosted_zone_id
  name    = local.cdn_fqdn
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.this.domain_name
    zone_id                = aws_cloudfront_distribution.this.hosted_zone_id
    evaluate_target_health = false
  }
}

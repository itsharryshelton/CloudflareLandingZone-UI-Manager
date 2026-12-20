module "cache_rules" {
  source   = "CloudflareLandingZone/lz-cache-rules/cloudflare"
  version  = "1.0.0"
  for_each = local.cache_policies

  zone_id = each.value.zone_id
}

module "origin_rules" {
  source  = "CloudflareLandingZone/lz-origin-rules/cloudflare"
  version = "1.0.0"

  for_each = local.origin_policies
  zone_id  = each.value.zone_id
}

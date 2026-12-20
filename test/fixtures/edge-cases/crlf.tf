module "dns" {
  source  = "CloudflareLandingZone/lz-dns-records/cloudflare"
  version = "1.0.0"

  zones = var.zones
}

module "zones" {
  source  = "CloudflareLandingZone/lz-zone-base/cloudflare"
  version = "1.0.0"
}

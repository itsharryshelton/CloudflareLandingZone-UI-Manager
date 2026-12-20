module "gateway" {
  source  = "cloudflarelandingzone/lz-gateway/cloudflare"
  version = "~> 1.1"
}

module "unpinned" {
  source = "CloudflareLandingZone/lz-r2-bucket/cloudflare"
}

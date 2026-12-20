# Example, kept for reference:
# module "old_dns" {
#   source  = "CloudflareLandingZone/lz-dns-records/cloudflare"
#   version = "0.9.0"
# }

// module "older_dns" {
//   source  = "CloudflareLandingZone/lz-dns-records/cloudflare"
//   version = "0.8.0"
// }

/*
module "block_commented" {
  source  = "CloudflareLandingZone/lz-waf/cloudflare"
  version = "0.1.0"
}
*/

module "dns" { # the live one
  source  = "CloudflareLandingZone/lz-dns-records/cloudflare" # pinned below
  version = "1.0.0"

  /* inline comment with a brace { */
  zones = var.zones
}

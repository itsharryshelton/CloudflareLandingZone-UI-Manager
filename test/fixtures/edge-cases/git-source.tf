module "tunnel" {
  source = "git::https://github.com/acme/terraform-cloudflare-lz-tunnel.git?ref=v2.0.1"
}

module "pages" {
  source = "git::ssh://git@github.com/acme/terraform-cloudflare-lz-pages-project.git//modules/core?ref=main"
}

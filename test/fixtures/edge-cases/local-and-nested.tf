module "schema" {
  source = "./modules/schema"
}

module "other_vendor" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.0.0"
}

module "zerotrust" {
  source  = "CloudflareLandingZone/lz-zerotrust/cloudflare"
  version = "1.0.0"

  settings = {
    version = "3.0.0"
    source  = "not-a-module-source"
  }

  nested {
    version = "4.0.0"
  }
}

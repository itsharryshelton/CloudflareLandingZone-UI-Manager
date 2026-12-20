locals {
  policy = <<-EOT
    {
      "module": "not a block {",
      "source": "CloudflareLandingZone/lz-fake/cloudflare"
    }
    module "inside_heredoc" {
      source  = "CloudflareLandingZone/lz-heredoc/cloudflare"
      version = "9.9.9"
    }
  EOT
  plain = <<EOF
}}}
EOF
  label = "braces } in a string { and a # hash // slashes"
  tmpl  = "${lookup(var.map, "key", "}")}-suffix"
}

module "waf" {
  source  = "CloudflareLandingZone/lz-waf/cloudflare"
  version = "1.2.3"

  description = <<-EOT
    version = "0.0.1"
    }
  EOT
  zone_id = var.zone_id
}

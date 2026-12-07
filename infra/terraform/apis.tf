# APIs every later ticket needs: GKE (T3), Artifact Registry (T2),
# Compute Engine (nodes and disks), IAM (service accounts), Cloud Storage (state
# bucket), Resource Manager (project IAM bindings in gke.tf), and IAM
# Credentials + STS (keyless GitHub Actions login, C1).
locals {
  apis = toset([
    "container.googleapis.com",
    "artifactregistry.googleapis.com",
    "compute.googleapis.com",
    "iam.googleapis.com",
    "storage.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iamcredentials.googleapis.com",
    "sts.googleapis.com",
  ])
}

resource "google_project_service" "apis" {
  for_each = local.apis

  project = var.project_id
  service = each.value

  # `terraform destroy` removes our resources but leaves the APIs on: turning
  # an API off can break other things in the project and costs nothing to keep.
  # ABANDON only drops the API from Terraform state; disable_on_destroy=false
  # says the same for older provider behaviour.
  deletion_policy            = "ABANDON"
  disable_on_destroy         = false
  disable_dependent_services = false
}

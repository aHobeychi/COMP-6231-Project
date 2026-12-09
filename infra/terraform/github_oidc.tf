# C1: GitHub Actions log in to GCP with short-lived OIDC tokens (Workload
# Identity Federation). No JSON key exists anywhere.
#
# Two identities:
#   tf-plan            read-only; any workflow run of this repo (incl. pull
#                      requests from branches of this repo; fork PRs get no
#                      OIDC token). Used by C2 (terraform plan).
#   terraform-deployer can change the project; only runs on the main branch.
#                      Used by C3 (apply) and C4 (pause/resume/destroy).
# Anyone with write access can push to main, so treat main as trusted.

resource "google_iam_workload_identity_pool" "github" {
  project                   = var.project_id
  workload_identity_pool_id = "github"
  display_name              = "GitHub Actions"
  description               = "OIDC trust for ${var.github_repository}"
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-actions"
  display_name                       = "GitHub Actions OIDC"

  attribute_mapping = {
    "google.subject"          = "assertion.sub"
    "attribute.repository_id" = "assertion.repository_id"
    "attribute.repository"    = "assertion.repository"
    "attribute.ref"           = "assertion.ref"
    "attribute.actor"         = "assertion.actor"
    # One value to bind the deployer to "this repo AND main" (principalSet
    # matches a single attribute).
    "attribute.repo_ref" = "assertion.repository_id + ':' + assertion.ref"
  }

  # Tokens from any other repository are rejected before any binding is checked.
  attribute_condition = "assertion.repository_id == '${var.github_repository_id}'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

locals {
  wif_pool        = google_iam_workload_identity_pool.github.name
  wif_this_repo   = "principalSet://iam.googleapis.com/${local.wif_pool}/attribute.repository_id/${var.github_repository_id}"
  wif_main_only   = "principalSet://iam.googleapis.com/${local.wif_pool}/attribute.repo_ref/${var.github_repository_id}:refs/heads/main"
  tf_state_bucket = "comp-6231-project-tfstate" # same as backend.tf (backends cannot read variables)

  plan_roles = [
    "roles/viewer",               # read every resource Terraform refreshes
    "roles/iam.securityReviewer", # read IAM policies (project, repository)
  ]
  # What `terraform apply` of this folder needs. projectIamAdmin + service
  # account admin is close to Owner in practice; it is limited to main.
  deploy_roles = [
    "roles/container.admin",
    "roles/artifactregistry.admin",
    "roles/iam.serviceAccountAdmin",
    "roles/iam.serviceAccountUser", # attach gke-nodes to the node pool
    "roles/iam.workloadIdentityPoolAdmin",
    "roles/resourcemanager.projectIamAdmin",
    "roles/serviceusage.serviceUsageAdmin",
  ]
}

# ---------------------------------------------------------------- tf-plan
resource "google_service_account" "tf_plan" {
  project      = var.project_id
  account_id   = "tf-plan"
  display_name = "Terraform plan from GitHub Actions (read-only)"
  depends_on   = [google_project_service.apis]
}

resource "google_project_iam_member" "tf_plan" {
  for_each = toset(local.plan_roles)
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.tf_plan.email}"
}

# Read the state. Plan runs with -lock=false, so no write access is needed.
resource "google_storage_bucket_iam_member" "tf_plan_state" {
  bucket = local.tf_state_bucket
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.tf_plan.email}"
}

resource "google_service_account_iam_member" "tf_plan_wif" {
  service_account_id = google_service_account.tf_plan.name
  role               = "roles/iam.workloadIdentityUser"
  member             = local.wif_this_repo
}

# ------------------------------------------------------ terraform-deployer
resource "google_service_account" "deployer" {
  project      = var.project_id
  account_id   = "terraform-deployer"
  display_name = "Terraform apply / pause / resume from GitHub Actions (main only)"
  depends_on   = [google_project_service.apis]
}

resource "google_project_iam_member" "deployer" {
  for_each = toset(local.deploy_roles)
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_storage_bucket_iam_member" "deployer_state" {
  bucket = local.tf_state_bucket
  # State and its lock, plus this bucket's IAM (the two bindings above are
  # Terraform-managed). Bucket-scoped, not project-wide.
  role   = "roles/storage.admin"
  member = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_service_account_iam_member" "deployer_wif" {
  service_account_id = google_service_account.deployer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = local.wif_main_only
}

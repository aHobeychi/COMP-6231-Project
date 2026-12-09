output "image_repo" {
  description = "Image name for the gke overlay and `make build-multiarch IMAGE_REPO=...` (tag added by the Makefile)."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.wikibot.repository_id}/wikibot"
}

output "cluster_name" {
  value = google_container_cluster.wikibot.name
}

output "cluster_zone" {
  value = google_container_cluster.wikibot.location
}

output "get_credentials" {
  description = "Point kubectl at the cluster (K1)."
  value       = "gcloud container clusters get-credentials ${google_container_cluster.wikibot.name} --zone ${var.zone} --project ${var.project_id}"
}

output "node_service_account" {
  value = google_service_account.gke_nodes.email
}

# C1: copy these into GitHub repository variables (not secrets: none is secret).
output "github_wif_provider" {
  description = "GitHub variable GCP_WIF_PROVIDER."
  value       = google_iam_workload_identity_pool_provider.github.name
}

output "github_plan_service_account" {
  description = "GitHub variable GCP_PLAN_SA (read-only, any branch)."
  value       = google_service_account.tf_plan.email
}

output "github_deploy_service_account" {
  description = "GitHub variable GCP_DEPLOY_SA (main branch only)."
  value       = google_service_account.deployer.email
}

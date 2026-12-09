# Docker registry for the app image (T2). GKE nodes pull from it with the
# node service account's artifactregistry.reader role (gke.tf).
resource "google_artifact_registry_repository" "wikibot" {
  project       = var.project_id
  location      = var.region
  repository_id = "wikibot"
  format        = "DOCKER"
  description   = "wikibot app image (worker, gateway, dashboard, loader, toolbox)"
  labels        = var.labels

  depends_on = [google_project_service.apis]
}

# Credentials come from `gcloud auth application-default login` (laptop, T5)
# or Workload Identity Federation (GitHub Actions, C1). No key files.
provider "google" {
  project = var.project_id
  region  = var.region
  zone    = var.zone
}

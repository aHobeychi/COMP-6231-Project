# Zonal GKE cluster with one node pool of 3 x e2-standard-2 (T3).
# No LoadBalancer or ingress: everything is reached with `kubectl port-forward`.

# Dedicated node identity with only what the nodes need. Without
# artifactregistry.reader the pods fail with ImagePullBackOff.
resource "google_service_account" "gke_nodes" {
  project      = var.project_id
  account_id   = "gke-nodes"
  display_name = "GKE nodes (wikibot)"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "gke_nodes" {
  for_each = toset([
    "roles/artifactregistry.reader",
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
  ])

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.gke_nodes.email}"
}

resource "google_container_cluster" "wikibot" {
  project  = var.project_id
  name     = var.cluster_name
  location = var.zone # zonal: one control plane, covered by GKE's free tier for one zonal cluster

  # No initial_node_count / node_config: on current GKE versions the cluster is
  # created without a default node pool. The only pool is managed separately
  # below, so it can be resized to 0 (pause) without touching the cluster.

  # No release channel, so node auto-upgrade can be switched off: a surge
  # upgrade adds a 4th node and would hit the 8-core trial limit mid-demo.
  release_channel {
    channel = "UNSPECIFIED"
  }

  # Lets `terraform destroy` (C4) remove the cluster. Disks of Qdrant PVCs are
  # not managed here: delete the namespace / helm release first (K9 runbook).
  deletion_protection = false

  depends_on = [google_project_service.apis]
}

resource "google_container_node_pool" "primary" {
  project    = var.project_id
  name       = "primary"
  location   = var.zone
  cluster    = google_container_cluster.wikibot.name
  node_count = var.node_count

  management {
    auto_upgrade = false
    auto_repair  = true
  }

  # Replace nodes one at a time instead of adding a surge node, so a manual
  # upgrade never needs a 4th VM.
  upgrade_settings {
    max_surge       = 0
    max_unavailable = 1
  }

  node_config {
    machine_type    = "e2-standard-2" # 2 vCPU, 8 GB: what the base manifests are sized for
    disk_size_gb    = 40              # default 100 GB would use most of the 300 GB SSD quota
    disk_type       = "pd-balanced"
    service_account = google_service_account.gke_nodes.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
    labels = {
      app = "wikibot"
    }
  }

  depends_on = [google_project_iam_member.gke_nodes]
}

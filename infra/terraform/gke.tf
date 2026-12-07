# Zonal GKE cluster with one node pool of 3 x e2-standard-2 (T3).
# No LoadBalancer or ingress: everything is reached with `kubectl port-forward`.

# Dedicated node identity with only what the nodes need.
resource "google_service_account" "gke_nodes" {
  project      = var.project_id
  account_id   = "gke-nodes"
  display_name = "GKE nodes (wikibot)"

  depends_on = [google_project_service.apis]
}

# GKE's predefined role for node service accounts: logs, metrics and metric
# metadata, so the node agents don't report missing permissions.
resource "google_project_iam_member" "gke_nodes_default" {
  project = var.project_id
  role    = "roles/container.defaultNodeServiceAccount"
  member  = "serviceAccount:${google_service_account.gke_nodes.email}"
}

# Pull images from our repository only (not every repository in the project).
# Without it the pods fail with ImagePullBackOff.
resource "google_artifact_registry_repository_iam_member" "gke_nodes_pull" {
  project    = var.project_id
  location   = google_artifact_registry_repository.wikibot.location
  repository = google_artifact_registry_repository.wikibot.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.gke_nodes.email}"
}

resource "google_container_cluster" "wikibot" {
  project  = var.project_id
  name     = var.cluster_name
  location = var.zone # zonal: one control plane, covered by GKE's free tier for one zonal cluster

  # No initial_node_count / node_config: the cluster is created without a
  # default node pool. The provider documents this only for GKE
  # 1.36.4-gke.1469000+, so require 1.36: if the zone's no-channel default is
  # older, apply fails with a clear version error instead of a half-made cluster
  # (check first: `gcloud container get-server-config --zone us-east1-b`).
  min_master_version = var.min_master_version

  # New GKE customers must use a release channel ("no channel" is refused at
  # create time). REGULAR's default (1.36.4) meets the 1.36 minimum; STABLE's
  # (1.35) does not. Upgrades are held back by the exclusions below instead.
  release_channel {
    channel = "REGULAR"
  }

  # Upgrades restart pods (a node upgrade restarts Qdrant and workers; a
  # control-plane upgrade on a zonal cluster means minutes without an API
  # server, so port-forward, dashboard watches and `kubectl scale` stop).
  # - No node or minor upgrades at all until the version's end of support.
  # - Control-plane patch upgrades only at weekends (UTC).
  # - No upgrades of any kind inside the demo freeze windows.
  maintenance_policy {
    recurring_window {
      start_time = "2026-01-03T06:00:00Z"
      end_time   = "2026-01-03T18:00:00Z"
      recurrence = "FREQ=WEEKLY;BYDAY=SA,SU"
    }

    maintenance_exclusion {
      exclusion_name = "no-minor-or-node-upgrades"
      start_time     = "2026-12-07T00:00:00Z"
      # No end_time: GKE sets it to the end of support of the cluster's minor
      # version (1.36: 2027-08-09) and the provider reads it back as empty,
      # so writing one here would show a change on every plan.
      exclusion_options {
        scope             = "NO_MINOR_OR_NODE_UPGRADES"
        end_time_behavior = "UNTIL_END_OF_SUPPORT"
      }
    }

    dynamic "maintenance_exclusion" {
      for_each = var.maintenance_freezes
      content {
        exclusion_name = maintenance_exclusion.value.name
        start_time     = maintenance_exclusion.value.start_time
        end_time       = maintenance_exclusion.value.end_time
        exclusion_options {
          scope = "NO_UPGRADES"
        }
      }
    }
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

  # A release channel requires auto_upgrade = true; the cluster's
  # NO_MINOR_OR_NODE_UPGRADES exclusion is what keeps nodes from upgrading.
  management {
    auto_upgrade = true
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

  # Pause/resume resizes the pool outside Terraform
  # (`gcloud container clusters resize`, see README / C4), so a later plain
  # `terraform apply` must not silently bring paused nodes back.
  # node_count is therefore only the size at creation.
  lifecycle {
    ignore_changes = [node_count]
  }

  depends_on = [
    google_project_iam_member.gke_nodes_default,
    google_artifact_registry_repository_iam_member.gke_nodes_pull,
  ]
}

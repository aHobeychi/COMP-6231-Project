# Values recorded on the Trello DECISIONS card and in
# docs/evidence/gcp-quotas/quotas.md (A4).

variable "project_id" {
  description = "GCP project that holds every resource."
  type        = string
  default     = "comp-6231-project"
}

variable "region" {
  description = "Region for regional resources (Artifact Registry, state bucket). Cheapest tier, closest to the Supabase pooler."
  type        = string
  default     = "us-east1"
}

variable "zone" {
  description = "Zone for the zonal GKE cluster. us-east1 has zones b, c and d (no a)."
  type        = string
  default     = "us-east1-b"
}

variable "cluster_name" {
  description = "GKE cluster name."
  type        = string
  default     = "wikibot"
}

variable "node_count" {
  description = "Nodes in the pool at creation (3: one Qdrant pod per node). Pause/resume afterwards with `gcloud container clusters resize` (Terraform ignores later changes)."
  type        = number
  default     = 3

  validation {
    condition     = var.node_count >= 0 && var.node_count <= 3
    error_message = "node_count must be 0 to 3: the design is one node per Qdrant pod, and more nodes only add cost."
  }
}

variable "min_master_version" {
  description = "Minimum GKE version. Clusters without a default node pool need 1.36.4-gke.1469000+."
  type        = string
  default     = "1.36"
}

variable "maintenance_freezes" {
  description = "Windows with no GKE upgrades at all (demo, rehearsal). RFC 3339 UTC times; each window at most 30 days."
  type = list(object({
    name       = string
    start_time = string
    end_time   = string
  }))
  default = []
}

variable "github_repository" {
  description = "owner/name of the GitHub repo whose Actions may log in to GCP (C1). For display; trust is by repository ID."
  type        = string
  default     = "aHobeychi/COMP-6231-Project"
}

variable "github_repository_id" {
  description = "Numeric GitHub repository ID (gh api repos/OWNER/REPO --jq .id). Unlike the name, it cannot be reused by another repo."
  type        = string
  default     = "1466989814"
}

variable "labels" {
  description = "Labels on labelled resources (Artifact Registry repo), to find and cost them in the console."
  type        = map(string)
  default = {
    app        = "wikibot"
    managed-by = "terraform"
  }
}

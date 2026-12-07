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
  description = "Nodes in the pool. 3 = running (one Qdrant pod per node); 0 = paused (C4), disks and cluster survive."
  type        = number
  default     = 3

  validation {
    condition     = var.node_count >= 0 && var.node_count <= 3
    error_message = "node_count must be 0 (paused) to 3; more than 3 e2-standard-2 nodes exceeds the 8-core budget."
  }
}

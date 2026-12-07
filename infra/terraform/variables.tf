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

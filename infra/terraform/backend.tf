# Shared remote state, so two people (or a laptop and GitHub Actions) never
# hold diverging copies. The bucket is created once by hand in T4:
#   gcloud storage buckets create gs://comp-6231-project-tfstate --location=us-east1
#   gcloud storage buckets update gs://comp-6231-project-tfstate --versioning
# Backend blocks cannot read variables, so the name is written out here.
# Before T4 exists, use `terraform init -backend=false` (validate only).
terraform {
  backend "gcs" {
    bucket = "comp-6231-project-tfstate"
    prefix = "terraform/state"
  }
}

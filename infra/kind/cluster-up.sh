#!/usr/bin/env bash
# Create the kind cluster plus a local image registry (stand-in for Artifact Registry).
# Based on the kind "local registry" recipe.
set -euo pipefail

CLUSTER="${1:-wikibot}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REG_NAME="kind-registry"
REG_PORT="5001"

if [ "$(docker inspect -f '{{.State.Running}}' "${REG_NAME}" 2>/dev/null || true)" != "true" ]; then
  echo "starting local registry on localhost:${REG_PORT}"
  docker run -d --restart=always -p "127.0.0.1:${REG_PORT}:5000" --network bridge --name "${REG_NAME}" registry:2
fi

if kind get clusters | grep -qx "${CLUSTER}"; then
  echo "cluster ${CLUSTER} already exists"
else
  kind create cluster --name "${CLUSTER}" --config "${HERE}/kind-config.yaml"
fi

# Tell every node's containerd that localhost:5001 is the registry container.
REGISTRY_DIR="/etc/containerd/certs.d/localhost:${REG_PORT}"
for node in $(kind get nodes --name "${CLUSTER}"); do
  docker exec "${node}" mkdir -p "${REGISTRY_DIR}"
  cat <<EOF | docker exec -i "${node}" cp /dev/stdin "${REGISTRY_DIR}/hosts.toml"
[host."http://${REG_NAME}:5000"]
EOF
done

if [ "$(docker inspect -f='{{json .NetworkSettings.Networks.kind}}' "${REG_NAME}")" = "null" ]; then
  docker network connect "kind" "${REG_NAME}"
fi

kubectl apply -f - <<EOF
apiVersion: v1
kind: ConfigMap
metadata:
  name: local-registry-hosting
  namespace: kube-public
data:
  localRegistryHosting.v1: |
    host: "localhost:${REG_PORT}"
    help: "https://kind.sigs.k8s.io/docs/user/local-registry/"
EOF

kubectl get nodes -o wide

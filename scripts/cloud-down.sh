#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib-cloud.sh"
cd "$REPO_ROOT"

if ! stack_exists; then
  echo "Stack ${STACK_NAME} is not present."
  exit 0
fi

if [ -f "$KUBECONFIG" ] && kubectl cluster-info >/dev/null 2>&1; then
  echo "Deleting the Kubernetes API LoadBalancer service..."
  kubectl -n kleya delete service api --ignore-not-found=true --timeout=60s || true
fi

# The in-tree cloud provider creates a classic ELB outside CloudFormation.
# Wait for it to disappear (or delete it if the cluster is already gone) so
# CloudFormation can delete the VPC.
echo "Waiting for the cluster's classic ELB to be removed..."
for _ in $(seq 1 60); do
  names="$(aws elb describe-load-balancers --query 'LoadBalancerDescriptions[].LoadBalancerName' --output text 2>/dev/null || true)"
  found=""
  if [ -n "$names" ] && [ "$names" != "None" ]; then
    for name in $names; do
      tags="$(aws elb describe-tags --load-balancer-names "$name" --query 'TagDescriptions[0].Tags' --output json 2>/dev/null || echo '[]')"
      if echo "$tags" | jq -e --arg cluster "kubernetes.io/cluster/${CLUSTER_NAME}" 'any(.[]; .Key == $cluster)' >/dev/null 2>&1; then
        found="$name"
        break
      fi
    done
  fi
  if [ -z "$found" ]; then
    break
  fi
  if ! kubectl cluster-info >/dev/null 2>&1; then
    echo "Deleting leftover ELB ${found}..."
    aws elb delete-load-balancer --load-balancer-name "$found" >/dev/null 2>&1 || true
  fi
  sleep 10
done

echo "Deleting CloudFormation stack ${STACK_NAME} (this takes ~10-15 min)..."
aws cloudformation delete-stack --stack-name "$STACK_NAME"
if ! aws cloudformation wait stack-delete-complete --stack-name "$STACK_NAME"; then
  echo "Stack deletion failed. Recent events:" >&2
  aws cloudformation describe-stack-events --stack-name "$STACK_NAME" \
    --query 'StackEvents[?contains(ResourceStatus, `FAILED`)]. [Timestamp,LogicalResourceId,ResourceStatus,ResourceStatusReason]' \
    --output table >&2 || true
  exit 1
fi
echo "Stack ${STACK_NAME} deleted."
aws ec2 delete-key-pair --key-name "$KEY_NAME" >/dev/null 2>&1 || true
rm -f "$SSH_KEY" "${SSH_KEY}.pub" "$KUBECONFIG" results/raw/cloud-state.txt

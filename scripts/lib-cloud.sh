#!/usr/bin/env bash
# Shared helpers for the EKS benchmark scripts. Source this file.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STACK_NAME="${STACK_NAME:-kleya}"
CLUSTER_NAME="${CLUSTER_NAME:-$STACK_NAME}"
AWS_REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION
export KUBECONFIG="${KUBECONFIG:-$REPO_ROOT/results/raw/kubeconfig-cloud}"

SSH_KEY="${SSH_KEY:-$HOME/.ssh/kleya-load}"
KEY_NAME="${KEY_NAME:-kleya-load}"
SSH_USER="${SSH_USER:-ec2-user}"
SSH_OPTS=(
  -i "$SSH_KEY"
  -o StrictHostKeyChecking=no
  -o UserKnownHostsFile=/dev/null
  -o LogLevel=ERROR
  -o ConnectTimeout=15
)

stack_exists() {
  aws cloudformation describe-stacks --stack-name "$STACK_NAME" >/dev/null 2>&1
}

stack_output() {
  local key="$1"
  aws cloudformation describe-stacks --stack-name "$STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='${key}'].OutputValue | [0]" \
    --output text
}

load_ip() {
  stack_output LoadInstancePublicIp
}

ssh_load() {
  local ip
  ip="$(load_ip)"
  ssh "${SSH_OPTS[@]}" "${SSH_USER}@${ip}" "$@"
}

scp_load() {
  local ip
  ip="$(load_ip)"
  scp -q "${SSH_OPTS[@]}" "$1" "${SSH_USER}@${ip}:$2"
}

api_hostname() {
  kubectl -n kleya get svc api -o jsonpath='{.status.loadBalancer.ingress[0].hostname}'
}

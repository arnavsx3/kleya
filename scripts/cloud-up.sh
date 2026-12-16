#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib-cloud.sh"
cd "$REPO_ROOT"

mkdir -p results/raw results/summary

identity_arn="$(aws sts get-caller-identity --query Arn --output text)"
ssh_cidr="${SSH_ALLOWED_CIDR:-$(curl -4 -fsS https://checkip.amazonaws.com)/32}"

if ! aws ec2 describe-key-pairs --key-names "$KEY_NAME" >/dev/null 2>&1; then
  if [ ! -f "$SSH_KEY" ]; then
    echo "Generating local SSH key ${SSH_KEY}..."
    ssh-keygen -t ed25519 -f "$SSH_KEY" -N '' -C "$KEY_NAME" -q
  fi
  echo "Importing key pair ${KEY_NAME}..."
  aws ec2 import-key-pair \
    --key-name "$KEY_NAME" \
    --public-key-material "fileb://${SSH_KEY}.pub" >/dev/null
fi
if [ ! -f "$SSH_KEY" ]; then
  echo "Key pair ${KEY_NAME} exists in AWS but ${SSH_KEY} is missing locally." >&2
  exit 1
fi

if ! stack_exists; then
  echo "Creating stack ${STACK_NAME} (this takes ~15-20 min for EKS + node group)..."
  aws cloudformation create-stack \
    --stack-name "$STACK_NAME" \
    --template-body file://infra/kleya-eks.yaml \
    --capabilities CAPABILITY_IAM \
    --tags Key=Project,Value=kleya Key=Purpose,Value=benchmark \
    --parameters \
      "ParameterKey=ClusterName,ParameterValue=${CLUSTER_NAME}" \
      "ParameterKey=KubernetesVersion,ParameterValue=${KUBERNETES_VERSION:-1.32}" \
      "ParameterKey=NodeInstanceType,ParameterValue=${NODE_INSTANCE_TYPE:-m7i-flex.large}" \
      "ParameterKey=LoadInstanceType,ParameterValue=${LOAD_INSTANCE_TYPE:-m7i-flex.large}" \
      "ParameterKey=AdminPrincipalArn,ParameterValue=${identity_arn}" \
      "ParameterKey=KeyName,ParameterValue=${KEY_NAME}" \
      "ParameterKey=SshAllowedCidr,ParameterValue=${ssh_cidr}" >/dev/null
else
  echo "Stack ${STACK_NAME} already exists."
fi

status="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --query 'Stacks[0].StackStatus' --output text)"
case "$status" in
  CREATE_COMPLETE|UPDATE_COMPLETE)
    ;;
  CREATE_IN_PROGRESS)
    echo "Waiting for stack creation to finish..."
    if ! aws cloudformation wait stack-create-complete --stack-name "$STACK_NAME"; then
      echo "Stack creation failed. Recent events:" >&2
      aws cloudformation describe-stack-events --stack-name "$STACK_NAME" \
        --query 'StackEvents[?contains(ResourceStatus, `FAILED`) || contains(ResourceStatus, `ROLLBACK`)]. [Timestamp,LogicalResourceId,ResourceStatus,ResourceStatusReason]' \
        --output table >&2 || true
      exit 1
    fi
    ;;
  *)
    echo "Stack ${STACK_NAME} is in status ${status}; run scripts/cloud-down.sh first." >&2
    exit 1
    ;;
esac

aws eks update-kubeconfig \
  --name "$CLUSTER_NAME" \
  --region "$AWS_REGION" \
  --kubeconfig "$KUBECONFIG" >/dev/null

echo "Waiting for the node to be Ready..."
kubectl wait --for=condition=Ready nodes --all --timeout=600s >/dev/null
kubectl get nodes -o wide

ecr_uri="$(stack_output EcrRepositoryUri)"
registry="${ecr_uri%%/*}"
aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$registry" >/dev/null
echo "Building and pushing API image to ${ecr_uri}:latest..."
docker build --platform linux/amd64 -t "${ecr_uri}:latest" . >/dev/null
docker push "${ecr_uri}:latest" >/dev/null

sed "s|IMAGE_PLACEHOLDER|${ecr_uri}:latest|g" infra/k8s/kleya.yaml | kubectl apply -f -
kubectl -n kleya create configmap grafana-datasources \
  --from-file=infra/grafana/provisioning/datasources/prometheus.yml \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n kleya create configmap grafana-dashboard-provider \
  --from-file=infra/grafana/provisioning/dashboards/kleya.yml \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n kleya create configmap grafana-dashboards \
  --from-file=infra/grafana/dashboards/kleya.json \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl apply -f infra/k8s/observability.yaml

for deployment in postgres api prometheus grafana; do
  echo "Waiting for deployment/${deployment}..."
  kubectl -n kleya rollout status "deployment/${deployment}" --timeout=300s >/dev/null
done

echo "Waiting for the API LoadBalancer..."
host=""
for _ in $(seq 1 120); do
  host="$(kubectl -n kleya get svc api -o jsonpath='{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null || true)"
  if [ -n "$host" ] && curl -fsS -m 2 "http://${host}/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 5
done
if [ -z "$host" ] || ! curl -fsS -m 2 "http://${host}/healthz" >/dev/null 2>&1; then
  echo "API LoadBalancer is not reachable; diagnostics:" >&2
  kubectl -n kleya get svc,pods -o wide >&2 || true
  exit 1
fi

echo "Waiting for load host SSH..."
for _ in $(seq 1 60); do
  if ssh_load true 2>/dev/null; then
    break
  fi
  sleep 5
done
ssh_load true

ssh_load "mkdir -p /home/ec2-user/kleya/results/raw /home/ec2-user/kleya/results/summary"
tar -C "$REPO_ROOT" -czf - load | ssh_load "tar -xzf - -C /home/ec2-user/kleya"
scp_load /usr/bin/k6 /home/ec2-user/kleya/k6
ssh_load "chmod +x /home/ec2-user/kleya/k6"

api_replicas="$(kubectl -n kleya get deployment api -o jsonpath='{.status.readyReplicas}')"
node_instance_type="$(stack_output NodeInstanceType)"
load_instance_type="$(stack_output LoadInstanceType)"
api_image_id="$(kubectl -n kleya get pod -l app=api -o jsonpath='{.items[0].status.containerStatuses[0].imageID}')"
load_id="$(stack_output LoadInstanceId)"
load_zone="$(aws ec2 describe-instances --instance-ids "$load_id" --query 'Reservations[0].Instances[0].Placement.AvailabilityZone' --output text)"
load_kernel="$(ssh_load "uname -sr")"
load_cpu="$(ssh_load "nproc")"
load_mem="$(ssh_load "free -h | awk '/^Mem:/ {print \$2}'")"
load_k6="$(ssh_load "cd /home/ec2-user/kleya && ./k6 version | head -1")"
node_os="$(kubectl get nodes -o jsonpath='{.items[0].status.nodeInfo.osImage}')"
node_kernel="$(kubectl get nodes -o jsonpath='{.items[0].status.nodeInfo.kernelVersion}')"

cat > results/raw/cloud-state.txt <<EOF
stack=${STACK_NAME}
cluster=${CLUSTER_NAME}
endpoint=http://${host}
ecr_uri=${ecr_uri}:latest
api_image_id=${api_image_id}
api_replicas=${api_replicas}
node_instance_type=${node_instance_type}
load_instance_id=${load_id}
load_instance_type=${load_instance_type}
load_instance_zone=${load_zone}
load_kernel=${load_kernel}
load_cpu_count=${load_cpu}
load_mem_total=${load_mem}
load_k6=${load_k6}
node_os=${node_os}
node_kernel=${node_kernel}
EOF

echo
echo "Cloud stack is up."
cat results/raw/cloud-state.txt
ssh_load "curl -fsS http://${host}/readyz" >/dev/null
echo "Load host can reach http://${host}/readyz"

#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_root"

export TMPDIR="$repo_root/.tmp"
mkdir -p "$TMPDIR"

say() { printf '\n=== %s ===\n' "$*"; }

run_lychee() {
  if command -v lychee >/dev/null 2>&1; then
    lychee "$@"
  else
    nix shell nixpkgs#lychee -c lychee "$@"
  fi
}

job_checks() {
  say "checks: install"
  npm ci --no-audit --no-fund
  say "checks: build the artifact"
  npm run build
  say "checks: typecheck"
  npm run typecheck
  say "checks: the server's suite"
  npm test
}

job_e2e() {
  local binary=${SELVAGE_SELVAGED:-}
  if [ -z "$binary" ]; then
    say "e2e: the published selvaged"
    binary=$(scripts/fetch-selvaged.sh)
  fi
  say "e2e: two MCP servers and a real selvaged"
  SELVAGE_SELVAGED=$binary npm run test:e2e
}

job_contracts() (
  if [ "$#" -lt 2 ]; then
    printf 'usage: %s contracts WORKSPACE SPEC_REF --revision mcp=REF --revision vscode_client=REF\n' "$0" >&2
    exit 2
  fi
  workspace=$(cd -- "$1" && pwd)
  specification_ref=$2
  shift 2
  checker=$(mktemp "$TMPDIR/check-workspace.XXXXXX.py")
  trap 'rm -f "$checker"' EXIT
  specification_sha=$(git -C "$workspace/specification" rev-parse --verify "${specification_ref}^{commit}")
  say "contracts: specification=$specification_sha"
  git -C "$workspace/specification" show "$specification_sha:scripts/check-workspace.py" > "$checker"
  python3 "$checker" --workspace "$workspace" --consumer mcp \
    --revision "specification=$specification_sha" "$@"
)

job_lint() {
  say "lint: actionlint over the workflows"
  nix shell nixpkgs#actionlint -c actionlint
}

job_links() {
  say "links: lychee over README.md and docs/"
  run_lychee --config lychee.toml --no-progress README.md docs
}

case "${1:-all}" in
  checks) job_checks ;;
  e2e) job_e2e ;;
  lint) job_lint ;;
  links) job_links ;;
  contracts) shift; job_contracts "$@" ;;
  all) job_lint; job_checks; job_e2e; job_links ;;
  *)
    printf 'usage: %s [checks|e2e|lint|links|contracts WORKSPACE SPEC_REF --revision REPO=REF ...|all]\n' "$0" >&2
    exit 2
    ;;
esac

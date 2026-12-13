#!/usr/bin/env bash
# Runs .github/workflows/ci.yml steps on this machine: checks | e2e | lint | links |
# contracts WORKSPACE SPEC_REF --revision REPO=REF ... | all. Keep in step with the workflow.

set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_root"

# `/tmp` is a RAM-backed tmpfs on some hosts, and building there has taken a machine down
# before; keep every artefact inside the checkout.
export TMPDIR="$repo_root/.tmp"
mkdir -p "$TMPDIR"

say() { printf '\n=== %s ===\n' "$*"; }

# The runner has no nix and installs the pinned lychee release instead, so on this host the
# checker comes from nixpkgs when it is not already on PATH — and inside `nix develop` it is,
# because the flake's hook set puts it there.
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
  # `npm ci` runs `prepare`, which is this, and so does the `prepare` of a `npm pack` or a git
  # install; it is named here so that a build that cannot run is red on its own line.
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

# The scope is this repository's reader-facing front matter and not every Markdown file it holds:
# `vendor/` is a copy of another repository's tree, checked where it is written, and `docs/` is
# named with its first page, so a page that lands there joins this argument and the workflow's.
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

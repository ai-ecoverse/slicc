#!/bin/bash
# Production worker release pipeline. Invoked by semantic-release via
# `npm run publish:worker` on each tagged release.
#
# Order is intentional:
# 1. Build + verify e2b template FIRST. If the template can't even boot, we
#    don't want a worker that depends on it going live.
# 2. Refresh the asset archive, then verify preview lifecycle before mutations.
# 3. Upload secrets BEFORE deploy (Wrangler ignores absent secrets at deploy
#    time but the new worker code references them at first request).
# 4. Deploy the worker.
# 5. Package the deployed bundles as artifacts/release/slicc-tray-hub-<version>.tgz.
# 6. Smoke-test the deployed worker with retry-with-backoff for edge propagation.
#
# Every release packages the hub archive, deployed or not: sliccy-ai vendors
# six's Worker from it (docs/cloudflare-worker-details.md#hub-bundle-asset).
# Each `wrangler deploy` writes its bundle to --outdir and its deploy record to
# WRANGLER_OUTPUT_FILE_PATH under $BUNDLE_WORK; a release that deploys nothing
# packages fresh `--dry-run` bundles instead, marked not deployed.
#
# SLICC_WORKER_DEPLOY=off (default on) turns off every deploy step (template,
# lifecycle gate, secrets, deploys, smoke) but keeps the R2 asset refresh and
# the archive. The release sets it off since the final SLICC 6 release (12-09,
# `.releaserc.json` publishCmd): sliccy-ai deploys `slicc-tray-hub` now.
#
# Required env vars (set by semantic-release / release.yml):
#   CLOUDFLARE_TURN_API_TOKEN, GITHUB_CLIENT_SECRET, E2B_API_KEY,
#   APNS_TEAM_ID, APNS_KEY_ID, APNS_PRIVATE_KEY, APNS_TOPIC (follower push, #2062),
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (the latter two consumed by wrangler).
#   SLICC_LAST_RELEASE_TAG (empty means first release and always deploys).
#   SLICC_WORKER_DEPLOY (optional): on (default) | off. The release passes off.
set -euo pipefail

WRANGLER_CONFIG="packages/cloudflare-worker/wrangler.jsonc"
PREVIEW_WRANGLER_CONFIG="packages/cloudflare-worker/wrangler-preview.jsonc"
MAX_ATTEMPTS=6
SLEEP_BETWEEN=15
WORKER_DEPLOY="${SLICC_WORKER_DEPLOY:-on}"

case "$WORKER_DEPLOY" in
  on | off) ;;
  *)
    echo "[publish-worker] SLICC_WORKER_DEPLOY must be on or off, got: $WORKER_DEPLOY" >&2
    exit 1
    ;;
esac

BUNDLE_WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/slicc-hub-bundle.XXXXXX")"
trap 'rm -rf "$BUNDLE_WORK"' EXIT

archive_assets() {
  # #1330 retention: re-put this build's entire content-hashed asset set on every
  # release, including worker-deploy skips. The 14-day age-based GC relies on the
  # refreshed last-modified timestamps to retain still-current chunks.
  echo "[publish-worker] Archiving assets to R2 (slicc-asset-archive)..."
  node packages/cloudflare-worker/scripts/upload-assets-to-r2.mjs slicc-asset-archive --dir dist/ui/assets
}

# Dry-run bundle for the archive when this release deploys nothing.
dry_run_bundle() {
  local label="$1"
  local config="$2"
  echo "[publish-worker] Bundling $label worker for the release archive (dry run, not deployed)..."
  npx wrangler deploy --dry-run --config "$config" --outdir "$BUNDLE_WORK/$label"
}

package_hub_bundle() {
  echo "[publish-worker] Packaging the hub bundle release asset (gate: $1)..."
  node packages/dev-tools/tools/release-hub-bundle.mjs --work-dir="$BUNDLE_WORK" --gate="$1"
}

deploy_with_retry() {
  local label="$1"
  local config="$2"
  local log_path="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/wrangler-${label}-deploy.log"
  local out_path="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/wrangler-${label}-deploy.out"
  # The archive packages these: the bundle wrangler uploaded, and its deploy
  # record (Worker version id). Reset per attempt so only the last one counts.
  local bundle_dir="$BUNDLE_WORK/$label"
  local output_file="$BUNDLE_WORK/$label.wrangler-output.ndjson"

  : > "$log_path"
  # Retries cover transient deploy failures. A routes-ONLY failure (script +
  # assets deployed, only route reconciliation failed) is detected below and
  # short-circuits the loop instead of retrying — the new version is already
  # live and re-deploying would just fail on the same route step.
  for attempt in $(seq 1 "$MAX_ATTEMPTS"); do
    echo "[publish-worker] Deploying $label worker (attempt $attempt/$MAX_ATTEMPTS)..."
    rm -rf "$bundle_dir"
    : > "$output_file"
    # Capture combined stdout+stderr so a failed attempt can be classified.
    # pipefail (set -o) makes the pipeline exit with wrangler's status, not tee's.
    if WRANGLER_LOG=debug WRANGLER_LOG_PATH="$log_path" WRANGLER_OUTPUT_FILE_PATH="$output_file" \
      npx wrangler deploy --config "$config" --outdir "$bundle_dir" 2>&1 | tee "$out_path"; then
      echo "[publish-worker] $label worker deployed on attempt $attempt."
      return 0
    fi
    # A routes-ONLY failure means Wrangler uploaded AND activated the new version
    # (script + assets are live) but could not reconcile the worker's routes —
    # e.g. the deploy token lacks Zone -> Workers Routes -> Edit. Routes are
    # set-once and stable, so the new version is already serving and the release
    # must not be blocked by it. Any other failure is fatal and keeps retrying.
    if [ "$(node packages/dev-tools/tools/release-native.mjs --classify-deploy-log "$out_path" || echo fatal)" = "routes-only" ]; then
      echo "[publish-worker] WARNING: $label worker script + assets deployed and are LIVE, but route reconciliation failed (deploy token lacks Zone -> Workers Routes -> Edit for the zone). Routes are stable/already-assigned, so the new version is serving. Treating as deployed." >&2
      echo "[publish-worker] WARNING: if this release CHANGED routes in $config, they did NOT apply until the token permission is restored — see packages/cloudflare-worker/CLAUDE.md 'Ops Runbook'." >&2
      return 0
    fi
    if [ "$attempt" -eq "$MAX_ATTEMPTS" ]; then
      echo "[publish-worker] $label worker deploy failed after $MAX_ATTEMPTS attempts." >&2
      echo "[publish-worker] Wrangler debug log ($log_path):" >&2
      cat "$log_path" >&2
      return 1
    fi
    echo "[publish-worker] $label worker deploy failed on attempt $attempt; waiting ${SLEEP_BETWEEN}s before retrying..." >&2
    sleep "$SLEEP_BETWEEN"
  done
}

# Release without deploying: refresh R2 retention, then package dry-run bundles.
package_without_deploy() {
  archive_assets
  echo "[publish-worker] Skipping worker deploy ($2)."
  dry_run_bundle "hub" "$WRANGLER_CONFIG"
  dry_run_bundle "preview" "$PREVIEW_WRANGLER_CONFIG"
  package_hub_bundle "$1"
}

if [ "$WORKER_DEPLOY" = "off" ]; then
  package_without_deploy "off" "SLICC_WORKER_DEPLOY=off"
  exit 0
fi

WORKER_GATE="$(node packages/dev-tools/tools/release-native.mjs --gate=worker --last="${SLICC_LAST_RELEASE_TAG:-}")"
if [ "$WORKER_GATE" = "skip" ]; then
  package_without_deploy "skip" "no worker/UI-relevant changes"
  exit 0
fi
if [ "$WORKER_GATE" != "deploy" ]; then
  echo "[publish-worker] Unexpected worker gate result: $WORKER_GATE" >&2
  exit 1
fi

echo "[publish-worker] Building and pushing e2b template..."
bash packages/dev-tools/e2b-template/scripts/build-template.sh

# TODO: Re-enable once template boots are self-contained (no sliccy.ai dependency).
# echo "[publish-worker] Verifying e2b template boots..."
# SLICC_TEST_E2B_API_KEY="$E2B_API_KEY" bash packages/dev-tools/e2b-template/scripts/verify-template.sh

# Refresh retention before the deployment prerequisite, even if it fails.
# Never activate a version (including secret uploads) until both gates pass.
archive_assets
node packages/cloudflare-worker/scripts/verify-preview-lifecycle.mjs sliccy-now-basic-storage

echo "[publish-worker] Uploading worker secrets..."
echo "$CLOUDFLARE_TURN_API_TOKEN" | npx wrangler secret put CLOUDFLARE_TURN_API_TOKEN --config "$WRANGLER_CONFIG"
echo "$GITHUB_CLIENT_SECRET"      | npx wrangler secret put GITHUB_CLIENT_SECRET      --config "$WRANGLER_CONFIG"
echo "$E2B_API_KEY"               | npx wrangler secret put E2B_API_KEY               --config "$WRANGLER_CONFIG"
# APNs token auth for follower push (#2062). All four or the hub disables
# pushing; uploaded only when set so a fork without the key still releases.
if [ -n "${APNS_PRIVATE_KEY:-}" ]; then
  echo "$APNS_TEAM_ID"     | npx wrangler secret put APNS_TEAM_ID     --config "$WRANGLER_CONFIG"
  echo "$APNS_KEY_ID"      | npx wrangler secret put APNS_KEY_ID      --config "$WRANGLER_CONFIG"
  printf '%s' "$APNS_PRIVATE_KEY" | npx wrangler secret put APNS_PRIVATE_KEY --config "$WRANGLER_CONFIG"
  echo "$APNS_TOPIC"       | npx wrangler secret put APNS_TOPIC       --config "$WRANGLER_CONFIG"
else
  echo "[publish-worker] APNS_PRIVATE_KEY not set; skipping APNs secrets (follower push stays disabled)."
fi

echo "[publish-worker] Deploying worker..."
deploy_with_retry "hub" "$WRANGLER_CONFIG"

# The preview worker (*.sliccy.now) shares the hub's URL-token format
# (`buildPreviewUrl` <-> `previewTokenFromHost`) and its Durable Object (bound
# via `script_name`). It MUST ship on every release or the two drift: a
# hub-only deploy that changes the preview URL format (e.g. #1355's user-hash
# label) leaves the stale preview worker unable to parse the new URLs, so every
# preview 404s "Preview not found". It has no secrets of its own (only the
# shared DO binding), so no secret upload is needed. Deployed AFTER the hub so
# the `script_name` DO reference resolves.
echo "[publish-worker] Deploying preview worker (must ship with the hub)..."
deploy_with_retry "preview" "$PREVIEW_WRANGLER_CONFIG"

package_hub_bundle "deploy"

echo "[publish-worker] Running deployed smoke tests (up to $MAX_ATTEMPTS attempts)..."
for attempt in $(seq 1 "$MAX_ATTEMPTS"); do
  if npx vitest run --project cloudflare-worker packages/cloudflare-worker/tests/deployed.test.ts; then
    echo "[publish-worker] Smoke test passed on attempt $attempt."
    exit 0
  fi
  if [ "$attempt" -eq "$MAX_ATTEMPTS" ]; then
    echo "[publish-worker] Smoke test failed after $MAX_ATTEMPTS attempts." >&2
    exit 1
  fi
  echo "[publish-worker] Smoke test failed on attempt $attempt; waiting ${SLEEP_BETWEEN}s for edge propagation..."
  sleep "$SLEEP_BETWEEN"
done

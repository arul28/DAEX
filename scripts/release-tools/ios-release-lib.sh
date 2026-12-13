#!/usr/bin/env bash
# Shared by ios-testflight.sh and ios-archive.sh; source it. Defines functions only.

log() { echo "[ios $(date +%H:%M:%S)] $*" >&2; }

# The DAEX CLI on this machine (`daex`, or the older `ade`), or nothing.
secrets_cli() { command -v daex > /dev/null 2>&1 && echo daex || { command -v ade > /dev/null 2>&1 && echo ade; } || true; }

# A secret's value in a person's shell; nothing in an agent shell (see with_secrets).
ade_secret() {
  local cli
  cli="$(secrets_cli)"
  [ -n "$cli" ] && "$cli" secrets get "$1" --text 2> /dev/null || true
}

# with_secrets NAME... -- cmd...: runs cmd with those secrets in its
# environment. An agent shell cannot `secrets get`, so cmd runs under
# `secrets exec`, which:
#   - refuses a name the project lacks, so only the names it has are asked
#     for (the PostHog host and dSYM key are optional);
#   - gives cmd the DAEX brain's environment, not this one, so the
#     non-secret settings below are passed along on the command line;
#   - stops cmd after at most 60 minutes, so only short steps go through it;
#   - exits with cmd's exit code (older CLIs exit 0 whatever cmd did), so
#     cmd's exit code is read from its report, and only a missing report means
#     secrets exec itself could not run.
# When every name is already in the environment, or there is no DAEX CLI,
# cmd runs here as it is.
with_secrets() {
  local names=() pass=() keep=() cli listed name report missing=0 status=0
  while [ "$1" != "--" ]; do names+=("$1"); shift; done
  shift
  for name in "${names[@]}"; do [ -n "${!name:-}" ] || missing=1; done
  cli="$(secrets_cli)"
  if [ "$missing" = 1 ] && [ -n "$cli" ]; then
    listed="$("$cli" secrets list --json 2> /dev/null | jq -r '.. | objects | .name? // empty' 2> /dev/null || true)"
    for name in "${names[@]}"; do
      if grep -qxF "$name" <<< "$listed"; then pass+=(--env "$name"); fi
    done
  fi
  [ "${#pass[@]}" -eq 0 ] && { "$@"; return; }
  for name in PATH DEVELOPER_DIR ASC_TIMEOUT ADE_IOS_ALLOW_NO_ANALYTICS POSTHOG_HOST POSTHOG_PROJECT_ID; do
    [ -n "${!name:-}" ] && keep+=("$name=${!name}")
  done
  report="$("$cli" secrets exec --timeout 60m "${pass[@]}" -- env "${keep[@]}" "$@")" || status=$?
  if ! jq -e 'type == "object" and has("timedOut")' <<< "$report" > /dev/null 2>&1; then
    log "secrets exec could not run (exit $status); running without the secrets: $*"
    "$@"
    return
  fi
  jq -j '.stdout // ""' <<< "$report"
  jq -j '.stderr // ""' <<< "$report" >&2
  [ "$(jq -r '.timedOut' <<< "$report")" = true ] && log "stopped after 60 minutes under secrets exec: $*"
  return "$(jq -r '.exitCode // 1' <<< "$report")"
}

# xcodebuild's App Store Connect sign-in flags, from ~/.asc/config.json, into ASC_AUTH.
asc_auth_flags() {
  local c=~/.asc/config.json kp ki is
  kp="$(jq -r '.profiles.ade.keyPath // .keyPath // .privateKeyPath // .private_key_path // empty' "$c")"
  ki="$(jq -r '.profiles.ade.keyId // .keyId // .key_id // empty' "$c")"
  is="$(jq -r '.profiles.ade.issuerId // .profiles.ade.issuer_id // .issuerId // .issuer_id // empty' "$c")"
  [ -n "$kp" ] && [ -n "$ki" ] && [ -n "$is" ] || { echo "ASC key path/id/issuer missing from $c"; return 1; }
  KP="$kp" KI="$ki" IS="$is"
  ASC_AUTH=(--xcodebuild-flag=-allowProvisioningUpdates
    --xcodebuild-flag=-authenticationKeyPath "--xcodebuild-flag=$kp"
    --xcodebuild-flag=-authenticationKeyID "--xcodebuild-flag=$ki"
    --xcodebuild-flag=-authenticationKeyIssuerID "--xcodebuild-flag=$is")
}

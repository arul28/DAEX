#!/usr/bin/env bash
# `npm ci` in the current folder, with one more try after a failure. npm does
# not repeat a download that stops in the middle (ECONNRESET), and one such
# download ended a beta build. npm ci removes node_modules first, so the
# second try starts clean.
#
# No audit request and 50 download sockets instead of npm's 15: plain npm ci
# took 132-163 s, about 80 s of it the audit of 1,600 packages.
#
#   (cd apps/desktop && bash ../../scripts/ci/npm-ci.sh [more npm ci flags])
set -euo pipefail

install() { npm ci --no-audit --no-fund --maxsockets=50 "$@"; }

if ! install "$@"; then
  echo "::warning::npm ci failed in $(basename "$PWD"); trying once more."
  sleep 5
  install "$@"
fi

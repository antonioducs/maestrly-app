#!/bin/bash
# Install pinned official Linux arm64 CLIs independently of any Maestrly profile.
set -euo pipefail
[[ -z "${CI:-}" && $(uname -sm) == "Linux aarch64" ]]
umask 077
base="$HOME/.config/maestrly-harness-eval"
mkdir -p "$base"
[[ ! -e "$base/runtime" && ! -L "$base" ]] || { echo 'Use a fresh eval runtime directory.' >&2; exit 1; }
stage=$(mktemp -d "$base/install.XXXXXX")
trap 'rm -r -- "$stage"' EXIT
cd "$stage"
HOME="$stage" npm install --prefix "$stage" --ignore-scripts --no-audit --no-fund @openai/codex@0.177.3
vendor=node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl
test -x "$vendor/bin/codex"
curl -fsSLo cli.tgz https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.29-4984632496750592/linux-arm/cli_linux_arm64.tar.gz
# From apps/desktop/src/main/runtime-assets/registry.ts
[[ $(openssl dgst -sha512 -binary cli.tgz | openssl base64 -A) == 'BA+9yp+LqslXROA9WGEil0WGHWlO9ZxcUtJLn8Qw4x+Z86NV3rrIaS3eip8mDiqFhCyWEdDfTcUs+SFJs+wbOw==' ]]
tar -xzf cli.tgz -C "$vendor/bin" antigravity
test -x "$vendor/bin/antigravity"
mv -T "$vendor" "$base/runtime"

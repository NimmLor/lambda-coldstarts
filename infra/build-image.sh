#!/bin/sh
# Sets up the container scripts/build-docker.ts builds the Bun variants in, on top of Lambda's own
# provided.al2023 OS, with the one Bun that builds every variant: 1.5.0 is the first release with
# `--aot` and `--trim`.
# Runs as root in the container, with LAMBDA_ARCH set to x86_64 or arm64.
set -eu

BUN_VERSION=1.5.0

case "$LAMBDA_ARCH" in
  x86_64) name=bun-linux-x64 ;;
  arm64) name=bun-linux-aarch64 ;;
  *)
    echo "LAMBDA_ARCH must be x86_64 or arm64, not '$LAMBDA_ARCH'" >&2
    exit 1
    ;;
esac

# tar and xz unpack nodejs.org's Node.js for the node27 customer-managed runtime.
dnf install -y gcc tar unzip xz
dnf clean all

cd /tmp
release="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION"
curl -fsSLO "$release/$name.zip"
# Against the release's own checksums. `sha256sum -c` fails on an empty list too, should the
# download fail or not name the zip.
curl -fsSL "$release/SHASUMS256.txt" | grep " $name.zip\$" | sha256sum -c
unzip -oq "$name.zip"
install -m 755 "$name/bun" /usr/local/bin/bun
rm -rf "$name" "$name.zip"

# Fails here, not halfway through a build, when the image isn't the architecture it should be.
test "$(uname -m)" = "$(case "$LAMBDA_ARCH" in arm64) echo aarch64;; *) echo x86_64;; esac)"
bun --revision

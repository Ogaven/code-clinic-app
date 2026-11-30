#!/usr/bin/env bash
# Decrypt a sealed operator artifact with the operator's PRIVATE key (kept only
# on the operator's own machine). Prints the evidence to stdout; writes nothing.
#   bash scripts/deploy/operator/open-evidence.sh operator-readonly-evidence-<run>.tar [private-key.pem]
set -euo pipefail
tarball=${1:?sealed .tar from the workflow artifact}
key=${2:-$HOME/.codeclinic-operator/evidence-private.pem}
ossl=$(command -v /opt/homebrew/opt/openssl@3/bin/openssl || command -v openssl)
tmp=$(mktemp -d); trap 'rm -rf -- "${tmp:?}"' EXIT
tar -xf "$tarball" -C "$tmp"
"$ossl" pkeyutl -decrypt -inkey "$key" -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -in "$tmp/key.enc" -out "$tmp/k"
"$ossl" enc -d -aes-256-cbc -pbkdf2 -pass "file:$tmp/k" -in "$tmp/output.enc"

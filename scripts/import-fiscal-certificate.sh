#!/usr/bin/env bash
# The passphrase travels over stdin, never argv, the environment or a file.
set -euo pipefail
umask 077
if [[ $# != 1 || ! -f $1 ]]; then
  echo "Uso: $0 certificado.p12 (o .pfx)" >&2
  exit 2
fi
root=${NILEO_CERTIFICATE_DIR:-"$HOME/.config/nileo/certificates"}
keydir=${NILEO_CERTIFICATE_KEY_DIR:-"$HOME/.local/share/nileo/fiscal"}
for path in "$root" "$keydir"; do
  mkdir -p "$path"
  if git -C "$path" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo 'El almacén debe estar fuera de Git.' >&2
    exit 1
  fi
done
read -r -s -p 'Contraseña del certificado: ' password
printf '\n' >&2
printf '%s\n' "$password" | bun "$(dirname "$0")/import-fiscal-certificate.ts" "$1"

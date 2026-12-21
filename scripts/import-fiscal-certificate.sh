#!/usr/bin/env bash
# Import a PKCS#12 bundle on the deployment host. Never pass its password as an argument.
set -euo pipefail
umask 077
if [[ $# != 1 || ! -f $1 ]]; then
  echo "Uso: $0 certificado.p12 (o .pfx)" >&2
  exit 2
fi
root=${XDG_CONFIG_HOME:-"$HOME/.config"}/nileo/certificates
mkdir -p "$root"
root=$(cd "$root" && pwd -P)
if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo 'El directorio de certificados debe estar fuera de Git.' >&2
  exit 1
fi
dir=$(mktemp -d "$root/aeat.XXXXXXXX")
trap 'rm -rf -- "$dir"' EXIT
openssl pkcs12 -in "$1" -nodes -out "$dir/bundle"
[[ $(grep -c 'BEGIN .*PRIVATE KEY' "$dir/bundle") == 1 ]] || { echo 'Se requiere una sola clave privada.' >&2; exit 1; }
openssl pkey -in "$dir/bundle" -out "$dir/key.pem"
openssl x509 -in "$dir/bundle" -out "$dir/cert.pem"
bun -e '
import { X509Certificate, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
const cert = new X509Certificate(readFileSync(process.argv[1]));
if (!cert.checkPrivateKey(createPrivateKey(readFileSync(process.argv[2]))) ||
    Date.parse(cert.validFrom) > Date.now() || Date.parse(cert.validTo) <= Date.now() || cert.ca)
  throw Error("El certificado debe estar vigente, ser de usuario o sello y coincidir con la clave");
' "$dir/cert.pem" "$dir/key.pem"
rm "$dir/bundle"
chmod 600 "$dir/"*.pem
trap - EXIT
printf 'NILEO_SPFE_CERT=%s/cert.pem\nNILEO_SPFE_KEY=%s/key.pem\n' "$dir" "$dir"

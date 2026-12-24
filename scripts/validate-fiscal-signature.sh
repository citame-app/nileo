#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -subj '/CN=Nileo Pruebas' -days 1 -keyout "$tmp/key" -out "$tmp/cert" 2>"$tmp/openssl.log"
OUT="$tmp" bun -e '
import {signFiscalXml} from "./apps/api/src/modules/fiscal/signature";
import {registrationPayload} from "./apps/api/src/modules/fiscal/verifactu";
const dir=process.env.OUT;
const doc=registrationPayload({issuerTaxId:"12345678Z",issuerName:"Prueba",number:"T2027-1",issueDate:"2027-01-01",kind:"F2",taxCents:2100,totalCents:12100,previousHash:null,timestamp:"2027-01-01T10:00:00+01:00",description:"Corte",recipient:null,breakdown:[{taxBasisPoints:2100,baseCents:10000,taxCents:2100}],corrects:null,previous:null,software:{name:"Nileo",id:"CT",version:"1",vendorTaxId:"12345678Z",vendorName:"X"}});
const xml=doc.replace("<sum1:RegistroAlta>",`<sum1:RegistroAlta xmlns:sum1="https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/SuministroInformacion.xsd">`);
await Bun.write(dir+"/signed.xml",await signFiscalXml(xml,{cert:dir+"/cert",key:dir+"/key"}));'
cd "$tmp"
uv run --with signxml==5.6.1 python - <<'PY'
from pathlib import Path
from signxml.xades import XAdESVerifier
from signxml.exceptions import InvalidSignature
def verify(data):
    return XAdESVerifier().verify(data,x509_cert=Path("cert").read_bytes(),expect_references=2)
data=Path("signed.xml").read_bytes()
verify(data)
try:
    verify(data.replace(b"Corte",b"Otro"))
except InvalidSignature:
    print("Signed record verified, changed record rejected")
else:
    raise SystemExit("Unexpected verification success")
PY

#!/usr/bin/env bash
# Validate synthetic records only. No credentials or taxpayer data are read.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
base=https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tikeV1.0/cont/ws
for schema in SuministroLR SuministroInformacion; do
  curl -fsS --max-time 30 "$base/$schema.xsd" -o "$tmp/$schema.xsd"
done
curl -fsS --max-time 30 https://www.w3.org/TR/xmldsig-core/xmldsig-core-schema.xsd -o "$tmp/dsig.xsd"
bun -e '
import { envelope } from "./apps/api/src/modules/fiscal/delivery";
import { registrationPayload,cancellationPayload } from "./apps/api/src/modules/fiscal/verifactu";
for (const kind of ["F1","F2","F3","R1","R5"]) {
  const sign = kind.startsWith("R") ? -1 : 1;
  const previous = {number:"T2027-000001",issueDate:"2027-01-01"};
  const row = {
    issuerTaxId:"12345678Z",issuerName:"Prueba & Co",number:"T2027-000002",
    issueDate:"2027-01-02",kind,taxCents:2100*sign,totalCents:12100*sign,
    previousHash:"A".repeat(64),timestamp:"2027-01-02T10:00:00+01:00",
    description:"Prueba",recipient:["F2","R5"].includes(kind)?null:{name:"Ejemplo",taxId:"B12345674"},
    breakdown:[{taxBasisPoints:2100,baseCents:10000*sign,taxCents:2100*sign}],
    corrects:kind==="F3"||sign<0?previous:null,previous,
    software:{name:"Nileo",id:"CT",version:"1",vendorTaxId:"12345678Z",vendorName:"Ejemplo",installation:"test1"}
  };
  console.log(envelope({...row,aeatPayload:registrationPayload(row)}));
  if(kind==="F1"){
   console.log(envelope({...row,aeatPayload:registrationPayload({...row,correction:"S"})}));
   console.log(envelope({...row,aeatPayload:cancellationPayload(row)}));
  }
}' > "$tmp/records"
cd "$tmp"
"${PYTHON:-python3}" - <<'PY'
from lxml import etree

class SignatureSchema(etree.Resolver):
    def resolve(self, url, pubid, context):
        if url.endswith("/xmldsig-core-schema.xsd"):
            return self.resolve_filename("dsig.xsd", context)

parser = etree.XMLParser(no_network=True, resolve_entities=False)
parser.resolvers.add(SignatureSchema())
schema = etree.XMLSchema(etree.parse("SuministroLR.xsd", parser))
seen = set()
with open("records", "rb") as records:
    for line in records:
        request = etree.fromstring(line, parser)[0][0]
        schema.assertValid(request)
        kind = request.findtext(".//{*}TipoFactura")
        if request.find(".//{*}RegistroAnulacion") is not None:
            kind="cancel"
        if request.find(".//{*}Subsanacion") is not None:
            kind="correct"
        seen.add(kind)
        print(kind, "OK")
if seen != {"F1", "F2", "F3", "R1", "R5", "correct", "cancel"}:
    raise SystemExit("Missing invoice types")
PY

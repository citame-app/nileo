#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsS --max-time 90 https://docs.oasis-open.org/ubl/os-UBL-2.1/UBL-2.1.zip -o "$tmp/ubl.zip"
unzip -q "$tmp/ubl.zip" 'xsd/*' -d "$tmp"
OUT="$tmp" bun -e '
import {ublDocument} from "./apps/api/src/modules/fiscal/ubl";
const party={name:"Prueba & Co",taxId:"12345678Z",address:"Madrid"};
for(const kind of ["F1","F3","R1"]){
 const sign=kind==="R1"?-1:1;
 const xml=ublDocument({number:"A1",kind,issuer:party,recipient:party,corrects:kind==="F1"?null:"B1",issueDate:"2027-01-01",taxRegime:"iva",totalCents:1210*sign,taxCents:210*sign,lines:[{description:"Corte",quantity:2,taxBasisPoints:2100,amountCents:1210*sign,taxCents:210*sign}],breakdown:[{baseCents:1000*sign,taxCents:210*sign,taxBasisPoints:2100}]});
 await Bun.write(process.env.OUT+"/"+kind+".xml",xml);
}'
cd "$tmp"
"${PYTHON:-python3}" - <<'PY'
from lxml import etree
for kind in ["F1","F3","R1"]:
    doc="CreditNote" if kind=="R1" else "Invoice"
    schema=etree.XMLSchema(etree.parse("xsd/maindoc/UBL-"+doc+"-2.1.xsd"))
    schema.assertValid(etree.parse(kind+".xml"))
    print(kind, "OK")
PY

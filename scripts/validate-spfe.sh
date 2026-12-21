#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
base=https://www.agenciatributaria.es/static_files/AEAT_Desarrolladores/EEDD/Facturacion-electronica
for file in SendInvoicesSOAP ejemplos/CustomerInvoiceEventsSOAP ejemplos/ValidationInvoiceSOAP ejemplos/GetRegisteredInvoiceSOAP; do
  curl -fsSL --max-time 30 "$base/$file.zip" -o "$tmp/doc.zip"
  unzip -qo "$tmp/doc.zip" -d "$tmp"
done
FIXTURES="$tmp" bun -e '
import assert from "node:assert/strict";
import {registered,spfeResult} from "./apps/api/src/modules/fiscal/spfe-response";
async function fixture(name) {
 const paths=[...new Bun.Glob("**/"+name+".xml").scanSync({cwd:process.env.FIXTURES,absolute:true})];
 assert.equal(paths.length,1);
 return Bun.file(paths[0]).text();
}
for(const [file,id,ok] of [["RespuestaAltaFacturas","CLASEA00000182",true],["RespuestaPagar","A01",true],["RespuestaFacturaValidation","CLASEA00000182",false]]){
 const doc=await fixture(file);
 const result=spfeResult(doc,"xxxx:2026-10-05:"+id);
 assert.equal(result.accepted,ok);
 assert.equal(result.details.length,ok?1:4);
 assert.throws(()=>spfeResult(doc,"xxxx:2026-10-05:another"));
}
assert.equal(registered(await fixture("RespuestaConsultaConFiltro")).invoices.length,10);
console.log("Verified SPFE submission, payment, failed validation and query samples");
'

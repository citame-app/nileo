#!/usr/bin/env bash
set -euo pipefail
: "${FISCAL_TEST_OUT:?Directory containing synthetic XML files and test certificate}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --max-time 30 https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tikeV1.0/cont/ws/EventosSIF.xsd | sed 's#http://www.w3.org/TR/xmldsig-core/xmldsig-core-schema.xsd#dsig.xsd#' >"$tmp/events.xsd"
curl -fsSL --max-time 30 https://www.w3.org/TR/xmldsig-core/xmldsig-core-schema.xsd >"$tmp/dsig.xsd"
uv run --with signxml==5.6.1 python - "$tmp/events.xsd" <<'PY'
import os,sys,hashlib
from pathlib import Path
from lxml import etree
from signxml.xades import XAdESVerifier
schema=etree.XMLSchema(etree.parse(sys.argv[1]))
folder=Path(os.environ["FISCAL_TEST_OUT"])
files=sorted(folder.glob("*.xml"),key=lambda f:int(f.stem))
if not files: raise ValueError("Missing test files")
previous=""
for f in files:
    data=f.read_bytes()
    doc=etree.fromstring(data)
    schema.assertValid(doc)
    XAdESVerifier().verify(data,x509_cert=(folder/"cert").read_bytes(),expect_references=2)
    event=doc[1]
    def field(path):
        return event.findtext("/".join("{*}"+part for part in path.split("/")),"")
    keys=["SistemaInformatico/NIF","SistemaInformatico/IDOtro/ID","SistemaInformatico/IdSistemaInformatico","SistemaInformatico/Version","SistemaInformatico/NumeroInstalacion","ObligadoEmision/NIF","TipoEvento","Encadenamiento/EventoAnterior/HuellaEvento","FechaHoraHusoGenEvento"]
    raw="&".join(k.split("/")[-1]+"="+field(k) for k in keys)
    if field(keys[7])!=previous or hashlib.sha256(raw.encode()).hexdigest().upper()!=field("HuellaEvento"):
        raise ValueError(f"Broken hash chain at {f}")
    previous=field("HuellaEvento")
print(len(files),"events verified")
PY

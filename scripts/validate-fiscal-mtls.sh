#!/usr/bin/env bash
# Run a loopback-only certificate import and mutually authenticated TLS check.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
unset NILEO_CERTIFICATE_KEY_FILE
d=$(mktemp -d /tmp/nileo-cli-XXXXXXXX);trap 'rm -rf "$d"' EXIT;export SYNTH=$d NILEO_CERTIFICATE_DIR=$d/certs NILEO_CERTIFICATE_KEY_DIR=$d/keys
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=test -addext basicConstraints=CA:FALSE -days 1 -keyout "$d/key" -out "$d/cert" 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 -days 1 -keyout "$d/server.key" -out "$d/server.crt" 2>/dev/null
openssl pkcs12 -export -inkey "$d/key" -in "$d/cert" -passout pass:test -out "$d/test.pfx"
echo test|scripts/import-fiscal-certificate.sh "$d/test.pfx"
bun -e '
import {createServer,request} from "node:https";
import {readFileSync} from "node:fs";
import {credentials,managedPath} from "./apps/api/src/modules/fiscal/vault";
const d=process.env.SYNTH;
const tls=await credentials({cert:managedPath(),key:managedPath()});
const server=createServer({key:readFileSync(d+"/server.key"),cert:readFileSync(d+"/server.crt"),ca:tls.cert,requestCert:true,rejectUnauthorized:true},(req,res)=>{res.end(req.socket.authorized?"ok":"denied")});
await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
try{
 const url="https://127.0.0.1:"+server.address().port;
 const options={...tls,ca:readFileSync(d+"/server.crt")};
 const res=await fetch(url,{tls:options});
 if(await res.text()!=="ok")throw Error();
 await new Promise<void>((resolve,reject)=>request(url,options,r=>{let s="";r.on("data",c=>s+=c);r.on("end",()=>s==="ok"?resolve():reject(Error()))}).on("error",reject).end());
 console.log("mTLS fetch and https.request passed");
}finally{server.close()}
'

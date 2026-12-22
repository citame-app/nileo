import { importCertificate } from "../apps/api/src/modules/fiscal/certificate";
import { migrateCertificate } from "../apps/api/src/modules/fiscal/vault";

try {
  const file = Bun.file(process.argv[2]!);
  if (file.size > 262144) throw Error();
  await migrateCertificate();
  const password = (await Bun.stdin.text()).replace(/\n$/, "");
  const result = await importCertificate(new Uint8Array(await file.arrayBuffer()), password, null);
  console.log("Certificado importado. Caduca el", result.expires);
} catch {
  console.error(
    "No se pudo importar. Comprueba el archivo y la contraseña. Para sustituir un certificado usa Ajustes → Facturas.",
  );
  process.exitCode = 1;
}

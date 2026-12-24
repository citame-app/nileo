// Prepares the Android libraries `citame-fcm` packages (`bun ext/citame-fcm/scripts/android-libs.ts`
// from apps/app, before `nsh package --target android`):
//
// 1. Resolves Firebase Cloud Messaging and what it depends on from Google's Maven repository and
//    Maven Central (one version per library, the highest asked for, as Gradle picks), checks each
//    file against the repository's SHA-1 and keeps it in `android/libs/` (not committed).
// 2. Compiles the Java glue (`android/java`, the messaging service) against them.
// 3. Writes `citame-firebase-config.aar`: the string resources Google's Gradle plugin would make
//    from `google-services.json` (`CITAME_GOOGLE_SERVICES_JSON`, a path or the JSON itself), which
//    Firebase reads when the app starts. Without it the library is empty, Firebase stays off and
//    the app says notifications are unavailable on Android.
// 4. Lists every file in the crate's `Cargo.toml` (`[package.metadata.nsh.android] libraries`).
//
// `--check` only checks that `Cargo.toml` lists what a resolution gives (CI, no downloads but POMs).
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";

/** What the app asks for; everything else follows from their POMs. */
const ROOTS = ["com.google.firebase:firebase-messaging:25.0.1"];
const REPOSITORIES = ["https://dl.google.com/dl/android/maven2", "https://repo1.maven.org/maven2"];
/** The Android package the app is built as (`nsh.json` `id`), whose client google-services.json must have. */
const PACKAGE = "app.citame";
/**
 * Kotlin's standard library merged its `-jdk7`/`-jdk8` parts in 1.8: older POMs still ask for them,
 * which would define its classes twice (Gradle drops them through Kotlin's module metadata).
 */
const MERGED_INTO_STDLIB = new Set([
  "org.jetbrains.kotlin:kotlin-stdlib-jdk7",
  "org.jetbrains.kotlin:kotlin-stdlib-jdk8",
  "org.jetbrains.kotlin:kotlin-stdlib-common",
]);

const crate = new URL("..", import.meta.url).pathname;
const libs = join(crate, "android/libs");
const manifestPath = join(crate, "Cargo.toml");

interface Coordinate {
  group: string;
  artifact: string;
  version: string;
}

const key = (c: { group: string; artifact: string }) => `${c.group}:${c.artifact}`;
const path = (c: Coordinate) =>
  `${c.group.replaceAll(".", "/")}/${c.artifact}/${c.version}/${c.artifact}-${c.version}`;

function parse(coordinate: string): Coordinate {
  const [group, artifact, version] = coordinate.split(":");
  if (!group || !artifact || !version) throw new Error(`bad coordinate ${coordinate}`);
  return { group, artifact, version };
}

/** Compares Maven versions well enough for these libraries (numbers, then qualifiers). */
function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const [p, q] = [x[i], y[i]];
    if (p === q) continue;
    if (p === undefined) return typeof q === "number" ? -1 : 1; // 1.0 < 1.0.1, 1.0-rc < 1.0
    if (q === undefined) return typeof p === "number" ? 1 : -1;
    if (typeof p === "number" && typeof q === "number") return p - q;
    if (typeof p === "number") return 1;
    if (typeof q === "number") return -1;
    return p < q ? -1 : 1;
  }
  return 0;
}

const cache = new Map<string, Promise<{ url: string; body: Uint8Array } | null>>();

/** The first repository's copy of `file`, or null when none has it. */
function fetchFile(file: string) {
  let pending = cache.get(file);
  if (!pending) {
    pending = (async () => {
      for (const repository of REPOSITORIES) {
        const url = `${repository}/${file}`;
        const response = await fetch(url);
        if (response.ok) return { url, body: new Uint8Array(await response.arrayBuffer()) };
        if (response.status !== 404) throw new Error(`${url}: ${response.status}`);
      }
      return null;
    })();
    cache.set(file, pending);
  }
  return pending;
}

function tag(xml: string, name: string): string | undefined {
  return xml.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`))?.[1];
}

interface Pom {
  packaging: string;
  dependencies: Coordinate[];
}

async function readPom(c: Coordinate): Promise<Pom> {
  const file = await fetchFile(`${path(c)}.pom`);
  if (!file) throw new Error(`no POM for ${key(c)}:${c.version}`);
  let xml = new TextDecoder().decode(file.body);
  xml = xml.replace(/<!--[\s\S]*?-->/g, "");
  const properties = new Map<string, string>([
    ["project.version", c.version],
    ["version", c.version],
  ]);
  const props = xml.match(/<properties>([\s\S]*?)<\/properties>/)?.[1] ?? "";
  for (const [, name, value] of props.matchAll(/<([\w.-]+)>([^<]*)<\/\1>/g))
    if (name && value !== undefined) properties.set(name, value.trim());
  const resolve = (value: string) =>
    value.replace(/\$\{([^}]+)\}/g, (_, name: string) => properties.get(name) ?? "");
  const block = xml.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/, "");
  const list = block.match(/<dependencies>([\s\S]*?)<\/dependencies>/)?.[1] ?? "";
  const dependencies: Coordinate[] = [];
  for (const [entry] of list.matchAll(/<dependency>[\s\S]*?<\/dependency>/g)) {
    const scope = tag(entry, "scope") ?? "compile";
    if (scope !== "compile" && scope !== "runtime") continue;
    if (tag(entry, "optional") === "true") continue;
    const group = resolve(tag(entry, "groupId") ?? "");
    const artifact = resolve(tag(entry, "artifactId") ?? "");
    // A pinned range (`[1.2.0]`) is that version.
    const version = resolve(tag(entry, "version") ?? "").replace(/^\[([^,\]]+)\]$/, "$1");
    if (!group || !artifact || !version || /[[(,]/.test(version))
      throw new Error(`${key(c)}: cannot read the dependency ${group}:${artifact}:${version}`);
    dependencies.push({ group, artifact, version });
  }
  return { packaging: tag(xml, "packaging") ?? "jar", dependencies };
}

/** Every library the roots need, one version each (the highest any POM asks for). */
async function resolve(): Promise<Coordinate[]> {
  const best = new Map<string, Coordinate>();
  let queue = ROOTS.map(parse);
  while (queue.length) {
    const next: Coordinate[] = [];
    for (const c of queue) {
      if (MERGED_INTO_STDLIB.has(key(c))) continue;
      const current = best.get(key(c));
      if (current && compareVersions(current.version, c.version) >= 0) continue;
      best.set(key(c), c);
      next.push(...(await readPom(c)).dependencies);
    }
    queue = next;
  }
  // Keep only what the winners need: a version that lost may have asked for more.
  const needed = new Map<string, Coordinate>();
  let walk = ROOTS.map(parse);
  while (walk.length) {
    const next: Coordinate[] = [];
    for (const asked of walk) {
      if (MERGED_INTO_STDLIB.has(key(asked)) || needed.has(key(asked))) continue;
      const c = best.get(key(asked)) ?? asked;
      needed.set(key(c), c);
      next.push(...(await readPom(c)).dependencies);
    }
    walk = next;
  }
  return [...needed.values()].sort((a, b) => key(a).localeCompare(key(b)));
}

async function sha1(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Downloads `c` (its `.aar`, else its `.jar`) checked against its SHA-1; null for a POM-only one. */
async function download(c: Coordinate): Promise<string | null> {
  for (const extension of ["aar", "jar"]) {
    const name = `${c.group}.${c.artifact}-${c.version}.${extension}`;
    const target = join(libs, name);
    if (await Bun.file(target).exists()) return name;
    const file = await fetchFile(`${path(c)}.${extension}`);
    if (!file) continue;
    const expected = await fetchFile(`${path(c)}.${extension}.sha1`);
    const want = expected ? new TextDecoder().decode(expected.body).trim().split(/\s/)[0] : "";
    if (!want || want !== (await sha1(file.body)))
      throw new Error(`${file.url}: SHA-1 does not match the repository's`);
    await Bun.write(target, file.body);
    return name;
  }
  return null;
}

/** The string resources Google's Gradle plugin makes from google-services.json. */
export function firebaseResources(json: string, packageName = PACKAGE): Record<string, string> {
  const services = JSON.parse(json) as {
    project_info?: { project_number?: string; project_id?: string; storage_bucket?: string };
    client?: {
      client_info?: {
        mobilesdk_app_id?: string;
        android_client_info?: { package_name?: string };
      };
      api_key?: { current_key?: string }[];
    }[];
  };
  const client = services.client?.find(
    (c) => c.client_info?.android_client_info?.package_name === packageName,
  );
  const appId = client?.client_info?.mobilesdk_app_id;
  const apiKey = client?.api_key?.[0]?.current_key;
  const project = services.project_info;
  if (!client || !appId || !apiKey || !project?.project_id || !project.project_number)
    throw new Error(`google-services.json has no complete Android client for ${packageName}`);
  return {
    google_app_id: appId,
    gcm_defaultSenderId: project.project_number,
    google_api_key: apiKey,
    google_crash_reporting_api_key: apiKey,
    project_id: project.project_id,
    ...(project.storage_bucket ? { google_storage_bucket: project.storage_bucket } : {}),
  };
}

const escapeXml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', '\\"');

/** An AAR holding only `strings` as resources (empty without them), with the R.txt a build writes. */
async function writeConfigAar(strings: Record<string, string>, work: string) {
  const dir = join(work, "config-aar");
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, "res/values"), { recursive: true });
  await Bun.write(
    join(dir, "AndroidManifest.xml"),
    '<?xml version="1.0" encoding="utf-8"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="app.citame.fcm.config">\n  <uses-sdk android:minSdkVersion="26"/>\n</manifest>\n',
  );
  const entries = Object.entries(strings);
  await Bun.write(
    join(dir, "res/values/values.xml"),
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n${entries
      .map(
        ([name, value]) =>
          `  <string name="${name}" translatable="false">${escapeXml(value)}</string>\n`,
      )
      .join("")}</resources>\n`,
  );
  await Bun.write(
    join(dir, "R.txt"),
    entries
      .map(([name], i) => `int string ${name} 0x7f0f${i.toString(16).padStart(4, "0")}\n`)
      .join(""),
  );
  await mkdir(join(dir, "classes"), { recursive: true });
  await $`jar cf ${join(dir, "classes.jar")} -C ${join(dir, "classes")} .`.quiet();
  await rm(join(dir, "classes"), { recursive: true });
  const target = join(libs, "citame-firebase-config.aar");
  await rm(target, { force: true });
  await $`cd ${dir} && jar cfM ${target} AndroidManifest.xml R.txt classes.jar res`.quiet();
}

function androidJar(): string {
  const sdk =
    process.env.ANDROID_HOME ??
    process.env.ANDROID_SDK_ROOT ??
    join(process.env.HOME ?? "", "Android/Sdk");
  return join(sdk, "platforms/android-35/android.jar");
}

/** Compiles `android/java` against the platform and the libraries, into `citame-fcm-glue.jar`. */
async function compileGlue(files: string[], work: string) {
  const classpath: string[] = [androidJar()];
  const extracted = join(work, "classpath");
  await rm(extracted, { recursive: true, force: true });
  await mkdir(extracted, { recursive: true });
  for (const name of files) {
    if (name.endsWith(".jar")) classpath.push(join(libs, name));
    else {
      const dir = join(extracted, name);
      await mkdir(dir, { recursive: true });
      await $`cd ${dir} && unzip -q -o ${join(libs, name)} classes.jar`.quiet().nothrow();
      if (await Bun.file(join(dir, "classes.jar")).exists())
        classpath.push(join(dir, "classes.jar"));
    }
  }
  const sources = (await readdir(join(crate, "android/java"), { recursive: true }))
    .filter((f) => f.endsWith(".java"))
    .map((f) => join(crate, "android/java", f));
  const classes = join(work, "glue-classes");
  await rm(classes, { recursive: true, force: true });
  await $`javac --release 11 -nowarn -classpath ${classpath.join(":")} -d ${classes} ${sources}`;
  await $`jar cf ${join(libs, "citame-fcm-glue.jar")} -C ${classes} .`.quiet();
}

const BEGIN = "# android-libs:begin (written by scripts/android-libs.ts)";
const END = "# android-libs:end";

function librariesBlock(files: string[]): string {
  const lines = files.map((f) => `  "android/libs/${f}",`).join("\n");
  return `${BEGIN}\nlibraries = [\n${lines}\n]\n${END}`;
}

async function main() {
  const check = process.argv.includes("--check");
  const resolved = await resolve();
  const files: string[] = [];
  if (!check) await mkdir(libs, { recursive: true });
  for (const c of resolved) {
    const pom = await readPom(c);
    // A Kotlin Multiplatform library's own artifact holds metadata only: its classes are in the
    // platform's (`-android`, `-jvm`) it depends on.
    const platformPart = pom.dependencies.some(
      (d) =>
        d.group === c.group &&
        /^-(android|jvm)$/.test(d.artifact.slice(c.artifact.length)) &&
        d.artifact.startsWith(c.artifact),
    );
    // Android takes a library's `-android` part over its `-jvm` one, which defines the same classes.
    const androidPart =
      c.artifact.endsWith("-jvm") &&
      resolved.some(
        (o) => o.group === c.group && o.artifact === `${c.artifact.slice(0, -4)}-android`,
      );
    if (pom.packaging === "pom" || platformPart || androidPart) continue;
    if (check) {
      files.push(
        `${c.group}.${c.artifact}-${c.version}.${pom.packaging === "aar" ? "aar" : "jar"}`,
      );
      continue;
    }
    const name = await download(c);
    if (name) files.push(name);
  }
  const all = [...files, "citame-fcm-glue.jar", "citame-firebase-config.aar"];
  const manifest = await Bun.file(manifestPath).text();
  const start = manifest.indexOf(BEGIN);
  const end = manifest.indexOf(END);
  if (start < 0 || end < 0) throw new Error(`Cargo.toml has no ${BEGIN} … ${END} block`);
  const updated = `${manifest.slice(0, start)}${librariesBlock(all)}${manifest.slice(end + END.length)}`;
  if (check) {
    if (updated !== manifest) {
      console.error("ext/citame-fcm/Cargo.toml lists other libraries: run scripts/android-libs.ts");
      process.exit(1);
    }
    return;
  }

  const work = join(crate, "target/android-libs");
  await mkdir(work, { recursive: true });
  await compileGlue(files, work);
  const source = process.env.CITAME_GOOGLE_SERVICES_JSON?.trim();
  let strings: Record<string, string> = {};
  if (source) {
    const json = source.startsWith("{") ? source : await Bun.file(source).text();
    strings = firebaseResources(json);
    console.log(`Firebase: project ${strings.project_id}`);
  } else {
    console.warn(
      "CITAME_GOOGLE_SERVICES_JSON is not set: the package has no Firebase configuration, so push is off on Android",
    );
  }
  await writeConfigAar(strings, work);

  // Drop files of versions no longer resolved.
  const keep = new Set(all);
  for (const name of await readdir(libs)) if (!keep.has(name)) await rm(join(libs, name));
  if (updated !== manifest) await Bun.write(manifestPath, updated);
  console.log(`${all.length} Android libraries in ext/citame-fcm/android/libs`);
}

if (import.meta.main) await main();

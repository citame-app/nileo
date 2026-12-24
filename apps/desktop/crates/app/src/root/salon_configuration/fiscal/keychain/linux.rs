use super::{Bundle, Zeroizing};
use std::{
    fs::File,
    io::{Read, Write},
    os::fd::{AsRawFd, FromRawFd},
    path::Path,
    process::{Command, Stdio},
};

fn tool(path: &str) -> Command {
    let mut command = Command::new(path);
    command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .env("LC_ALL", "C.UTF-8");
    command
}

fn identities(db: &str) -> Result<Vec<String>, ()> {
    let out = tool("/usr/bin/certutil")
        .args(["-L", "-d", db])
        .output()
        .map_err(|_| ())?;
    if !out.status.success() {
        return Err(());
    }
    let text = String::from_utf8(out.stdout).map_err(|_| ())?;
    Ok(text
        .lines()
        .filter_map(|line| {
            let (name, flags) = line.trim_end().rsplit_once(' ')?;
            let name = name.trim_end();
            (flags.contains('u')
                && flags.matches(',').count() == 2
                && !name.is_empty()
                && !name.chars().any(char::is_control))
            .then(|| name.to_owned())
        })
        .collect())
}

fn export(db: &str, name: &str) -> Result<Bundle, ()> {
    // NSS requires a path. Give it a reference to anonymous RAM, never a disk file.
    let fd = unsafe { libc::memfd_create(c"nileo".as_ptr(), libc::MFD_CLOEXEC) };
    if fd < 0 {
        return Err(());
    }
    // SAFETY: memfd_create returned a new descriptor owned by this function.
    let file = unsafe { File::from_raw_fd(fd) };
    let path = format!("/proc/{}/fd/{}", std::process::id(), file.as_raw_fd());
    let mut password = Zeroizing::new([0u8; 64]);
    let mut random = Zeroizing::new([0u8; 32]);
    File::open("/dev/urandom")
        .and_then(|mut source| source.read_exact(&mut *random))
        .map_err(|_| ())?;
    for (i, b) in random.iter().enumerate() {
        password[2 * i] = b"0123456789abcdef"[(b >> 4) as usize];
        password[2 * i + 1] = b"0123456789abcdef"[(b & 15) as usize];
    }
    let mut child = tool("/usr/bin/pk12util")
        .args([
            "-d",
            db,
            "-n",
            name,
            "-o",
            &path,
            "-k",
            "/dev/null",
            "-w",
            "/dev/stdin",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .map_err(|_| ())?;
    let mut input = child.stdin.take().ok_or(())?;
    let sent = input
        .write_all(&password[..])
        .and_then(|_| input.write_all(b"\n"));
    drop(input);
    if !child.wait().map_err(|_| ())?.success() || sent.is_err() {
        return Err(());
    }
    let len = file.metadata().map_err(|_| ())?.len();
    if !(1..=262144).contains(&len) {
        return Err(());
    }
    let mut bytes = Zeroizing::new(vec![0; len as usize]);
    (&file).read_exact(&mut bytes).map_err(|_| ())?;
    Ok(Bundle { bytes, password })
}

pub(in super::super) fn available() -> bool {
    ["zenity", "certutil", "pk12util", "openssl"]
        .iter()
        .all(|bin| Path::new("/usr/bin").join(bin).is_file())
        && entries().is_ok_and(|items| !items.is_empty())
}

fn compatible(db: &str, name: &str) -> bool {
    let Ok(cert) = tool("/usr/bin/certutil")
        .args(["-L", "-d", db, "-n", name, "-r"])
        .stdout(Stdio::piped())
        .spawn()
    else {
        return false;
    };
    let mut cert = cert;
    let Some(output) = cert.stdout.take() else {
        return false;
    };
    let details = tool("/usr/bin/openssl")
        .args([
            "x509",
            "-inform",
            "DER",
            "-noout",
            "-text",
            "-checkend",
            "0",
        ])
        .stdin(output)
        .output();
    if !cert.wait().is_ok_and(|status| status.success()) {
        return false;
    }
    details.is_ok_and(|out| {
        let text = String::from_utf8_lossy(&out.stdout);
        out.status.success()
            && text.contains("Public Key Algorithm: rsaEncryption")
            && !text.contains("CA:TRUE")
            && text
                .split_once("Public-Key: (")
                .and_then(|(_, v)| v.split_whitespace().next())
                .and_then(|bits| bits.parse::<u32>().ok())
                .is_some_and(|bits| bits >= 2048)
    })
}

fn entries() -> Result<Vec<(String, String, &'static str)>, ()> {
    let home = std::env::var("HOME").map_err(|_| ())?;
    let mut entries = Vec::new();
    for dir in [".pki/nssdb", ".local/share/pki/nssdb"] {
        let path = Path::new(&home).join(dir);
        if !path.join("cert9.db").is_file() {
            continue;
        }
        let db = format!("sql:{}", path.display());
        for name in identities(&db).unwrap_or_default() {
            if !compatible(&db, &name) {
                continue;
            }
            entries.push((db.clone(), name, dir));
        }
    }
    Ok(entries)
}

pub(in super::super) fn choose(
    destination: &str,
    spanish: bool,
    replacing: bool,
) -> Result<Option<Bundle>, ()> {
    let entries = entries()?;
    if entries.is_empty() {
        return Err(());
    }
    let mut picker = tool("/usr/bin/zenity");
    picker.args([
        "--list",
        "--title=Nileo",
        "--column=ID",
        "--hide-column=1",
        "--print-column=1",
        if spanish {
            "--column=Certificado"
        } else {
            "--column=Certificate"
        },
        "--column=NSS",
        "--width=620",
        "--height=360",
        "--",
    ]);
    for (i, (_, name, dir)) in entries.iter().enumerate() {
        picker.arg(i.to_string()).arg(name).arg(dir);
    }
    let out = picker.output().map_err(|_| ())?;
    if out.status.code() == Some(1) {
        return Ok(None);
    }
    if !out.status.success() {
        return Err(());
    }
    let index = std::str::from_utf8(&out.stdout)
        .map_err(|_| ())?
        .trim()
        .parse::<usize>()
        .map_err(|_| ())?;
    let (db, name, _) = entries.get(index).ok_or(())?;
    let warning = if spanish {
        "Se copiarán el certificado y su clave privada al servidor para facturar incluso con este equipo apagado."
    } else {
        "The certificate and private key will be copied to the server for invoicing even when this computer is off."
    };
    let replace = match (replacing, spanish) {
        (true, true) => " Se sustituirá el certificado actual.",
        (true, false) => " This replaces the current certificate.",
        _ => "",
    };
    let status = tool("/usr/bin/zenity")
        .args([
            "--question",
            "--title=Nileo",
            "--no-markup",
            "--default-cancel",
            if spanish {
                "--ok-label=Copiar al servidor"
            } else {
                "--ok-label=Copy to server"
            },
        ])
        .arg(format!(
            "--text={warning}{replace}\n\n{destination}\n\n{name}"
        ))
        .status()
        .map_err(|_| ())?;
    match status.code() {
        Some(0) => export(db, name).map(Some),
        Some(1) => Ok(None),
        _ => Err(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fiscal_nss_roundtrip() {
        if !["certutil", "pk12util", "openssl"]
            .iter()
            .all(|bin| Path::new("/usr/bin").join(bin).exists())
        {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let db = format!("sql:{}", dir.path().display());
        let run = |args: &[&str]| {
            assert!(
                tool("/usr/bin/certutil")
                    .args(["-d", &db])
                    .args(args)
                    .status()
                    .unwrap()
                    .success()
            )
        };
        run(&["-N", "--empty-password"]);
        let noise = dir.path().join("noise");
        std::fs::write(&noise, [42; 128]).unwrap();
        run(&[
            "-S",
            "-x",
            "-n",
            "Test Nileo",
            "-s",
            "CN=Test",
            "-t",
            "u,u,u",
            "-k",
            "rsa",
            "-g",
            "2048",
            "-Z",
            "SHA256",
            "-z",
            noise.to_str().unwrap(),
            "-m",
            "1000",
            "-v",
            "1",
        ]);
        assert_eq!(identities(&db).unwrap(), ["Test Nileo"]);
        assert!(compatible(&db, "Test Nileo"));
        let bundle = export(&db, "Test Nileo").unwrap();
        let mut child = tool("/usr/bin/openssl")
            .args(["pkcs12", "-noout", "-passin", "stdin"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        writeln!(input, "{}", bundle.password().unwrap()).unwrap();
        input.write_all(&bundle.bytes).unwrap();
        drop(input);
        assert!(child.wait().unwrap().success());
    }
}

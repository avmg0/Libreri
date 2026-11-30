//! ONNX Runtime (MIT, Microsoft), which runs the voices. It is downloaded
//! with the first voice rather than built into Libreri, so the app stays
//! small for people who never use natural voices.

use crate::fetch::{self, Get};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::OnceLock;

/// The release used: the newest with builds for Intel Macs too.
pub const VERSION: &str = "1.23.2";

/// Microsoft's Python packages on PyPI, which carry the same library as
/// its GitHub releases (no longer reachable) and stay there for good: the
/// address, its SHA-256, and the library inside. No Python is involved;
/// only the library is taken out.
const PYPI: &str = "https://files.pythonhosted.org/packages";

/// PyPI has no build for Windows on Arm. Its library is taken out of
/// Microsoft's NuGet package (`Microsoft.ML.OnnxRuntime`) by the
/// "ONNX Runtime for Windows on Arm" workflow and kept on Libreri's own
/// release of that name, as the plain DLL.
const OWN: &str = "https://github.com/avmg0/Libreri/releases/download/onnxruntime-1.23.2";

/// The SHA-256 of that DLL, from the workflow's summary. Empty until the
/// workflow has run once; until then the download is not offered.
const WIN_ARM64_SHA256: &str = "";

/// The package for this computer: address, SHA-256 and library name.
fn package() -> Option<(String, &'static str, &'static str)> {
    let (path, sha, lib) = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        (
            "1b/9e/f748cd64161213adeef83d0cb16cb8ace1e62fa501033acdd9f9341fff57/onnxruntime-1.23.2-cp312-cp312-macosx_13_0_arm64.whl",
            "b8f029a6b98d3cf5be564d52802bb50a8489ab73409fa9db0bf583eabb7c2321",
            "libonnxruntime.1.23.2.dylib",
        )
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        (
            "91/9d/a81aafd899b900101988ead7fb14974c8a58695338ab6a0f3d6b0100f30b/onnxruntime-1.23.2-cp312-cp312-macosx_13_0_x86_64.whl",
            "218295a8acae83905f6f1aed8cacb8e3eb3bd7513a13fe4ba3b2664a19fc4a6b",
            "libonnxruntime.1.23.2.dylib",
        )
    } else if cfg!(all(windows, target_arch = "aarch64")) {
        if WIN_ARM64_SHA256.is_empty() {
            return None;
        }
        let url = std::env::var("LIBRERI_ORT_URL")
            .unwrap_or_else(|_| format!("{OWN}/onnxruntime-1.23.2-win-arm64.dll"));
        return Some((url, WIN_ARM64_SHA256, "onnxruntime.dll"));
    } else if cfg!(all(windows, target_arch = "x86_64")) {
        (
            "c0/b4/569d298f9fc4d286c11c45e85d9ffa9e877af12ace98af8cab52396e8f46/onnxruntime-1.23.2-cp312-cp312-win_amd64.whl",
            "25de5214923ce941a3523739d34a520aac30f21e631de53bba9174dc9c004435",
            "onnxruntime.dll",
        )
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        (
            "ef/88/9cc25d2bafe6bc0d4d3c1db3ade98196d5b355c0b273e6a5dc09c5d5d0d5/onnxruntime-1.23.2-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl",
            "0f9b4ae77f8e3c9bee50c27bc1beede83f786fe1d52e99ac85aa8d65a01e9b77",
            "libonnxruntime.so.1.23.2",
        )
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        (
            "3c/35/4e40f2fba272a6698d62be2cd21ddc3675edfc1a4b9ddefcc4648f115315/onnxruntime-1.23.2-cp312-cp312-manylinux_2_27_aarch64.manylinux_2_28_aarch64.whl",
            "76ff670550dc23e58ea9bc53b5149b99a44e63b34b524f7b8547469aaa0dcb8c",
            "libonnxruntime.so.1.23.2",
        )
    } else {
        return None;
    };
    let url = std::env::var("LIBRERI_ORT_URL").unwrap_or_else(|_| format!("{PYPI}/{path}"));
    Some((url, sha, lib))
}

fn folder(dir: &Path) -> PathBuf {
    dir.join("runtime")
}

/// The library, once downloaded (or `LIBRERI_ORT_LIB` for tests).
pub fn library(dir: &Path) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("LIBRERI_ORT_LIB") {
        return Some(PathBuf::from(p));
    }
    let (_, _, lib) = package()?;
    let p = folder(dir).join(lib);
    p.is_file().then_some(p)
}

/// About how much the download is, in bytes.
pub fn size() -> u64 {
    if cfg!(windows) {
        13_500_000
    } else if cfg!(target_os = "macos") {
        19_000_000
    } else {
        17_000_000
    }
}

/// Downloads the runtime unless it is here.
pub fn ensure(
    dir: &Path,
    cancel: &AtomicBool,
    progress: impl FnMut(u64, u64),
) -> Result<(), String> {
    if library(dir).is_some() {
        return Ok(());
    }
    let (url, sha, lib) = package().ok_or("natural voices are not offered on this system")?;
    let root = folder(dir);
    // A wheel (a zip with the library in it), or the plain library.
    let plain = !url.ends_with(".whl");
    let archive = root.join(if plain {
        "onnxruntime.download"
    } else {
        "onnxruntime.whl"
    });
    fetch::files(
        &[Get {
            url,
            to: archive.clone(),
        }],
        size(),
        cancel,
        progress,
    )?;
    let checked = sha256(&archive).and_then(|sum| {
        if std::env::var_os("LIBRERI_ORT_URL").is_none() && sum != sha {
            Err("the ONNX Runtime download was not the expected file".into())
        } else if plain {
            std::fs::read(&archive).map_err(|e| e.to_string())
        } else {
            extract(&archive, lib)
        }
    });
    let bytes = checked.inspect_err(|_| {
        let _ = std::fs::remove_file(&archive);
    })?;
    let tmp = root.join(format!(".{lib}.part"));
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, root.join(lib)).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&archive);
    Ok(())
}

fn sha256(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    std::io::copy(&mut file, &mut hash).map_err(|e| e.to_string())?;
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// The library file out of the package (a wheel, which is a zip).
fn extract(archive: &Path, lib: &str) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(archive).map_err(|e| e.to_string())?;
    let mut z = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    for i in 0..z.len() {
        let mut f = z.by_index(i).map_err(|e| e.to_string())?;
        if f.name().ends_with(&format!("/{lib}")) {
            let mut out = Vec::new();
            f.read_to_end(&mut out).map_err(|e| e.to_string())?;
            return Ok(out);
        }
    }
    Err("the ONNX Runtime download did not have its library".into())
}

/// Removes the runtime (when no voice is left).
pub fn remove(dir: &Path) -> Result<(), String> {
    fetch::remove_dir(&folder(dir))
}

static LOADED: OnceLock<Result<(), String>> = OnceLock::new();

/// Loads the runtime once for the whole app.
pub fn load(dir: &Path) -> Result<(), String> {
    LOADED
        .get_or_init(|| {
            let lib = library(dir).ok_or("ONNX Runtime is not downloaded")?;
            let builder = ort::init_from(&lib).map_err(|e| {
                // The system's reason (wrong kind of computer, a damaged
                // file, a signing rule) is in the error's source.
                let mut msg = format!("ONNX Runtime could not be loaded: {e}");
                let mut cause = std::error::Error::source(&e);
                while let Some(c) = cause {
                    msg.push_str(&format!(" ({c})"));
                    cause = c.source();
                }
                // A file that cannot be loaded is not kept, so downloading
                // the voice again fetches a fresh one.
                if lib.starts_with(folder(dir)) {
                    let _ = std::fs::remove_file(&lib);
                }
                msg
            })?;
            builder.with_name("libreri-voices").commit();
            Ok(())
        })
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_this_computer() {
        let (url, sha, lib) = package().unwrap();
        assert!(url.starts_with(PYPI) && url.contains(VERSION) && url.ends_with(".whl"));
        assert_eq!(sha.len(), 64);
        assert!(lib.contains("onnxruntime"));
    }

    #[test]
    fn takes_the_library_out_of_a_wheel() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r.whl");
        let mut z = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        z.start_file(
            "onnxruntime/capi/libx.so",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        z.write_all(b"abc").unwrap();
        z.finish().unwrap();
        assert_eq!(extract(&path, "libx.so").unwrap(), b"abc");
        assert!(extract(&path, "liby.so").is_err());
        assert_eq!(sha256(&path).unwrap().len(), 64);
    }

    /// With the network: `LIBRERI_TEST_ORT=1 cargo test -p libreri-voices runtime::tests::real`.
    #[test]
    fn real() {
        if std::env::var_os("LIBRERI_TEST_ORT").is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        ensure(dir.path(), &AtomicBool::new(false), |_, _| {}).unwrap();
        assert!(library(dir.path()).is_some());
        load(dir.path()).unwrap();
    }
}

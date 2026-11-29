//! Whisper models: which exist, which are downloaded (per computer, in
//! the app's data folder), downloading and removing them.

use libreri_helpers::download;
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

/// Where models come from; `{name}` is the file name.
const SOURCE: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/{name}";

/// A model Libreri offers.
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    /// About how big the download is, in MB.
    pub size_mb: u32,
    pub description: String,
    /// Offered first; the bigger ones are in "More models".
    pub recommended: bool,
    pub downloaded: bool,
}

struct Known {
    id: &'static str,
    file: &'static str,
    name: &'static str,
    size_mb: u32,
    description: &'static str,
    recommended: bool,
}

const KNOWN: &[Known] = &[
    Known {
        id: "tiny",
        file: "ggml-tiny.bin",
        name: "Tiny",
        size_mb: 75,
        description:
            "Fastest; good enough for dictating notes and finding your place in audiobooks.",
        recommended: true,
    },
    Known {
        id: "small",
        file: "ggml-small.bin",
        name: "Small",
        size_mb: 466,
        description: "Much more accurate; a little slower. A good default on most computers.",
        recommended: true,
    },
    Known {
        id: "medium",
        file: "ggml-medium.bin",
        name: "Medium",
        size_mb: 1500,
        description:
            "More accurate still, for difficult recordings and accents. Needs a fast computer.",
        recommended: false,
    },
    Known {
        id: "large-v3-turbo",
        file: "ggml-large-v3-turbo.bin",
        name: "Large (turbo)",
        size_mb: 1620,
        description:
            "The most accurate. Best on computers with a strong graphics chip (Apple silicon).",
        recommended: false,
    },
];

fn known(id: &str) -> Option<&'static Known> {
    KNOWN.iter().find(|k| k.id == id)
}

/// The file of a downloaded model, if it is there.
pub fn model_path(dir: &Path, id: &str) -> Option<PathBuf> {
    let k = known(id)?;
    let p = dir.join(k.file);
    p.is_file().then_some(p)
}

/// Every model, and whether it is downloaded.
pub fn models(dir: &Path) -> Vec<ModelInfo> {
    KNOWN
        .iter()
        .map(|k| ModelInfo {
            id: k.id.to_owned(),
            name: k.name.to_owned(),
            size_mb: k.size_mb,
            description: k.description.to_owned(),
            recommended: k.recommended,
            downloaded: dir.join(k.file).is_file(),
        })
        .collect()
}

/// Where a model is downloaded to before it is checked.
fn staging(dir: &Path, k: &Known) -> PathBuf {
    dir.join(format!(".{}.download", k.file))
}

/// Downloads a model. `progress` gets bytes so far and the total when
/// known; `cancel` stops it. A download stopped part-way goes on from
/// where it was the next time.
pub fn download(
    dir: &Path,
    id: &str,
    cancel: &AtomicBool,
    progress: impl FnMut(u64, Option<u64>),
) -> Result<PathBuf, String> {
    let k = known(id).ok_or("unknown model")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let url = std::env::var("LIBRERI_WHISPER_URL")
        .unwrap_or_else(|_| SOURCE.to_owned())
        .replace("{name}", k.file);
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_recv_body(Some(download::BODY_LIMIT))
        .max_redirects(8)
        .build()
        .into();
    let tmp = staging(dir, k);
    let size = download::fetch_file(&agent, &url, &tmp, 4 << 30, Some(cancel), progress)?;
    // ggml model files start with "lmgg" (0x67676d6c, little-endian).
    let mut head = [0u8; 4];
    let ok = std::fs::File::open(&tmp)
        .and_then(|mut f| f.read_exact(&mut head))
        .is_ok();
    if !ok || &head != b"lmgg" || size < 1_000_000 {
        let _ = std::fs::remove_file(&tmp);
        return Err("the download was not a speech model".into());
    }
    let dest = dir.join(k.file);
    std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
    Ok(dest)
}

/// Removes a downloaded model, and any part of one.
pub fn remove(dir: &Path, id: &str) -> Result<(), String> {
    let k = known(id).ok_or("unknown model")?;
    download::discard_part(&staging(dir, k));
    let _ = std::fs::remove_file(staging(dir, k));
    match std::fs::remove_file(dir.join(k.file)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_removes_models() {
        let dir = tempfile::tempdir().unwrap();
        assert!(models(dir.path()).iter().all(|m| !m.downloaded));
        std::fs::write(dir.path().join("ggml-tiny.bin"), b"lmgg").unwrap();
        let list = models(dir.path());
        assert!(list.iter().find(|m| m.id == "tiny").unwrap().downloaded);
        assert_eq!(list.iter().filter(|m| m.recommended).count(), 2);
        assert!(model_path(dir.path(), "tiny").is_some());
        remove(dir.path(), "tiny").unwrap();
        assert!(model_path(dir.path(), "tiny").is_none());
        assert!(remove(dir.path(), "nope").is_err());
    }
}

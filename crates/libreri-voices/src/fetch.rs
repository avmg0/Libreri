//! Downloads with progress, cancelling and resuming.

use libreri_helpers::download;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

pub(crate) fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_recv_body(Some(download::BODY_LIMIT))
        .max_redirects(8)
        .build()
        .into()
}

fn http_error(e: ureq::Error, what: &str) -> String {
    match e {
        ureq::Error::StatusCode(c) => format!("the download of {what} failed (HTTP {c})"),
        ureq::Error::HostNotFound => "the download failed; check the internet connection".into(),
        other => format!("the download failed: {other}"),
    }
}

/// A small file (a list or a note), as text.
pub(crate) fn text(url: &str) -> Result<String, String> {
    agent()
        .get(url)
        .call()
        .map_err(|e| http_error(e, url))?
        .into_body()
        .read_to_string()
        .map_err(|e| format!("the download failed: {e}"))
}

/// One file to fetch.
pub(crate) struct Get {
    pub url: String,
    pub to: PathBuf,
}

/// Fetches `files` one after another. `progress` gets bytes so far and
/// about how many in all (`total`, or more once known). Files already here
/// whole are kept, and a file stopped part-way goes on from where it was
/// (see [`download::fetch_file`]).
pub(crate) fn files(
    files: &[Get],
    total: u64,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<(), String> {
    let agent = agent();
    let mut done = 0u64;
    for f in files {
        if let Ok(meta) = std::fs::metadata(&f.to) {
            done += meta.len();
            progress(done, total.max(done));
            continue;
        }
        let size = download::fetch_file(&agent, &f.url, &f.to, 4 << 30, Some(cancel), |d, _| {
            progress(done + d, total.max(done + d));
        })?;
        done += size;
    }
    Ok(())
}

/// Removes a folder; a missing one is fine.
pub(crate) fn remove_dir(dir: &Path) -> Result<(), String> {
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

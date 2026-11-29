//! Reading large downloads without giving up on slow connections.
//!
//! ureq's body timeout is a budget for the whole body, so a large file on a
//! slow connection fails part-way even though bytes keep arriving. Instead,
//! downloads set only a very generous overall limit ([`BODY_LIMIT`]) and
//! read through a [`StallReader`], which gives up when no bytes arrive for a
//! while ([`STALL`]) and stops promptly when cancelled.
//!
//! [`fetch_file`] goes on where it stopped: what has arrived is kept beside
//! the file as `.<name>.part`, and the next try (after a dropped connection,
//! a cancel, or quitting Libreri) asks the server only for the rest, with an
//! HTTP range request. The server's ETag or date makes sure the rest belongs
//! to the same file; if the file changed, the download starts again.

use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

/// How long a download may go without receiving any bytes.
pub const STALL: Duration = Duration::from_secs(60);

/// A last-resort limit for a whole body, so a connection that hangs for
/// ever is eventually closed. Far longer than any real download takes.
pub const BODY_LIMIT: Duration = Duration::from_secs(12 * 60 * 60);

/// How often a waiting read looks at the cancel flag.
const POLL: Duration = Duration::from_millis(250);

/// Size of the pieces read on the helper thread.
const CHUNK: usize = 256 * 1024;

/// Reads another reader on a helper thread, so that a read can give up when
/// nothing arrives for `stall`, or when `cancel` is set. Giving up returns
/// an error: [`io::ErrorKind::TimedOut`] for a stall, and
/// an error with the message "cancelled" for cancelling (see
/// [`is_cancelled`]; not `Interrupted`, which readers retry).
///
/// The helper thread ends when the reader is dropped and its next read
/// returns (the connection's overall limit makes sure it does).
pub struct StallReader<'a> {
    rx: Receiver<io::Result<Vec<u8>>>,
    piece: Vec<u8>,
    at: usize,
    stall: Duration,
    cancel: Option<&'a AtomicBool>,
    ended: bool,
}

impl<'a> StallReader<'a> {
    pub fn new<R: Read + Send + 'static>(
        mut inner: R,
        stall: Duration,
        cancel: Option<&'a AtomicBool>,
    ) -> Self {
        // A few pieces in flight at most, so memory stays small.
        let (tx, rx) = mpsc::sync_channel(4);
        let spawned = std::thread::Builder::new()
            .name("libreri-download".into())
            .spawn(move || loop {
                let mut buf = vec![0u8; CHUNK];
                match inner.read(&mut buf) {
                    Ok(0) => {
                        let _ = tx.send(Ok(Vec::new()));
                        return;
                    }
                    Ok(n) => {
                        buf.truncate(n);
                        if tx.send(Ok(buf)).is_err() {
                            return; // the reader was dropped
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        let _ = tx.send(Err(e));
                        return;
                    }
                }
            });
        let (rx, ended) = match spawned {
            Ok(_) => (rx, false),
            Err(e) => {
                // No thread: report the failure on the first read.
                let (tx, rx) = mpsc::sync_channel(1);
                let _ = tx.send(Err(e));
                (rx, false)
            }
        };
        Self {
            rx,
            piece: Vec::new(),
            at: 0,
            stall,
            cancel,
            ended,
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.is_some_and(|c| c.load(Ordering::SeqCst))
    }
}

/// Whether a read error means the download was cancelled.
pub fn is_cancelled(e: &io::Error) -> bool {
    e.kind() == io::ErrorKind::Other && e.to_string() == "cancelled"
}

impl Read for StallReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let since = Instant::now();
        while self.at >= self.piece.len() {
            if self.ended {
                return Ok(0);
            }
            if self.cancelled() {
                return Err(io::Error::other("cancelled"));
            }
            let left = self.stall.saturating_sub(since.elapsed());
            if left.is_zero() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!(
                        "nothing was received for {} seconds",
                        self.stall.as_secs().max(1)
                    ),
                ));
            }
            match self.rx.recv_timeout(left.min(POLL)) {
                Ok(Ok(piece)) if piece.is_empty() => self.ended = true,
                Ok(Ok(piece)) => {
                    self.piece = piece;
                    self.at = 0;
                }
                Ok(Err(e)) => {
                    self.ended = true;
                    return Err(e);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    self.ended = true;
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "the download ended unexpectedly",
                    ));
                }
            }
        }
        let n = buf.len().min(self.piece.len() - self.at);
        buf[..n].copy_from_slice(&self.piece[self.at..self.at + n]);
        self.at += n;
        Ok(n)
    }
}

/// How many times a dropped download is picked up again by itself before
/// giving up (the part is kept, so a later try still goes on from there).
const RETRIES: u32 = 5;

/// The `.part` file and its notes for a download to `dest`.
fn part_paths(dest: &Path) -> (PathBuf, PathBuf) {
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let folder = dest.parent().unwrap_or(Path::new("."));
    (
        folder.join(format!(".{name}.part")),
        folder.join(format!(".{name}.part.info")),
    )
}

/// What is known about a part: where it came from, the server's version of
/// the file (ETag or date), and its full size.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct PartInfo {
    url: String,
    validator: String,
    total: Option<u64>,
}

impl PartInfo {
    fn read(path: &Path) -> Option<Self> {
        let text = std::fs::read_to_string(path).ok()?;
        let mut lines = text.lines();
        Some(Self {
            url: lines.next()?.to_owned(),
            validator: lines.next().unwrap_or_default().to_owned(),
            total: lines.next().and_then(|t| t.parse().ok()),
        })
    }

    fn write(&self, path: &Path) -> io::Result<()> {
        let total = self.total.map(|t| t.to_string()).unwrap_or_default();
        std::fs::write(
            path,
            format!("{}\n{}\n{}\n", self.url, self.validator, total),
        )
    }
}

/// Throws away a download's kept part (when the user removes the item or
/// starts over).
pub fn discard_part(dest: &Path) {
    let (part, info) = part_paths(dest);
    let _ = std::fs::remove_file(part);
    let _ = std::fs::remove_file(info);
}

/// Bytes of `dest` already downloaded and kept from an earlier try.
pub fn part_size(dest: &Path) -> u64 {
    std::fs::metadata(part_paths(dest).0).map_or(0, |m| m.len())
}

fn header(res: &ureq::http::Response<ureq::Body>, name: &str) -> Option<String> {
    res.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
}

/// `bytes 100-199/1000` → (100, Some(1000)).
fn content_range(value: &str) -> Option<(u64, Option<u64>)> {
    let rest = value.trim().strip_prefix("bytes")?.trim();
    let (range, total) = rest.split_once('/')?;
    let start = range.split_once('-')?.0.trim().parse().ok()?;
    Some((start, total.trim().parse().ok()))
}

/// Why one try stopped.
enum Stop {
    /// Worth trying again from where it got to.
    Dropped(String),
    /// Not worth trying again (an HTTP error, a full disk, cancelled).
    Final(String),
}

/// Downloads `url` into `dest`, going on from a part kept by an earlier try
/// when the server allows it, and picking up dropped connections by itself.
/// `progress` gets the bytes so far (kept ones included) and the size when
/// known. A cancel or a failure keeps the part for next time; the file
/// appears at `dest` only when it is whole. Errors are written for people;
/// a cancel is the error "cancelled".
pub fn fetch_file(
    agent: &ureq::Agent,
    url: &str,
    dest: &Path,
    max_bytes: u64,
    cancel: Option<&AtomicBool>,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<u64, String> {
    let folder = dest.parent().ok_or("bad path")?;
    std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    let (part, info_path) = part_paths(dest);
    let cancelled = || cancel.is_some_and(|c| c.load(Ordering::SeqCst));
    let mut attempt = 0;
    loop {
        if cancelled() {
            return Err("cancelled".into());
        }
        match fetch_once(
            agent,
            url,
            &part,
            &info_path,
            max_bytes,
            cancel,
            &mut progress,
        ) {
            Ok(size) => {
                std::fs::rename(&part, dest).map_err(|e| e.to_string())?;
                let _ = std::fs::remove_file(&info_path);
                return Ok(size);
            }
            Err(Stop::Final(msg)) => return Err(msg),
            Err(Stop::Dropped(msg)) => {
                attempt += 1;
                if attempt > RETRIES {
                    return Err(format!(
                        "the download stopped: {msg}. What has arrived is kept; try again to go on from there"
                    ));
                }
                // Wait a little longer each time (1, 2, 4, 8, 16 s).
                let wait = Instant::now() + Duration::from_secs(1 << (attempt - 1));
                while Instant::now() < wait {
                    if cancelled() {
                        return Err("cancelled".into());
                    }
                    std::thread::sleep(POLL);
                }
            }
        }
    }
}

fn describe(e: ureq::Error) -> Stop {
    match e {
        ureq::Error::StatusCode(c) if (500..600).contains(&c) || c == 429 => {
            Stop::Dropped(format!("the server is busy (HTTP {c})"))
        }
        ureq::Error::StatusCode(c) => Stop::Final(format!("the download failed (HTTP {c})")),
        ureq::Error::HostNotFound => {
            Stop::Dropped("the internet connection seems to be off".into())
        }
        other => Stop::Dropped(other.to_string()),
    }
}

fn fetch_once(
    agent: &ureq::Agent,
    url: &str,
    part: &Path,
    info_path: &Path,
    max_bytes: u64,
    cancel: Option<&AtomicBool>,
    progress: &mut impl FnMut(u64, Option<u64>),
) -> Result<u64, Stop> {
    // What is already here, if it is a part of this same download.
    let known = PartInfo::read(info_path).filter(|i| i.url == url);
    let mut have = match &known {
        Some(_) => std::fs::metadata(part).map_or(0, |m| m.len()),
        None => 0,
    };
    if known.is_none() {
        let _ = std::fs::remove_file(part);
    }
    if let (Some(i), true) = (&known, have > 0) {
        if i.total == Some(have) {
            return Ok(have); // it had all arrived; only the last step was missed
        }
    }
    let mut req = agent.get(url).header("Accept-Encoding", "identity");
    if have > 0 {
        req = req.header("Range", format!("bytes={have}-"));
        if let Some(v) = known
            .as_ref()
            .map(|i| i.validator.as_str())
            .filter(|v| !v.is_empty())
        {
            req = req.header("If-Range", v);
        }
    }
    let res = match req.call() {
        Ok(res) => res,
        Err(ureq::Error::StatusCode(416)) if have > 0 => {
            // The kept part does not fit the file on the server: start again.
            let _ = std::fs::remove_file(part);
            let _ = std::fs::remove_file(info_path);
            return Err(Stop::Dropped("the file changed on the server".into()));
        }
        Err(e) => return Err(describe(e)),
    };
    let status = res.status().as_u16();
    let length: Option<u64> = header(&res, "content-length").and_then(|v| v.parse().ok());
    let total = if status == 206 {
        match header(&res, "content-range").and_then(|v| content_range(&v)) {
            Some((start, total)) if start == have => total.or(length.map(|l| l + have)),
            _ => {
                // Not the piece asked for: start again from nothing.
                let _ = std::fs::remove_file(part);
                let _ = std::fs::remove_file(info_path);
                return Err(Stop::Dropped("the server sent the wrong part".into()));
            }
        }
    } else {
        // The whole file (the server does not do ranges, or it changed).
        have = 0;
        length
    };
    if total.is_some_and(|t| t > max_bytes) {
        return Err(Stop::Final("the download is larger than expected".into()));
    }
    // Strong ETags only (If-Range does not accept weak ones), else the date.
    let validator = header(&res, "etag")
        .filter(|e| !e.starts_with("W/"))
        .or_else(|| header(&res, "last-modified"))
        .unwrap_or_default();
    PartInfo {
        url: url.to_owned(),
        validator,
        total,
    }
    .write(info_path)
    .map_err(|e| Stop::Final(e.to_string()))?;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(have == 0)
        .open(part)
        .map_err(|e| Stop::Final(e.to_string()))?;
    file.seek(io::SeekFrom::Start(have))
        .map_err(|e| Stop::Final(e.to_string()))?;
    file.set_len(have).map_err(|e| Stop::Final(e.to_string()))?;
    progress(have, total);
    let body = res
        .into_body()
        .into_with_config()
        .limit(max_bytes.saturating_sub(have).max(1))
        .reader();
    let mut reader = StallReader::new(body, STALL, cancel);
    let mut buf = vec![0u8; CHUNK];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(n) => n,
            Err(e) if is_cancelled(&e) => {
                let _ = file.flush();
                return Err(Stop::Final("cancelled".into()));
            }
            Err(e) => {
                let _ = file.flush();
                return Err(Stop::Dropped(e.to_string()));
            }
        };
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])
            .map_err(|e| Stop::Final(format!("could not save the download: {e}")))?;
        have += n as u64;
        progress(have, total);
    }
    file.sync_all().map_err(|e| Stop::Final(e.to_string()))?;
    match total {
        Some(t) if have < t => Err(Stop::Dropped("the connection closed early".into())),
        Some(t) if have > t => {
            let _ = std::fs::remove_file(part);
            let _ = std::fs::remove_file(info_path);
            Err(Stop::Final(
                "the download was larger than the server said".into(),
            ))
        }
        _ if have == 0 => Err(Stop::Final("the download was empty".into())),
        _ => Ok(have),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Gives some bytes, then blocks until told to go on.
    struct Slow {
        first: Option<Vec<u8>>,
        gate: Receiver<()>,
    }

    impl Read for Slow {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if let Some(first) = self.first.take() {
                buf[..first.len()].copy_from_slice(&first);
                return Ok(first.len());
            }
            let _ = self.gate.recv_timeout(Duration::from_secs(10));
            Ok(0)
        }
    }

    #[test]
    fn reads_everything_from_a_steady_source() {
        let data: Vec<u8> = (0..1_000_000u32).map(|i| i as u8).collect();
        let mut r = StallReader::new(io::Cursor::new(data.clone()), STALL, None);
        let mut out = Vec::new();
        r.read_to_end(&mut out).unwrap();
        assert_eq!(out, data);
    }

    #[test]
    fn gives_up_when_nothing_arrives() {
        let (_keep, gate) = mpsc::channel();
        let slow = Slow {
            first: Some(b"abc".to_vec()),
            gate,
        };
        let mut r = StallReader::new(slow, Duration::from_millis(300), None);
        let mut buf = [0u8; 16];
        assert_eq!(r.read(&mut buf).unwrap(), 3);
        let started = Instant::now();
        let e = r.read(&mut buf).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn stops_promptly_when_cancelled() {
        let (_keep, gate) = mpsc::channel();
        let slow = Slow { first: None, gate };
        let cancel = AtomicBool::new(false);
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(100));
                cancel.store(true, Ordering::SeqCst);
            });
            let mut r = StallReader::new(slow, STALL, Some(&cancel));
            let started = Instant::now();
            let e = r.read(&mut [0u8; 16]).unwrap_err();
            assert!(is_cancelled(&e));
            assert!(started.elapsed() < Duration::from_secs(5));
        });
    }

    /// A small HTTP server for `data` that understands ranges. `cut` makes
    /// the first answer stop after that many bytes; `ranges: false` makes it
    /// always send the whole file. Returns its address and the requests seen.
    fn server(
        data: Vec<u8>,
        etag: &'static str,
        cut: Option<usize>,
        ranges: bool,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use std::io::{BufRead, BufReader};
        use std::sync::{Arc, Mutex};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = format!("http://{}/file.bin", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            let mut cut = cut;
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut head = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    head.push_str(&line);
                }
                let lower = head.to_lowercase();
                log.lock().unwrap().push(lower.clone());
                let start = lower
                    .lines()
                    .find_map(|l| l.strip_prefix("range: bytes="))
                    .and_then(|r| r.trim().trim_end_matches('-').parse::<usize>().ok());
                let matches = lower
                    .lines()
                    .find_map(|l| l.strip_prefix("if-range: "))
                    .is_none_or(|v| v.trim() == etag.to_lowercase());
                let start = start.filter(|_| ranges && matches);
                let body = &data[start.unwrap_or(0)..];
                let head = match start {
                    Some(s) => format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {s}-{}/{}\r\nETag: {etag}\r\nConnection: close\r\n\r\n",
                        body.len(),
                        data.len() - 1,
                        data.len()
                    ),
                    None => format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nETag: {etag}\r\nConnection: close\r\n\r\n",
                        body.len()
                    ),
                };
                let _ = stream.write_all(head.as_bytes());
                let send = cut.take().map_or(body.len(), |c| c.min(body.len()));
                let _ = stream.write_all(&body[..send]);
                let _ = stream.flush();
            }
        });
        (addr, seen)
    }

    fn data(n: u32) -> Vec<u8> {
        (0..n).map(|i| (i * 7) as u8).collect()
    }

    fn agent() -> ureq::Agent {
        ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(5)))
            .build()
            .into()
    }

    #[test]
    fn goes_on_after_a_dropped_connection() {
        let bytes = data(300_000);
        let (url, seen) = server(bytes.clone(), "\"v1\"", Some(100_000), true);
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("file.bin");
        let size = fetch_file(&agent(), &url, &dest, 1 << 30, None, |_, _| {}).unwrap();
        assert_eq!(size, 300_000);
        assert_eq!(std::fs::read(&dest).unwrap(), bytes);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen[1].contains("range: bytes=100000-"), "{}", seen[1]);
        assert!(seen[1].contains("if-range: \"v1\""));
        assert_eq!(part_size(&dest), 0);
        assert!(!part_paths(&dest).1.exists());
    }

    #[test]
    fn a_later_try_goes_on_from_the_kept_part() {
        let bytes = data(200_000);
        let (url, seen) = server(bytes.clone(), "\"v1\"", None, true);
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("file.bin");
        // As if an earlier try had stopped after 50 000 bytes.
        let (part, info) = part_paths(&dest);
        std::fs::write(&part, &bytes[..50_000]).unwrap();
        PartInfo {
            url: url.clone(),
            validator: "\"v1\"".into(),
            total: Some(200_000),
        }
        .write(&info)
        .unwrap();
        let mut first = None;
        fetch_file(&agent(), &url, &dest, 1 << 30, None, |done, _| {
            first.get_or_insert(done);
        })
        .unwrap();
        assert_eq!(first, Some(50_000));
        assert_eq!(std::fs::read(&dest).unwrap(), bytes);
        assert!(seen.lock().unwrap()[0].contains("range: bytes=50000-"));
    }

    #[test]
    fn starts_again_when_the_file_changed_or_ranges_are_not_offered() {
        for (etag, ranges) in [("\"v2\"", true), ("\"v1\"", false)] {
            let bytes = data(120_000);
            let (url, _) = server(bytes.clone(), etag, None, ranges);
            let dir = tempfile::tempdir().unwrap();
            let dest = dir.path().join("file.bin");
            let (part, info) = part_paths(&dest);
            std::fs::write(&part, vec![9u8; 40_000]).unwrap();
            PartInfo {
                url: url.clone(),
                validator: "\"v1\"".into(),
                total: Some(120_000),
            }
            .write(&info)
            .unwrap();
            fetch_file(&agent(), &url, &dest, 1 << 30, None, |_, _| {}).unwrap();
            assert_eq!(std::fs::read(&dest).unwrap(), bytes);
        }
    }

    #[test]
    fn a_cancel_keeps_the_part_and_too_large_is_refused() {
        let (url, _) = server(data(100_000), "\"v1\"", None, true);
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("file.bin");
        let cancel = AtomicBool::new(false);
        let err = fetch_file(&agent(), &url, &dest, 1 << 30, Some(&cancel), |done, _| {
            if done >= 1 {
                cancel.store(true, Ordering::SeqCst);
            }
        })
        .unwrap_err();
        assert_eq!(err, "cancelled");
        assert!(!dest.exists());
        assert!(part_paths(&dest).1.exists());
        discard_part(&dest);
        assert_eq!(part_size(&dest), 0);
        let err = fetch_file(&agent(), &url, &dest, 1000, None, |_, _| {}).unwrap_err();
        assert!(err.contains("larger"), "{err}");
    }
}

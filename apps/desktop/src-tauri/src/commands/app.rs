use crate::dto::AppInfo;
use crate::error::{AppError, AppErrorKind, AppResult};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// Version and platform, for the About screen and diagnostics.
#[tauri::command]
#[specta::specta]
pub fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        platform: std::env::consts::OS.to_owned(),
    }
}

/// Opens a web link in the system browser. Only `http`, `https` and
/// `mailto` links are allowed.
#[tauri::command]
#[specta::specta]
pub fn open_external_url(app: AppHandle, url: String) -> AppResult<()> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:"))
    {
        return Err(AppError::invalid("only web and email links can be opened"));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| AppError::new(AppErrorKind::Io, e.to_string()))
}

/// Opens the system's print dialog for this window (what shows is decided
/// by the page's print styles). `window.print()` does nothing in the macOS
/// web view, so printing goes through here.
#[tauri::command]
#[specta::specta]
pub fn print_window(window: tauri::WebviewWindow) -> AppResult<()> {
    window
        .print()
        .map_err(|e| AppError::new(AppErrorKind::Io, e.to_string()))
}

/// What macOS says about its own bars, for full-screen reading: they can
/// slide over a full-screen window, and the screen's work area does not
/// always show them (a hidden menu bar, a Dock that hides).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MacBars {
    /// The menu bar's height in points: the notch's on screens with one.
    pub menu: f64,
    /// The Dock hides until the pointer reaches its edge.
    pub dock_hides: bool,
    /// About how far the Dock comes out, in points.
    pub dock: f64,
    /// Where it is: "bottom", "left" or "right".
    pub dock_edge: String,
}

/// Asks macOS, with a small JavaScript-for-Automation script (built into
/// macOS; nothing to install). Elsewhere, or if it cannot tell, nothing.
#[tauri::command]
#[specta::specta]
pub async fn mac_bars() -> Option<MacBars> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    tauri::async_runtime::spawn_blocking(|| {
        let out = std::process::Command::new("/usr/bin/osascript")
            .args(["-l", "JavaScript", "-e", MAC_BARS_SCRIPT])
            .output()
            .ok()?;
        out.status.success().then_some(())?;
        mac_bars_from(&String::from_utf8_lossy(&out.stdout))
    })
    .await
    .ok()
    .flatten()
}

const MAC_BARS_SCRIPT: &str = r#"
ObjC.import('AppKit');
var r = { inset: 0, thick: 0, hide: false, tile: 0, edge: 'bottom' };
try { r.inset = $.NSScreen.mainScreen.safeAreaInsets.top; } catch (e) {}
try { r.thick = $.NSStatusBar.systemStatusBar.thickness; } catch (e) {}
try {
  var d = $.NSUserDefaults.alloc.initWithSuiteName('com.apple.dock');
  r.hide = !!d.boolForKey('autohide');
  r.tile = d.doubleForKey('tilesize');
  r.edge = ObjC.unwrap(d.stringForKey('orientation')) || 'bottom';
} catch (e) {}
JSON.stringify(r);
"#;

/// The script's answer as `MacBars`. The menu bar is the notch's height
/// where there is one, else the bar's own thickness; the Dock comes out
/// about its icon size and a frame around it (48-point icons by default).
fn mac_bars_from(json: &str) -> Option<MacBars> {
    let v: serde_json::Value = serde_json::from_str(json.trim()).ok()?;
    let num = |k: &str| v[k].as_f64().filter(|n| n.is_finite() && *n > 0.0);
    let menu = num("inset").or(num("thick"))?;
    let tile = num("tile").unwrap_or(48.0).clamp(16.0, 128.0);
    let edge = v["edge"]
        .as_str()
        .filter(|e| matches!(*e, "left" | "right"))
        .unwrap_or("bottom");
    Some(MacBars {
        menu: menu.min(80.0),
        dock_hides: v["hide"].as_bool().unwrap_or(false),
        dock: tile + 20.0,
        dock_edge: edge.to_owned(),
    })
}

#[cfg(test)]
mod mac_bars_tests {
    use super::*;

    #[test]
    fn reads_what_macos_says() {
        // A notched MacBook with a Dock that hides on the left.
        let b = mac_bars_from(r#"{"inset":37,"thick":24,"hide":true,"tile":56,"edge":"left"}"#)
            .unwrap();
        assert_eq!(b.menu, 37.0);
        assert!(b.dock_hides);
        assert_eq!(b.dock, 76.0);
        assert_eq!(b.dock_edge, "left");
        // No notch, defaults for the Dock.
        let b = mac_bars_from(r#"{"inset":0,"thick":24,"hide":false,"tile":0,"edge":"bottom"}"#)
            .unwrap();
        assert_eq!(
            (b.menu, b.dock, b.dock_edge.as_str()),
            (24.0, 68.0, "bottom")
        );
        assert!(mac_bars_from("not json").is_none());
    }
}

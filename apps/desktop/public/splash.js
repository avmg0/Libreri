// The opening screen: shown once as the main window opens, while the app
// loads. The books fall (1.75 s), then it fades out and is removed.
// Other windows (a player, a second library window) open without it.
(function () {
  var splash = document.getElementById("lb-splash");
  if (!splash) return;
  var label = "main";
  try {
    label = window.__TAURI_INTERNALS__.metadata.currentWindow.label;
  } catch (e) {
    /* in a browser (tests): as the main window */
  }
  if (label !== "main") {
    splash.remove();
    return;
  }
  var still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  setTimeout(
    function () {
      splash.classList.add("lb-gone");
      setTimeout(function () {
        splash.remove();
      }, 500);
    },
    still ? 600 : 2000,
  );
})();

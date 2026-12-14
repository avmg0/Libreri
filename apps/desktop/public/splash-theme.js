// The opening screen in the theme last used: dark or light, before the
// app has loaded its settings (the theme writes "libreri-dark" each time
// it is applied). Without it, the system's.
(function () {
  var dark = null;
  try {
    dark = localStorage.getItem("libreri-dark");
  } catch (e) {
    /* not kept */
  }
  var on = dark === null ? window.matchMedia("(prefers-color-scheme: dark)").matches : dark === "1";
  if (on) document.documentElement.classList.add("dark");
})();

(function () {
  "use strict";

  const standalone = () =>
    !!(window.matchMedia?.("(display-mode: standalone)")?.matches ||
       window.matchMedia?.("(display-mode: fullscreen)")?.matches ||
       navigator.standalone === true);

  if (standalone()) document.body.classList.add("gocat-installed-app");

  function showInstallHelp() {
    const panel = document.getElementById("entryInstallHelp");
    if (!panel) return;
    panel.hidden = false;
    panel.scrollIntoView({ behavior: "smooth", block: "center" });
    const control = panel.querySelector("[data-entry-install-close]");
    control?.focus({ preventScroll: true });
  }

  document.addEventListener("click", async function (event) {
    const installButton = event.target.closest("[data-gocat-install]");
    if (installButton) {
      event.preventDefault();
      if (standalone()) return;
      try {
        const result = await window.GoCatInstall?.prompt?.();
        if (!result || result.available === false) showInstallHelp();
        else if (result.outcome === "accepted") {
          installButton.textContent = "GoCat installed";
        }
      } catch (error) {
        console.warn("GoCat installation prompt:", error);
        showInstallHelp();
      }
      return;
    }

    if (event.target.closest("[data-entry-install-close]")) {
      document.getElementById("entryInstallHelp")?.setAttribute("hidden", "");
    }
  });

  document.addEventListener("DOMContentLoaded", function () {
    if (standalone()) {
      document.getElementById("publicEntry")?.setAttribute("hidden", "");
      document.getElementById("publicEntry")?.classList.add("hidden");
    }
  });
})();

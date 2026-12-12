import "./styles.css";
import { App } from "./App";

const root = document.getElementById("app");
if (!root) {
  throw new Error("#app missing");
}

new App(root);

/** Register a light shell SW in the browser only (skip Electron). */
function isElectron(): boolean {
  return (
    typeof navigator !== "undefined" &&
    /Electron/i.test(navigator.userAgent)
  );
}

if (!isElectron() && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {
      /* offline install is best-effort */
    });
  });
}

import "../styles/base.css";
import "../styles/alpine.css";
import "../styles/switcher.css";
import { footerHTML, headerHTML, initChrome } from "../lib/chrome";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("join");

document.querySelector("#copy-email")?.addEventListener("click", async () => {
  const status = document.querySelector("#copy-status");
  try {
    await navigator.clipboard.writeText("OLWViaFrancigena@proton.me");
    if (status) status.textContent = "Copied!";
  } catch {
    if (status) status.textContent = "Copy failed — email is OLWViaFrancigena@proton.me";
  }
  setTimeout(() => {
    if (status) status.textContent = "";
  }, 3500);
});

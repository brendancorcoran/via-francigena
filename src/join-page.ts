import "./styles/base.css";
import "./styles/switcher.css";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";

document.documentElement.dataset.concept = "editorial";
document.documentElement.dataset.root = "./";
document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("join");

const copyBtn = document.querySelector<HTMLButtonElement>("#copy-email");
const emailEl = document.querySelector("#contact-email");
const status = document.querySelector("#copy-status");

copyBtn?.addEventListener("click", async () => {
  const email = emailEl?.textContent?.trim() || "OLWViaFrancigena@proton.me";
  try {
    await navigator.clipboard.writeText(email);
    if (status) status.textContent = "Copied!";
  } catch {
    const range = document.createRange();
    if (emailEl) {
      range.selectNodeContents(emailEl);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    if (status) {
      status.textContent = "Select the highlighted address and copy it manually.";
    }
  }
  setTimeout(() => {
    if (status) status.textContent = "";
  }, 4000);
});

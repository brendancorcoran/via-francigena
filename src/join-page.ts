import "./styles/base.css";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";
import { breadcrumbHTML } from "./lib/breadcrumbs";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("join");
document.querySelector("#join-breadcrumb")!.innerHTML = breadcrumbHTML([
  { label: "Home", href: "./index.html" },
  { label: "How to Join" },
]);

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

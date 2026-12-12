import "./styles/base.css";
import "./styles/credits.css";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";
import { breadcrumbHTML } from "./lib/breadcrumbs";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("credits");
document.querySelector("#credits-breadcrumb")!.innerHTML = breadcrumbHTML([
  { label: "Home", href: "./index.html" },
  { label: "Photo Credits" },
]);

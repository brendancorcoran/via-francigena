import "../styles/base.css";
import "../styles/alpine.css";
import "../styles/switcher.css";
import { footerHTML, headerHTML, initChrome } from "../lib/chrome";
import { computeStats, getStages } from "../lib/stages";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("home");

getStages().then((stages) => {
  const stats = computeStats(stages);
  const km = document.querySelector("#stat-km");
  const miles = document.querySelector("#stat-miles");
  if (km) km.textContent = stats.totalKm.toLocaleString("en-GB");
  if (miles) miles.textContent = String(stats.totalMiles);
});

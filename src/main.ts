import "./styles/base.css";
import "./styles/home.css";
import "./styles/switcher.css";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";
import { computeStats, getStages } from "./lib/stages";

document.documentElement.dataset.concept = "editorial";
document.documentElement.dataset.root = "./";
document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("home");

async function hydrate(): Promise<void> {
  const stages = await getStages();
  const stats = computeStats(stages);

  const km = document.querySelector("#stat-km");
  const miles = document.querySelector("#stat-miles");
  const rest = document.querySelector("#stat-rest");
  const span = document.querySelector("#stat-span");
  const dates = document.querySelector("#hero-dates");
  const letterDistance = document.querySelector("#letter-distance");

  if (km) km.textContent = stats.totalKm.toLocaleString("en-GB");
  if (miles) {
    miles.textContent = String(stats.totalMiles);
    miles.nextElementSibling &&
      ((miles.nextElementSibling as HTMLElement).textContent = `miles · ${stats.walkingStages} stages`);
  }
  if (rest) rest.textContent = String(stats.restDays);
  if (span) span.textContent = String(stats.totalEntries);
  if (dates) dates.textContent = `${stats.startLabel} – ${stats.endLabel}`;
  if (letterDistance) {
    letterDistance.textContent = `${stats.totalKm.toLocaleString("en-GB")} kilometres (${stats.totalMiles} miles)`;
  }
}

hydrate().catch((err) => {
  console.error(err);
});

import "../styles/base.css";
import "../styles/journey.css";
import "../styles/switcher.css";
import { footerHTML, headerHTML, initChrome } from "../lib/chrome";
import { REGIONS } from "../lib/regions";
import { addRouteLayers, createMap, fitToCollection } from "../lib/map-app";
import { dataUrl } from "../lib/paths";

const plannerNav = `<a data-page="planner" href="./planner.html">Leg planner</a>`;
document.querySelector("#app-chrome-header")!.innerHTML = headerHTML(plannerNav);
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("home");

const grid = document.querySelector("#chapter-grid")!;
grid.innerHTML = REGIONS.map(
  (r) =>
    `<a class="chapter-card" href="./route.html?region=${encodeURIComponent(r.id)}">
      <strong>${r.name}</strong>
      <span>${r.blurb}</span>
    </a>`,
).join("");

const map = createMap(document.querySelector("#hero-map")!, "editorial", {
  center: [10.2, 44.2],
  zoom: 5.2,
});
map.on("load", async () => {
  const fc = await addRouteLayers(map, dataUrl("data/geojson/stages-overview.geojson"), {
    line: "#b23a48",
    halo: "#c9a227",
  });
  fitToCollection(map, fc, 30, true);
  // Soft pulse via paint opacity animation
  let t = 0;
  const tick = () => {
    t += 0.04;
    if (map.getLayer("vf-route-line")) {
      map.setPaintProperty("vf-route-line", "line-opacity", 0.65 + Math.sin(t) * 0.25);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
});

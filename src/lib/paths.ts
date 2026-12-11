/** Public data root (../ from alpine/journey nested folders). */
export function dataRoot(): string {
  return document.documentElement.dataset.root?.replace(/\/?$/, "/") || "./";
}

/** In-concept page root (always ./ within a concept folder). */
export function conceptRoot(): string {
  return document.documentElement.dataset.conceptRoot?.replace(/\/?$/, "/") || "./";
}

export function dataUrl(path: string): string {
  return `${dataRoot()}${path.replace(/^\.\//, "")}`;
}

export type ConceptId = "editorial" | "alpine" | "journey";

export function detectConcept(): ConceptId {
  const fromHtml = document.documentElement.dataset.concept as ConceptId | undefined;
  if (fromHtml) return fromHtml;
  const path = location.pathname;
  if (path.includes("/alpine")) return "alpine";
  if (path.includes("/journey")) return "journey";
  return "editorial";
}

export function conceptHref(concept: ConceptId, page: string): string {
  const file = page.endsWith(".html") ? page : `${page}.html`;
  const current = detectConcept();
  if (current === concept) return `./${file}`;
  if (current === "editorial") {
    if (concept === "alpine") return `./alpine/${file}`;
    if (concept === "journey") return `./journey/${file}`;
  }
  if (current === "alpine") {
    if (concept === "editorial") return `../${file}`;
    if (concept === "journey") return `../journey/${file}`;
  }
  if (current === "journey") {
    if (concept === "editorial") return `../${file}`;
    if (concept === "alpine") return `../alpine/${file}`;
  }
  return `./${file}`;
}

/** Root-absolute data URL. Vite `base` is `/` on threescoreyearsandten.org. */
export function dataUrl(path: string): string {
  const clean = path.replace(/^\.?\//, "");
  const base = import.meta.env.BASE_URL || "/";
  if (base === "./" || base === ".") return `./${clean}`;
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return `${prefix}${clean}`;
}

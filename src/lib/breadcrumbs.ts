import { nonWalkingLabel, nonWalkingPlace } from "./stage-kind";

export interface Crumb {
  label: string;
  href?: string;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Shared breadcrumb nav used under the site header on every content page. */
export function breadcrumbHTML(items: Crumb[]): string {
  if (!items.length) return "";
  const lis = items
    .map((item, i) => {
      const last = i === items.length - 1;
      const sep =
        i === 0
          ? ""
          : `<li class="breadcrumbs__sep" aria-hidden="true">›</li>`;
      if (last || !item.href) {
        return `${sep}<li class="breadcrumbs__item"><span aria-current="page">${escapeHtml(item.label)}</span></li>`;
      }
      return `${sep}<li class="breadcrumbs__item"><a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a></li>`;
    })
    .join("");
  return `<nav class="breadcrumbs" aria-label="Breadcrumb"><ol class="breadcrumbs__list">${lis}</ol></nav>`;
}

export function stageCrumbLabel(stage: {
  id: string | number;
  title: string;
  rest?: boolean;
  start: string;
  end: string;
}): string {
  if (stage.rest) {
    return `${nonWalkingLabel(stage)}: ${nonWalkingPlace(stage)}`;
  }
  return `Stage ${stage.id}: ${stage.end}`;
}

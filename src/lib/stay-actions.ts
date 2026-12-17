/**
 * Stay card action buttons — fixed order for every surface that renders a stay card.
 * Skip any action whose data is missing. First rendered action uses the dark primary style.
 * Only "Show on map" moves the map (handled by the stage view click handler).
 */
import {
  emailHref,
  stayHasCoords,
  telHref,
  waHref,
  websiteHref,
  type Stay,
} from "./accommodations";

/** Confirmed display order (kinds with missing data are omitted). */
export const STAY_ACTION_ORDER = [
  "call",
  "whatsapp",
  "website",
  "email",
  "directions",
  "show_on_map",
] as const;

export type StayActionKind = (typeof STAY_ACTION_ORDER)[number];

export type StayAction = {
  kind: StayActionKind;
  /** Visible label without the trailing arrow. */
  label: string;
  /** Anchor href, or null for the Show-on-map button. */
  href: string | null;
  /** Optional title (e.g. unconfirmed WhatsApp). */
  title?: string;
  /** Extra class tokens (e.g. stay-show-map). */
  className?: string;
  /** data-stay-map value when kind is show_on_map. */
  stayMapId?: string;
};

export type StayActionLinks = {
  /** Prebuilt Google Maps pin URL when the stay has coordinates. */
  directionsUrl?: string;
};

/**
 * Build the ordered list of stay actions for a card.
 * WhatsApp: confirmed `whatsapp` wins; otherwise offer Try WhatsApp from `mobile_phone`.
 * Directions + Show on map: only when the stay has coordinates.
 */
export function listStayActions(stay: Stay, links: StayActionLinks = {}): StayAction[] {
  const actions: StayAction[] = [];

  const call = telHref(stay.phone) || telHref(stay.mobile_phone);
  if (call) {
    actions.push({ kind: "call", label: "Call", href: call });
  }

  const waConfirmed = stay.whatsapp ? waHref(stay.whatsapp) : null;
  const waTry = !waConfirmed && stay.mobile_phone ? waHref(stay.mobile_phone) : null;
  if (waConfirmed) {
    actions.push({ kind: "whatsapp", label: "WhatsApp", href: waConfirmed });
  } else if (waTry) {
    actions.push({
      kind: "whatsapp",
      label: "Try WhatsApp",
      href: waTry,
      title: "Mobile number — not yet confirmed on WhatsApp",
    });
  }

  const site = websiteHref(stay.website);
  if (site) {
    actions.push({ kind: "website", label: "Website", href: site });
  }

  const mail = emailHref(stay.email);
  if (mail) {
    actions.push({ kind: "email", label: "Email", href: mail });
  }

  const hasCoords = stayHasCoords(stay);
  const directions = hasCoords ? links.directionsUrl || "" : "";
  if (directions) {
    actions.push({ kind: "directions", label: "Directions", href: directions });
  }

  if (hasCoords) {
    actions.push({
      kind: "show_on_map",
      label: "Show on map",
      href: null,
      className: "stay-show-map",
      stayMapId: stay.id,
    });
  }

  return actions;
}

/** Escape text for HTML attribute / text nodes. */
function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Render stay action buttons as HTML.
 * First button is `btn-primary` (dark); the rest are `btn-ghost`.
 */
export function renderStayActionsHtml(stay: Stay, links: StayActionLinks = {}): string {
  const actions = listStayActions(stay, links);
  return actions
    .map((action, index) => {
      const tone = index === 0 ? "btn-primary" : "btn-ghost";
      const extra = action.className ? ` ${action.className}` : "";
      const titleAttr = action.title ? ` title="${escapeHtml(action.title)}"` : "";
      const label = `${escapeHtml(action.label)} →`;
      if (action.kind === "show_on_map") {
        return `<button type="button" class="btn ${tone}${extra}" data-stay-map="${escapeHtml(action.stayMapId || stay.id)}"${titleAttr}>${label}</button>`;
      }
      const external =
        action.kind === "website" || action.kind === "whatsapp" || action.kind === "directions"
          ? ` target="_blank" rel="noopener noreferrer"`
          : "";
      return `<a class="btn ${tone}${extra}" href="${escapeHtml(action.href || "")}"${external}${titleAttr}>${label}</a>`;
    })
    .join("");
}

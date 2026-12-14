/**
 * Site-wide constants — one place to fill later.
 *
 * SPONSOR_URL: leave empty until the donation / JustGiving (or similar) page is ready.
 * All Sponsor buttons read this; when empty they link to "#" with aria-disabled and a
 * “Sponsorship page coming soon” title/tooltip.
 */
export const SPONSOR_URL = "";

/** Pilgrimage contact — used by Join, Pray intentions, and mailto CTAs. */
export const CONTACT_EMAIL = "OLWViaFrancigena@proton.me";

/** WhatsApp invite for pilgrims joining the walk. */
export const WHATSAPP_URL = "https://chat.whatsapp.com/Gcf1jzwKEqG2m1DYR3qqO0";

/** First walking day (UTC calendar date). */
export const WALK_START_ISO = "2027-05-29";

/** Last calendar day on the road (UTC). */
export const WALK_END_ISO = "2027-07-27";

export type SponsorLink = {
  href: string;
  disabled: boolean;
  title: string;
  label: string;
};

/** Shared Sponsor button state for header + hero CTAs. */
export function sponsorLink(): SponsorLink {
  const label = "Sponsor";
  if (SPONSOR_URL.trim()) {
    return {
      href: SPONSOR_URL.trim(),
      disabled: false,
      title: "Sponsor the pilgrimage",
      label,
    };
  }
  return {
    href: "#",
    disabled: true,
    title: "Sponsorship page coming soon",
    label,
  };
}

export function mailtoHref(subject: string, body?: string): string {
  const q = new URLSearchParams();
  q.set("subject", subject);
  if (body) q.set("body", body);
  return `mailto:${CONTACT_EMAIL}?${q.toString()}`;
}

/**
 * Site-wide constants — one place to fill later.
 *
 * SPONSOR_URL: TotalGiving fundraising page. All Sponsor / give links read this.
 * When empty they fall back to "#" with aria-disabled (local/dev only).
 */
export const SPONSOR_URL = "https://www.totalgiving.co.uk/mypage/threescoreyearsandten";

/**
 * External hosts that block automated fetches (e.g. 403 to bots).
 * Exclude these from link checkers / CI probes — do not treat as a site failure.
 */
export const EXTERNAL_LINK_CHECK_EXCLUDES = ["totalgiving.co.uk"] as const;

/** GoatCounter (cookieless). Injected into every HTML shell at build time. */
export const GOATCOUNTER_SCRIPT_SRC = "https://gc.zgo.at/count.js";
export const GOATCOUNTER_ENDPOINT = "https://threescoreyearsandten.goatcounter.com/count";

/** Pilgrimage contact — used by Join and general mailto CTAs (not prayer intentions). */
export const CONTACT_EMAIL = "OLWViaFrancigena@proton.me";

/** Fr Nicholas’s private prayer-intention mailbox (Pray page + related CTAs only). */
export const PRAYER_EMAIL = "70prayers@gmail.com";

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

/** True when an absolute URL should be skipped by external link checkers. */
export function skipExternalLinkCheck(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
    return EXTERNAL_LINK_CHECK_EXCLUDES.some(
      (ex) => host === ex || host.endsWith(`.${ex}`),
    );
  } catch {
    return false;
  }
}

export function mailtoHref(subject: string, body?: string, email: string = CONTACT_EMAIL): string {
  const q = new URLSearchParams();
  q.set("subject", subject);
  if (body) q.set("body", body);
  return `mailto:${email}?${q.toString()}`;
}

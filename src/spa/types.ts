import type { PageId } from "../lib/chrome";

export type ViewId = PageId;

export type ViewContext = {
  /** Aborted when the view unmounts or a newer navigation supersedes it. */
  signal: AbortSignal;
  params: URLSearchParams;
  hash: string;
  /** Navigate in-SPA (pushState by default). */
  go: (href: string, opts?: { replace?: boolean }) => void;
  /** Soft-update query/hash without remounting when the view supports it. */
  replaceUrl: (href: string) => void;
};

export type ViewModule = {
  id: ViewId;
  title: string;
  /** Body class names for this view (e.g. map-page). */
  bodyClass?: string;
  /** Render static markup into the view root (called before mount). */
  template: () => string;
  mount: (root: HTMLElement, ctx: ViewContext) => void | Promise<void>;
  unmount: () => void;
  /**
   * Optional: handle same-view query/hash changes without tearing down maps.
   * Return true if handled; false to force a full remount.
   */
  update?: (ctx: ViewContext) => boolean | Promise<boolean>;
};

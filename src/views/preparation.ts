import "../styles/base.css";
import "../styles/join.css";
import { scrollToHash, wireSignImages } from "../lib/join-hub";
import type { ViewModule, ViewContext } from "../spa/types";
import { preparationTemplate } from "./templates/preparation";

const signImageObserver: { current: IntersectionObserver | null } = { current: null };

export const preparationView: ViewModule = {
  id: "preparation",
  title: "Preparation | Via Francigena 2027",
  template: preparationTemplate,
  mount(root: HTMLElement, ctx: ViewContext) {
    wireSignImages(root, signImageObserver);

    if (ctx.hash) scrollToHash(ctx.hash);
  },
  update(ctx: ViewContext) {
    if (ctx.hash) scrollToHash(ctx.hash);
    return true;
  },
  unmount() {
    signImageObserver.current?.disconnect();
    signImageObserver.current = null;
  },
};

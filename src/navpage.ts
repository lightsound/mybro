// The page as the navigation bridge's installer (webnav.ts) sees it: only
// what the installer reads or calls. These are types alone, so nothing of
// this module reaches the injected script.
import type { BridgeWindow } from "./injectedscript";

// What the installer reads of a page's element. SVG links expose href as an
// SVGAnimatedString, not a string.
export type NavElement = {
  href?: string | { baseVal?: string } | null;
  closest?: (selector: string) => NavElement | null;
  hasAttribute?: (name: string) => boolean;
  currentSrc?: string;
  src?: string;
  textContent?: string | null;
};

export type NavEvent = {
  target?: NavElement | null;
  relatedTarget?: NavElement | null;
  button?: unknown;
  defaultPrevented?: unknown;
  preventDefault: () => void;
};

export type NavWindow = BridgeWindow & {
  __mybroNav?: boolean;
  getSelection?: () => { isCollapsed?: unknown } | null;
  addEventListener: (type: string, listener: (event: NavEvent) => void, capture: boolean) => void;
};

export type ContextMenuReport = {
  type: string;
  link?: { url: string; text: string };
  image?: { url: string };
};

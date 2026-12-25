import { createContext } from "react";

/**
 * `export const handle: PageHandle = { static: true }` ships a page as HTML and
 * inlined CSS with zero JavaScript (production builds only — see root.tsx).
 *
 * Only for pages made of text and links: state, effects, fetchers and toasts
 * silently do nothing there. Remove the flag before adding any of them.
 */
export interface PageHandle {
  static?: boolean;
}

/** The app stylesheet as text. Provided by entry.server.tsx only, so the string
 * never reaches the client bundle; empty in the browser. */
export const InlineCssContext = createContext("");

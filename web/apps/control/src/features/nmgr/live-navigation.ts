import type { Kind } from "./model";
import type { View } from "./workbench";
import type { RouterHistory } from "@tanstack/react-router";

export type LiveLocation = { kind: Kind; view: View; selected: string; archived?: true };
const views = new Set<View>(["repository", "tests", "signoff", "deploy", "dashboard", "operations", "audit", "logs"]);
export function readLiveLocation(): LiveLocation {
  const fallback: LiveLocation = { kind: "Guardrail", view: "repository", selected: "" };
  if (typeof window === "undefined") return fallback;
  const [kind, view, rawId = "", archive] = window.location.hash.slice(1).split("/");
  if (!["Guardrail", "Profile"].includes(kind ?? "") || !views.has(view as View)) return fallback;
  return { kind: kind as Kind, view: view as View, selected: /^[a-z][a-z0-9-]{2,63}$/.test(rawId) ? rawId : "", ...(view === "repository" && archive === "archived" ? { archived: true } : {}) };
}
export function writeLiveLocation(location: LiveLocation, history?: RouterHistory, replace = false) {
  const url = new URL(window.location.href);
  url.hash = `${location.kind}/${location.view}/${location.selected}${location.archived ? "/archived" : ""}`;
  if (url.href !== window.location.href) {
    const target = url.pathname + url.search + url.hash;
    if (history) {
      if (replace) history.replace(target, window.history.state);
      else history.push(target, window.history.state);
    } else if (replace) window.history.replaceState(window.history.state, "", url);
    else window.history.pushState(window.history.state, "", url); // Standalone component hosts without TanStack.
  }
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
}

import type { PeleError, render } from "pele";

import { logIfUnexpected } from "@/lib/ui/failure";

interface Pele {
  PeleError: typeof PeleError;
  render: typeof render;
}

type Engine = Pele | { reason: string };

let engine: Engine | undefined;

// Loaded as the module evaluates, so the chunk lands ahead of any note that
// draws. Resolves once it has loaded or failed.
export const mermaidSettled = (async () => {
  try {
    const pele = await import("pele");
    engine = { PeleError: pele.PeleError, render: pele.render };
  } catch (error) {
    logIfUnexpected("could not load the diagram renderer", error);
    engine = { reason: "The diagram renderer did not load" };
  }
})();

// The rest of pele's message quotes the source, which the open code shows.
function firstLine(reason: string) {
  return reason.replace(/\n[\s\S]*$/u, "").replace(/:$/u, "");
}

function draw(pele: Pele, code: string) {
  const root = getComputedStyle(document.documentElement);

  try {
    return {
      svg: pele.render(code, {
        fontFamily: root.getPropertyValue("--font-sans").trim(),
        fontFamilyMono: root.getPropertyValue("--font-mono").trim(),
        images: false,
        links: false,
        monospace: ["attributes", "files", "members"],
      }).svg,
    };
  } catch (error) {
    // The renderer throws its own error for a diagram it cannot read, and its
    // message is written for whoever wrote the diagram.
    if (error instanceof pele.PeleError) {
      return { reason: firstLine(error.message) };
    }

    logIfUnexpected("could not draw a diagram", error);

    return { reason: "The diagram could not be drawn" };
  }
}

// Parsed apart from the page: its style policy drops the inline styles pele
// draws with, and adoption re-checks nothing.
function toElement(markup: string) {
  const svg = new DOMParser().parseFromString(
    markup,
    "image/svg+xml"
  ).documentElement;

  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "diagram");

  return svg;
}

function reasonLine(reason: string) {
  const line = document.createElement("div");
  line.className = "code-block-reason";
  line.contentEditable = "false";
  line.textContent = reason;

  return line;
}

/**
 * A `mermaid` fence's drawing, or the reason it has none. Nothing for an
 * empty fence, for one that draws nothing, and until the renderer has
 * settled, so a note keeps editing around it.
 */
export function drawMermaid(code: string): HTMLElement | undefined {
  if (engine === undefined || code.trim() === "") {
    return undefined;
  }

  if ("reason" in engine) {
    return reasonLine(engine.reason);
  }

  const drawn = draw(engine, code);

  if (drawn.reason !== undefined) {
    return reasonLine(drawn.reason);
  }

  const svg = toElement(drawn.svg);

  // A header with nothing under it draws a frame of empty `<g>` wrappers.
  if (
    svg.querySelector("text, path, rect, circle, polygon, ellipse") === null
  ) {
    return undefined;
  }

  const host = document.createElement("div");
  host.className = "code-block-diagram";
  host.contentEditable = "false";
  host.append(svg);

  return host;
}

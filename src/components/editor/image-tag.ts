export interface ImageTag {
  alt: string;
  src: string;
  title: string | null;
  width: number | null;
}

/**
 * The image that `html` describes, an `<img>` tag the Markdown reader marked
 * as one the editor draws. The browser reads its attributes, since a value can
 * hold any character reference.
 */
export function imageTagAttrs(html: string): ImageTag {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const element = body.firstElementChild;
  const src = element?.getAttribute("src");

  if (element === null || src === null || src === undefined) {
    throw new Error("The browser reads no image source from the tag");
  }

  const width = element.getAttribute("width");

  return {
    alt: element.getAttribute("alt") ?? "",
    src,
    title: element.getAttribute("title"),
    width: width === null ? null : Number(width),
  };
}

/** The tag `imageTagAttrs` reads back to the same image, attributes in one fixed order. */
export function imageTag({ alt, src, title, width }: ImageTag) {
  const element = document.createElement("img");

  element.setAttribute("src", src);
  element.setAttribute("alt", alt);

  if (title !== null) {
    element.setAttribute("title", title);
  }

  if (width !== null) {
    element.setAttribute("width", String(width));
  }

  return element.outerHTML;
}

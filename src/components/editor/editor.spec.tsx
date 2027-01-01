import {
  isHotkeySequence,
  parseHotkey,
  resolvePlatformHotkey,
} from "@tanstack/react-hotkeys";
import type { AppHotkeyBinding } from "@tanstack/react-hotkeys";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Editor as TiptapEditor } from "@tiptap/core";
import { GapCursor } from "@tiptap/pm/gapcursor";
import { NodeSelection, Plugin, Selection } from "@tiptap/pm/state";
import { createElement, StrictMode } from "react";
import type { ComponentProps } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { shortcuts } from "@/data/shortcuts";
import { imageVersion, reloadImages } from "@/lib/image-reloads";

import type { EditorHandle } from "./editor";
import { Editor } from "./editor";
import { createEditorExtensions, serializeMarkdown } from "./extensions";
import { MarkdownPaste } from "./markdown-paste";
import { mermaidSettled } from "./mermaid-diagram";
import { SENTINEL } from "./sentinel";

type OnChange = NonNullable<ComponentProps<typeof Editor>["onChange"]>;

/**
 * Mount the editor and hand back its scroller div, its handle and the TipTap
 * instance TipTap attaches to the surface.
 */
const mount = async (props: Partial<ComponentProps<typeof Editor>>) => {
  const ready = Promise.withResolvers<EditorHandle>();

  const { container: host } = render(
    createElement(Editor, {
      initialContent: "first\n\nsecond",
      labelledBy: "tab",
      onChange: () => {},
      ...props,
      onReady: ready.resolve,
    })
  );

  const handle = await ready.promise;
  const scroller = host.firstElementChild;
  const surface = host.querySelector(".ProseMirror");

  if (
    !(scroller instanceof HTMLElement) ||
    surface === null ||
    !("editor" in surface) ||
    !(surface.editor instanceof TiptapEditor)
  ) {
    throw new Error("the editor did not mount");
  }

  return { editor: surface.editor, handle, scroller };
};

/** The text of the syntax tokens drawn in `role`'s color. */
function coloredText(editor: TiptapEditor, role: string) {
  return [...editor.view.dom.querySelectorAll(".syntax-token")]
    .flatMap((span) =>
      span.getAttribute("style")?.includes(role) === true
        ? [span.textContent]
        : []
    )
    .join("");
}

/** The view of the editor on the page, found before any handle reports it. */
function mountedView() {
  const surface = document.querySelector(".ProseMirror");

  if (
    surface === null ||
    !("editor" in surface) ||
    !(surface.editor instanceof TiptapEditor)
  ) {
    throw new Error("the editor did not mount");
  }

  return surface.editor.view;
}

/** Deliver the pointer target and resolved position that ProseMirror supplies without relying on happy-dom layout. */
function clickAt(
  editor: TiptapEditor,
  target: Element,
  pos: number,
  nodePos: number
) {
  const node = editor.state.doc.nodeAt(nodePos);

  if (node === null) {
    throw new Error("the clicked node does not exist");
  }

  const event = new MouseEvent("mouseup", { bubbles: true });
  fireEvent(target, event);

  return Boolean(
    editor.view.someProp("handleClickOn", (handler) =>
      handler(editor.view, pos, node, nodePos, event, true)
    )
  );
}

/** Mount a note with one image drawn at `naturalWidth` pixels, as happy-dom never loads one. */
const mountImage = async (naturalWidth: number) => {
  const mounted = await mount({
    initialContent: "![shot](attachments/shot.png)",
    resolveImageSrc: (src) => ({
      failure: `No image is at ${src}`,
      src: `asset://localhost/notes/${src}`,
    }),
  });

  const image = mounted.editor.view.dom.querySelector('img[alt="shot"]');

  if (!(image instanceof HTMLImageElement)) {
    throw new TypeError("the image did not render");
  }

  Object.defineProperty(image, "naturalWidth", { value: naturalWidth });

  return { ...mounted, image };
};

/** The width the viewer gives its content box, in CSS pixels. */
function viewerWidth(box: HTMLElement) {
  return Number(box.style.getPropertyValue("--viewer-width").replace("px", ""));
}

/** A selected image with layout the handle can read, since happy-dom lays nothing out. */
const mountSelectedImage = async (lineWidth: number) => {
  const mounted = await mountImage(1000);
  const { editor, image } = mounted;
  const paragraph = image.closest("p");
  const handle = editor.view.dom.querySelector(".image-handle");

  if (paragraph === null || handle === null) {
    throw new Error("the image did not render in a paragraph with a handle");
  }

  Object.defineProperty(paragraph, "clientWidth", { value: lineWidth });
  image.getBoundingClientRect = () =>
    DOMRect.fromRect({
      width: Number(image.style.width.replace("px", "")) || 400,
    });
  act(() => {
    editor.commands.setNodeSelection(1);
  });

  return { ...mounted, handle };
};

const pointer = (pointerId: number, clientX: number) => ({
  button: 0,
  clientX,
  clientY: 0,
  isPrimary: true,
  pointerId,
});

describe("image resize", () => {
  it("should store the width the handle was dragged to and keep the image selected", async () => {
    const { editor, handle, image } = await mountSelectedImage(600);

    fireEvent.pointerDown(handle, pointer(1, 400));
    fireEvent.pointerMove(handle, pointer(1, 500));

    expect(image.style.width).toBe("500px");
    expect(image.style.height).toBe("");

    fireEvent.pointerUp(handle, pointer(1, 500));

    expect(editor.state.doc.firstChild?.firstChild?.attrs.width).toBe(500);
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(serializeMarkdown(editor)).toBe(
      '<img src="attachments/shot.png" alt="shot" width="500">'
    );
  });

  it("should stop at the width of the line and at 64px", async () => {
    const { editor, handle } = await mountSelectedImage(600);

    fireEvent.pointerDown(handle, pointer(1, 400));
    fireEvent.pointerMove(handle, pointer(1, 900));
    fireEvent.pointerUp(handle, pointer(1, 900));

    expect(editor.state.doc.firstChild?.firstChild?.attrs.width).toBe(600);

    fireEvent.pointerDown(handle, pointer(2, 600));
    fireEvent.pointerMove(handle, pointer(2, 0));
    fireEvent.pointerUp(handle, pointer(2, 0));

    expect(editor.state.doc.firstChild?.firstChild?.attrs.width).toBe(64);
  });

  it("should write nothing for a press that never moved or a pointer taken back", async () => {
    const { editor, handle, image } = await mountSelectedImage(600);

    fireEvent.pointerDown(handle, pointer(1, 400));
    fireEvent.pointerUp(handle, pointer(1, 400));

    expect(editor.state.doc.firstChild?.firstChild?.attrs.width).toBeNull();

    fireEvent.pointerDown(handle, pointer(2, 400));
    fireEvent.pointerMove(handle, pointer(2, 500));
    fireEvent.pointerCancel(handle, pointer(2, 500));

    expect(editor.state.doc.firstChild?.firstChild?.attrs.width).toBeNull();
    expect(image.style.width).toBe("");
    expect(serializeMarkdown(editor)).toBe("![shot](attachments/shot.png)");
  });

  it("should hold a dragged width through a reload and load the file once a drag ends at the stored width", async () => {
    const { editor } = await mount({
      initialContent: '<img src="attachments/shot.png" alt="shot" width="500">',
      resolveImageSrc: (src) => ({
        failure: `No image is at ${src}`,
        src: `asset://localhost/notes/${src}?v=${imageVersion(src)}`,
      }),
    });

    const image = editor.view.dom.querySelector('img[alt="shot"]');
    const handle = editor.view.dom.querySelector(".image-handle");
    const paragraph = image?.closest("p");

    if (
      !(image instanceof HTMLImageElement) ||
      handle === null ||
      !(paragraph instanceof HTMLElement)
    ) {
      throw new Error("the image did not render in a paragraph with a handle");
    }

    Object.defineProperty(paragraph, "clientWidth", { value: 600 });
    image.getBoundingClientRect = () =>
      DOMRect.fromRect({ width: Number(image.style.width.replace("px", "")) });
    act(() => {
      editor.commands.setNodeSelection(1);
    });

    const before = image.getAttribute("src");

    fireEvent.pointerDown(handle, pointer(1, 500));
    fireEvent.pointerMove(handle, pointer(1, 550));
    reloadImages(["attachments/shot.png"]);

    expect(image.style.width).toBe("550px");
    expect(image.getAttribute("src")).toBe(before);

    fireEvent.pointerMove(handle, pointer(1, 500));
    fireEvent.pointerUp(handle, pointer(1, 500));

    expect(editor.state.doc.firstChild?.firstChild?.attrs.width).toBe(500);
    expect(image.style.width).toBe("500px");
    expect(image.getAttribute("src")).not.toBe(before);
  });

  it("should write nothing for a drag that ends at the stored width", async () => {
    const { editor } = await mount({
      initialContent: '<img src="attachments/shot.png" alt="shot" width="500">',
      resolveImageSrc: (src) => ({
        failure: `No image is at ${src}`,
        src: `asset://localhost/notes/${src}`,
      }),
    });

    const image = editor.view.dom.querySelector('img[alt="shot"]');
    const handle = editor.view.dom.querySelector(".image-handle");
    const paragraph = image?.closest("p");

    if (
      !(image instanceof HTMLImageElement) ||
      handle === null ||
      !(paragraph instanceof HTMLElement)
    ) {
      throw new Error("the image did not render in a paragraph with a handle");
    }

    Object.defineProperty(paragraph, "clientWidth", { value: 600 });
    image.getBoundingClientRect = () =>
      DOMRect.fromRect({ width: Number(image.style.width.replace("px", "")) });
    act(() => {
      editor.commands.setNodeSelection(1);
    });

    fireEvent.pointerDown(handle, pointer(1, 500));
    fireEvent.pointerMove(handle, pointer(1, 550));
    fireEvent.pointerMove(handle, pointer(1, 500.4));
    fireEvent.pointerUp(handle, pointer(1, 500.4));

    expect(editor.can().undo()).toBeFalsy();
    expect(image.style.width).toBe("500px");
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  });

  it("should not hand the press to the drag of the selection", async () => {
    const { editor, handle } = await mountSelectedImage(600);
    const dragged = vi.fn<(event: Event) => void>();
    editor.view.dom.addEventListener("pointerdown", dragged);

    fireEvent.pointerDown(handle, pointer(1, 400));

    expect(dragged).not.toHaveBeenCalled();
  });

  it("should draw a sized image at its width", async () => {
    const { editor } = await mount({
      initialContent: '<img src="attachments/shot.png" alt="shot" width="240">',
      resolveImageSrc: (src) => ({
        failure: `No image is at ${src}`,
        src: `asset://localhost/notes/${src}`,
      }),
    });

    const image = editor.view.dom.querySelector('img[alt="shot"]');

    expect(image).toHaveAttribute("width", "240");
    expect(image).toHaveAttribute(
      "src",
      "asset://localhost/notes/attachments/shot.png"
    );
  });

  it("should drop an image's reason once its source resolves", async () => {
    const { editor } = await mount({
      initialContent: "![shot](gone.png)",
      resolveImageSrc: (src) => ({
        failure: `No image is at ${src}`,
        src: src === "gone.png" ? null : `asset://localhost/notes/${src}`,
      }),
    });

    expect(screen.getByText("No image is at gone.png")).toBeInTheDocument();

    // The paragraph opens at 0, so the image is the node at 1.
    act(() => {
      editor.view.dispatch(
        editor.view.state.tr.setNodeMarkup(1, null, {
          alt: "shot",
          src: "shot.png",
        })
      );
    });

    expect(screen.queryByText("No image is at gone.png")).toBeNull();
    expect(screen.getByRole("img", { name: "shot" })).toHaveAttribute(
      "src",
      "asset://localhost/notes/shot.png"
    );
  });
});

describe("image viewer", () => {
  it("should show a double-clicked image in a dialog at its resolved source and select it", async () => {
    const { editor, image } = await mountImage(1);

    fireEvent.dblClick(image);

    const shown = within(await screen.findByRole("dialog")).getByRole("img", {
      name: "shot",
    });

    expect(shown).toHaveAttribute(
      "src",
      "asset://localhost/notes/attachments/shot.png"
    );
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(editor.state.selection.from).toBe(1);
  });

  it("should show the new file in an open viewer once the note's image loads it", async () => {
    const { editor } = await mount({
      initialContent: "![shot](attachments/shot.png)",
      resolveImageSrc: (src) => ({
        failure: `No image is at ${src}`,
        src: `asset://localhost/notes/${src}?v=${imageVersion(src)}`,
      }),
    });

    const image = editor.view.dom.querySelector('img[alt="shot"]');

    if (!(image instanceof HTMLImageElement)) {
      throw new TypeError("the image did not render");
    }

    Object.defineProperty(image, "naturalWidth", { value: 1 });
    fireEvent.dblClick(image);

    const viewer = await screen.findByRole("dialog");
    const before = image.src;

    expect(within(viewer).getByRole("img", { name: "shot" })).toHaveAttribute(
      "src",
      before
    );

    reloadImages(["attachments/shot.png"]);
    fireEvent.load(image);

    expect(image.src).not.toBe(before);
    expect(within(viewer).getByRole("img", { name: "shot" })).toHaveAttribute(
      "src",
      image.src
    );
  });

  it("should close an open viewer and focus the note once the note's image fails to load its file again", async () => {
    const { editor } = await mount({
      initialContent: "![shot](attachments/shot.png)",
      resolveImageSrc: (src) => ({
        failure: `No image is at ${src}`,
        src: `asset://localhost/notes/${src}?v=${imageVersion(src)}`,
      }),
    });

    const image = editor.view.dom.querySelector('img[alt="shot"]');

    if (!(image instanceof HTMLImageElement)) {
      throw new TypeError("the image did not render");
    }

    Object.defineProperty(image, "naturalWidth", { value: 1 });
    fireEvent.dblClick(image);
    await screen.findByRole("dialog");

    reloadImages(["attachments/shot.png"]);
    fireEvent.error(image);

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    expect(editor.view.hasFocus()).toBeTruthy();
  });

  it("should show a selected image from its open button", async () => {
    const { editor } = await mountImage(1);

    const open = within(editor.view.dom).getByRole("button", {
      name: "open image",
    });

    act(() => {
      editor.commands.setNodeSelection(1);
    });
    fireEvent.pointerDown(open, pointer(1, 10));
    fireEvent.click(open);

    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(
      within(await screen.findByRole("dialog")).getByRole("img", {
        name: "shot",
      })
    ).toBeInTheDocument();
  });

  it("should keep a selected image selected through a click that does not move", async () => {
    const { editor, image } = await mountImage(1);

    act(() => {
      editor.commands.setNodeSelection(1);
    });
    fireEvent.pointerDown(image, pointer(1, 10));
    fireEvent.pointerUp(image, pointer(1, 10));

    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  });

  it("should show a selected image with ⌘⇧O", async () => {
    const { editor } = await mountImage(1);

    act(() => {
      editor.commands.setNodeSelection(1);
      editor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(
      within(await screen.findByRole("dialog")).getByRole("img", {
        name: "shot",
      })
    ).toBeInTheDocument();
  });

  it("should keep the image selected and focused after the dialog closes", async () => {
    const user = userEvent.setup();
    const { editor } = await mountImage(1);

    act(() => {
      editor.commands.setNodeSelection(1);
      editor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(editor.view.hasFocus()).toBeTruthy();
  });

  it("should draw the image at its size on the screen", async () => {
    const ratio = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });
    onTestFinished(() => {
      Object.defineProperty(window, "devicePixelRatio", {
        configurable: true,
        value: ratio,
      });
    });
    const { image } = await mountImage(1000);

    fireEvent.dblClick(image);

    expect(
      within(await screen.findByRole("dialog"))
        .getByRole("img", { name: "shot" })
        .closest("[data-slot='viewer-content']")
    ).toHaveStyle("--viewer-width: 500px");
  });

  it("should close the viewer on a click beside the image", async () => {
    const user = userEvent.setup();
    const { image } = await mountImage(1000);

    fireEvent.dblClick(image);
    const dialog = await screen.findByRole("dialog");

    const beside = within(dialog)
      .getByRole("img", { name: "shot" })
      .closest("[data-slot='viewer-content']")?.parentElement;

    if (!(beside instanceof HTMLElement)) {
      throw new TypeError("the viewer has no frame");
    }

    await user.click(beside);

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("should close the viewer from its close button", async () => {
    const user = userEvent.setup();
    const { image } = await mountImage(1000);

    fireEvent.dblClick(image);
    const dialog = await screen.findByRole("dialog");

    await user.click(within(dialog).getByRole("button", { name: "close" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("should show zoom controls on an opened image", async () => {
    const { image } = await mountImage(1000);

    fireEvent.dblClick(image);

    const dialog = within(await screen.findByRole("dialog"));

    expect(dialog.getByRole("button", { name: "zoom in" })).toBeEnabled();
    expect(dialog.getByRole("button", { name: "zoom out" })).toBeEnabled();
    expect(dialog.getByRole("button", { name: "reset zoom" })).toBeDisabled();
  });

  it("should not open an image that did not load", async () => {
    const { image } = await mountImage(0);

    fireEvent.dblClick(image);

    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("link clicks", () => {
  it.each(["[note](other.md)", "[note](other.md) following text"])(
    "should leave caret placement to the editor when clicking after a link in %s",
    async (initialContent) => {
      const onNoteLinkClick = vi.fn<(href: string) => void>();
      const { editor } = await mount({ initialContent, onNoteLinkClick });
      const paragraph = screen.getByRole("paragraph");

      expect(clickAt(editor, paragraph, 5, 0)).toBeFalsy();
      expect(onNoteLinkClick).not.toHaveBeenCalled();
    }
  );

  it.each([1, 3, 5])(
    "should open a directly clicked link at text position %s",
    async (pos) => {
      const onNoteLinkClick = vi.fn<(href: string) => void>();

      const { editor } = await mount({
        initialContent: "[note](other.md)",
        onNoteLinkClick,
      });

      expect(clickAt(editor, screen.getByRole("link"), pos, 1)).toBeTruthy();
      expect(onNoteLinkClick).toHaveBeenCalledExactlyOnceWith("other.md");
    }
  );

  it("should open a link when clicking its formatted text", async () => {
    const onNoteLinkClick = vi.fn<(href: string) => void>();

    const { editor } = await mount({
      initialContent: "[**note**](other.md)",
      onNoteLinkClick,
    });

    expect(clickAt(editor, screen.getByText("note"), 3, 1)).toBeTruthy();
    expect(onNoteLinkClick).toHaveBeenCalledExactlyOnceWith("other.md");
  });

  it("should open the clicked destination where two links meet", async () => {
    const onNoteLinkClick = vi.fn<(href: string) => void>();

    const { editor } = await mount({
      initialContent: "[first](first.md)[second](second.md)",
      onNoteLinkClick,
    });

    expect(
      clickAt(editor, screen.getByRole("link", { name: "second" }), 6, 6)
    ).toBeTruthy();
    expect(onNoteLinkClick).toHaveBeenCalledExactlyOnceWith("second.md");
  });

  it("should open a clicked wikilink pill", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "[[other]]",
      onWikilinkClick,
    });

    expect(clickAt(editor, screen.getByText("other"), 1, 1)).toBeTruthy();
    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith("other");
  });

  it("should open a selected wikilink pill pressed again without moving", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "[[other]]",
      onWikilinkClick,
    });

    const pill = screen.getByText("other");
    // happy-dom lays nothing out, so the press is put on the pill at the DOM
    // boundary, where the drag and ProseMirror read the pointer's position.
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => pill,
    });
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => ({ offset: 0, offsetNode: pill }),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document, "elementFromPoint");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    });

    act(() => {
      editor.view.dispatch(
        editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 1))
      );
    });
    fireEvent.pointerDown(pill, { ...pointer(1, 10), metaKey: true });
    fireEvent.pointerUp(pill, { ...pointer(1, 10), metaKey: true });

    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith("other");
  });

  it("should leave out of wikilink completion a title that would read back as an alias", async () => {
    const { editor } = await mount({
      initialContent: "",
      titles: () => ["C# tips", "a|b", "Plain"],
    });

    act(() => {
      editor.chain().focus().insertContent("[[").run();
    });

    const options = await screen.findAllByRole("option");

    expect(options.map((option) => option.textContent)).toStrictEqual([
      "C# tips",
      "Plain",
    ]);
  });

  it("should open the note an aliased wikilink's link names", async () => {
    const onWikilinkClick = vi.fn<(link: string) => void>();

    const { editor } = await mount({
      initialContent: "[[other#part|shown]]",
      onWikilinkClick,
    });

    expect(clickAt(editor, screen.getByText("shown"), 1, 1)).toBeTruthy();
    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith("other#part");
  });

  it("should hand a [[#name]] link to the session with the heading as its fallback", async () => {
    const onWikilinkClick =
      vi.fn<(link: string, onMissing?: () => void) => void>();

    const { editor } = await mount({
      initialContent: "[[#1 priority]]",
      onWikilinkClick,
    });

    expect(clickAt(editor, screen.getByText("#1 priority"), 1, 1)).toBeTruthy();
    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith(
      "#1 priority",
      expect.any(Function)
    );
  });

  it("should move to the heading a wikilink names in its own note when no note has that name", async () => {
    const { editor } = await mount({
      initialContent: "[[#My Part]]\n\n## My Part",
      onWikilinkClick: (_link, onMissing) => {
        onMissing?.();
      },
    });

    expect(clickAt(editor, screen.getByText("#My Part"), 1, 1)).toBeTruthy();
    expect(editor.state.selection.$from.parent.textContent).toBe("My Part");
  });

  it("should leave a [[#heading]] press to ProseMirror in an editor that follows no wikilinks", async () => {
    await mount({ initialContent: "[[#missing]] after" });

    expect(
      fireEvent.mouseDown(screen.getByText("#missing"), { button: 0 })
    ).toBeTruthy();
  });

  it("should keep the selection when a [[#heading]] press names no heading", async () => {
    render(<Toaster />);

    const { editor } = await mount({
      initialContent: "[[#missing]]\n\n## Present\n\nlast paragraph",
      onWikilinkClick: (_link, onMissing) => {
        onMissing?.();
      },
    });

    const user = userEvent.setup();
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.focus();
    });
    const before = editor.state.selection.from;
    const pill = screen.getByText("#missing");

    expect(fireEvent.mouseDown(pill, { button: 0 })).toBeFalsy();

    await user.click(pill);

    expect(await screen.findByText("could not open link")).toBeVisible();
    expect(editor.state.selection.from).toBe(before);
  });

  it("should open a clicked embed's note", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "![[other]]",
      onWikilinkClick,
    });

    expect(clickAt(editor, screen.getByText("other"), 1, 1)).toBeTruthy();
    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith("other");
  });

  it("should open the note of an embed behind the caret with ⌘⇧O", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "![[other]] after",
      onWikilinkClick,
    });

    act(() => {
      editor.commands.setTextSelection(2);
      editor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith("other");
  });

  it("should leave caret placement to the editor beside a wikilink pill", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "[[other]]",
      onWikilinkClick,
    });

    expect(clickAt(editor, screen.getByRole("paragraph"), 2, 1)).toBeFalsy();
    expect(onWikilinkClick).not.toHaveBeenCalled();
  });

  it("should open a directly clicked relative file link", async () => {
    const onFileLinkClick = vi.fn<(href: string) => void>();

    const { editor } = await mount({
      initialContent: "[report](attachments/report.pdf)",
      onFileLinkClick,
    });

    expect(clickAt(editor, screen.getByRole("link"), 3, 1)).toBeTruthy();
    expect(onFileLinkClick).toHaveBeenCalledExactlyOnceWith(
      "attachments/report.pdf"
    );
  });

  it("should open an external URL through the native opener and prevent browser navigation", async () => {
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
    mockIPC(invoke);
    onTestFinished(clearMocks);

    const { editor } = await mount({
      initialContent: "[site](https://example.com)",
    });

    const anchor = screen.getByRole("link");

    expect(clickAt(editor, anchor, 3, 1)).toBeTruthy();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("plugin:opener|open_url", {
      openWith: undefined,
      url: "https://example.com",
    });
    expect(fireEvent.click(anchor)).toBeFalsy();
  });

  it("should refuse an unsafe link and prevent browser navigation", async () => {
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
    mockIPC(invoke);
    onTestFinished(clearMocks);
    render(<Toaster />);

    const { editor } = await mount({
      initialContent: "[refused](vscode://file/tmp)",
    });

    const anchor = screen.getByText("refused");

    act(() => {
      expect(clickAt(editor, anchor, 4, 1)).toBeTruthy();
    });

    expect(anchor).toHaveAttribute("href", "");
    expect(
      await screen.findByText("That link uses a scheme notras will not open")
    ).toBeVisible();
    expect(screen.getByText("could not open link")).toBeVisible();
    expect(invoke).not.toHaveBeenCalled();
    expect(fireEvent.click(anchor)).toBeFalsy();
  });
});

/** The colored runs of every embedded note's code, as text. */
function embeddedSyntax() {
  return [...document.querySelectorAll(".embed-body .syntax-token")].map(
    (span) => span.textContent
  );
}

describe("embeds", () => {
  it.each([
    { attrs: {}, mark: "bold" },
    { attrs: {}, mark: "italic" },
    { attrs: {}, mark: "strike" },
    { attrs: {}, mark: "underline" },
    { attrs: {}, mark: "code" },
    { attrs: { href: "https://example.com" }, mark: "link" },
  ])(
    "should leave a selected embed unmarked after applying $mark",
    async ({ attrs, mark }) => {
      const { editor, handle } = await mount({ initialContent: "![[Atlas]]" });

      act(() => {
        editor.commands.setNodeSelection(1);
        editor.commands.toggleMark(mark, attrs);
      });

      expect(editor.state.doc.nodeAt(1)?.marks).toStrictEqual([]);
      expect(editor.state.selection).toBeInstanceOf(NodeSelection);
      expect(editor.state.selection.from).toBe(1);
      expect(
        editor.view.dom.querySelector("[data-embed]")?.parentElement?.tagName
      ).toBe("P");
      expect(handle.getContent()).toBe("![[Atlas]]");
    }
  );

  it("should preserve text formatting around an unmarked embed through undo and redo", async () => {
    const { editor, handle } = await mount({
      initialContent: "left ![[Atlas]] right",
    });

    const before = editor.getJSON();

    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 13 });
      editor.commands.toggleBold();
    });

    const formatted = editor.getJSON();

    expect(
      editor.state.doc.nodeAt(1)?.marks.map((mark) => mark.type.name)
    ).toStrictEqual(["bold"]);
    expect(editor.state.doc.nodeAt(6)?.marks).toStrictEqual([]);
    expect(
      editor.state.doc.nodeAt(7)?.marks.map((mark) => mark.type.name)
    ).toStrictEqual(["bold"]);
    expect(editor.state.selection.from).toBe(1);
    expect(editor.state.selection.to).toBe(13);
    expect(handle.getContent()).toBe("**left** ![[Atlas]] **right**");

    act(() => {
      editor.commands.undo();
    });

    expect(editor.getJSON()).toStrictEqual(before);

    act(() => {
      editor.commands.redo();
    });

    expect(editor.getJSON()).toStrictEqual(formatted);
    expect(handle.getContent()).toBe("**left** ![[Atlas]] **right**");
  });

  it("should paste an unmarked embed while keeping the surrounding text bold", async () => {
    const { editor, handle } = await mount({ initialContent: "" });
    const clipboardData = new DataTransfer();

    clipboardData.setData("text/plain", "left Atlas right");
    clipboardData.setData(
      "text/html",
      '<p><strong>left <span data-embed="Atlas" data-wikilink="Atlas">Atlas</span> right</strong></p>'
    );
    act(() => {
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
    });

    expect(editor.state.doc.nodeAt(6)?.type.name).toBe("embed");
    expect(editor.state.doc.nodeAt(6)?.marks).toStrictEqual([]);
    expect(handle.getContent()).toBe("**left** ![[Atlas]] **right**");
  });

  it("should insert an unmarked embed while retaining bold for subsequent typing", async () => {
    const { editor, handle } = await mount({ initialContent: "left" });

    act(() => {
      editor.commands.insertContentAt(5, " ");
      editor.commands.setTextSelection(6);
      editor.commands.toggleBold();
      editor.view.dispatch(
        editor.state.tr.replaceSelectionWith(
          editor.schema.node("embed", { title: "Atlas" })
        )
      );
      editor.commands.insertContent("right");
    });

    expect(editor.state.doc.nodeAt(6)?.type.name).toBe("embed");
    expect(editor.state.doc.nodeAt(6)?.marks).toStrictEqual([]);
    expect(handle.getContent()).toBe("left ![[Atlas]]**right**");
  });

  it.each(["![[Atlas]]", "![[Atlas]]next"])(
    "should retain print separators after bold is applied to an embed before a hard break in %s",
    async (initialContent) => {
      const { editor } = await mount({
        initialContent,
        watchEmbed: (_title, show) => {
          show({
            body: "**arrived**",
            resolveImageSrc: (src) => ({ failure: "", src }),
          });

          return () => {};
        },
      });

      await screen.findByText("arrived");

      act(() => {
        editor.commands.setTextSelection(2);
        editor.commands.setHardBreak();
        editor.commands.setNodeSelection(1);
        editor.commands.keyboardShortcut("Mod-b");
      });

      const embed = editor.view.dom.querySelector(".embed[data-shown]");

      expect(embed?.parentElement?.tagName).toBe("P");
      expect(
        editor.view.dom.querySelector(
          ".embed[data-shown] + .ProseMirror-separator + br"
        )
      ).not.toBeNull();
      expect(embed?.querySelector("strong")?.textContent).toBe("arrived");
    }
  );

  it("should show the embedded note's body in the embed's place", async () => {
    await mount({
      initialContent: "see ![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "# Atlas\n\nthe atlas body",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    expect(screen.getByText("the atlas body")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Atlas" })).toBeInTheDocument();
  });

  it("should say why in the embed's place when its note does not show", async () => {
    await mount({
      initialContent: "see ![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({ failure: 'No note is named "atlas"' });

        return () => {};
      },
    });

    expect(screen.getByText('No note is named "atlas"')).toBeInTheDocument();
  });

  it("should color the whole of an embedded note's long code block for a print", async () => {
    const code = Array.from(
      { length: 1200 },
      (_, i) => `const v${i} = ${i};`
    ).join("\n");

    const { handle } = await mount({
      initialContent: "see ![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: `\`\`\`ts\n${code}\n\`\`\``,
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    expect(embeddedSyntax()).not.toContain("1199");

    const windowAgain = handle.revealSyntax();

    expect(embeddedSyntax()).toContain("1199");

    windowAgain();

    expect(embeddedSyntax()).not.toContain("1199");
  });

  it("should color the whole of an embed's long code block when it refreshes during a print", async () => {
    const code = Array.from(
      { length: 1200 },
      (_, i) => `const v${i} = ${i};`
    ).join("\n");

    const refreshes: (() => void)[] = [];

    const { handle } = await mount({
      initialContent: "see ![[Atlas]]",
      watchEmbed: (_title, show) => {
        const draw = () => {
          show({
            body: `\`\`\`ts\n${code}\n\`\`\``,
            resolveImageSrc: (src) => ({ failure: "", src }),
          });
        };

        draw();
        refreshes.push(draw);

        return () => {};
      },
    });

    const windowAgain = handle.revealSyntax();
    act(() => {
      for (const refresh of refreshes) {
        refresh();
      }
    });

    await waitFor(() => {
      expect(embeddedSyntax()).toContain("1199");
    });

    windowAgain();

    expect(embeddedSyntax()).not.toContain("1199");
  });

  it("should color the whole of an embed's long code block before a frame passes when it refreshes during a print", async () => {
    const code = Array.from(
      { length: 1200 },
      (_, i) => `const v${i} = ${i};`
    ).join("\n");

    const refreshes: (() => void)[] = [];

    const { handle } = await mount({
      initialContent: "see ![[Atlas]]",
      watchEmbed: (_title, show) => {
        const draw = () => {
          show({
            body: `\`\`\`ts\n${code}\n\`\`\``,
            resolveImageSrc: (src) => ({ failure: "", src }),
          });
        };

        draw();
        refreshes.push(draw);

        return () => {};
      },
    });

    const windowAgain = handle.revealSyntax();
    act(() => {
      for (const refresh of refreshes) {
        refresh();
      }
    });

    expect(embeddedSyntax()).toContain("1199");

    windowAgain();
  });

  it("should window an embed's long code block again when it refreshes during a print that ends before its next frame", async () => {
    const code = Array.from(
      { length: 1200 },
      (_, i) => `const v${i} = ${i};`
    ).join("\n");

    const refreshes: (() => void)[] = [];

    const { handle } = await mount({
      initialContent: "see ![[Atlas]]",
      watchEmbed: (_title, show) => {
        const draw = () => {
          show({
            body: `\`\`\`ts\n${code}\n\`\`\``,
            resolveImageSrc: (src) => ({ failure: "", src }),
          });
        };

        draw();
        refreshes.push(draw);

        return () => {};
      },
    });

    const windowAgain = handle.revealSyntax();
    act(() => {
      for (const refresh of refreshes) {
        refresh();
      }
    });
    windowAgain();

    await waitFor(() => {
      expect(embeddedSyntax()).not.toContain("1199");
    });
  });

  it("should show an embedded image in the viewer from its open button", async () => {
    await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "![shot](attachments/shot.png)",
          resolveImageSrc: (src) => ({
            failure: "",
            src: `asset://localhost/notes/${src}`,
          }),
        });

        return () => {};
      },
    });
    const image = await screen.findByRole("img", { name: "shot" });
    Object.defineProperty(image, "naturalWidth", { value: 1 });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "open image" }));

    expect(
      within(await screen.findByRole("dialog")).getByRole("img", {
        name: "shot",
      })
    ).toHaveAttribute("src", "asset://localhost/notes/attachments/shot.png");
  });

  it("should draw no resize handle on an embedded image", async () => {
    await mount({
      initialContent: "![[photo.png]]",
      watchEmbed: (_title, show) => {
        show({
          body: "![photo.png](attachments/photo.png)",
          image: true,
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    const image = await screen.findByRole("img", { name: "photo.png" });

    expect(image.parentElement?.querySelector(".image-handle")).toBeNull();
  });

  it.each([
    { content: "![[a.png]]![[b.png]]", name: "another embed" },
    { content: "![[a.png]][[Note]]", name: "a wikilink" },
  ])(
    "should open the selected image embed with ⌘⇧O when $name follows it",
    async ({ content }) => {
      const onWikilinkClick = vi.fn<(title: string) => void>();

      const { editor } = await mount({
        initialContent: content,
        onWikilinkClick,
        watchEmbed: (title, show) => {
          show({
            body: `![${title}](attachments/${title})`,
            image: true,
            resolveImageSrc: (src) => ({
              failure: "",
              src: `asset://localhost/notes/${src}`,
            }),
          });

          return () => {};
        },
      });

      const image = await screen.findByRole("img", { name: "a.png" });

      Object.defineProperty(image, "naturalWidth", { value: 1 });

      act(() => {
        editor.commands.setNodeSelection(1);
        editor.commands.keyboardShortcut("Mod-Shift-o");
      });

      expect(
        within(await screen.findByRole("dialog")).getByRole("img", {
          name: "a.png",
        })
      ).toBeInTheDocument();
      expect(onWikilinkClick).not.toHaveBeenCalled();
    }
  );

  it("should follow no link on a click on an image embed", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "![[photo.png]]",
      onWikilinkClick,
      watchEmbed: (_title, show) => {
        show({
          body: "![photo.png](attachments/photo.png)",
          image: true,
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    const image = await screen.findByRole("img", { name: "photo.png" });

    expect(clickAt(editor, image, 1, 1)).toBeFalsy();
    expect(onWikilinkClick).not.toHaveBeenCalled();
    expect(image.closest(".embed")).not.toHaveAttribute("data-wikilink");
  });

  it("should open a shown image embed in the viewer with ⌘⇧O beside it", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "![[photo.png]]",
      onWikilinkClick,
      watchEmbed: (_title, show) => {
        show({
          body: "![photo.png](attachments/photo.png)",
          image: true,
          resolveImageSrc: (src) => ({
            failure: "",
            src: `asset://localhost/notes/${src}`,
          }),
        });

        return () => {};
      },
    });

    const image = await screen.findByRole("img", { name: "photo.png" });

    Object.defineProperty(image, "naturalWidth", { value: 1 });

    act(() => {
      editor.commands.setTextSelection(1);
      editor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(
      within(await screen.findByRole("dialog")).getByRole("img", {
        name: "photo.png",
      })
    ).toHaveAttribute("src", "asset://localhost/notes/attachments/photo.png");
    expect(onWikilinkClick).not.toHaveBeenCalled();
  });

  it("should stay quiet on a click or ⌘⇧O when an image embed's image is missing", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "![[gone.png]]",
      onWikilinkClick,
      watchEmbed: (_title, show) => {
        show({ failure: 'No image is named "gone.png"', image: true });

        return () => {};
      },
    });

    expect(
      clickAt(editor, screen.getByText('No image is named "gone.png"'), 1, 1)
    ).toBeFalsy();

    act(() => {
      editor.commands.setTextSelection(1);
      editor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(onWikilinkClick).not.toHaveBeenCalled();
  });

  it("should open a note embed's note when its body could not be read", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      onWikilinkClick,
      watchEmbed: (_title, show) => {
        show({ failure: "No such file" });

        return () => {};
      },
    });

    expect(
      clickAt(editor, screen.getByText("No such file"), 1, 1)
    ).toBeTruthy();
    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith("Atlas");
  });

  it("should leave a press on a control in the embedded note to that control", async () => {
    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "plain words\n\n![shot](attachments/shot.png)\n\n```js\nconst x = 1;\n```",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    const pressed = vi.fn<() => void>();

    act(() => {
      editor.registerPlugin(
        new Plugin({
          props: {
            handleDOMEvents: {
              mousedown: () => {
                pressed();

                return false;
              },
            },
          },
        })
      );
    });

    const user = userEvent.setup();
    const open = await screen.findByRole("button", { name: "open image" });
    const words = screen.getByText("plain words");

    await user.pointer({
      keys: "[MouseLeft]",
      target: screen.getByRole("button", { name: "copy code" }),
    });
    // Released on the words: a click on open would cover the note with the viewer.
    await user.pointer({ keys: "[MouseLeft>]", target: open });
    await user.pointer({ keys: "[/MouseLeft]", target: words });

    expect(pressed).not.toHaveBeenCalled();

    await user.pointer({ keys: "[MouseLeft>]", target: words });

    expect(pressed).toHaveBeenCalledOnce();
  });

  it("should mark the embed shown only once its body has drawn", async () => {
    const shows: ((body: string) => void)[] = [];

    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        shows.push((body) => {
          show({ body, resolveImageSrc: (src) => ({ failure: "", src }) });
        });

        return () => {};
      },
    });

    const embed = editor.view.dom.querySelector(".embed");

    shows[0]?.("arrived");

    expect(embed).not.toHaveAttribute("data-shown");
    expect(await screen.findByText("arrived")).toBeInTheDocument();
    expect(embed).toHaveAttribute("data-shown");
  });

  it("should mark the embed the caret sits beside, and only while it does", async () => {
    const { editor } = await mount({
      initialContent: "![[Atlas]]\n\nnext",
      watchEmbed: (_title, show) => {
        show({
          body: "arrived",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    await screen.findByText("arrived");
    const embed = editor.view.dom.querySelector(".embed");

    act(() => {
      editor.commands.setTextSelection(1);
    });

    expect(embed).toHaveAttribute("data-caret", "before");

    act(() => {
      editor.commands.setTextSelection(2);
    });

    expect(embed).toHaveAttribute("data-caret", "after");

    act(() => {
      editor.commands.setNodeSelection(1);
    });

    expect(embed).not.toHaveAttribute("data-caret");

    act(() => {
      editor.commands.setTextSelection(5);
    });

    expect(embed).not.toHaveAttribute("data-caret");
  });

  it("should keep a click out of an embed's read-only editor, so no ring outlives it", async () => {
    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "arrived",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    await screen.findByText("arrived");
    const inner = editor.view.dom.querySelector(".embed-body .ProseMirror");

    if (
      inner === null ||
      !("editor" in inner) ||
      !(inner.editor instanceof TiptapEditor)
    ) {
      throw new Error("the embed drew no editor");
    }

    const { view } = inner.editor;

    expect(
      view.someProp("handleClick", (handler) =>
        handler(view, 1, new MouseEvent("mouseup"))
      )
    ).toBeTruthy();
  });

  it("should mark nothing inside an embed's read-only editor", async () => {
    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "![shot](shot.png)",
          image: true,
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    await waitFor(() => {
      expect(
        editor.view.dom.querySelector(".embed-body [data-image]")
      ).not.toBeNull();
    });

    expect(
      editor.view.dom.querySelector(".embed-body [data-caret]")
    ).toBeNull();
  });

  it("should draw a hard break after an embed where the print sheet removes it", async () => {
    const { editor } = await mount({
      initialContent: "![[Atlas]]  \nnext",
      watchEmbed: (_title, show) => {
        show({
          body: "arrived",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    await screen.findByText("arrived");

    expect(
      editor.view.dom.querySelector(
        ".embed[data-shown] + .ProseMirror-separator + br"
      )
    ).not.toBeNull();
  });

  it("should open a paragraph with the separator the embed's margin rule reads", async () => {
    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "arrived",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    await screen.findByText("arrived");

    expect(
      editor.view.dom.querySelector(
        ".ProseMirror-separator:first-child + .embed[data-shown]"
      )
    ).not.toBeNull();
  });

  it("should give an embedded code block its copy button but no language picker", async () => {
    await mount({
      initialContent: "```ts\nconst host = 1;\n```\n\n![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "```js\nconst embedded = 1;\n```",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    expect(
      await screen.findAllByRole("button", { name: "copy code" })
    ).toHaveLength(2);
    expect(
      screen.getAllByRole("combobox", { name: "code language" })
    ).toHaveLength(1);
  });

  it("should draw a table in the embedded note", async () => {
    await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "| a | b |\n| --- | --- |\n| one | two |",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    await waitFor(() => {
      expect(screen.getByRole("table")).toBeInTheDocument();
    });

    expect(screen.getByRole("cell", { name: "two" })).toBeInTheDocument();
  });

  it("should draw an embed inside the embedded note as a pill", async () => {
    const watched: string[] = [];

    await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (title, show) => {
        watched.push(title);
        show({
          body: "see ![[Deeper]]",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    expect(watched).toStrictEqual(["Atlas"]);
    expect(screen.getByText("Deeper")).toBeInTheDocument();
  });

  it("should show the title until the embedded note arrives, then stop following it once removed", async () => {
    const shows: ((note: { body: string } | null) => void)[] = [];
    const stop = vi.fn<() => void>();

    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        shows.push((note) => {
          show(
            note === null
              ? null
              : { ...note, resolveImageSrc: (src) => ({ failure: "", src }) }
          );
        });

        return stop;
      },
    });

    expect(screen.getByText("Atlas")).toBeInTheDocument();

    act(() => {
      shows[0]?.({ body: "arrived" });
    });

    expect(screen.getByText("arrived")).toBeInTheDocument();

    act(() => {
      editor.commands.setContent("gone", { contentType: "markdown" });
    });

    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("events inside an embed", () => {
  it("should open the embedded note from a click on a drawing in its body", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();

    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      onWikilinkClick,
      watchEmbed: (_title, show) => {
        show({
          body: "```mermaid\ngraph TD\n  A --> B\n```",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    const diagram = await screen.findByRole("img", { name: "diagram" });

    expect(clickAt(editor, diagram, 1, 1)).toBeTruthy();
    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith("Atlas");
  });

  it("should open the embedded note from a click on a link in its body", async () => {
    const onWikilinkClick = vi.fn<(title: string) => void>();
    const onNoteLinkClick = vi.fn<(href: string) => void>();

    const { editor } = await mount({
      initialContent: "![[Atlas]]",
      onNoteLinkClick,
      onWikilinkClick,
      watchEmbed: (_title, show) => {
        show({
          body: "see [site](other.md) here",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    expect(
      clickAt(editor, screen.getByRole("link", { name: "site" }), 1, 1)
    ).toBeTruthy();
    expect(onWikilinkClick).toHaveBeenCalledExactlyOnceWith("Atlas");
    expect(onNoteLinkClick).not.toHaveBeenCalled();
  });

  it("should leave a press on a fragment link in its body to the editor, so the click opens the embedded note", async () => {
    await mount({
      initialContent: "![[Atlas]]",
      watchEmbed: (_title, show) => {
        show({
          body: "see [top](#top) here",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    expect(
      fireEvent.mouseDown(screen.getByRole("link", { name: "top" }), {
        button: 0,
      })
    ).toBeTruthy();
  });

  it("should edit the embed itself from the preview of a pill in its body", async () => {
    const { handle } = await mount({
      initialContent: "see ![[Atlas]]",
      resolveWikilink: () => "atlas.md",
      watchEmbed: (_title, show) => {
        show({
          body: "see [[Deeper]]",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    fireEvent.mouseOver(screen.getByText("Deeper"));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "edit link" }));

    expect(screen.getByRole("textbox", { name: "note title" })).toHaveValue(
      "Atlas"
    );
    expect(handle.getContent()).toBe("see ![[Atlas]]");
  });
});

describe("heading links", () => {
  it("should focus a heading when the click starts outside the editor", async () => {
    render(<input aria-label="outside" />);

    const { editor } = await mount({
      focusOnMount: false,
      initialContent: "[go](#target)\n\n## Target",
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("textbox", { name: "outside" }));

    expect(editor.isFocused).toBeFalsy();

    await user.click(screen.getByRole("link"));

    expect(editor.isFocused).toBeTruthy();
    expect(editor.state.selection.$from.parent.textContent).toBe("Target");
    expect(editor.state.selection.$from.parentOffset).toBe(0);
  });

  it.each(["#missing", "#%FF"])(
    "should prevent browser caret movement when clicking %s",
    async (fragment) => {
      render(<Toaster />);

      const { editor, scroller } = await mount({
        initialContent: `[go](${fragment})\n\n## Present\n\nlast paragraph`,
      });

      const user = userEvent.setup();
      act(() => {
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
        editor.view.focus();
      });
      scroller.scrollTop = 80;
      const before = editor.state.selection.from;
      const link = screen.getByRole("link");

      expect(fireEvent.mouseDown(link, { button: 0 })).toBeFalsy();

      await user.click(link);

      expect(await screen.findByText("could not open link")).toBeVisible();
      expect(editor.state.selection.from).toBe(before);
      expect(scroller.scrollTop).toBe(80);
    }
  );

  it("should resolve an encoded fragment against the edited heading", async () => {
    const { editor, handle } = await mount({
      initialContent: "[go](#d%C3%A9j%C3%A0-vu)\n\n## Old",
    });

    act(() => {
      editor.commands.setTextSelection({ from: 5, to: 8 });
      editor.commands.insertContent("Déjà Vu");
    });
    const before = handle.getContent();
    const user = userEvent.setup();
    await user.click(screen.getByRole("link"));

    expect(editor.state.selection.$from.parent.textContent).toBe("Déjà Vu");
    expect(editor.state.selection.$from.parentOffset).toBe(0);
    expect(handle.getContent()).toBe(before);

    act(() => {
      editor.commands.undo();
    });

    expect(handle.getContent().trimEnd()).toBe(
      "[go](#d%C3%A9j%C3%A0-vu)\n\n## Old"
    );
  });

  it("should report an invalid fragment without changing the selection", async () => {
    render(<Toaster />);

    const { editor } = await mount({
      initialContent: "[go](#%FF)\n\n## Heading",
    });

    act(() => {
      editor.commands.setTextSelection(2);
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("link"));

    expect(
      await screen.findByText(
        "The heading fragment has invalid percent encoding."
      )
    ).toBeVisible();
    expect(editor.state.selection.from).toBe(2);
  });

  it.each(["click", "keyboard"])(
    "should focus the duplicate heading through a %s",
    async (activation) => {
      const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
      mockIPC(invoke);
      onTestFinished(clearMocks);

      const { editor, handle } = await mount({
        initialContent: "[go](#repeat-1)\n\n## Repeat\n\n## Repeat\n\nafter",
      });

      const before = handle.getContent();
      const user = userEvent.setup();
      act(() => {
        editor.commands.setTextSelection(2);
        editor.view.focus();
      });
      await (activation === "click"
        ? user.click(screen.getByRole("link"))
        : user.keyboard("{Control>}{Shift>}o{/Shift}{/Control}"));

      expect(editor.state.selection.$from.parent.textContent).toBe("Repeat");
      expect(editor.state.selection.from).toBe(13);
      expect(editor.state.selection.empty).toBeTruthy();
      expect(editor.isFocused).toBeTruthy();
      expect(handle.getContent()).toBe(before);
      expect(invoke).not.toHaveBeenCalled();
    }
  );

  it("should focus the heading of a link inside the selection pressed without moving", async () => {
    const { editor } = await mount({
      initialContent: "[go](#target)\n\n## Target",
    });

    const anchor = screen.getByRole("link");
    // happy-dom lays nothing out, so the press is put on the link at the DOM
    // boundary, where the drag and ProseMirror read the pointer's position.
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => anchor,
    });
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => ({ offset: 1, offsetNode: anchor.firstChild }),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document, "elementFromPoint");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    });

    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 3 });
    });
    fireEvent.pointerDown(anchor, pointer(1, 10));
    fireEvent.pointerUp(anchor, pointer(1, 10));

    expect(editor.state.selection.$from.parent.textContent).toBe("Target");
    expect(editor.state.selection.$from.parentOffset).toBe(0);
  });

  it("should report a missing heading once after an earlier press on the link was released outside the editor", async () => {
    render(<Toaster />);

    const { editor } = await mount({
      initialContent: "[go](#missing)\n\n## Present",
    });

    const anchor = screen.getByRole("link");
    // happy-dom lays nothing out, so the press is put on the link at the DOM
    // boundary, where the drag and ProseMirror read the pointer's position.
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => anchor,
    });
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => ({ offset: 1, offsetNode: anchor.firstChild }),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document, "elementFromPoint");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    });

    const user = userEvent.setup();
    await user.pointer([
      {
        coords: { clientX: 10, clientY: 0 },
        keys: "[MouseLeft>]",
        target: anchor,
      },
      { target: document.body },
      { keys: "[/MouseLeft]" },
    ]);
    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 3 });
    });
    await user.pointer({
      coords: { clientX: 10, clientY: 0 },
      keys: "[MouseLeft]",
      target: anchor,
    });

    expect(
      await screen.findAllByText('No heading matches "#missing".')
    ).toHaveLength(1);
  });

  it("should report a missing heading once for a link inside the selection clicked without moving", async () => {
    render(<Toaster />);

    const { editor } = await mount({
      initialContent: "[go](#missing)\n\n## Present",
    });

    const anchor = screen.getByRole("link");
    // happy-dom lays nothing out, so the press is put on the link at the DOM
    // boundary, where the drag and ProseMirror read the pointer's position.
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => anchor,
    });
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => ({ offset: 1, offsetNode: anchor.firstChild }),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document, "elementFromPoint");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    });

    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 3 });
    });
    const user = userEvent.setup();
    await user.pointer({
      coords: { clientX: 10, clientY: 0 },
      keys: "[MouseLeft]",
      target: anchor,
    });

    expect(
      await screen.findAllByText('No heading matches "#missing".')
    ).toHaveLength(1);
    expect(editor.state.selection.from).toBe(1);
    expect(editor.state.selection.to).toBe(3);
  });

  it.each([1, 2])(
    "should leave the caret where it was on a heading link pressed with button %i",
    async (button) => {
      const { editor } = await mount({
        initialContent: "[go](#target)\n\n## Target",
      });

      const anchor = screen.getByRole("link");
      // happy-dom lays nothing out, so the press is put on the link at the DOM
      // boundary, where ProseMirror reads the pointer's position.
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: () => anchor,
      });
      Object.defineProperty(document, "caretPositionFromPoint", {
        configurable: true,
        value: () => ({ offset: 1, offsetNode: anchor.firstChild }),
      });
      onTestFinished(() => {
        Reflect.deleteProperty(document, "elementFromPoint");
        Reflect.deleteProperty(document, "caretPositionFromPoint");
      });

      act(() => {
        editor.commands.setTextSelection(3);
      });
      fireEvent.mouseDown(anchor, { button });
      fireEvent.mouseUp(anchor, { button });

      expect(editor.state.selection.from).toBe(3);
    }
  );

  it("should report a missing heading without moving the caret", async () => {
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
    mockIPC(invoke);
    onTestFinished(clearMocks);
    render(<Toaster />);

    const { editor } = await mount({
      initialContent: "[go](#missing)\n\n## Present",
    });

    const user = userEvent.setup();
    act(() => {
      editor.commands.setTextSelection(2);
      editor.view.focus();
    });
    await user.keyboard("{Control>}{Shift>}o{/Shift}{/Control}");

    expect(
      await screen.findByText('No heading matches "#missing".')
    ).toBeVisible();
    expect(editor.state.selection.from).toBe(2);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("caret set through the handle", () => {
  it("should center a caret that lands off screen and leave a visible one in place", async () => {
    const { editor, handle, scroller } = await mount({});

    const viewport = scroller.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]'
    );

    if (viewport === null) {
      throw new Error("the viewport did not mount");
    }

    let caretTop = 990;

    // Fakes layout at the DOM boundary, which the test environment has none of.
    Object.defineProperty(viewport, "getBoundingClientRect", {
      value: () => ({ bottom: 600, top: 0 }),
    });

    const caret = vi
      .spyOn(Range.prototype, "getBoundingClientRect")
      .mockImplementation(() => new DOMRect(0, caretTop, 0, 20));

    onTestFinished(() => {
      caret.mockRestore();
    });

    act(() => {
      handle.setCaretSourceOffset("first\n\nsecond".length);
    });

    expect(editor.state.selection.$from.parent.textContent).toBe("second");
    expect(viewport.scrollTop).toBe(700);

    caretTop = 580;
    act(() => {
      handle.setCaretSourceOffset("first".length);
    });

    expect(viewport.scrollTop).toBe(700);
  });
});

describe("caret between two lists", () => {
  it("should report its offset once the text there is deleted", async () => {
    const { editor, handle } = await mount({
      initialContent: "- a\n\nmid\n\n- b",
    });

    act(() => {
      editor.commands.deleteRange({ from: 8, to: 11 });
      editor.commands.setTextSelection(8);
    });

    expect(handle.getContent()).toContain("* b");
    expect(handle.getCaretSourceOffset()).toBe("- a\n\n".length);
  });

  it("should report its offset beside a literal star in the lower list", async () => {
    const { editor, handle } = await mount({
      initialContent: "- a\n\nmid\n\n- 1 * 2* 3",
    });

    act(() => {
      editor.commands.deleteRange({ from: 8, to: 11 });
      // After the first star.
      editor.commands.setTextSelection(15);
    });

    const content = handle.getContent();

    expect(content).toContain("* 1 * 2* 3");
    expect(handle.getCaretSourceOffset()).toBe(content.indexOf(" 2* 3"));
  });
});

describe("caret beside a sized image over a nested list", () => {
  it("should report its offset on each side of the image", async () => {
    const image = '<img src="a.png" alt="" width="100">';

    const { editor, handle } = await mount({
      initialContent: `- ${image}\n\n  - b`,
    });

    const offsets = [3, 4].map((position) => {
      act(() => {
        editor.commands.setTextSelection(position);
      });

      return handle.getCaretSourceOffset();
    });

    expect(offsets).toStrictEqual([2, 2 + image.length]);
  });
});

describe("text inserted through the handle", () => {
  it.each([
    ["a header cell", 5, "| a[f](a.pdf) | b |", "| c | d |"],
    ["a cell", 17, "| a | b |", "| c[f](a.pdf) | d |"],
  ])(
    "should stay in %s that holds the caret",
    async (_name, caret, header, row) => {
      const { editor, handle } = await mount({
        initialContent: "| a | b |\n| --- | --- |\n| c | d |",
      });

      act(() => {
        editor.commands.setTextSelection(caret);
        handle.insertText("[f](a.pdf)");
      });

      const [first, , last] = handle
        .getContent()
        .trimEnd()
        .split("\n")
        .map((line) => line.replaceAll(/ +/gu, " "));

      expect(editor.state.doc.childCount).toBe(2);
      expect(first).toBe(header);
      expect(last).toBe(row);
    }
  );
});

describe("a divider typed in a table cell", () => {
  it.each(["---", "*** ", "___ "])("should stay text for %j", async (typed) => {
    const { editor } = await mount({
      initialContent: "| a | b |\n| --- | --- |\n|  | d |",
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus(16);
    });
    await user.keyboard(typed);

    expect(editor.state.doc.firstChild?.textContent).toBe(`ab${typed}d`);
  });

  it("should still make one in a paragraph", async () => {
    const { editor } = await mount({ initialContent: "" });
    const user = userEvent.setup();

    act(() => {
      editor.commands.focus();
    });
    await user.keyboard("---");

    expect(editor.state.doc.firstChild?.type.name).toBe("horizontalRule");
  });
});

describe("focus through the handle", () => {
  it("should keep the viewport where it was when focus reveals the caret", async () => {
    const { editor, handle, scroller } = await mount({ focusOnMount: false });

    const viewport = scroller.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]'
    );

    if (viewport === null) {
      throw new Error("the viewport did not mount");
    }

    // Fakes WebKit at the DOM boundary: focus reads `preventScroll` the way a
    // supporting engine does and still scrolls the caret into view inside the
    // call. ProseMirror decides once per module, on its first focus, whether
    // the engine honors the option, so this runs before any other focus here.
    Object.defineProperty(editor.view.dom, "focus", {
      value(this: HTMLElement, options?: FocusOptions) {
        HTMLElement.prototype.focus.call(this, {
          preventScroll: options?.preventScroll,
        });
        viewport.scrollTop = 0;
      },
    });
    viewport.scrollTop = 120;

    act(() => {
      handle.focus();
    });

    expect(document.activeElement).toBe(editor.view.dom);
    expect(viewport.scrollTop).toBe(120);
  });
});

describe("link hover", () => {
  it.each(["[note](other.md)", "[[note]]"])(
    "should wait 300 ms before showing the edit preview for %s",
    async (initialContent) => {
      await mount({ initialContent, resolveWikilink: () => "other.md" });
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });

      fireEvent.mouseOver(screen.getByText("note"));

      expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();

      act(() => {
        vi.advanceTimersByTime(299);
      });

      expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();

      act(() => {
        vi.advanceTimersByTime(1);
      });

      expect(screen.getByRole("button", { name: "edit link" })).toBeVisible();
      expect(screen.getByText("other.md")).toBeVisible();
    }
  );

  it.each(["[[Atlas]]", "![[Atlas]]"])(
    "should rename %s from the preview's edit button",
    async (initialContent) => {
      const { handle } = await mount({
        initialContent,
        resolveWikilink: () => "atlas.md",
      });

      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });

      fireEvent.mouseOver(screen.getByText("Atlas"));
      act(() => {
        vi.advanceTimersByTime(300);
      });
      vi.useRealTimers();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "edit link" }));
      const title = screen.getByRole("textbox", { name: "note title" });
      await user.clear(title);
      await user.type(title, "Globe");
      await user.click(screen.getByRole("button", { name: "apply link" }));

      expect(handle.getContent()).toBe(
        initialContent.replace("Atlas", "Globe")
      );
    }
  );

  it.each(["[[Atlas]]", "![[Atlas]]"])(
    "should refuse to rename %s to a title holding a bracket and say why",
    async (initialContent) => {
      const { handle } = await mount({
        initialContent,
        resolveWikilink: () => "atlas.md",
      });

      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });

      fireEvent.mouseOver(screen.getByText("Atlas"));
      act(() => {
        vi.advanceTimersByTime(300);
      });
      vi.useRealTimers();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "edit link" }));
      const title = screen.getByRole("textbox", { name: "note title" });
      await user.clear(title);
      await user.type(title, "a]b");
      await user.click(screen.getByRole("button", { name: "apply link" }));

      expect(title).toBeInTheDocument();
      expect(title).toHaveAccessibleDescription(
        "A link's title cannot hold [ or ]"
      );
      expect(handle.getContent()).toBe(initialContent);
    }
  );

  it.each([
    ["[[#My Part]]", "#My Part", "#My Part"],
    ["[[missing#h|x]]", "x", 'no note named "missing#h"'],
  ])(
    "should say where %s goes in the preview",
    async (initialContent, pill, destination) => {
      await mount({
        initialContent,
        resolveWikilink: vi.fn<(link: string) => string | undefined>(),
      });
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });

      fireEvent.mouseOver(screen.getByText(pill, { selector: ".wikilink" }));
      act(() => {
        vi.advanceTimersByTime(300);
      });

      expect(
        screen.getByText(destination, { selector: ":not(.wikilink)" })
      ).toBeVisible();
    }
  );

  it("should cancel a rename on Enter with cancel focused", async () => {
    const { handle } = await mount({
      initialContent: "[[Atlas]]",
      resolveWikilink: () => "atlas.md",
    });

    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    fireEvent.mouseOver(screen.getByText("Atlas"));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "edit link" }));
    const title = screen.getByRole("textbox", { name: "note title" });
    await user.clear(title);
    await user.type(title, "Globe");
    await user.tab();
    await user.tab();

    expect(screen.getByRole("button", { name: "cancel" })).toHaveFocus();

    await user.keyboard("{Enter}");

    expect(title).not.toBeInTheDocument();
    expect(handle.getContent()).toBe("[[Atlas]]");
  });

  it("should cancel a pending preview when the pointer leaves", async () => {
    await mount({ initialContent: "[note](other.md)" });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const anchor = screen.getByRole("link");

    fireEvent.mouseOver(anchor);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.mouseOut(anchor);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
  });

  it.each([100, 300])(
    "should dismiss the preview on a press after %s ms and still open the link",
    async (elapsed) => {
      const onNoteLinkClick = vi.fn<(href: string) => void>();

      const { editor } = await mount({
        initialContent: "[note](other.md)",
        onNoteLinkClick,
      });

      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const anchor = screen.getByRole("link");

      fireEvent.mouseOver(anchor);
      act(() => {
        vi.advanceTimersByTime(elapsed);
      });
      fireEvent.mouseDown(anchor);

      expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();

      act(() => {
        clickAt(editor, anchor, 3, 1);
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });

      expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
      expect(onNoteLinkClick).toHaveBeenCalledExactlyOnceWith("other.md");
    }
  );

  it("should start a fresh delay and clear the old preview when entering another link", async () => {
    await mount({ initialContent: "[first](first.md)[second](second.md)" });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = screen.getByRole("link", { name: "first" });
    const second = screen.getByRole("link", { name: "second" });

    fireEvent.mouseOver(first);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.getByText("first.md")).toBeVisible();

    fireEvent.mouseOut(first, { relatedTarget: second });
    fireEvent.mouseOver(second, { relatedTarget: first });

    expect(screen.queryByText("first.md")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(299);
    });

    expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });

    expect(screen.getByText("second.md")).toBeVisible();
  });

  it("should keep the original deadline when moving between formatted parts of a link", async () => {
    await mount({ initialContent: "[**bold** *italic*](other.md)" });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const bold = screen.getByText("bold");
    const italic = screen.getByText("italic");

    fireEvent.mouseOver(bold);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    fireEvent.mouseOut(bold, { relatedTarget: italic });
    fireEvent.mouseOver(italic, { relatedTarget: bold });
    act(() => {
      vi.advanceTimersByTime(100);
    });

    expect(screen.getByRole("button", { name: "edit link" })).toBeVisible();

    act(() => {
      vi.advanceTimersByTime(150);
    });

    expect(screen.getByRole("button", { name: "edit link" })).toBeVisible();
  });

  it("should keep the preview reachable across the gap and open its link editor", async () => {
    await mount({ initialContent: "[note](other.md)" });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const anchor = screen.getByRole("link");

    fireEvent.mouseOver(anchor);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const edit = screen.getByRole("button", { name: "edit link" });
    fireEvent.mouseOut(anchor);
    act(() => {
      vi.advanceTimersByTime(149);
    });

    expect(edit).toBeVisible();

    fireEvent.mouseOver(edit);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(edit).toBeVisible();

    vi.useRealTimers();
    const user = userEvent.setup();
    await user.click(edit);

    expect(screen.getByRole("textbox", { name: "link text" })).toHaveValue(
      "note"
    );
    expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
  });

  it("should close the preview 150 ms after leaving it", async () => {
    await mount({ initialContent: "[note](other.md)" });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const anchor = screen.getByRole("link");

    fireEvent.mouseOver(anchor);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.mouseOut(anchor);
    act(() => {
      vi.advanceTimersByTime(149);
    });

    expect(screen.getByRole("button", { name: "edit link" })).toBeVisible();

    act(() => {
      vi.advanceTimersByTime(1);
    });

    expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
  });

  it.each(["hidden", "inert"])(
    "should discard a pending preview when its surface becomes %s",
    async (attribute) => {
      const { scroller } = await mount({ initialContent: "[note](other.md)" });
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });

      fireEvent.mouseOver(screen.getByRole("link"));
      scroller.setAttribute(attribute, "");
      act(() => {
        vi.advanceTimersByTime(300);
      });
      scroller.removeAttribute(attribute);

      expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
    }
  );

  it("should discard a pending preview when its link is removed", async () => {
    const { handle } = await mount({ initialContent: "[note](other.md)" });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    fireEvent.mouseOver(screen.getByRole("link"));
    act(() => {
      handle.replaceContent("plain text");
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
  });

  it("should discard a pending preview when the editor is destroyed", async () => {
    const { editor } = await mount({ initialContent: "[note](other.md)" });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    fireEvent.mouseOver(screen.getByRole("link"));
    act(() => {
      editor.destroy();
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
  });

  it("should cancel a pending preview when following a link by keyboard", async () => {
    const onNoteLinkClick = vi.fn<(href: string) => void>();

    const { editor } = await mount({
      initialContent: "[note](other.md)",
      onNoteLinkClick,
    });

    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    act(() => {
      editor.commands.setTextSelection(3);
    });

    fireEvent.mouseOver(screen.getByRole("link"));
    act(() => {
      vi.advanceTimersByTime(100);
      editor.commands.keyboardShortcut("Mod-Shift-o");
      vi.advanceTimersByTime(300);
    });

    expect(onNoteLinkClick).toHaveBeenCalledExactlyOnceWith("other.md");
    expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
  });

  it("should not revive a pending preview after opening and closing the link editor", async () => {
    const { editor } = await mount({ initialContent: "[note](other.md)" });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    act(() => {
      editor.commands.setTextSelection(3);
    });

    fireEvent.mouseOver(screen.getByRole("link"));
    act(() => {
      vi.advanceTimersByTime(100);
      editor.commands.keyboardShortcut("Mod-Shift-k");
    });
    const text = screen.getByRole("textbox", { name: "link text" });

    expect(text).toHaveValue("note");

    fireEvent.keyDown(text, { key: "Escape" });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.queryByRole("button", { name: "edit link" })).toBeNull();
  });
});

describe("document observation", () => {
  it("should not count an edit below an embed alone on the first line as a title edit", async () => {
    const change = vi.fn<OnChange>();

    const { editor } = await mount({
      initialContent: "![[x]]\n\nsecond",
      onChange: change,
    });

    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, "Z");
    });

    expect(change).toHaveBeenLastCalledWith(
      expect.stringContaining("secondZ"),
      { titleEdited: false }
    );
  });

  it("should apply a document observation without losing selection or existing undo", async () => {
    const { editor, handle, scroller } = await mount({
      initialContent: "# old\n\nbody",
    });

    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands.insertContent(" plus typing");
    });
    const offset = editor.state.selection.$from.parentOffset;
    act(() => {
      handle.replaceContent("# a longer title\n\nbody plus typing");
    });

    expect(scroller.querySelector(".ProseMirror")).toBe(editor.view.dom);
    expect(handle.getContent()).toContain("# a longer title");
    expect(handle.getContent()).toContain("body plus typing");
    expect(editor.state.selection.$from.parentOffset).toBe(offset);

    act(() => {
      editor.commands.undo();
    });

    expect(handle.getContent()).toContain("# a longer title");
    expect(handle.getContent()).not.toContain("plus typing");
  });
});

describe("paste formatting", () => {
  it("should keep literal markdown in copied HTML as text", async () => {
    const { handle, scroller } = await mount({ initialContent: "" });
    const surface = scroller.querySelector(".ProseMirror");

    if (surface === null) {
      throw new Error("the editor surface did not render");
    }

    const clipboardData = new DataTransfer();

    clipboardData.setData("text/plain", "run **x** now");
    clipboardData.setData("text/html", "<p>run **x** now</p>");
    act(() => {
      surface.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
    });

    expect(handle.getContent().trimEnd()).toBe(String.raw`run \*\*x\*\* now`);
  });

  it.each([
    '<p>see <span class="wikilink" data-wikilink="a]b">a]b</span></p>',
    '<p>see <span class="wikilink" data-embed="a]b" data-wikilink="a]b">a]b</span></p>',
    '<p>see <span class="wikilink" data-embed="a]b" data-wikilink="ab">a]b</span></p>',
  ])(
    "should paste a pill whose title holds a bracket as its words",
    async (html) => {
      const { editor, scroller } = await mount({ initialContent: "" });
      const surface = scroller.querySelector(".ProseMirror");

      if (surface === null) {
        throw new Error("the editor surface did not render");
      }

      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "see a]b");
      clipboardData.setData("text/html", html);
      act(() => {
        surface.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
      });

      expect(editor.state.doc.textContent).toBe("see a]b");
      expect(scroller.querySelector("[data-wikilink]")).toBeNull();
    }
  );
});

describe("code block clipboard", () => {
  it("should preserve code editor metadata through the mounted editor", async () => {
    const { handle, scroller } = await mount({ initialContent: "" });
    const surface = scroller.querySelector(".ProseMirror");

    if (surface === null) {
      throw new Error("the editor surface did not render");
    }

    const clipboardData = new DataTransfer();

    clipboardData.setData("text/plain", "# comment\nprint(1)");
    clipboardData.setData("vscode-editor-data", '{"mode":"python"}');
    act(() => {
      surface.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
    });

    expect(handle.getContent().trimEnd()).toBe(
      "```python\n# comment\nprint(1)\n```"
    );
  });

  it.each([
    ["named", "```ts\nconst value = 1;\n```", "const value = 1;"],
    ["plain", "```\nplain code\n```", "plain code"],
    ["unknown language", "```mermaid\ngraph TD\n```", "graph TD"],
    ["empty", "```ts\n\n```", ""],
    [
      "nested fences",
      "````markdown\n```ts\nconst value = 1;\n```\n````",
      "```ts\nconst value = 1;\n```",
    ],
  ])(
    "should copy a %s code block as its code",
    async (_name, markdown, code) => {
      await mount({ initialContent: markdown });
      const user = userEvent.setup();
      const copy = screen.getByRole("button", { name: "copy code" });

      await user.click(copy);

      await expect(navigator.clipboard.readText()).resolves.toBe(code);
      expect(copy.textContent).toBe("copied");
    }
  );

  it("should paste a copied code block back with its language", async () => {
    const markdown = "````markdown\n```ts\nconst value = 1;\n```\n````";
    await mount({ initialContent: markdown });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "copy code" }));
    const [item] = await navigator.clipboard.read();

    if (item === undefined) {
      throw new Error("the copy wrote no clipboard item");
    }

    const html = await item.getType("text/html");
    const clipboardData = new DataTransfer();

    clipboardData.setData("text/html", await html.text());
    cleanup();
    const { handle, scroller } = await mount({ initialContent: "" });
    const surface = scroller.querySelector(".ProseMirror");

    if (surface === null) {
      throw new Error("the editor surface did not render");
    }

    act(() => {
      surface.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
    });

    expect(handle.getContent().trimEnd()).toBe(markdown);
  });

  it("should save the newly selected language in markdown", async () => {
    const { handle } = await mount({
      initialContent: "```mermaid\ngraph TD\n```",
    });

    const user = userEvent.setup();

    const language = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "code language",
    });

    expect(language.value).toBe("mermaid");
    expect(language.options).toHaveLength(1);

    await user.hover(language);

    expect(language.options.length).toBeGreaterThan(1);

    await user.selectOptions(language, "typescript");

    expect(language.value).toBe("typescript");
    expect(handle.getContent().trimEnd()).toBe("```typescript\ngraph TD\n```");

    await user.selectOptions(language, "");

    expect(handle.getContent().trimEnd()).toBe("```\ngraph TD\n```");
  });
});

describe("mermaid diagrams", () => {
  /** One paragraph, then the fence: its position is the paragraph's size. */
  const FENCE = "before\n\n```mermaid\ngraph TD\n  A --> B\n```";

  it("should draw a mermaid fence above its folded code", async () => {
    await mount({ initialContent: FENCE });

    const diagram = await screen.findByRole("img", { name: "diagram" });
    const wrapper = diagram.closest(".code-block-wrapper");

    expect(diagram.tagName).toBe("svg");
    expect(wrapper).not.toHaveClass("code-block-editing");
    expect(wrapper?.querySelector(".code-block-diagram + pre")).not.toBeNull();
  });

  it("should open the code while the caret is inside the block", async () => {
    const { editor } = await mount({ initialContent: FENCE });
    const diagram = await screen.findByRole("img", { name: "diagram" });
    const wrapper = diagram.closest(".code-block-wrapper");

    act(() => {
      editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 1);
    });

    await waitFor(() => {
      expect(wrapper).toHaveClass("code-block-editing");
    });

    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(wrapper).not.toHaveClass("code-block-editing");
    });
  });

  it("should put the caret at the end of the code on clicking the drawing", async () => {
    const { editor } = await mount({ initialContent: FENCE });
    const diagram = await screen.findByRole("img", { name: "diagram" });
    const pos = editor.state.doc.child(0).nodeSize;
    const end = pos + editor.state.doc.child(1).nodeSize - 1;

    expect(clickAt(editor, diagram, pos + 1, pos)).toBeTruthy();

    expect(editor.state.selection.from).toBe(end);

    await waitFor(() => {
      expect(diagram.closest(".code-block-wrapper")).toHaveClass(
        "code-block-editing"
      );
    });
  });

  it("should draw a link and an image as text and keep a style line", async () => {
    await mount({
      initialContent:
        'before\n\n```mermaid\ngraph TD\n  A --> B\n  B --> C@{ img: "https://evil/x", label: "pic" }\n  click A "https://evil/y"\n  style A fill:#f00,stroke:#0f0\n```',
    });

    const diagram = await screen.findByRole("img", { name: "diagram" });

    expect(diagram.outerHTML).not.toContain("evil");
    expect(diagram.querySelectorAll("a")).toHaveLength(0);
    expect(diagram.querySelectorAll("image")).toHaveLength(0);
    expect(diagram.querySelector('[style*="fill:#f00"]')).not.toBeNull();
  });

  it("should draw class members in the mono font", async () => {
    await mount({
      initialContent:
        "before\n\n```mermaid\nclassDiagram\n  class A {\n    +int id\n  }\n```",
    });

    const diagram = await screen.findByRole("img", { name: "diagram" });

    expect(within(diagram).getByText("+int id").parentElement).toHaveAttribute(
      "font-family",
      "var(--_fm)"
    );
  });

  it("should draw a fence in the node view's first render once the renderer has loaded", async () => {
    await mount({ initialContent: FENCE });
    await screen.findByRole("img", { name: "diagram" });

    const { scroller } = await mount({ initialContent: FENCE });
    await waitFor(() => {
      expect(scroller.querySelector(".code-block-wrapper")).not.toBeNull();
    });
    const wrapper = scroller.querySelector(".code-block-wrapper");

    expect(wrapper?.querySelector(".code-block-diagram > svg")).not.toBeNull();
  });

  it("should show the reason for a diagram it cannot draw", async () => {
    await mount({
      initialContent: "before\n\n```mermaid\ngraph TD\n  A -->\n```",
    });

    const reason = await screen.findByText(/^Parse error on line 2$/u);

    expect(reason).toHaveClass("code-block-reason");
    expect(screen.queryByRole("img", { name: "diagram" })).toBeNull();
  });

  it("should show a double-clicked drawing in a dialog", async () => {
    await mount({ initialContent: FENCE });
    const diagram = await screen.findByRole("img", { name: "diagram" });

    fireEvent.dblClick(diagram);

    const shown = within(await screen.findByRole("dialog")).getByRole("img", {
      name: "diagram",
    });

    expect(shown.tagName).toBe("svg");
    expect(shown).not.toBe(diagram);
  });

  it("should show the drawing from its open button", async () => {
    const { editor } = await mount({ initialContent: FENCE });
    await screen.findByRole("img", { name: "diagram" });

    const open = within(editor.view.dom).getByRole("button", {
      name: "open diagram",
    });

    fireEvent.click(open);

    expect(
      within(await screen.findByRole("dialog")).getByRole("img", {
        name: "diagram",
      })
    ).toBeInTheDocument();
  });

  it("should show the drawing with ⌘⇧O while the caret is in the fence", async () => {
    const { editor } = await mount({ initialContent: FENCE });
    await screen.findByRole("img", { name: "diagram" });

    act(() => {
      editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 1);
      editor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(
      within(await screen.findByRole("dialog")).getByRole("img", {
        name: "diagram",
      })
    ).toBeInTheDocument();
  });

  it("should focus the editor after the dialog closes", async () => {
    const user = userEvent.setup();
    const { editor } = await mount({ initialContent: FENCE });
    const diagram = await screen.findByRole("img", { name: "diagram" });

    fireEvent.dblClick(diagram);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    expect(editor.view.hasFocus()).toBeTruthy();
  });

  /** The box the viewer sizes, around the drawing it shows. */
  const openDrawing = async () => {
    await mount({ initialContent: FENCE });
    const diagram = await screen.findByRole("img", { name: "diagram" });

    fireEvent.dblClick(diagram);

    const dialog = await screen.findByRole("dialog");

    const box = within(dialog)
      .getByRole("img", { name: "diagram" })
      .closest("[data-slot='viewer-content']");

    if (!(box instanceof HTMLElement)) {
      throw new TypeError("the viewer has no content box");
    }

    return { box, dialog, drawnWidth: Number(diagram.getAttribute("width")) };
  };

  it("should open the drawing at its drawn size", async () => {
    const { box, drawnWidth } = await openDrawing();

    expect(viewerWidth(box)).toBe(drawnWidth);
  });

  it("should center a drawing smaller than the frame", async () => {
    const { box } = await openDrawing();

    expect(box.parentElement).toHaveClass(
      "grid",
      "place-items-center",
      "min-h-full",
      "min-w-full"
    );
  });

  it("should zoom the drawing in and out from its buttons", async () => {
    const user = userEvent.setup();
    const { box, dialog, drawnWidth } = await openDrawing();

    await user.click(within(dialog).getByRole("button", { name: "zoom in" }));

    expect(viewerWidth(box)).toBeCloseTo(drawnWidth * 1.25);

    await user.click(within(dialog).getByRole("button", { name: "zoom out" }));
    await user.click(within(dialog).getByRole("button", { name: "zoom out" }));

    expect(viewerWidth(box)).toBeCloseTo(drawnWidth / 1.25);
  });

  it("should reset the zoom to the drawn size", async () => {
    const user = userEvent.setup();
    const { box, dialog, drawnWidth } = await openDrawing();
    const zoomIn = within(dialog).getByRole("button", { name: "zoom in" });

    await user.click(zoomIn);
    await user.click(zoomIn);
    await user.click(
      within(dialog).getByRole("button", { name: "reset zoom" })
    );

    expect(viewerWidth(box)).toBe(drawnWidth);
  });

  it("should focus the frame so the keys pan it", async () => {
    const { box } = await openDrawing();
    const frame = box.parentElement?.parentElement;

    await waitFor(() => {
      expect(document.activeElement).toBe(frame);
    });
  });

  it("should zoom the drawing with ⌘= and ⌘-", async () => {
    const user = userEvent.setup();
    const { box, drawnWidth } = await openDrawing();

    await user.keyboard("{Meta>}={/Meta}");

    expect(viewerWidth(box)).toBeCloseTo(drawnWidth * 1.25);

    await user.keyboard("{Meta>}-{/Meta}");

    expect(viewerWidth(box)).toBe(drawnWidth);
  });

  it("should zoom with the keys after a zoom button was pressed", async () => {
    const user = userEvent.setup();
    const { box, dialog, drawnWidth } = await openDrawing();

    await user.click(within(dialog).getByRole("button", { name: "zoom in" }));
    await user.keyboard("{Meta>}={/Meta}");

    expect(viewerWidth(box)).toBeCloseTo(drawnWidth * 1.25 * 1.25);
  });

  it("should land the caret in the fence after opening from the button", async () => {
    const user = userEvent.setup();
    const { editor } = await mount({ initialContent: FENCE });
    await screen.findByRole("img", { name: "diagram" });

    const end =
      editor.state.doc.child(0).nodeSize +
      editor.state.doc.child(1).nodeSize -
      1;

    await user.click(
      within(editor.view.dom).getByRole("button", { name: "open diagram" })
    );
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    expect(editor.state.selection.from).toBe(end);
  });

  it("should draw a diagram written on one line", async () => {
    await mount({
      initialContent: "before\n\n```mermaid\ngraph TD; A-->B\n```",
    });

    const diagram = await screen.findByRole("img", { name: "diagram" });

    expect(diagram.querySelector("text")?.textContent).toBe("A");
  });

  it("should draw a diagram whose shapes carry no label", async () => {
    await mount({
      initialContent:
        "before\n\n```mermaid\nstateDiagram-v2\n  [*] --> [*]\n```",
    });

    const diagram = await screen.findByRole("img", { name: "diagram" });

    expect(diagram.querySelector("text")).toBeNull();
    expect(diagram.querySelectorAll("circle")).toHaveLength(3);
  });

  it.each(["graph TD", "%% a note\ngraph TD"])(
    "should draw nothing for a fence holding only %s",
    async (header) => {
      const { editor } = await mount({
        initialContent: `before\n\n\`\`\`mermaid\n${header}\n\`\`\``,
      });

      await mermaidSettled;

      expect(screen.queryByRole("img", { name: "diagram" })).toBeNull();
      expect(
        within(editor.view.dom).queryByRole("button", { name: "open diagram" })
      ).toBeNull();
      expect(
        editor.view.dom.querySelector(".code-block-diagram + pre")
      ).toBeNull();
    }
  );

  it("should show no open button for a fence that does not draw", async () => {
    const { editor } = await mount({
      initialContent: "before\n\n```mermaid\ngraph TD\n  A -->\n```",
    });

    await screen.findByText(/^Parse error on line 2$/u);

    expect(
      within(editor.view.dom).queryByRole("button", { name: "open diagram" })
    ).toBeNull();

    act(() => {
      editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 1);
      editor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("should keep a task checkbox press inside a selection from the drag", async () => {
    const { editor } = await mount({ initialContent: "- [ ] one\n- [ ] two" });

    const [checkbox] = within(editor.view.dom).getAllByRole("checkbox");

    if (checkbox === undefined) {
      throw new Error("the task checkbox did not render");
    }

    const inside = editor.view.domAtPos(3);
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => checkbox,
    });
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => ({ offset: inside.offset, offsetNode: inside.node }),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document, "elementFromPoint");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    });

    act(() => {
      editor.commands.setTextSelection({
        from: 1,
        to: editor.state.doc.content.size - 1,
      });
    });

    // The drag claims a press by preventing its default, which costs the
    // checkbox its toggle.
    expect(fireEvent.pointerDown(checkbox, pointer(1, 10))).toBeTruthy();
  });

  it("should keep a toolbar press inside a selection from the drag", async () => {
    const { editor } = await mount({ initialContent: FENCE });
    await screen.findByRole("img", { name: "diagram" });
    // happy-dom lays nothing out, so the press is put inside the fence at the
    // DOM boundary, where the drag reads the pointer's position.
    const inside = editor.view.domAtPos(editor.state.doc.child(0).nodeSize + 1);
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => editor.view.dom.querySelector(".code-block-wrapper code"),
    });
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => ({ offset: inside.offset, offsetNode: inside.node }),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document, "elementFromPoint");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    });

    act(() => {
      editor.commands.setTextSelection({
        from: 1,
        to: editor.state.doc.content.size - 1,
      });
    });

    // The drag claims a press by preventing its default, which costs the
    // button its click.
    expect(
      fireEvent.pointerDown(
        within(editor.view.dom).getByRole("button", { name: "open diagram" }),
        pointer(1, 10)
      )
    ).toBeTruthy();
  });

  it("should insert a mermaid fence from the slash menu", async () => {
    const { editor, handle } = await mount({ initialContent: "" });
    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("/dia{Enter}");

    expect(handle.getContent().trimEnd()).toBe("```mermaid\n\n```");
  });
});

describe("slash menu", () => {
  it("should insert a note callout", async () => {
    const { editor, handle } = await mount({ initialContent: "" });
    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("/callout{Enter}body");

    expect(handle.getContent().trimEnd()).toBe("> [!NOTE]\n> body");
  });

  it("should make a heading of the blank line above text and leave the text", async () => {
    const { editor, handle } = await mount({ initialContent: "\\\ntext" });
    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("start");
    });
    await user.keyboard("/h1{Enter}");
    act(() => {
      editor.commands.insertContent("title");
    });

    expect(handle.getContent().trimEnd()).toBe("# title\n\ntext");
  });

  it("should keep a heading picked on a list item's second line in the item", async () => {
    const { editor, handle } = await mount({
      initialContent: "1. a  \n   b\n2. c",
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus(5);
    });
    await user.keyboard("/h1{Enter}");

    expect(handle.getContent().trimEnd()).toBe("1. a\n   # b\n2. c");
  });

  it("should close the slash menu on escape and keep the typed text", async () => {
    const { editor, handle } = await mount({ initialContent: "" });
    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("/dia");

    expect(screen.getByText("diagram")).toBeVisible();

    await user.keyboard("{Escape}");

    expect(screen.queryByText("diagram")).toBeNull();
    expect(handle.getContent()).toBe("/dia");
  });

  it("should offer only what a table cell can hold", async () => {
    const { editor } = await mount({
      initialContent: "| a |\n| --- |\n| c |",
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus(12);
    });
    await user.keyboard(" /");

    expect(screen.getByText("today's date")).toBeVisible();
    expect(screen.queryByText("heading 1")).toBeNull();
    expect(screen.queryByText("table")).toBeNull();
  });
});

describe("title menu", () => {
  it("should insert a wikilink from the title menu", async () => {
    const { editor, handle } = await mount({
      initialContent: "",
      titles: () => ["grocery list"],
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("see [[[[groc{Enter}");

    expect(handle.getContent()).toBe("see [[grocery list]]");
  });

  it("should insert an embed from the title menu after a bang", async () => {
    const { editor, handle } = await mount({
      initialContent: "",
      titles: () => ["grocery list"],
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("see ![[[[groc{Enter}");

    expect(handle.getContent()).toBe("see ![[grocery list]]\n\n");
  });

  it.each([
    ["a bullet", "- xx\n- yy", "- xx ![[grocery list]]\n- zz\n- yy"],
    [
      "an ordered item",
      "1. xx\n2. yy",
      "1. xx ![[grocery list]]\n2. zz\n3. yy",
    ],
    [
      "a task",
      "- [ ] xx\n- [ ] yy",
      "- [ ] xx ![[grocery list]]\n- [ ] zz\n- [ ] yy",
    ],
  ])(
    "should start the next item after an embed picked at the end of %s",
    async (_kind, initialContent, expected) => {
      const { editor, handle } = await mount({
        initialContent,
        titles: () => ["grocery list"],
      });

      const user = userEvent.setup();

      act(() => {
        editor.commands.focus(5);
      });
      await user.keyboard(" ![[[[groc{Enter}zz");

      expect(handle.getContent()).toBe(expected);
    }
  );

  it("should keep one block around an embed picked mid-line", async () => {
    const { editor, handle } = await mount({
      initialContent: "see for details",
      titles: () => ["grocery list"],
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus(4);
    });
    await user.keyboard(" ![[[[groc{Enter}");

    expect(editor.state.doc.childCount).toBe(1);
    expect(handle.getContent()).toBe("see ![[grocery list]] for details");
  });

  it("should carry on typing below an embed from the title menu", async () => {
    const { editor, handle } = await mount({
      initialContent: "",
      titles: () => ["grocery list"],
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("![[[[groc{Enter}next");

    expect(handle.getContent()).toBe("![[grocery list]]\n\nnext");
  });

  it("should leave out a title holding a bracket", async () => {
    const { editor } = await mount({
      initialContent: "",
      titles: () => ["Array[0]", "Array notes"],
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("see [[[[arr");

    expect(screen.getByText("Array notes")).toBeVisible();
    expect(screen.queryByText("Array[0]")).toBeNull();
  });

  it("should insert the title the arrow keys pick", async () => {
    const { editor, handle } = await mount({
      initialContent: "",
      titles: () => ["grocery list", "groceries"],
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("see [[[[groc{ArrowDown}{Enter}");

    expect(handle.getContent()).toBe("see [[groceries]]");
  });

  it("should wrap to the last title from the first", async () => {
    const { editor, handle } = await mount({
      initialContent: "",
      titles: () => ["grocery list", "groceries", "grocer"],
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("see [[[[groc{ArrowUp}{Enter}");

    expect(handle.getContent()).toBe("see [[grocer]]");
  });

  it("should close the title menu on escape and keep the typed text", async () => {
    const { editor, handle } = await mount({
      initialContent: "",
      titles: () => ["grocery list"],
    });

    const user = userEvent.setup();

    act(() => {
      editor.commands.focus("end");
    });
    await user.keyboard("see [[[[groc");

    expect(screen.getByText("grocery list")).toBeVisible();

    await user.keyboard("{Escape}");

    expect(screen.queryByText("grocery list")).toBeNull();
    expect(handle.getContent()).toBe("see [[groc");
  });
});

/** The document range holding `text`, for selecting words the way a user would. */
function rangeOf(editor: TiptapEditor, text: string) {
  const ranges: { from: number; to: number }[] = [];

  editor.state.doc.descendants((node, pos) => {
    const index = node.text?.indexOf(text) ?? -1;

    if (index !== -1) {
      ranges.push({ from: pos + index, to: pos + index + text.length });
    }
  });

  const [range] = ranges;

  if (range === undefined) {
    throw new Error(`the document has no "${text}"`);
  }

  return range;
}

/**
 * A native event: user-event copies the DOM selection it tracks itself, and
 * ProseMirror writes the clipboard from its own.
 */
function copyBetween(editor: TiptapEditor, from: number, to: number) {
  const clipboardData = new DataTransfer();

  act(() => {
    editor.commands.setTextSelection({ from, to });
  });
  editor.view.dom.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData,
    })
  );

  return clipboardData;
}

describe("copy", () => {
  it.each([
    [
      "words in a list item",
      "- first words\n- second",
      "words",
      "words",
      "words",
    ],
    [
      "link text",
      "see [the site](https://example.com) now",
      "the site",
      "the site",
      "the site",
    ],
    ["bold text", "**bold** text more", "bold", "text", "bold text"],
    ["a heading", "## heading text more", "heading", "text", "heading text"],
    [
      "a table cell",
      "| a | b |\n| --- | --- |\n| cell | x |",
      "cell",
      "cell",
      "cell",
    ],
    [
      "a line of code",
      "```ts\nconst a = 1;\nconst b = 2;\n```",
      "const b",
      "2;",
      "const b = 2;",
    ],
    [
      "a wikilink",
      "see [[Other note]] here now",
      "see",
      "here",
      "see Other note here",
    ],
    ["an image", "a ![pic](attachments/x.png) b c", "a", "b", "a pic b"],
  ])(
    "should copy %s as the text it shows",
    async (_name, initialContent, first, last, text) => {
      const { editor } = await mount({ initialContent });

      const copied = copyBetween(
        editor,
        rangeOf(editor, first).from,
        rangeOf(editor, last).to
      );

      expect(copied.getData("text/plain")).toBe(text);
    }
  );

  it.each([
    [
      "a code block",
      "```ts\nconst a = 1;\nconst b = 2;\n```",
      "const a",
      "2;",
      "```ts\nconst a = 1;\nconst b = 2;\n```",
    ],
    [
      "a list item",
      "- first words\n- second",
      "first",
      "words",
      "- first words",
    ],
    ["a heading", "## heading text", "heading", "text", "## heading text"],
  ])(
    "should copy %s selected end to end as markdown",
    async (_name, initialContent, first, last, markdown) => {
      const { editor } = await mount({ initialContent });

      const copied = copyBetween(
        editor,
        rangeOf(editor, first).from,
        rangeOf(editor, last).to
      );

      expect(copied.getData("text/plain")).toBe(markdown);
    }
  );

  it("should copy a selection across list items as markdown", async () => {
    const { editor } = await mount({ initialContent: "- a\n- b" });

    const copied = copyBetween(
      editor,
      rangeOf(editor, "a").from,
      rangeOf(editor, "b").to
    );

    expect(copied.getData("text/plain")).toBe("- a\n- b");
  });

  it.each([
    [1, "a\n\n\n\nb"],
    [2, "a\n\n\n\n\n\nb"],
    [3, "a\n\n\n\n\n\n\n\nb"],
  ])(
    "should copy %i blank paragraphs as that many blank blocks",
    async (blanks, text) => {
      const { editor } = await mount({ initialContent: "a" });

      act(() => {
        editor.commands.setContent({
          content: [
            { content: [{ text: "a", type: "text" }], type: "paragraph" },
            ...Array.from({ length: blanks }, () => ({ type: "paragraph" })),
            { content: [{ text: "b", type: "text" }], type: "paragraph" },
          ],
          type: "doc",
        });
      });

      const copied = copyBetween(
        editor,
        rangeOf(editor, "a").from,
        rangeOf(editor, "b").to
      );

      expect(copied.getData("text/plain")).toBe(text);
    }
  );

  it("should copy an image by its path in the notes folder rather than the app's URL", async () => {
    const { editor, scroller } = await mount({
      initialContent: "a ![pic](attachments/x.png) b",
      resolveImageSrc: (src) => ({
        failure: `No image is at ${src}`,
        src: `asset://localhost/notes/${src}`,
      }),
    });

    const copied = copyBetween(
      editor,
      rangeOf(editor, "a").from,
      rangeOf(editor, "b").to
    );

    expect(scroller.querySelector("img")?.getAttribute("src")).toBe(
      "asset://localhost/notes/attachments/x.png"
    );
    expect(copied.getData("text/html")).toContain('src="attachments/x.png"');
    expect(copied.getData("text/html")).not.toContain("asset://");
  });

  it("should keep an image with no path empty through a copy and paste", async () => {
    const { editor } = await mount({
      documentPath: () => "projects/a.md",
      initialContent: "a ![e]() b",
    });

    const copied = copyBetween(
      editor,
      rangeOf(editor, "a").from,
      rangeOf(editor, "b").to
    );

    const { editor: pasted, handle } = await mount({
      documentPath: () => "projects/a.md",
      initialContent: "",
    });

    pasted.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: copied })
    );

    expect(handle.getContent().trimEnd()).toBe("a ![e]() b");
  });

  it.each([
    ["the notes root", "b.md", "attachments/x.png"],
    ["a folder", "projects/b.md", "../attachments/x.png"],
    ["a nested folder", "projects/deep/b.md", "../../attachments/x.png"],
  ])(
    "should keep an image copied from a folder showing when pasted into a note in %s",
    async (_name, target, destination) => {
      const { editor } = await mount({
        documentPath: () => "projects/a.md",
        initialContent: "a ![pic](../attachments/x.png) b",
      });

      const copied = copyBetween(
        editor,
        rangeOf(editor, "a").from,
        rangeOf(editor, "b").to
      );

      const { editor: pasted, handle } = await mount({
        documentPath: () => target,
        initialContent: "",
      });

      pasted.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: copied })
      );

      expect(handle.getContent().trimEnd()).toBe(`a ![pic](${destination}) b`);
    }
  );

  it.each([
    "attachments/my%2520photo.png",
    "attachments/50%2525.png",
    "attachments/10%25ad.png",
    "attachments/a%28b.png",
  ])("should keep the name on disk of an image pasted as %s", async (path) => {
    const { editor } = await mount({
      documentPath: () => "a.md",
      initialContent: `a ![pic](${path}) b`,
    });

    const copied = copyBetween(
      editor,
      rangeOf(editor, "a").from,
      rangeOf(editor, "b").to
    );

    const { editor: pasted, handle } = await mount({
      documentPath: () => "b.md",
      initialContent: "",
    });

    pasted.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: copied })
    );

    expect(handle.getContent().trimEnd()).toBe(`a ![pic](${path}) b`);
  });

  it.each([
    ["words from a list item", "- first words", "words", "words", "words"],
    [
      "a link",
      "see [the site](https://example.com)",
      "the site",
      "the site",
      "[the site](https://example.com)",
    ],
    [
      "a wikilink",
      "see [[Other note]] here",
      "see",
      "here",
      "see [[Other note]] here",
    ],
    [
      "a code block end to end",
      "```ts\nconst a = 1;\nconst b = 2;\n```",
      "const a",
      "2;",
      "```ts\nconst a = 1;\nconst b = 2;\n```",
    ],
  ])(
    "should paste %s copied from a note as they read",
    async (_name, initialContent, first, last, markdown) => {
      const { editor } = await mount({ initialContent });

      const copied = copyBetween(
        editor,
        rangeOf(editor, first).from,
        rangeOf(editor, last).to
      );

      const pasted = new TiptapEditor({
        content: "",
        extensions: createEditorExtensions({}),
      });

      pasted.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: copied })
      );

      expect(serializeMarkdown(pasted).trimEnd()).toBe(markdown);

      pasted.destroy();
    }
  );
});

function pasteImage(editor: TiptapEditor, clipboardData = new DataTransfer()) {
  clipboardData.items.add(
    new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    })
  );
  act(() => {
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData,
      })
    );
  });
}

describe("image paste", () => {
  it.each([
    ["NotFoundError", "The image file no longer exists"],
    ["SecurityError", "Access to the image file is blocked"],
    ["NotReadableError", "The image file is not readable"],
  ])("should explain %s and preserve its cause", async (name, reason) => {
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
    mockIPC(invoke);
    onTestFinished(clearMocks);

    const source = new DOMException("Browser-specific detail", name);

    const failed = vi
      .spyOn(FileReader.prototype, "readAsDataURL")
      .mockImplementation(function fail(this: FileReader) {
        Object.defineProperty(this, "error", { value: source });
        this.dispatchEvent(new ProgressEvent("error"));
      });

    onTestFinished(() => {
      failed.mockRestore();
    });
    render(<Toaster />);

    const { editor, handle } = await mount({ initialContent: "before" });

    const saveImage = editor.extensionManager.extensions.find(
      (extension): extension is typeof MarkdownPaste =>
        extension.name === MarkdownPaste.name
    )?.options.saveImage;

    if (saveImage === null || saveImage === undefined) {
      throw new Error("The editor has no image-save callback");
    }

    const saved = saveImage(new File(["image"], "shot.png"));

    await expect(saved).rejects.toThrow(reason);
    await expect(saved).rejects.toSatisfy(
      (error) => error instanceof Error && error.cause === source
    );

    pasteImage(editor);

    await expect(screen.findByText(reason)).resolves.toBeDefined();
    expect(handle.getContent().trimEnd()).toBe("before");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("should explain a missing clipboard image without saving an attachment", async () => {
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
    mockIPC(invoke);
    onTestFinished(clearMocks);

    const missing = vi
      .spyOn(DataTransferItem.prototype, "getAsFile")
      .mockReturnValue(null);

    onTestFinished(() => {
      missing.mockRestore();
    });
    render(<Toaster />);
    const { editor, handle } = await mount({ initialContent: "before" });

    pasteImage(editor);

    await expect(
      screen.findByText("The clipboard contains no image file")
    ).resolves.toBeDefined();
    expect(handle.getContent().trimEnd()).toBe("before");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("should log invalid image data and save no attachment", async () => {
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
    mockIPC(invoke);
    onTestFinished(clearMocks);

    const invalid = vi
      .spyOn(FileReader.prototype, "readAsDataURL")
      .mockImplementation(function invalid(this: FileReader) {
        this.dispatchEvent(new Event("load"));
      });

    onTestFinished(() => {
      invalid.mockRestore();
    });
    render(<Toaster />);
    const { editor, handle } = await mount({ initialContent: "before" });

    pasteImage(editor);

    await expect(
      screen.findByText("An unexpected error")
    ).resolves.toBeDefined();
    expect(handle.getContent().trimEnd()).toBe("before");
    expect(invoke.mock.calls.map(([command]) => command)).toStrictEqual([
      "plugin:log|log",
    ]);
  });

  it("should place the image where it was pasted after the note changes while it saves", async () => {
    const saved = Promise.withResolvers<string>();
    mockIPC(async (command) =>
      command === "attach_image" ? await saved.promise : null
    );
    onTestFinished(clearMocks);
    const { editor, handle } = await mount({ initialContent: "before after" });

    act(() => {
      editor.commands.setTextSelection(rangeOf(editor, "after").from);
    });
    pasteImage(editor);
    act(() => {
      editor.commands.insertContentAt(1, "new ");
      editor.commands.setTextSelection(1);
    });
    saved.resolve("attachments/pasted-1.png");

    await waitFor(() => {
      expect(handle.getContent().trimEnd()).toBe(
        "new before ![](attachments/pasted-1.png)after"
      );
    });
  });

  it("should place the image where it was pasted after a plugin appends an edit while it saves", async () => {
    const saved = Promise.withResolvers<string>();
    mockIPC(async (command) =>
      command === "attach_image" ? await saved.promise : null
    );
    onTestFinished(clearMocks);
    const { editor, handle } = await mount({ initialContent: "before after" });

    act(() => {
      editor.commands.setTextSelection(rangeOf(editor, "after").from);
    });
    pasteImage(editor);
    act(() => {
      editor.registerPlugin(
        new Plugin({
          appendTransaction: (transactions, _old, state) =>
            transactions.some(
              (transaction) => transaction.getMeta("prefix") === true
            )
              ? state.tr.insertText("new ", 1)
              : null,
        })
      );
      editor.view.dispatch(editor.state.tr.setMeta("prefix", true));
    });
    saved.resolve("attachments/pasted-1.png");

    await waitFor(() => {
      expect(handle.getContent().trimEnd()).toBe(
        "new before ![](attachments/pasted-1.png)after"
      );
    });
  });

  it("should keep text pasted while an image saves after the image", async () => {
    const saved = Promise.withResolvers<string>();
    mockIPC(async (command) =>
      command === "attach_image" ? await saved.promise : null
    );
    onTestFinished(clearMocks);
    const { editor, handle } = await mount({ initialContent: "" });
    const clipboardData = new DataTransfer();

    clipboardData.setData("text/plain", "after");
    pasteImage(editor);
    act(() => {
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData,
        })
      );
    });
    saved.resolve("attachments/pasted-1.png");

    await waitFor(() => {
      expect(handle.getContent().trimEnd()).toBe(
        "![](attachments/pasted-1.png)after"
      );
    });
  });

  it("should refuse an image pasted inside code", async () => {
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
    mockIPC(invoke);
    onTestFinished(clearMocks);
    render(<Toaster />);

    const { editor, handle } = await mount({
      initialContent: "```\ncode\n```",
    });

    act(() => {
      editor.commands.setTextSelection(rangeOf(editor, "de").from);
    });
    pasteImage(editor);

    await expect(
      screen.findByText("An image cannot go inside code")
    ).resolves.toBeDefined();
    expect(handle.getContent().trimEnd()).toBe("```\ncode\n```");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("should paste the text when the clipboard also holds an image", async () => {
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>();
    mockIPC(invoke);
    onTestFinished(clearMocks);
    const { editor, handle } = await mount({ initialContent: "" });
    const clipboardData = new DataTransfer();

    clipboardData.setData(
      "text/html",
      "<table><tr><th>a</th></tr><tr><td>b</td></tr></table>"
    );
    clipboardData.setData("text/plain", "a\nb");
    pasteImage(editor, clipboardData);

    await waitFor(() => {
      expect(handle.getContent().trimEnd()).toBe("| a   |\n| --- |\n| b   |");
    });

    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("line breaks", () => {
  it("should break the line inside the block on shift+enter", async () => {
    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "onetwo",
    });

    const selection = document.getSelection();

    if (selection === null) {
      throw new Error("the document has no selection");
    }

    act(() => {
      editor.commands.setTextSelection(4);
    });
    // WebKit's repaint is the point and nothing here can see it; the rebuild
    // it takes is the seam.
    const addRange = vi.spyOn(selection, "addRange");

    // A native event: ProseMirror swallows Enter by its keyCode, which
    // user-event leaves at 0, so the key would land through the DOM instead.
    fireEvent.keyDown(editor.view.dom, {
      key: "Enter",
      keyCode: 13,
      shiftKey: true,
    });

    expect(editor.state.doc.childCount).toBe(1);
    expect(handle.getContent()).toBe("one  \ntwo");
    expect(addRange).toHaveBeenCalledOnce();
    expect(
      selection.anchorNode?.childNodes[selection.anchorOffset - 1]?.nodeName
    ).toBe("BR");
  });
});

describe("tab", () => {
  it.each([
    ["tab", "{Tab}"],
    ["shift+tab", "{Shift>}{Tab}{/Shift}"],
  ])(
    "should keep focus in the note and change nothing on %s in a paragraph",
    async (_name, keys) => {
      const user = userEvent.setup();

      const { editor, handle } = await mount({
        focusOnMount: true,
        initialContent: "one",
      });

      await user.keyboard(keys);

      expect(editor.view.hasFocus()).toBeTruthy();
      expect(handle.getContent()).toBe("one");
    }
  );

  it("should indent a code block's line two spaces on tab", async () => {
    const user = userEvent.setup();

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "```\ncode\n```",
    });

    act(() => {
      editor.commands.setTextSelection(1);
    });

    await user.keyboard("{Tab}");

    expect(handle.getContent()).toBe("```\n  code\n```");
  });

  it("should indent every line a selection in a code block touches on tab", async () => {
    const user = userEvent.setup();

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "```\nfoo bar\nbaz\n```",
    });

    act(() => {
      editor.commands.setTextSelection({ from: 5, to: 12 });
    });

    await user.keyboard("{Tab}");

    expect(handle.getContent()).toBe("```\n  foo bar\n  baz\n```");
  });

  it("should outdent every line a selection in a code block touches on shift+tab", async () => {
    const user = userEvent.setup();

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "```\n  foo  bar\n  baz\n```",
    });

    act(() => {
      editor.commands.setTextSelection({ from: 6, to: 16 });
    });

    await user.keyboard("{Shift>}{Tab}{/Shift}");

    expect(handle.getContent()).toBe("```\nfoo  bar\nbaz\n```");
  });

  it("should outdent the caret's line in a code block on shift+tab", async () => {
    const user = userEvent.setup();

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "```\n  code\n```",
    });

    act(() => {
      editor.commands.setTextSelection(rangeOf(editor, "code").from);
    });

    await user.keyboard("{Shift>}{Tab}{/Shift}");

    expect(handle.getContent()).toBe("```\ncode\n```");
  });

  it("should leave out a line a selection in a code block ends at the start of on tab", async () => {
    const user = userEvent.setup();

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "```\none\ntwo\n```",
    });

    act(() => {
      editor.commands.setTextSelection({
        from: rangeOf(editor, "one").from,
        to: rangeOf(editor, "two").from,
      });
    });

    await user.keyboard("{Tab}");

    expect(handle.getContent()).toBe("```\n  one\ntwo\n```");
  });

  it("should leave the blocks under a code block alone when a selection runs into them on tab", async () => {
    const user = userEvent.setup();
    const markdown = "```\ncode\n```\n\n# Head\n\npara **bold**";

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: markdown,
    });

    act(() => {
      editor.commands.setTextSelection({
        from: 2,
        to: editor.state.doc.content.size - 1,
      });
    });

    await user.keyboard("{Tab}");

    expect(handle.getContent()).toBe(markdown);
  });

  it("should indent a code block inside a task item rather than nest the item on tab", async () => {
    const user = userEvent.setup();

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "- [ ] one\n- [ ] two\n\n  ```\n  code\n  ```",
    });

    act(() => {
      editor.commands.setTextSelection(rangeOf(editor, "code").from);
    });

    await user.keyboard("{Tab}");

    expect(handle.getContent()).toMatch(/^- \[ \] one\n- \[ \] two\n/u);
    expect(handle.getContent()).toContain("    code");
  });

  it("should outdent a code block inside a task item rather than lift the item on shift+tab", async () => {
    const user = userEvent.setup();

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "- [ ] one\n- [ ] two\n\n  ```\n    code\n  ```",
    });

    act(() => {
      editor.commands.setTextSelection(rangeOf(editor, "code").from);
    });

    await user.keyboard("{Shift>}{Tab}{/Shift}");

    expect(handle.getContent()).toMatch(/^- \[ \] one\n- \[ \] two\n/u);
    expect(editor.state.selection.$from.parent.textContent).toBe("code");
  });

  it("should nest a list item on tab", async () => {
    const user = userEvent.setup();

    const { editor, handle } = await mount({
      focusOnMount: true,
      initialContent: "- one\n- two",
    });

    act(() => {
      editor.commands.setTextSelection(rangeOf(editor, "two").from);
    });

    await user.keyboard("{Tab}");

    expect(handle.getContent()).toBe("- one\n  - two");
  });

  it("should move to the next table cell on tab", async () => {
    const user = userEvent.setup();

    const { editor } = await mount({
      focusOnMount: true,
      initialContent: "| a | b |\n| - | - |\n| 1 | 2 |",
    });

    act(() => {
      editor.commands.setTextSelection(rangeOf(editor, "a").from);
    });

    await user.keyboard("{Tab}");

    expect(editor.state.selection.$from.parent.textContent).toBe("b");
  });
});

describe("document selection mapping", () => {
  it("should say so when a replaced note's caret cannot be restored", async () => {
    render(<Toaster />);

    const { editor, handle } = await mount({ initialContent: "old body" });
    const manager = editor.markdown;

    if (manager === undefined) {
      throw new Error("the editor has no markdown converter");
    }

    const parse = manager.parse.bind(manager);

    const failing = vi.spyOn(manager, "parse").mockImplementation((content) => {
      if (content.includes(SENTINEL)) {
        throw new Error("cannot map the selection");
      }

      return parse(content);
    });

    onTestFinished(() => {
      failing.mockRestore();
    });

    act(() => {
      handle.replaceContent("new body", { anchor: 2, head: 5 });
    });

    expect(
      await screen.findByText("could not restore the caret")
    ).toBeVisible();
    expect(screen.getByText("An unexpected error")).toBeVisible();
  });

  it("should replace the document when restoring its source selection fails", async () => {
    const { editor, handle, scroller } = await mount({
      initialContent: "old body",
    });

    const manager = editor.markdown;

    if (manager === undefined) {
      throw new Error("the editor has no markdown converter");
    }

    const parse = manager.parse.bind(manager);

    const failing = vi.spyOn(manager, "parse").mockImplementation((content) => {
      if (content.includes(SENTINEL)) {
        throw new Error("cannot map the selection");
      }

      return parse(content);
    });

    onTestFinished(() => {
      failing.mockRestore();
    });

    act(() => {
      handle.replaceContent("new body", { anchor: 2, head: 5 });
    });

    expect(handle.getContent().trimEnd()).toBe("new body");
    expect(scroller.querySelector(".ProseMirror")).toBe(editor.view.dom);

    failing.mockRestore();
    act(() => {
      handle.replaceContent("latest body", { anchor: 1, head: 4 });
    });

    expect(
      editor.state.doc.textBetween(
        editor.state.selection.from,
        editor.state.selection.to
      )
    ).toBe("ate");

    const invalid = vi.spyOn(manager, "parse").mockImplementation(() => {
      throw new Error("cannot parse the document");
    });

    onTestFinished(() => {
      invalid.mockRestore();
    });

    expect(() => {
      handle.replaceContent("unreadable", { anchor: 0, head: 0 });
    }).toThrow("cannot parse the document");

    invalid.mockRestore();

    expect(handle.getContent().trimEnd()).toBe("latest body");
  });

  it("should hand the session a selection reader instead of converting on every caret move", async () => {
    const onChange = vi.fn<OnChange>();

    const onSelect =
      vi.fn<NonNullable<ComponentProps<typeof Editor>["onSelect"]>>();

    const { editor } = await mount({
      initialContent: "body",
      onChange,
      onSelect,
    });

    const manager = editor.markdown;

    if (manager === undefined) {
      throw new Error("the editor has no markdown converter");
    }

    const serialize = vi.spyOn(manager, "serialize");
    onTestFinished(() => {
      serialize.mockRestore();
    });
    onSelect.mockClear();

    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 4 });
    });

    expect(serialize).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();

    const moved = onSelect.mock.lastCall?.[0];

    expect(moved?.()).toStrictEqual({ anchor: 0, head: 3 });

    act(() => {
      editor.commands.insertContent("old");
    });

    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.lastCall?.[0]).toContain("oldy");
    expect(onSelect.mock.lastCall?.[0]?.()).toStrictEqual({
      anchor: 3,
      head: 3,
    });
    expect(moved?.()).toStrictEqual({ anchor: 0, head: 3 });

    const cleared = Promise.withResolvers<undefined>();
    onSelect.mockImplementation((read) => {
      if (read === undefined) {
        cleared.resolve(undefined);
      }
    });
    cleanup();

    await expect(cleared.promise).resolves.toBeUndefined();
  });
});

describe("editor open", () => {
  it("should build the note's contents once when it opens", async () => {
    const create = vi.spyOn(document, "createElement");
    onTestFinished(() => {
      create.mockRestore();
    });

    await mount({ initialContent: "# title\n\nbody" });

    expect(create.mock.calls.filter(([tag]) => tag === "h1")).toHaveLength(1);
  });

  it.each(["- a list", "# a lone heading", "```\ncode\n```"])(
    "should report no change when %j opens",
    async (initialContent) => {
      const onChange = vi.fn<OnChange>();

      await mount({ initialContent, onChange });

      expect(onChange).not.toHaveBeenCalled();
    }
  );
});

describe("code block shape", () => {
  it("should hold a code block in its final shape when the editor first measures the note", async () => {
    const codeWhenMeasured: (string | undefined)[] = [];

    const rect = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(() => {
        codeWhenMeasured.push(
          document.querySelector(".ProseMirror pre code")?.textContent
        );

        return DOMRect.fromRect({ height: 800, width: 600 });
      });

    onTestFinished(() => {
      rect.mockRestore();
    });

    await mount({ initialContent: "```\nconst answer = 42;\n```" });

    expect(codeWhenMeasured[0]).toBe("const answer = 42;");
  });
});

describe("editor teardown", () => {
  it("should retain code-block controls through StrictMode replay", async () => {
    const mounted = Promise.withResolvers<EditorHandle>();
    const ready = vi.fn<(handle: EditorHandle) => void>(mounted.resolve);
    const change = vi.fn<OnChange>();
    render(
      createElement(
        StrictMode,
        null,
        createElement(Editor, {
          initialContent: "# title\n\n```\nconst answer = 42;\n```\n\nafter",
          labelledBy: "tab",
          onChange: change,
          onReady: ready,
        })
      )
    );
    await mounted.promise;

    expect(ready).toHaveBeenCalledOnce();
    expect(change).not.toHaveBeenCalled();

    const user = userEvent.setup();
    const language = screen.getByRole("combobox", { name: "code language" });

    await user.hover(language);
    await user.selectOptions(language, "typescript");

    expect(language).toHaveValue("typescript");
    expect(change).toHaveBeenLastCalledWith(
      expect.stringContaining("```typescript\nconst answer = 42;\n```"),
      { titleEdited: false }
    );
  });

  it("should dispose the editor without building replacement document nodes", async () => {
    const { editor } = await mount({
      initialContent: "# title\n\n```\nfirst\n```\n\n```\nsecond\n```",
    });

    const surface = editor.view.dom;
    const mutations: MutationRecord[] = [];

    const observer = new MutationObserver((records) => {
      mutations.push(...records);
    });

    observer.observe(surface, { childList: true, subtree: true });

    cleanup();
    mutations.push(...observer.takeRecords());
    observer.disconnect();

    expect(mutations.flatMap((record) => [...record.addedNodes])).toHaveLength(
      0
    );

    await waitFor(() => {
      expect(editor.isDestroyed).toBeTruthy();
    });
  });
});

describe("caret on mount", () => {
  it("should open at the document start and take focus when no caret is restored", async () => {
    const { editor } = await mount({
      focusOnMount: true,
      initialContent: "# title\n\nbody",
    });

    expect(editor.state.selection.from).toBe(
      Selection.atStart(editor.state.doc).from
    );
    expect(document.activeElement).toBe(editor.view.dom);
  });

  it("should place the caret at a restored offset", async () => {
    const { editor } = await mount({
      focusOnMount: true,
      initialCaret: "# title\n\nbo".length,
      initialContent: "# title\n\nbody",
    });

    expect(editor.state.selection.$from.parent.textContent).toBe("body");
    expect(editor.state.selection.$from.parentOffset).toBe(2);
    expect(document.activeElement).toBe(editor.view.dom);
  });

  it("should center a restored caret that lands off screen", async () => {
    // Fakes layout at the DOM boundary before mounting, since the caret is
    // centered while the editor mounts.
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 0, 600));

    const caret = vi
      .spyOn(Range.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 990, 0, 20));

    onTestFinished(() => {
      rect.mockRestore();
      caret.mockRestore();
    });

    const { scroller } = await mount({
      initialCaret: "# title\n\nbo".length,
      initialContent: "# title\n\nbody",
    });

    expect(
      scroller.querySelector('[data-slot="scroll-area-viewport"]')?.scrollTop
    ).toBe(700);
  });

  it("should keep the note as written when the caret from the file splits a mark", async () => {
    const { handle } = await mount({
      initialCaret: 1,
      initialContent: "**bold**\n",
    });

    expect(handle.getContent()).toBe("**bold**\n");
  });

  it("should color the code on screen at mount, before any frame runs", async () => {
    const lines = 3000;

    const code = Array.from(
      { length: lines },
      (_, i) => `const landing${i} = ${i};`
    ).join("\n");

    const initialContent = `\`\`\`ts\n${code}\n\`\`\``;
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame"],
    });

    // The screen shows the block's end. happy-dom lays nothing out, so the
    // view's geometry is stubbed at the DOM boundary.
    const rect = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue(DOMRect.fromRect({ height: 800, width: 600 }));

    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => document.querySelector(".ProseMirror code"),
    });
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: (_x: number, y: number) => {
        const view = mountedView();

        const { node, offset } = view.domAtPos(
          view.state.doc.content.size - 4000 + Math.round((y / 800) * 2000)
        );

        return { offset, offsetNode: node };
      },
    });
    onTestFinished(() => {
      vi.useRealTimers();
      rect.mockRestore();
      Reflect.deleteProperty(document, "elementFromPoint");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    });

    const { editor } = await mount({ initialContent });

    expect(coloredText(editor, "syntax-number")).toContain(String(lines - 1));
    expect(
      coloredText(editor, "syntax-keyword").length / "const ".length
    ).toBeLessThan(lines);
  });

  it("should show the find match at mount, before the editor reports ready", () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ready = vi.fn<(handle: EditorHandle) => void>();
    render(
      createElement(Editor, {
        initialContent: "first\n\nsecond",
        initialFind: "second",
        labelledBy: "tab",
        onChange: () => {},
        onReady: ready,
      })
    );

    expect(ready).not.toHaveBeenCalled();
    expect(document.querySelector(".note-find-active")?.textContent).toBe(
      "second"
    );
  });

  it("should leave a background tab unfocused at the document start", async () => {
    const { editor } = await mount({
      focusOnMount: false,
      initialContent: "# title\n\nbody",
    });

    expect(editor.state.selection.from).toBe(
      Selection.atStart(editor.state.doc).from
    );
    expect(document.activeElement).not.toBe(editor.view.dom);
  });

  it("should keep a restored caret when StrictMode replays the mount", async () => {
    const mounted = Promise.withResolvers<EditorHandle>();
    const ready = vi.fn<(handle: EditorHandle) => void>(mounted.resolve);

    const { container } = render(
      createElement(
        StrictMode,
        null,
        createElement(Editor, {
          focusOnMount: true,
          initialCaret: "# title\n\nbo".length,
          initialContent: "# title\n\nbody",
          labelledBy: "tab",
          onChange: () => {},
          onReady: ready,
        })
      )
    );

    await mounted.promise;

    expect(ready).toHaveBeenCalledOnce();

    const surface = container.querySelector(".ProseMirror");

    if (
      surface === null ||
      !("editor" in surface) ||
      !(surface.editor instanceof TiptapEditor)
    ) {
      throw new Error("the editor did not mount");
    }

    const { editor } = surface;

    expect(editor.state.selection.$from.parent.textContent).toBe("body");
    expect(editor.state.selection.$from.parentOffset).toBe(2);
  });
});

describe("markdown written elsewhere", () => {
  it("should hand the session an edit that leaves the other blocks as written", async () => {
    const onChange = vi.fn<OnChange>();

    const { editor } = await mount({
      initialContent: "first\n\n* one\n* two\n",
      onChange,
    });

    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(onChange.mock.lastCall?.[0]).toBe("xfirst\n\n* one\n* two\n");
  });

  it("should keep a replacement as written through a later edit", async () => {
    const onChange = vi.fn<OnChange>();
    const { editor, handle } = await mount({ onChange });

    act(() => {
      handle.replaceContent("first\n\n__bold__ text\n");
    });
    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(onChange.mock.lastCall?.[0]).toBe("xfirst\n\n__bold__ text\n");
  });

  it("should save a block a replacement left equal the way the replacement wrote it", async () => {
    const onChange = vi.fn<OnChange>();

    const { editor, handle } = await mount({
      initialContent: "first\n\n* one\n",
      onChange,
    });

    act(() => {
      handle.replaceContent("first\n\n[a][r]\n\n+ one\n\n[r]: https://a.b\n");
    });
    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(onChange.mock.lastCall?.[0]).toBe(
      "xfirst\n\n[a][r]\n\n+ one\n\n[r]: https://a.b\n"
    );
  });

  it("should keep the newline that ends a note on a list after a replacement", async () => {
    const onChange = vi.fn<OnChange>();

    const { editor, handle } = await mount({
      initialContent: "first\n\nsecond\n",
      onChange,
    });

    act(() => {
      handle.replaceContent("first\n\n* one\n");
    });
    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(onChange.mock.lastCall?.[0]).toBe("xfirst\n\n* one\n");
  });

  it("should read a note as written after placing the caret from source mode", async () => {
    const { handle } = await mount({
      initialCaret: "fi".length,
      initialContent: "first\n\n~gone~\n",
    });

    expect(handle.getContent()).toBe("first\n\n~gone~\n");
  });

  it("should find the caret in a block written in another style", async () => {
    const { editor, handle } = await mount({
      initialContent: "first\n\n~gone~ and ~more~\n",
    });

    act(() => {
      editor.commands.setTextSelection(18);
    });

    expect(handle.getCaretSourceOffset()).toBe("first\n\n~gone~ and ~m".length);
  });

  it.each([0, 1, 2])(
    "should find the caret after %i of the spaces that open a paragraph",
    async (spaces) => {
      const { editor, handle } = await mount({ initialContent: "a\n\nb\n" });
      const start = "a".length + 3;

      act(() => {
        editor.view.dispatch(editor.state.tr.insertText("  ", start));
        editor.commands.setTextSelection(start + spaces);
      });

      expect(handle.getContent()).toBe("a\n\nb\n");
      expect(handle.getCaretSourceOffset()).toBe("a\n\n".length);
    }
  );

  it.each([
    ["a padded table", "| a   | b |\n| --- | - |\n| wide cell | 2 |\n"],
    ["a table as typed", "|a|b|\n|-|-|\n|wide cell|2|\n"],
    ["a row with an escaped pipe", "|a|b|\n|-|-|\n|x\\|y|wide cell|\n"],
    ["a table without edge pipes", "a|b\n-|-\nwide cell|2\n"],
    ["a repeated row", "|a|b|\n|-|-|\n|wide cell|2|\n|wide cell|2|\n"],
    ["a table in a quote", "> a | b\n> --|--\n> wide cell | 2\n"],
    ["a short row above the last", "|a|b|\n|-|-|\n|wide cell|\n|x|y|\n"],
    ["a row in another style", "|a|b|\n|-|-|\n|_x_|wide cell|\n|x|y|\n"],
    ["a row ending in an escaped pipe", "a|b\n-|-\nx|wide cell\\|\n"],
  ])(
    "should find the caret in the widest cell of %s",
    async (_, initialContent) => {
      const { editor, handle } = await mount({ initialContent });
      const positions: number[] = [];

      editor.state.doc.descendants((node, pos) => {
        if (node.text?.startsWith("wide cell") === true) {
          positions.push(pos + "wide".length);
        }
      });
      act(() => {
        editor.commands.setTextSelection(positions.at(-1) ?? -1);
      });

      expect(handle.getCaretSourceOffset()).toBe(
        initialContent.lastIndexOf("wide cell") + "wide".length
      );
    }
  );

  it("should find the caret in the first of two rows that render alike", async () => {
    const initialContent = "|a|b|\n|-|-|\n|wide cell|\n|wide cell| |\n";
    const { editor, handle } = await mount({ initialContent });
    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "wide cell") {
        positions.push(pos + "wide".length);
      }
    });
    act(() => {
      editor.commands.setTextSelection(positions[0] ?? -1);
    });

    expect(handle.getCaretSourceOffset()).toBe(
      initialContent.indexOf("wide cell") + "wide".length
    );
  });

  it("should find the caret after a trailing space in a table cell", async () => {
    const initialContent = "|a|b|\n|-|-|\n|foo|2|\n";
    const { editor, handle } = await mount({ initialContent });
    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "foo") {
        positions.push(pos + "foo".length);
      }
    });
    act(() => {
      editor.commands.insertContentAt(positions[0] ?? -1, " ");
    });

    expect(handle.getContent().slice(0, handle.getCaretSourceOffset())).toMatch(
      /\| foo$/u
    );
  });

  it.each([
    ["the last cell", "b", "| a   | b"],
    ["a cell before the last", "a", "| a"],
  ])(
    "should keep the caret in its cell after spaces typed at the end of %s of a header",
    async (_name, cell, before) => {
      const initialContent = "| a   | b   |\n| --- | --- |\n| foo | 2   |\n";
      const { editor, handle } = await mount({ initialContent });
      const positions: number[] = [];

      editor.state.doc.descendants((node, pos) => {
        if (node.text === cell) {
          positions.push(pos + cell.length);
        }
      });
      act(() => {
        editor.commands.insertContentAt(positions[0] ?? -1, "     ");
      });

      expect(handle.getContent().slice(0, handle.getCaretSourceOffset())).toBe(
        before
      );
    }
  );

  it("should keep the caret ahead of a line break after a space typed before it in a table cell", async () => {
    const initialContent =
      "| a<br>b | c   |\n| ------ | --- |\n| foo    | 2   |\n";

    const { editor, handle } = await mount({ initialContent });
    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "a") {
        positions.push(pos + "a".length);
      }
    });
    act(() => {
      editor.commands.insertContentAt(positions[0] ?? -1, " ");
    });

    expect(handle.getContent().slice(0, handle.getCaretSourceOffset())).toBe(
      "| a"
    );
  });

  it("should keep the caret in its cell when the note ends past a table's last pipe", async () => {
    const { editor } = await mount({
      initialCaret: "| a | b |\n| --- | --- |\n| x | y |".length,
      initialContent: "| a | b |\n| --- | --- |\n| x | y |",
    });

    expect(editor.state.selection.$head.parent.textContent).toBe("y");
  });

  it("should keep a replaced note's caret in its row when it sits past the last pipe", async () => {
    const { editor, handle } = await mount({ initialContent: "start\n" });
    const caret = "| a | b |\n| --- | --- |\n| x | y |".length;

    act(() => {
      handle.replaceContent(
        "| a | b |\n| --- | --- |\n| x | y |\n| p | q |\n\nafter\n",
        { anchor: caret, head: caret }
      );
    });

    expect(editor.state.selection.$head.parent.textContent).toBe("y");
  });

  it("should keep the caret in its row when a sentinel past the last pipe is lost", async () => {
    const { editor } = await mount({
      initialCaret: "| a | b |\n| --- | --- |\n| x | y |".length,
      initialContent:
        "| a | b |\n| --- | --- |\n| x | y |\n| p | q |\n\nafter\n",
    });

    expect(editor.state.selection.$head.parent.textContent).toBe("y");
  });

  it.each([
    ["a pipe in a link", "[x](http://a|b)\n\nafter\n", "[x](http://a|".length],
    [
      "a surplus cell",
      "|a|b|\n|-|-|\n|x|y|z|\n\nafter\n",
      "|a|b|\n|-|-|\n|x|y|z|".length,
    ],
  ])(
    "should send a caret lost after %s to the end of the note",
    async (_, initialContent, initialCaret) => {
      const { editor } = await mount({ initialCaret, initialContent });

      expect(editor.state.selection.$head.parent.textContent).toBe("after");
    }
  );

  it("should indent text typed on a blank line of a fence in a list", async () => {
    const { editor, handle } = await mount({
      initialCaret: "* item\n\n  ```\n  a\n".length,
      initialContent: "* item\n\n  ```\n  a\n\n  b\n  ```\n",
    });

    act(() => {
      editor.commands.insertContent("x");
    });

    expect(handle.getContent()).toBe("* item\n\n  ```\n  a\n  x\n  b\n  ```\n");
  });

  it("should indent text that opens with a space on a blank line of a fence in a list", async () => {
    const { editor, handle } = await mount({
      initialCaret: "* item\n\n  ```\n  a\n".length,
      initialContent: "* item\n\n  ```\n  a\n\n  b\n  ```\n",
    });

    act(() => {
      editor.view.pasteText("  x");
    });

    expect(handle.getContent()).toBe(
      "* item\n\n  ```\n  a\n    x\n  b\n  ```\n"
    );
  });

  it("should keep a link the caret from the file sits in as written", async () => {
    const { editor, handle } = await mount({
      initialCaret: "see [[No".length,
      initialContent: "see [[Note]]\n",
    });

    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(handle.getContent()).toBe("xsee [[Note]]\n");
  });

  it("should keep every private use character in a rendered table", async () => {
    const { editor, handle } = await mount({ initialContent: "start\n" });

    act(() => {
      editor.commands.setContent(`|a|b|\n|-|-|\n|${SENTINEL}|${SENTINEL}|\n`, {
        contentType: "markdown",
      });
    });

    expect(handle.getContent().split(SENTINEL)).toHaveLength(3);
  });

  it.each([
    [
      "a cell the file spells differently",
      "|a|b|\n|-|-|\n|&lt;div&gt;|2|\n",
      "<div>",
      "|a|b|\n|-|-|\n|&lt;d".length,
    ],
    ["a paragraph the file spells differently", "&lt;div&gt;\n", "<div>", 5],
    [
      "a table in a list",
      "- item\n\n  |a|b|\n  |-|-|\n  |wide cell|2|\n",
      "wide cell",
      "- item\n\n  |a|b|\n  |-|-|\n  |wi".length,
    ],
    [
      "a table after a paragraph in a list",
      "- item\n\n  more\n\n  |a|b|\n  |-|-|\n  |wide cell|2|\n",
      "wide cell",
      "- item\n\n  more\n\n  |a|b|\n  |-|-|\n  |wi".length,
    ],
    [
      "a table in a list in a quote",
      "> - item\n>\n>   |a|b|\n>   |-|-|\n>   |wide cell|2|\n",
      "wide cell",
      "> - item\n>\n>   |a|b|\n>   |-|-|\n>   |wi".length,
    ],
    [
      "a paragraph after a setext heading in a list",
      "- item\n\n  Title\n  ---\n\n  &lt;div&gt;\n",
      "<div>",
      "- item\n\n  Title\n  ---\n\n  &lt;d".length,
    ],
    [
      "a blank line of a fence after a table in a list",
      "- item\n\n  |a|b|\n  |-|-|\n  |x|y|\n\n  ```\n  a\n\n  b\n  ```\n",
      "a\n\nb",
      "- item\n\n  |a|b|\n  |-|-|\n  |x|y|\n\n  ```\n  a\n".length,
    ],
    [
      "a blank line of a fence that opens a list item",
      "1. ```\n   a\n\n   b\n   ```\n",
      "a\n\nb",
      "1. ```\n   a\n".length,
    ],
    [
      "a blank line of a fence in a list in a quote",
      "> - item\n>\n>   ```\n>   a\n>\n>   b\n>   ```\n",
      "a\n\nb",
      "> - item\n>\n>   ```\n>   a\n>".length,
    ],
    [
      "a setext heading",
      "# one\n\nTitle\n---\n\npara\n",
      "Title",
      "# one\n\nTi".length,
    ],
    [
      "a setext heading in a list",
      "- item\n\n  Title\n  ---\n\n  para\n",
      "Title",
      "- item\n\n  Ti".length,
    ],
    ["a level one setext heading", "Title\n=====\n", "Title", "Ti".length],
  ])("should find the caret in %s", async (_, initialContent, text, offset) => {
    const { editor, handle } = await mount({ initialContent });
    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === text) {
        positions.push(pos + 2);
      }
    });
    act(() => {
      editor.commands.setTextSelection(positions[0] ?? -1);
    });

    expect(handle.getCaretSourceOffset()).toBe(offset);
  });

  it.each([
    [
      "a table with a paragraph after it in a list",
      "- item\n\n  |a|b|\n  |-|-|\n  |x|y|\n\n  tail\n",
      "- item\n\n  |a|b|\n  |-|-|\n  |x".length,
    ],
    [
      "a table with a paragraph after it in a list in a quote",
      "> - item\n>\n>   |a|b|\n>   |-|-|\n>   |x|y|\n>\n> tail\n",
      "> - item\n>\n>   |a|b|\n>   |-|-|\n>   |x".length,
    ],
    [
      "a table with a paragraph and a fence after it in a list",
      "- item\n\n  |a|b|\n  |-|-|\n  |x|y|\n\n  tail\n\n  ```\n  code\n  ```\n",
      "- item\n\n  |a|b|\n  |-|-|\n  |x".length,
    ],
    [
      "a table under a setext heading in a list",
      "- item\n\n  Title\n  ---\n\n  |a|b|\n  |-|-|\n  |x|y|\n",
      "- item\n\n  Title\n  ---\n\n  |a|b|\n  |-|-|\n  |x".length,
    ],
  ])(
    "should find the caret after a cell in %s",
    async (_, initialContent, offset) => {
      const { editor, handle } = await mount({ initialContent });
      const positions: number[] = [];

      editor.state.doc.descendants((node, pos) => {
        if (node.text === "x") {
          positions.push(pos + 1);
        }
      });
      act(() => {
        editor.commands.setTextSelection(positions[0] ?? -1);
      });

      expect(handle.getCaretSourceOffset()).toBe(offset);
    }
  );

  it("should report no caret offset in a cell the file spells in no shared text", async () => {
    const { editor, handle } = await mount({
      initialContent: "|a|b|\n|-|-|\n|&#60;&#62;|2|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "<>") {
        positions.push(pos + 1);
      }
    });
    act(() => {
      editor.commands.setTextSelection(positions[0] ?? -1);
    });

    expect(handle.getCaretSourceOffset()).toBe(-1);
  });

  it("should report no caret offset in a paragraph the file spells in no shared text", async () => {
    const { editor, handle } = await mount({ initialContent: "&#60;&#62;\n" });

    act(() => {
      editor.commands.setTextSelection(2);
    });

    expect(handle.getCaretSourceOffset()).toBe(-1);
  });

  it("should report no caret offset inside an entity the file spells", async () => {
    const { editor, handle } = await mount({ initialContent: "a&amp;b\n" });

    act(() => {
      editor.commands.setTextSelection(3);
    });

    expect(handle.getCaretSourceOffset()).toBe(-1);
  });

  it("should find the caret on a blank line between paragraphs", async () => {
    const { editor, handle } = await mount({
      initialContent: "a\n\n&nbsp;\n\nb\n",
    });

    act(() => {
      editor.commands.setTextSelection(4);
    });

    expect(handle.getCaretSourceOffset()).toBe("a\n\n".length);
  });

  it.each([
    ["blank lines open the file", "\n\n&nbsp;\n\na\n"],
    ["extra blank lines precede it", "a\n\n\n\n&nbsp;\n\nb\n"],
  ])(
    "should keep a blank line written as &nbsp; when %s",
    async (_, initialContent) => {
      const { handle } = await mount({ initialContent });

      expect(handle.getContent()).toBe(initialContent);
    }
  );

  it("should keep the closing newline of a note of &nbsp; lines through an edit", async () => {
    const { editor, handle } = await mount({ initialContent: "&nbsp;\n" });

    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(handle.getContent()).toBe("x\n");
  });

  it("should keep a closing blank line written as &nbsp; through an edit", async () => {
    const { editor, handle } = await mount({
      initialContent: "a\n\n&nbsp;\n",
    });

    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(handle.getContent()).toBe("xa\n\n&nbsp;\n");
  });

  it("should find the caret on a blank line under extra blank lines", async () => {
    const { editor, handle } = await mount({
      initialContent: "a\n\n\n&nbsp;\n\nb\n",
    });

    act(() => {
      editor.commands.setTextSelection(4);
    });

    expect(handle.getCaretSourceOffset()).toBe("a\n\n\n".length);
  });

  it("should keep extra blank lines above a blank line typed into", async () => {
    const { editor, handle } = await mount({
      initialContent: "a\n\n\n&nbsp;\n\nb\n",
    });

    act(() => {
      editor.commands.insertContentAt(4, "x");
    });

    expect(handle.getContent()).toBe("a\n\n\nx\n\nb\n");
  });

  it.each([
    ["between two paragraphs", "a\n\n\n\n\n\nb\n"],
    ["before the first block", "\n\n\n\n__b__\n"],
    ["before a blank line that opens the file", "\n\n\n\n&nbsp;\n\na\n"],
    ["before a blank line written as &nbsp;", "a\n\n\n\n\n\n&nbsp;\n\nb\n"],
    ["after a blank line written as &nbsp;", "a\n\n&nbsp;\n\n\n\nb\n"],
  ])("should keep a run of blank lines %s", async (_, initialContent) => {
    const { handle } = await mount({ initialContent });

    expect(handle.getContent()).toBe(initialContent);
  });

  it.each([
    ["above", 1, "xa\n\n\n\n\n\nb\n"],
    ["below", 8, "a\n\n\n\n\n\nxb\n"],
  ])(
    "should keep a run of blank lines through an edit of the block %s it",
    async (_, position, expected) => {
      const { editor, handle } = await mount({
        initialContent: "a\n\n\n\n\n\nb\n",
      });

      act(() => {
        editor.commands.insertContentAt(position, "x");
      });

      expect(handle.getContent()).toBe(expected);
    }
  );

  it("should find the caret in a block under a run of blank lines", async () => {
    const { editor, handle } = await mount({
      initialContent: "a\n\n\n\n\n\nb\n",
    });

    act(() => {
      editor.commands.setTextSelection(8);
    });

    expect(handle.getCaretSourceOffset()).toBe("a\n\n\n\n\n\n".length);
  });

  it.each([
    [3, "&nbsp;\n\n".length],
    [5, "&nbsp;\n\n\n\n".length],
  ])(
    "should find the caret at %i on its line of a run under a blank line written as &nbsp;",
    async (position, expected) => {
      const { editor, handle } = await mount({
        initialContent: "&nbsp;\n\n\n\n\n\nb\n",
      });

      act(() => {
        editor.commands.setTextSelection(position);
      });

      expect(handle.getCaretSourceOffset()).toBe(expected);
    }
  );

  it.each([
    ["on a blank line between two breaks", 2, 2, 3, "x  \n".length],
    ["after a break that ends its paragraph", 3, 1, 4, "xb".length],
  ])(
    "should find the caret %s",
    async (_, position, breaks, caret, expected) => {
      const { editor, handle } = await mount({ initialContent: "xb\n" });

      act(() => {
        editor.commands.setTextSelection(position);

        for (let count = 0; count < breaks; count += 1) {
          editor.commands.setHardBreak();
        }

        editor.commands.setTextSelection(caret);
      });

      expect(handle.getCaretSourceOffset()).toBe(expected);
    }
  );

  it("should drop a run of blank lines once its blank lines are deleted", async () => {
    const { editor, handle } = await mount({
      initialContent: "a\n\n\n\n\n\nb\n",
    });

    act(() => {
      editor.commands.deleteRange({ from: 3, to: 7 });
    });

    expect(handle.getContent()).toBe("a\n\nb\n");
  });

  it("should keep the &nbsp; lines of a note of blank lines through an edit of its first line", async () => {
    const { editor, handle } = await mount({
      initialContent: "&nbsp;\n\n&nbsp;\n",
    });

    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(handle.getContent()).toBe("x\n\n&nbsp;\n");
  });

  it.each([
    ["a list", "- item\n"],
    ["a setext heading", "Title\n---\n"],
  ])(
    "should find the caret at the end of the file on the line after %s",
    async (_, initialContent) => {
      const { editor, handle } = await mount({ initialContent });

      act(() => {
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      });

      expect(handle.getCaretSourceOffset()).toBe(initialContent.length);
    }
  );

  it("should find the caret in an empty table cell", async () => {
    const { editor, handle } = await mount({
      initialContent: "|a|b|\n|-|-|\n||c|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "paragraph" && node.childCount === 0) {
        positions.push(pos + 1);
      }
    });
    act(() => {
      editor.commands.setTextSelection(positions[0] ?? -1);
    });

    expect(handle.getCaretSourceOffset()).toBe("|a|b|\n|-|-|\n|".length);
  });

  it("should keep a setext heading's underline when its text changes", async () => {
    const { editor, handle } = await mount({
      initialContent: "Title\n---\n\npara\n",
    });

    act(() => {
      editor.commands.insertContentAt(1 + "Title".length, "s");
    });

    expect(handle.getContent()).toBe("Titles\n---\n\npara\n");
  });

  it("should keep the file's text when a cell of a table in a list changes", async () => {
    const { editor, handle } = await mount({
      initialContent: "- item\n\n  |a|b|\n  |-|-|\n  |x|2|\n  |x|2|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "2") {
        positions.push(pos);
      }
    });
    act(() => {
      const from = positions[0] ?? -1;

      editor.commands.insertContentAt({ from, to: from + 1 }, "3");
    });

    expect(handle.getContent()).toBe(
      "- item\n\n  |a|b|\n  |-|-|\n  |x|3|\n  |x|2|\n"
    );
  });

  it.each([
    ["a bullet list", "- a\n-\n- b\n", "- a\n-".length],
    ["a numbered list", "1. a\n2.\n3. b\n", "1. a\n2.".length],
  ])(
    "should find the caret in an empty item of %s",
    async (_, initialContent, offset) => {
      const { editor, handle } = await mount({ initialContent });
      const positions: number[] = [];

      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "paragraph" && node.childCount === 0) {
          positions.push(pos + 1);
        }
      });
      act(() => {
        editor.commands.setTextSelection(positions[0] ?? -1);
      });

      expect(handle.getCaretSourceOffset()).toBe(offset);
    }
  );

  it("should keep a list's markers when an empty item is typed into", async () => {
    const { editor, handle } = await mount({
      initialContent: "* a\n*\n* b\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "paragraph" && node.childCount === 0) {
        positions.push(pos + 1);
      }
    });
    act(() => {
      editor.commands.insertContentAt(positions[0] ?? -1, "x");
    });

    expect(handle.getContent()).toBe("* a\n* x\n* b\n");
  });

  it("should keep a line of text that holds only a marker as written when typed into", async () => {
    const { editor, handle } = await mount({ initialContent: "para\n+\n" });

    act(() => {
      editor.commands.insertContentAt(
        1 + editor.state.doc.child(0).content.size,
        "x"
      );
    });

    expect(handle.getContent()).toBe("para\n+x\n");
  });

  it("should place a caret from the file at the end of a line of text that holds only a marker", async () => {
    const { editor, handle } = await mount({
      initialCaret: "para\n+".length,
      initialContent: "para\n+\n",
    });

    expect(editor.state.selection.$head.parent.type.name).toBe("paragraph");
    expect(editor.state.selection.$head.parentOffset).toBe(
      editor.state.selection.$head.parent.content.size
    );
    expect(handle.getContent()).toBe("para\n+\n");
  });

  it("should place a caret from the file in an empty list item", async () => {
    const { editor, handle } = await mount({
      initialCaret: "- a\n-".length,
      initialContent: "- a\n-\n- b\n",
    });

    const { $head } = editor.state.selection;

    expect($head.node(1).child($head.index(1)).textContent).toBe("");
    expect($head.index(1)).toBe(1);
    expect(handle.getContent()).toBe("- a\n-\n- b\n");
  });

  it.each([
    [
      "the widest cell",
      "|a|b|\n|-|-|\n|wide cell|2|\n",
      "wide cell",
      "|a|b|\n|-|-|\n|wide cellr|2|\n",
    ],
    [
      "a narrower cell",
      "|a|b|\n|-|-|\n|one|2|\n|wider cell|3|\n",
      "one",
      "|a|b|\n|-|-|\n|oner|2|\n|wider cell|3|\n",
    ],
  ])(
    "should keep a table as written when %s grows",
    async (_, initialContent, text, written) => {
      const { editor, handle } = await mount({ initialContent });
      const positions: number[] = [];

      editor.state.doc.descendants((node, pos) => {
        if (node.text === text) {
          positions.push(pos + text.length);
        }
      });
      act(() => {
        editor.commands.insertContentAt(positions[0] ?? -1, "r");
      });

      expect(handle.getContent()).toBe(written);
    }
  );

  it("should keep a table as written when an empty cell is typed into", async () => {
    const { editor, handle } = await mount({
      initialContent: "|a|b|\n|-|-|\n||c|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "paragraph" && node.childCount === 0) {
        positions.push(pos + 1);
      }
    });
    act(() => {
      editor.commands.insertContentAt(positions[0] ?? -1, "x");
    });

    expect(handle.getContent()).toBe("|a|b|\n|-|-|\n|x|c|\n");
  });

  it("should render a table whole when a cell the file's row leaves out is typed into", async () => {
    const { editor, handle } = await mount({
      initialContent: "|a|b|\n|-|-|\n|x|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "paragraph" && node.childCount === 0) {
        positions.push(pos + 1);
      }
    });
    act(() => {
      editor.commands.insertContentAt(positions[0] ?? -1, "y");
    });

    expect(handle.getContent()).toBe(
      "| a   | b   |\n| --- | --- |\n| x   | y   |\n"
    );
  });

  it.each([
    ["a list item", "* a \\| b\n* z\n", "a | b", "* a \\| bc\n* z\n"],
    ["a paragraph", "a &#124; b | c\n", "a | b | c", "a &#124; b | cc\n"],
    [
      "a list item beside a table",
      "* t\n\n  |a|b|\n  |-|-|\n  |x|y|\n* a \\| b\n",
      "a | b",
      "* t\n\n  |a|b|\n  |-|-|\n  |x|y|\n* a \\| bc\n",
    ],
    [
      "a quoted paragraph beside a table",
      "> |a|b|\n> |-|-|\n> |x|y|\n>\n> p \\| q\n",
      "p | q",
      "> |a|b|\n> |-|-|\n> |x|y|\n>\n> p \\| qc\n",
    ],
  ])(
    "should keep a pipe the file spells its own way when %s is typed into",
    async (_, initialContent, text, written) => {
      const { editor, handle } = await mount({ initialContent });
      const positions: number[] = [];

      editor.state.doc.descendants((node, pos) => {
        if (node.text === text) {
          positions.push(pos + text.length);
        }
      });
      act(() => {
        editor.commands.insertContentAt(positions[0] ?? -1, "c");
      });

      expect(handle.getContent()).toBe(written);
    }
  );

  it.each([
    ["stays as wide", "|a|\n|-|\n|x|\n", "y", "|a|\n|-|\n|xy|\n"],
    ["widens", "|abc|\n|-|\n|x|\n", "yzw", "|abc|\n|-|\n|xyzw|\n"],
  ])(
    "should keep a one column table as written when its cell %s",
    async (_, initialContent, typed, written) => {
      const { editor, handle } = await mount({ initialContent });
      const positions: number[] = [];

      editor.state.doc.descendants((node, pos) => {
        if (node.text === "x") {
          positions.push(pos + 1);
        }
      });
      act(() => {
        editor.commands.insertContentAt(positions[0] ?? -1, typed);
      });

      expect(handle.getContent()).toBe(written);
    }
  );

  it.each([
    ["a row with text", "|a|b|\n|-|-|\n|---|y|\n", "|a|b|\n|-|-|\n|----|y|\n"],
    [
      "a row of dashes",
      "|a|b|\n|-|-|\n|---|---|\n",
      "|a|b|\n|-|-|\n|----|---|\n",
    ],
  ])(
    "should keep a table as written when a cell of dashes in %s grows",
    async (_, initialContent, written) => {
      const { editor, handle } = await mount({ initialContent });
      const positions: number[] = [];

      editor.state.doc.descendants((node, pos) => {
        if (node.text === "---") {
          positions.push(pos + "---".length);
        }
      });
      act(() => {
        editor.commands.insertContentAt(positions[0] ?? -1, "-");
      });

      expect(handle.getContent()).toBe(written);
    }
  );

  it("should keep a table as written when one edit changes two cells", async () => {
    const { editor, handle } = await mount({
      initialContent: "|a|b|\n|-|-|\n|x|y|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "x" || node.text === "y") {
        positions.push(pos + 1);
      }
    });
    act(() => {
      const [x = -1, y = -1] = positions;

      editor.view.dispatch(
        editor.state.tr.insertText("wide", y).insertText("wide", x)
      );
    });

    expect(handle.getContent()).toBe("|a|b|\n|-|-|\n|xwide|ywide|\n");
  });

  it("should keep a table as written when a cell holding an escaped pipe grows", async () => {
    const { editor, handle } = await mount({
      initialContent: "|a|b|\n|-|-|\n|x\\|y|z|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "x|y") {
        positions.push(pos + "x|y".length);
      }
    });
    act(() => {
      editor.commands.insertContentAt(positions[0] ?? -1, "wide");
    });

    expect(handle.getContent()).toBe("|a|b|\n|-|-|\n|x\\|ywide|z|\n");
  });

  it.each([
    ["an asterisk pair", " *\uE000*", "start \\*\uE000\\*\n"],
    ["an underscore pair", " _\uE000_", "start \\_\uE000\\_\n"],
    ["a wikilink's brackets", " [[\uE000]]", "start \\[\\[\uE000\\]\\]\n"],
  ])(
    "should keep the escapes of %s around a private use character",
    async (_, typed, written) => {
      const { editor, handle } = await mount({ initialContent: "start\n" });

      act(() => {
        editor.commands.insertContentAt(
          editor.state.doc.content.size - 1,
          typed
        );
      });

      expect(handle.getContent()).toBe(written);
    }
  );

  it("should keep every row's indent when a cell of a table in a list widens", async () => {
    const { editor, handle } = await mount({
      initialContent: "- item\n\n  |a|b|\n  |-|-|\n  |wide cell|2|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "wide cell") {
        positions.push(pos + "wide cell".length);
      }
    });
    act(() => {
      editor.commands.insertContentAt(positions[0] ?? -1, "x");
    });

    expect(handle.getContent()).toBe(
      "- item\n\n  |a|b|\n  |-|-|\n  |wide cellx|2|\n"
    );
  });

  it("should render a table in a list whole when a column goes and a row would lose its indent", async () => {
    const { editor, handle } = await mount({
      initialContent: "- item\n\n  |a|b|\n  |-|-|\n  |one|2|\n  |two|3|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "one") {
        positions.push(pos);
      }
    });
    act(() => {
      editor.commands.setTextSelection(positions[0] ?? -1);
      editor.commands.deleteColumn();
    });

    expect(handle.getContent()).toBe(
      "- item\n  | b   |\n  | --- |\n  | 2   |\n  | 3   |\n"
    );
  });

  it("should keep a table in a list as written when the file indents its rows past the render", async () => {
    const { editor, handle } = await mount({
      initialContent: "-   item\n\n    |a|b|\n    |-|-|\n    |x|y|\n",
    });

    const positions: number[] = [];

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "b") {
        positions.push(pos + "b".length);
      }
    });
    act(() => {
      editor.commands.insertContentAt(positions[0] ?? -1, "widened");
    });

    expect(handle.getContent()).toBe(
      "-   item\n\n    |a|bwidened|\n    |-|-|\n    |x|y|\n"
    );
  });

  it("should land an edit when the serializer throws while carrying it", async () => {
    const onChange = vi.fn<OnChange>();

    const { editor } = await mount({
      initialContent: "first\n\n* one\n",
      onChange,
    });

    const manager = editor.markdown;

    if (manager === undefined) {
      throw new Error("the editor has no markdown converter");
    }

    const renderNode = vi
      .spyOn(manager, "renderNodeToMarkdown")
      .mockImplementationOnce(() => {
        throw new Error("no renderer");
      });

    onTestFinished(() => {
      renderNode.mockRestore();
    });

    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(editor.state.doc.textContent).toBe("xfirstone");
    expect(onChange.mock.lastCall?.[0]).toBe("xfirst\n\n* one\n");
  });

  it("should keep the other blocks as written when one fails to parse on its own", async () => {
    const onChange = vi.fn<OnChange>();
    const { editor, handle } = await mount({ onChange });
    const manager = editor.markdown;

    if (manager === undefined) {
      throw new Error("the editor has no markdown converter");
    }

    const original = manager.parse.bind(manager);

    const parse = vi.spyOn(manager, "parse").mockImplementation((markdown) => {
      if (markdown === "*   one") {
        throw new Error("unreadable");
      }

      return original(markdown);
    });

    onTestFinished(() => {
      parse.mockRestore();
    });

    act(() => {
      handle.replaceContent("first\n\n*   one\n\n__last__\n");
    });
    act(() => {
      editor.commands.insertContentAt(1, "x");
    });

    expect(onChange.mock.lastCall?.[0]).toBe("xfirst\n\n* one\n\n__last__\n");
  });
});

/** The note panel's outline tab, which the editor draws its outline into. */
function panelHost() {
  const host = document.createElement("div");
  document.body.append(host);
  onTestFinished(() => {
    host.remove();
  });

  return host;
}

describe("outline", () => {
  it("should list the note's h1 to h3 headings in order", async () => {
    await mount({
      initialContent:
        "intro\n\n# One\n\n## Two\n\n#### Four\n\n### Three\n\nbody",
      outlineHost: panelHost(),
    });

    const outline = screen.getByRole("navigation", { name: "outline" });

    expect(
      within(outline)
        .getAllByRole("button")
        .map((button) => button.textContent)
    ).toStrictEqual(["One", "Two", "Three"]);
  });

  it("should leave out the headings of an embedded note", async () => {
    await mount({
      initialContent: "## Mine\n\n## Also mine\n\n![[Atlas]]",
      outlineHost: panelHost(),
      watchEmbed: (_title, show) => {
        show({
          body: "## Theirs\n\nthe atlas body",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    expect(screen.getByText("the atlas body")).toBeInTheDocument();
    expect(
      within(screen.getByRole("navigation", { name: "outline" }))
        .getAllByRole("button")
        .map((button) => button.textContent)
    ).toStrictEqual(["Mine", "Also mine"]);
  });

  it("should leave out a leading h1, which is the note's title", async () => {
    await mount({
      initialContent: "# Title\n\n## One\n\n### Two\n\nbody",
      outlineHost: panelHost(),
    });

    expect(
      within(screen.getByRole("navigation", { name: "outline" }))
        .getAllByRole("button")
        .map((button) => button.textContent)
    ).toStrictEqual(["One", "Two"]);
  });

  it.each([
    ["no headings", "just a paragraph"],
    ["only a title", "# Title\n\nbody"],
  ])("should say a note with %s has no headings", async (_case, content) => {
    await mount({ initialContent: content, outlineHost: panelHost() });

    expect(
      within(screen.getByRole("navigation", { name: "outline" })).getByText(
        "no headings"
      )
    ).toBeInTheDocument();
    expect(screen.getByText(/Start a line with/u)).toHaveTextContent(
      "Start a line with ## and it shows here."
    );
  });

  it("should draw no outline without a panel to draw into", async () => {
    await mount({ initialContent: "## One\n\n## Two" });

    expect(
      screen.queryByRole("navigation", { name: "outline" })
    ).not.toBeInTheDocument();
  });

  it("should put the caret at the start of a clicked heading", async () => {
    render(<input aria-label="outside" />);

    const { editor } = await mount({
      focusOnMount: false,
      initialContent: "## One\n\nbody\n\n## Two\n\nmore",
      outlineHost: panelHost(),
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("textbox", { name: "outside" }));
    await user.click(screen.getByRole("button", { name: "Two" }));

    expect(editor.isFocused).toBeTruthy();
    expect(editor.state.selection.$from.parent.textContent).toBe("Two");
    expect(editor.state.selection.$from.parentOffset).toBe(0);
  });

  it("should go to the next and previous heading with ⌃⌘↓ and ⌃⌘↑", async () => {
    const { editor } = await mount({
      initialContent: "intro\n\n# One\n\nbody\n\n## Two\n\nmore",
      outlineHost: panelHost(),
    });

    act(() => {
      editor.commands.setTextSelection(1);
      editor.view.focus();
    });
    const user = userEvent.setup();

    await user.keyboard("{Control>}{ArrowDown}{/Control}");

    expect(editor.state.selection.$from.parent.textContent).toBe("One");

    await user.keyboard("{Control>}{ArrowDown}{/Control}");

    expect(editor.state.selection.$from.parent.textContent).toBe("Two");

    await user.keyboard("{Control>}{ArrowUp}{/Control}");

    expect(editor.state.selection.$from.parent.textContent).toBe("One");
    expect(editor.state.selection.$from.parentOffset).toBe(0);
  });

  it.each([
    ["an embed", "![[Atlas]]\n\n# Plan\n\n## A\n\n## B"],
    ["a fence", "```js\nlet a\n```\n\n# Plan\n\n## A\n\n## B"],
    ["inline HTML", '<a name="top"></a>\n\n# Plan\n\n## A\n\n## B'],
    ["a link definition", "[x]: https://example.com\n\n# Plan\n\n## A\n\n## B"],
    ["a quoted fence", "> ```\n> code\n> ```\n\n# Plan\n\n## A\n\n## B"],
  ])(
    "should leave out the title h1 when %s comes before it",
    async (_case, content) => {
      await mount({
        initialContent: content,
        outlineHost: panelHost(),
        watchEmbed: (_title, show) => {
          show({
            body: "the atlas body",
            resolveImageSrc: (src) => ({ failure: "", src }),
          });

          return () => {};
        },
      });

      expect(
        within(screen.getByRole("navigation", { name: "outline" }))
          .getAllByRole("button")
          .map((button) => button.textContent)
      ).toStrictEqual(["A", "B"]);
    }
  );

  it("should leave out the title h1 inside a quote", async () => {
    await mount({
      initialContent: "> # Plan\n\n## A\n\n## B",
      outlineHost: panelHost(),
    });

    expect(
      within(screen.getByRole("navigation", { name: "outline" }))
        .getAllByRole("button")
        .map((button) => button.textContent)
    ).toStrictEqual(["A", "B"]);
  });

  it.each([
    ["an image", "# ![logo](x.png) Plan\n\n## A\n\n## B"],
    ["an embed first", "# ![[Atlas]] Plan\n\n## A\n\n## B"],
    ["an embed last", "# Plan ![[Atlas]]\n\n## A\n\n## B"],
    ["inline HTML", "# Plan <kbd>K</kbd>\n\n## A\n\n## B"],
    [
      "a reference link",
      "# [Plan][x]\n\n## A\n\n## B\n\n[x]: https://example.com",
    ],
  ])("should leave out a title h1 that holds %s", async (_case, content) => {
    await mount({
      initialContent: content,
      outlineHost: panelHost(),
      watchEmbed: (_title, show) => {
        show({
          body: "the atlas body",
          resolveImageSrc: (src) => ({ failure: "", src }),
        });

        return () => {};
      },
    });

    expect(
      within(screen.getByRole("navigation", { name: "outline" }))
        .getAllByRole("button")
        .map((button) => button.textContent)
    ).toStrictEqual(["A", "B"]);
  });

  it("should mark the heading on the line a jump lands on, and the caret's at the note's end", async () => {
    const { editor } = await mount({
      initialContent:
        "intro\n\n## One\n\nbody\n\n## Two\n\nbody\n\n## Three\n\nmore",
      outlineHost: panelHost(),
    });

    const note = editor.view.dom.closest('[data-slot="scroll-area-viewport"]');
    const intro = editor.view.nodeDOM(0);
    const [one, two, three] = editor.view.dom.querySelectorAll("h2");

    if (!(note && intro instanceof Element && one && two && three)) {
      throw new Error("the note did not render its headings");
    }

    vi.spyOn(intro, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 24, 600, 30)
    );
    vi.spyOn(one, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, -200, 600, 30)
    );

    const twoAt = vi
      .spyOn(two, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 24, 600, 30));

    vi.spyOn(three, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 300, 600, 30)
    );
    Object.defineProperty(note, "clientHeight", { value: 500 });
    Object.defineProperty(note, "scrollHeight", {
      configurable: true,
      value: 2000,
    });

    fireEvent.scroll(note);

    expect(screen.getByRole("button", { name: "Two" })).toHaveAttribute(
      "aria-current",
      "location"
    );

    twoAt.mockReturnValue(new DOMRect(0, 27, 600, 30));
    fireEvent.scroll(note);

    expect(screen.getByRole("button", { name: "One" })).toHaveAttribute(
      "aria-current",
      "location"
    );

    Object.defineProperty(note, "scrollHeight", { value: 500 });
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });

    expect(screen.getByRole("button", { name: "Three" })).toHaveAttribute(
      "aria-current",
      "location"
    );
  });

  it("should measure the reading line from the first block past a hidden gap cursor", async () => {
    const { editor } = await mount({
      initialContent:
        "| a |\n| - |\n| b |\n\n## One\n\nbody\n\n## Two\n\nbody\n\n## Three\n\nmore",
      outlineHost: panelHost(),
    });

    act(() => {
      editor.view.dispatch(
        editor.state.tr.setSelection(new GapCursor(editor.state.doc.resolve(0)))
      );
      editor.commands.blur();
    });

    const note = editor.view.dom.closest('[data-slot="scroll-area-viewport"]');
    const table = editor.view.nodeDOM(0);
    const [one, two, three] = editor.view.dom.querySelectorAll("h2");

    if (!(note && table instanceof Element && one && two && three)) {
      throw new Error("the note did not render its headings");
    }

    vi.spyOn(editor.view.dom, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, -1000, 600, 2000)
    );
    vi.spyOn(table, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, -1000, 600, 60)
    );
    vi.spyOn(one, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, -900, 600, 30)
    );
    vi.spyOn(two, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 600, 30)
    );
    vi.spyOn(three, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 600, 600, 30)
    );
    Object.defineProperty(note, "clientHeight", { value: 500 });
    Object.defineProperty(note, "scrollHeight", { value: 5000 });

    fireEvent.scroll(note);

    expect(screen.getByRole("button", { name: "Two" })).toHaveAttribute(
      "aria-current",
      "location"
    );
  });

  it("should not stop on the title with ⌃⌘↑", async () => {
    const { editor } = await mount({
      initialContent: "# Title\n\n## One\n\nbody",
      outlineHost: panelHost(),
    });

    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.focus();
    });
    const user = userEvent.setup();

    await user.keyboard("{Control>}{ArrowUp}{/Control}");

    expect(editor.state.selection.$from.parent.textContent).toBe("One");

    await user.keyboard("{Control>}{ArrowUp}{/Control}");

    expect(editor.state.selection.$from.parent.textContent).toBe("One");
  });
});

// ProseMirror reads a shifted letter through `keyCode`, so an event without
// the code a US keyboard sends misses a `Mod-Shift-s` binding.
const US_KEYS = new Map([
  [",", { key: ",", keyCode: 188 }],
  ["ArrowLeft", { key: "ArrowLeft", keyCode: 37 }],
  ["ArrowRight", { key: "ArrowRight", keyCode: 39 }],
  ["Shift+ArrowLeft", { key: "ArrowLeft", keyCode: 37 }],
  ["Shift+ArrowRight", { key: "ArrowRight", keyCode: 39 }],
  ["Shift+Backslash", { key: "|", keyCode: 220 }],
  ["\\", { key: "\\", keyCode: 220 }],
]);

const usKeyOf = (name: string, shift: boolean) => {
  if (/^[A-Z]$/u.test(name)) {
    return {
      key: shift ? name : name.toLowerCase(),
      keyCode: name.codePointAt(0),
    };
  }

  if (/^\d$/u.test(name) && !shift) {
    return { key: name, keyCode: name.codePointAt(0) };
  }

  const known = US_KEYS.get(shift ? `Shift+${name}` : name);

  if (known === undefined) {
    throw new Error(`No US key for ${shift ? "Shift+" : ""}${name}`);
  }

  return known;
};

/**
 * Presses a chord as a browser on Windows or Linux sends it, and answers
 * whether nothing prevented it. Happy DOM's agent never reads as a Mac to
 * ProseMirror, so it binds Mod to Control.
 */
const pressChord = (editor: TiptapEditor, binding: AppHotkeyBinding) => {
  const hotkey = resolvePlatformHotkey(binding, "linux");

  if (hotkey === null || isHotkeySequence(hotkey)) {
    throw new Error("Only a single chord can be pressed");
  }

  const chord = parseHotkey(hotkey, "linux");

  return fireEvent.keyDown(editor.view.dom, {
    altKey: chord.alt,
    code: chord.code,
    ctrlKey: chord.ctrl,
    metaKey: chord.meta,
    shiftKey: chord.shift,
    ...usKeyOf(chord.key ?? chord.code, chord.shift),
  });
};

describe("app shortcuts", () => {
  it.each(Object.values(shortcuts))(
    "should leave $id to the app",
    async ({ hotkey }) => {
      // The app hands the note its clipboard readers only in Tauri, and the
      // plain-text paste key is bound only when it has one.
      vi.stubGlobal("isTauri", true);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const { editor } = await mount({ initialContent: "plain words" });

      act(() => {
        editor.commands.setTextSelection({ from: 1, to: 6 });
      });

      expect(pressChord(editor, hotkey)).toBeTruthy();
      expect(editor.getMarkdown()).toBe("plain words");
    }
  );

  it.each([
    ["h5", "Mod+Alt+5"],
    ["h6", "Mod+Alt+6"],
  ] as const)("should make an %s with %s", async (tag, hotkey) => {
    const { editor } = await mount({ initialContent: "plain words" });

    act(() => {
      editor.commands.setTextSelection(1);
    });

    expect(pressChord(editor, hotkey)).toBeFalsy();
    expect(editor.view.dom.querySelector(tag)).toHaveTextContent("plain words");
  });
});

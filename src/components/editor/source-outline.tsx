import { readMarkdown } from "@notras/markdown";
import type { Block, Spanned } from "@notras/markdown";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { useEditorState } from "@tiptap/react";
import { cn } from "cn";
import { useDeferredValue, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { EmptyHint } from "@/components/empty-hint";
import { Kbd } from "@/components/ui/kbd";
import { parseNote } from "@/core/frontmatter";
import { titleSource } from "@/core/notes";

import { DEEPEST_LEVEL } from "./heading-navigation";

interface SourceHeading {
  /** The heading's end as a character offset into the source. */
  end: number;
  level: number;
  /** The heading line's start as a character offset into the source. */
  offset: number;
  text: string;
}

const INDENT = ["ps-0", "ps-3", "ps-6"];

/** The h1 to h3 headings of `body` as its source writes them, inside quotes and list items too, as the note view finds them. */
function headingsIn(blocks: Spanned<Block>[], body: string): SourceHeading[] {
  return blocks.flatMap((block) => {
    if (block.type === "list") {
      return headingsIn(
        block.items.flatMap((item) => item.blocks),
        body
      );
    }

    if (block.type === "blockQuote") {
      return headingsIn(block.blocks, body);
    }

    const [first] = block.type === "heading" ? block.inlines : [];
    const last = block.type === "heading" ? block.inlines.at(-1) : undefined;

    if (
      block.type !== "heading" ||
      block.level > DEEPEST_LEVEL ||
      first === undefined ||
      last === undefined
    ) {
      return [];
    }

    const text = body.slice(first.start, last.end).trim();

    return text === ""
      ? []
      : [
          {
            end: block.end,
            level: block.level,
            offset: body.lastIndexOf("\n", block.start - 1) + 1,
            text,
          },
        ];
  });
}

/** The body's h1 to h3 headings, less the h1 the tab shows as the title. */
function sourceHeadings(source: string): SourceHeading[] {
  const { body } = parseNote(source);
  const start = source.length - body.length;
  const title = titleSource(source)?.from;

  return headingsIn(readMarkdown(body), body).flatMap((heading) => {
    const end = start + heading.end;
    const offset = start + heading.offset;

    return heading.level === 1 &&
      title !== undefined &&
      title >= offset &&
      title < end
      ? []
      : [{ ...heading, end, offset }];
  });
}

function sourceScroller(editor: Editor) {
  const scroller = editor.view.dom.closest(
    '[data-slot="scroll-area-viewport"]'
  );

  if (scroller === null) {
    throw new Error("The source has no scroll viewport");
  }

  return scroller;
}

/** The caret goes to the heading's start, and the heading to the top of the view. */
function goToSourceHeading(editor: Editor, offset: number) {
  const { view } = editor;
  const position = offset + 1;

  view.focus();
  view.dispatch(
    view.state.tr.setSelection(TextSelection.create(view.state.doc, position))
  );

  const scroller = sourceScroller(editor);

  // The source's own top padding, so the heading lands where the first line sits.
  const inset = view.coordsAtPos(1).top - view.dom.getBoundingClientRect().top;

  // Set after the focus, since WebKit reveals the selection on focus.
  scroller.scrollTop +=
    view.coordsAtPos(position).top -
    scroller.getBoundingClientRect().top -
    inset;
}

/** The last heading at or above the line a jump lands on; at the end, the caret's section if later. */
function sourceReadingIndex(
  editor: Editor,
  headings: SourceHeading[],
  caret: number
) {
  const { view } = editor;
  const scroller = sourceScroller(editor);
  const inset = view.coordsAtPos(1).top - view.dom.getBoundingClientRect().top;
  // A pixel of slack for the rounding a scroll position takes.
  const line = scroller.getBoundingClientRect().top + inset + 1;

  const passed = headings.findLastIndex(
    (heading) => view.coordsAtPos(heading.offset + 1).top <= line
  );

  const atEnd =
    scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;

  return atEnd ? Math.max(passed, caret) : passed;
}

function useSourceReadingIndex(
  editor: Editor,
  headings: SourceHeading[],
  caret: number,
  current: boolean
) {
  const [index, setIndex] = useState(-1);

  useEffect(() => {
    const scroller = sourceScroller(editor);

    const read = () => {
      if (current) {
        setIndex(sourceReadingIndex(editor, headings, caret));
      }
    };

    // Wrapping moves headings without a scroll when the pane resizes.
    const resize = new ResizeObserver(read);

    read();
    scroller.addEventListener("scroll", read, { passive: true });
    resize.observe(editor.view.dom);
    resize.observe(scroller);

    return () => {
      scroller.removeEventListener("scroll", read);
      resize.disconnect();
    };
  }, [caret, current, editor, headings]);

  return index;
}

/** Not while the pointer is over the list, so a row never scrolls out from under it. */
function keepInView(row: HTMLElement | null) {
  if (row?.closest("nav")?.matches(":hover") !== true) {
    row?.scrollIntoView({ block: "nearest" });
  }
}

interface SourceOutlineProps {
  editor: Editor;
  host: HTMLElement;
}

/** The markdown source's headings, drawn into the note panel. */
export function SourceOutline({ editor, host }: SourceOutlineProps) {
  // The text, not the headings, so a caret move never reads the note.
  const source = useEditorState({
    editor,
    selector: ({ editor: instance }) => instance.state.doc.textContent,
  });

  // Reading a 440 KB note takes about 38ms, so a keystroke commits first and
  // the headings follow in a render React can interrupt.
  const settled = useDeferredValue(source);
  const headings = sourceHeadings(settled);
  // Offsets into `settled`, which can trail the editor by a render and point
  // past the end of a shortened note, so nothing reads positions until then.
  const current = settled === source;

  const head = useEditorState({
    editor,
    selector: ({ editor: instance }) => instance.state.selection.head,
  });

  const caret = headings.findLastIndex((heading) => heading.offset + 1 <= head);
  const reading = useSourceReadingIndex(editor, headings, caret, current);

  const top = Math.min(...headings.map((heading) => heading.level));

  return createPortal(
    <nav aria-label="outline">
      {headings.length === 0 ? (
        <EmptyHint title="no headings">
          Start a line with <Kbd>##</Kbd> and it shows here.
        </EmptyHint>
      ) : (
        <ul className="ps-2">
          {headings.map((heading, index) => (
            <li
              className={cn(
                "relative",
                index === reading &&
                  "before:bg-primary before:absolute before:inset-y-1.5 before:-left-2 before:w-0.5 before:rounded-full"
              )}
              key={heading.offset}
            >
              <button
                aria-current={index === reading ? "location" : undefined}
                className={cn(
                  "block w-full truncate rounded-sm py-1 text-start text-sm transition-colors duration-150 ease-out focus-visible:-outline-offset-1",
                  INDENT[heading.level - top],
                  index === reading
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
                onClick={() => {
                  if (!current) {
                    return;
                  }

                  goToSourceHeading(editor, heading.offset);
                }}
                ref={index === reading ? keepInView : undefined}
                title={heading.text}
                type="button"
              >
                {heading.text}
              </button>
            </li>
          ))}
        </ul>
      )}
    </nav>,
    host
  );
}

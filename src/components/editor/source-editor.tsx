import type { Editor } from "@tiptap/core";
import { useLayoutEffect, useRef, useState } from "react";

import { ScrollArea } from "@/components/ui/scroll-area";

import { createFindHandle } from "./find";
import type { FindHandle } from "./find";
import { SourceOutline } from "./source-outline";

export interface SourceEditorHandle {
  find: FindHandle;
  /** Takes the caret without moving the viewport. */
  focus: () => void;
  /** Caret position as a character offset into the raw text. */
  getCursorOffset: () => number;
  insertText: (text: string) => void;
  setCursorOffset: (offset: number) => void;
}

interface SourceEditorProps {
  editor: Editor;
  focusOnMount?: boolean;
  initialCursor?: number;
  /** The id of the element that names the editable surface. */
  labelledBy: string;
  onReady?: (handle: SourceEditorHandle) => void;
  /** After an outline jump. */
  onOutlineJump?: () => void;
  /** Where the outline draws while the note panel shows it. */
  outlineHost?: HTMLElement | null;
}

function cursorPosition(editor: Editor, offset: number) {
  return Math.max(0, Math.min(offset, editor.state.doc.textContent.length)) + 1;
}

/** Attach a source view to the session's existing text state and history. */
export function SourceEditor({
  editor,
  focusOnMount,
  initialCursor = 0,
  labelledBy,
  onOutlineJump,
  onReady,
  outlineHost,
}: SourceEditorProps) {
  // oxlint-disable-next-line react/hook-use-state -- a once-built instance has no setter
  const [config] = useState(() => ({
    focusOnMount,
    initialCursor,
    labelledBy,
    onReady,
  }));

  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = host.current;

    const mount = (target: HTMLDivElement) => {
      editor.setOptions({
        editorProps: {
          ...editor.options.editorProps,
          attributes: {
            "aria-labelledby": config.labelledBy,
            autocapitalize: "off",
            autocorrect: "off",
            class: "mx-auto w-full max-w-2xl px-6 py-6 focus:outline-none",
            spellcheck: "false",
          },
        },
      });
      editor.mount(target);
      const chain = editor.chain();

      if (config.focusOnMount === true) {
        chain.focus();
      }

      chain
        .setTextSelection(cursorPosition(editor, config.initialCursor))
        .scrollIntoView()
        .run();
      config.onReady?.({
        find: createFindHandle(editor),
        focus: () => {
          const scroller = target.closest<HTMLElement>(
            '[data-slot="scroll-area-viewport"]'
          );

          const top = scroller?.scrollTop;

          editor.view.focus();

          // WebKit reveals the selection when the editable it focuses already
          // holds it, ignoring `preventScroll`, so the offset is put back.
          if (scroller !== null && top !== undefined) {
            scroller.scrollTop = top;
          }
        },
        getCursorOffset: () => Math.max(0, editor.state.selection.from - 1),
        insertText: (text) => {
          editor.chain().focus().insertContent(text).run();
        },
        setCursorOffset: (offset) => {
          editor
            .chain()
            .setTextSelection(cursorPosition(editor, offset))
            .scrollIntoView()
            .run();
        },
      });

      return () => {
        editor.unmount();
      };
    };

    return element === null ? undefined : mount(element);
  }, [config, editor]);

  return (
    <>
      <ScrollArea className="min-h-0 flex-1 select-text" data-source-editor>
        <div className="min-h-full" ref={host} />
      </ScrollArea>
      {outlineHost === undefined || outlineHost === null ? null : (
        <SourceOutline
          editor={editor}
          host={outlineHost}
          onJump={onOutlineJump}
        />
      )}
    </>
  );
}

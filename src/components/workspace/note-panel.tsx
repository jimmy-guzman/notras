import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeftIcon,
  ArrowLeftRightIcon,
  ArrowRightIcon,
  Code2Icon,
  FileTextIcon,
  Link2Icon,
  ListTreeIcon,
  QuoteIcon,
  TagIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Chord } from "@/components/chord";
import { EmptyHint } from "@/components/empty-hint";
import { FailureNotice } from "@/components/failure-notice";
import { NoteLabel } from "@/components/notes/note-label";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { ScrollArea } from "@/components/ui/scroll-area";
import { toast } from "@/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { contextFrom } from "@/core/links";
import type { ConnectedNote } from "@/core/links";
import { noteQueries } from "@/data/queries";
import { openNoteAtLine } from "@/lib/open-note-at-line";
import {
  changeNoteMetadata,
  getTabHandles,
  openNote,
  useTabSnapshot,
} from "@/lib/tabs/store";
import type { Tab } from "@/lib/tabs/tab";
import { BAR_GLYPH } from "@/lib/ui/bar";
import { reasonOf } from "@/lib/ui/failure";
import { isImeKey } from "@/lib/ui/ime-keys";
import {
  closeNotePanel,
  setOutlineHost,
  showNotePanelTab,
  useNotePanel,
} from "@/lib/ui/note-panel";
import type { NotePanelTab } from "@/lib/ui/note-panel";
import { useChordsByName } from "@/lib/ui/shortcuts";

const CONNECTIONS = {
  both: { Icon: ArrowLeftRightIcon, label: "linked both ways" },
  in: { Icon: ArrowLeftIcon, label: "links to this note" },
  mention: { Icon: QuoteIcon, label: "mentions this note" },
  out: { Icon: ArrowRightIcon, label: "linked from this note" },
};

function ConnectedRow({
  connection,
  lines,
  note,
}: ConnectedNote & { connection: keyof typeof CONNECTIONS }) {
  const { Icon, label } = CONNECTIONS[connection];
  const [first] = lines;

  return (
    <li>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              className="hover:bg-muted dark:hover:bg-muted/50 flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-start text-sm transition-colors duration-150 ease-out focus-visible:-outline-offset-1"
              onClick={() => {
                // Beside the note being read, so that note stays open. Its own
                // links have their lines here, so there is none to go to there.
                if (connection === "out") {
                  openNote(note.path, true);
                } else {
                  void openNoteAtLine(note.path, first.line);
                }
              }}
              type="button"
            >
              <span
                aria-hidden="true"
                className="text-muted-foreground w-4 shrink-0 pt-0.5"
              >
                <Icon className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <NoteLabel note={note} />
                <span className="text-muted-foreground line-clamp-2 text-xs">
                  {contextFrom(first)}
                </span>
              </span>
              <span className="sr-only">{label}</span>
            </button>
          }
        />
        <TooltipContent side="right">{label}</TooltipContent>
      </Tooltip>
    </li>
  );
}

/** One row per note: those that link here, those linked from here, then those that only name this one. */
function Links({ path }: { path: string }) {
  const related = useQuery(noteQueries.related(path));

  const holder = useRef<HTMLDivElement>(null);
  // Opened before the rows arrived, the panel took focus itself; the
  // first row takes it over once there is one.
  const arrived = related.data;

  useEffect(() => {
    const focused = document.activeElement;

    if (
      arrived !== undefined &&
      focused instanceof HTMLElement &&
      focused.dataset.notePanel !== undefined
    ) {
      holder.current?.querySelector<HTMLElement>("button")?.focus();
    }
  }, [arrived]);

  const { inbound = [], mentions = [], outbound = [] } = related.data ?? {};
  const linkingHere = new Set(inbound.map(({ note }) => note.path));
  const linkedFrom = new Set(outbound.map(({ note }) => note.path));

  const linkedOnly = outbound.filter(({ note }) => !linkingHere.has(note.path));
  const mentioning = mentions.filter(({ note }) => !linkedFrom.has(note.path));
  const none = inbound.length + mentions.length + outbound.length === 0;

  return (
    <div className="flex flex-col gap-4" ref={holder}>
      {none ? null : (
        <ul aria-label="links and mentions" className="flex flex-col">
          {inbound.map(({ lines, note }) => (
            <ConnectedRow
              connection={linkedFrom.has(note.path) ? "both" : "in"}
              key={note.path}
              lines={lines}
              note={note}
            />
          ))}
          {linkedOnly.map(({ lines, note }) => (
            <ConnectedRow
              connection="out"
              key={note.path}
              lines={lines}
              note={note}
            />
          ))}
          {mentioning.map(({ lines, note }) => (
            <ConnectedRow
              connection="mention"
              key={note.path}
              lines={lines}
              note={note}
            />
          ))}
        </ul>
      )}
      {related.data !== undefined && none ? (
        <EmptyHint title="no links or mentions">
          Link a note with <Kbd>[[</Kbd> and it shows here.
        </EmptyHint>
      ) : null}
      {related.isPending ? (
        // Held back as the code and csv tabs hold theirs, so a read that
        // lands quickly never flashes the line.
        <output className="text-muted-foreground animate-in fade-in fill-mode-backwards block px-2 py-1 text-sm delay-300">
          loading links…
        </output>
      ) : null}
      {/* Rows already loaded stay through a failed refresh, which the query
          cache reports on its own. */}
      {related.isLoadingError ? (
        <div className="px-2 py-1">
          <FailureNotice
            reason={reasonOf(related.error)}
            retry={(event) => {
              // The button leaves with the notice, so the panel holds the focus for the first row to take.
              event.currentTarget
                .closest<HTMLElement>("[data-note-panel]")
                ?.focus();
              void related.refetch();
            }}
            title="could not load links"
            variant="inline"
          />
        </div>
      ) : null}
    </div>
  );
}

function Tags({ id, path }: { id: string; path: string }) {
  const snapshot = useTabSnapshot(id);
  const [draft, setDraft] = useState("");
  const vocabulary = useQuery(noteQueries.tags());
  const input = useRef<HTMLInputElement>(null);

  if (snapshot === undefined) {
    return null;
  }

  const { tags } = snapshot;
  const typed = draft.trim().replace(/^#/u, "").toLowerCase();
  const carried = new Set(tags);

  const suggestions =
    typed === "" || vocabulary.data === undefined
      ? []
      : vocabulary.data
          .filter(({ tag }) => tag.startsWith(typed) && !carried.has(tag))
          .slice(0, 6);

  const toggle = async (tag: string) => {
    setDraft("");

    try {
      await changeNoteMetadata(path, (current) => ({
        tags: [...new Set(current.tags).symmetricDifference(new Set([tag]))],
      }));
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not update tags",
        type: "error",
      });
    }
  };

  return (
    <div className="flex flex-col gap-2 px-2">
      {tags.length === 0 ? null : (
        <div className="flex flex-wrap gap-1">
          {tags.map((tag) => (
            <span
              className="bg-muted text-foreground dark:bg-muted/50 inline-flex h-6 items-center gap-0.5 rounded-sm ps-1.5 pe-0.5 text-xs"
              key={tag}
            >
              {tag}
              <button
                aria-label={`remove ${tag}`}
                className="text-muted-foreground hover:text-foreground inline-flex size-5 items-center justify-center rounded-sm transition-colors duration-150 ease-out focus-visible:-outline-offset-1"
                onClick={() => {
                  void toggle(tag);
                }}
                type="button"
              >
                <XIcon className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      <Input
        aria-label="add a tag"
        onChange={(event) => {
          setDraft(event.target.value);
        }}
        onKeyDown={(event) => {
          if (isImeKey(event)) {
            return;
          }

          if (event.key === "Enter" && typed !== "" && !carried.has(typed)) {
            void toggle(typed);
          }
        }}
        placeholder="add a tag…"
        ref={input}
        value={draft}
      />
      {vocabulary.isLoadingError ? (
        <FailureNotice
          reason={reasonOf(vocabulary.error)}
          retry={() => {
            // The button leaves with the notice, so the input takes the focus.
            input.current?.focus();
            void vocabulary.refetch();
          }}
          title="could not load tag suggestions"
          variant="inline"
        />
      ) : null}
      {typed !== "" && vocabulary.isPending ? (
        <output className="text-muted-foreground animate-in fade-in fill-mode-backwards block text-sm delay-300">
          loading tag suggestions…
        </output>
      ) : null}
      {suggestions.length === 0 ? null : (
        <ul className="flex flex-col">
          {suggestions.map(({ tag }) => (
            <li key={tag}>
              <button
                className="text-muted-foreground hover:bg-muted hover:text-foreground dark:hover:bg-muted/50 w-full rounded-md px-2 py-1 text-start text-sm transition-colors duration-150 ease-out focus-visible:-outline-offset-1"
                onClick={() => {
                  void toggle(tag);
                }}
                type="button"
              >
                {tag}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface PanelToggleProps {
  Icon: typeof Link2Icon;
  /** Also the name its chord registers under, so the tooltip reads the binding. */
  label: string;
  value: string;
}

export function PanelToggle({ Icon, label, value }: PanelToggleProps) {
  const chords = useChordsByName().get(label);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ToggleGroupItem aria-label={label} size="icon-xs" value={value} />
        }
      >
        <Icon className={BAR_GLYPH} />
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {chords?.map(({ hotkey, id }) => (
          <Chord hotkey={hotkey} key={id} />
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

const TOGGLES: {
  Icon: typeof Link2Icon;
  label: string;
  tab: NotePanelTab;
}[] = [
  { Icon: ListTreeIcon, label: "outline", tab: "outline" },
  { Icon: Link2Icon, label: "links", tab: "links" },
  { Icon: TagIcon, label: "tags", tab: "tags" },
];

/** What a tab can show: only a library note has links and tags. */
function shownTab(tab: Tab | undefined, wanted: NotePanelTab) {
  return tab?.kind === "note" ? wanted : "outline";
}

/**
 * The panel's own toggles, carried in the band above it while it is open.
 * One shows at a time, lit; a click on the lit one keeps it.
 */
export function NotePanelToggles({ tab }: { tab: Tab | undefined }) {
  const panel = useNotePanel();
  const showing = shownTab(tab, panel.tab);

  const toggles =
    tab?.kind === "note"
      ? TOGGLES
      : TOGGLES.filter((toggle) => toggle.tab === "outline");

  return (
    <ToggleGroup
      aria-label="note panel"
      onValueChange={([picked]) => {
        if (picked !== undefined) {
          showNotePanelTab(picked);
        }
      }}
      spacing={0}
      value={[showing]}
      variant="mark-bottom"
    >
      {toggles.map(({ Icon, label, tab: value }) => (
        <PanelToggle Icon={Icon} key={value} label={label} value={value} />
      ))}
    </ToggleGroup>
  );
}

/** The views a tab has, one lit. Picking an item shows its view; the chords are what toggle back. */
function ViewPicker({ tab }: { tab: Tab }) {
  const source = useTabSnapshot(tab.id)?.sourceMode === true;

  return (
    <ToggleGroup
      aria-label="view"
      onValueChange={([picked]) => {
        // Base UI reports a click on the lit item as an empty value. The picker is a choice of one, so that click keeps the view.
        if (picked !== undefined) {
          getTabHandles(tab.id)?.setSource(picked === "source");
        }
      }}
      spacing={0}
      value={[source ? "source" : "note"]}
      variant="mark-top"
    >
      <PanelToggle Icon={FileTextIcon} label="note" value="note" />
      <PanelToggle Icon={Code2Icon} label="markdown source" value="source" />
    </ToggleGroup>
  );
}

/** The first control in the panel's content, or the panel itself when it shows none. */
function focusPanel(panel: HTMLElement, content: HTMLElement) {
  const first = content.querySelector<HTMLElement>(
    "button:not([hidden] *), input"
  );

  (first ?? panel).focus();
}

/** The left card: whichever of the outline, links and tags its toggles picked. */
export function NotePanel({ tab }: { tab: Tab | undefined }) {
  const panel = useNotePanel();
  const showing = shownTab(tab, panel.tab);
  const markdown = tab?.kind !== "csv" && tab?.kind !== "code";
  const card = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);

  // Opening takes focus into the panel, as the browser does, so the button
  // that opened it can move to the band without stranding focus.
  useEffect(() => {
    if (panel.focus > 0 && card.current !== null && content.current !== null) {
      focusPanel(card.current, content.current);
    }
  }, [panel.focus]);

  // Escape anywhere inside dismisses it, as Escape dismisses the browser.
  useEffect(() => {
    const element = card.current;

    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeNotePanel();
      }
    };

    element?.addEventListener("keydown", dismiss);

    return () => {
      element?.removeEventListener("keydown", dismiss);
    };
  }, []);

  return (
    <aside
      aria-label={`note panel: ${showing}`}
      className="bg-background text-foreground flex size-full min-h-0 flex-col outline-none"
      data-note-panel=""
      ref={card}
      tabIndex={-1}
    >
      <ScrollArea className="min-h-0 flex-1">
        <div className="p-2" ref={content}>
          {/* The showing editor portals its live outline in here. */}
          <div hidden={showing !== "outline"} ref={setOutlineHost} />
          {markdown ? null : (
            <p className="text-muted-foreground px-2 py-1 text-sm">
              no outline for this file
            </p>
          )}
          {showing === "links" && tab?.kind === "note" ? (
            <Links path={tab.path} />
          ) : null}
          {showing === "tags" && tab?.kind === "note" ? (
            <Tags id={tab.id} path={tab.path} />
          ) : null}
        </div>
      </ScrollArea>
      {tab === undefined || !markdown ? null : (
        <div className="text-muted-foreground flex h-8 shrink-0 items-center border-t px-2 py-1">
          <ViewPicker tab={tab} />
        </div>
      )}
    </aside>
  );
}

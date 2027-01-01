import { QueryClientProvider } from "@tanstack/react-query";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { nullish, object, parse, string } from "valibot";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { noteQueries } from "@/data/queries";
import { Layout } from "@/layout";
import { createQueryClient } from "@/lib/query-client";
import { closeTab, getTabState, openNote } from "@/lib/tabs/store";
import { closeNoteBrowser, showNoteBrowserMode } from "@/lib/ui/note-browser";
import type { NoteMeta_Serialize } from "@/server/adapters/bindings";

type NoteMeta = Omit<NoteMeta_Serialize, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

function mount(
  list: (query: string | null) => NoteMeta[] | Promise<NoteMeta[]>,
  folders?: () => string[]
) {
  // The test DOM has no layout, so the geometry is stubbed at the DOM boundary: a 600px browser of 28px rows.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(28);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function scrollHeight(this: HTMLElement) {
      const drawn =
        this.querySelector<HTMLElement>(
          "[data-slot=sidebar-menu]"
        )?.style.getPropertyValue("--list-height") ?? "0px";

      return Number(drawn.replace("px", ""));
    }
  );
  // The test DOM moves the scroll position without the scroll event a browser fires after it.
  const scrolled = new WeakMap<Element, number>();

  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(
    function scrollTop(this: Element) {
      return scrolled.get(this) ?? 0;
    }
  );
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(
    function scrollTop(this: Element, top: number) {
      scrolled.set(this, top);
      this.dispatchEvent(new Event("scroll"));
    }
  );
  localStorage.clear();
  showNoteBrowserMode("folders");
  closeNoteBrowser();
  mockWindows("main");
  mockIPC(async (command, args) => {
    if (command === "get_notes_dir") {
      return "/notes";
    }

    if (command === "index_status") {
      return { state: "ready" };
    }

    if (command === "get_theme") {
      return "default";
    }

    if (command === "get_shortcuts") {
      return {};
    }

    if (command === "list_notes") {
      const { filters } = parse(
        object({ filters: object({ query: nullish(string()) }) }),
        args
      );

      return await list(filters.query ?? null);
    }

    if (command === "list_folders") {
      if (folders !== undefined) {
        return folders();
      }

      // A disk holding these notes holds their folders and every ancestor.
      const notes = await list(null);

      return [
        ...new Set(
          notes.flatMap(({ folder }) =>
            folder
              .split("/")
              .filter((part) => part !== "")
              .map((_, index, parts) => parts.slice(0, index + 1).join("/"))
          )
        ),
      ];
    }

    if (command === "read_note") {
      return {
        content: "# Opened\n\nDocument body",
        revision: "r1",
        updatedAt: 1,
      };
    }

    if (command === "read_conflict") {
      return null;
    }

    if (command === "take_watch_failure") {
      return null;
    }

    if (
      [
        "list_tags",
        "take_pending_jots",
        "take_pending_open",
        "pending_open_files",
        "pending_search_results",
      ].includes(command)
    ) {
      return [];
    }

    if (command.startsWith("plugin:")) {
      return 0;
    }

    throw new Error(`unexpected command: ${command}`);
  });

  const client = createQueryClient();

  const view = render(
    <QueryClientProvider client={client}>
      <Layout />
      <Toaster />
    </QueryClientProvider>
  );

  onTestFinished(() => {
    view.unmount();
    closeNoteBrowser();

    for (const tab of getTabState().tabs) {
      closeTab(tab.id);
    }

    client.clear();
    clearMocks();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  return Object.assign(userEvent.setup(), { client });
}

describe("note browser", () => {
  it("should toggle the browser from its button, which rides in the browser's band while open, with no tab open", async () => {
    const user = mount(() => []);

    await user.click(
      await screen.findByRole("button", {
        name: "browse notes",
        pressed: false,
      })
    );

    expect(
      await screen.findByRole("complementary", { name: "browse notes" })
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "browse notes", pressed: true })
    );

    expect(
      screen.queryByRole("complementary", { name: "browse notes" })
    ).not.toBeInTheDocument();
  });

  it("should fold a folder open to its subfolders and notes, with root notes below the folders and no count on an empty folder", async () => {
    const user = mount(
      () => [
        {
          createdAt: 0,
          folder: "work",
          path: "work/one.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "One",
          updatedAt: 1,
        },
        {
          createdAt: 0,
          folder: "work/deep",
          path: "work/deep/two.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "Two",
          updatedAt: 1,
        },
        {
          createdAt: 0,
          folder: "",
          path: "three.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "Three",
          updatedAt: 1,
        },
      ],
      () => ["inbox", "work", "work/deep"]
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    const work = await browser.findByRole("button", { name: /^work 2$/u });

    expect(work).toHaveAttribute("aria-expanded", "false");
    expect(browser.getByRole("button", { name: /^inbox$/u })).toBeVisible();
    expect(browser.getByRole("button", { name: "Three" })).toBeVisible();
    expect(
      browser.queryByRole("button", { name: "One" })
    ).not.toBeInTheDocument();

    await user.click(work);

    expect(work).toHaveAttribute("aria-expanded", "true");
    expect(browser.getByRole("button", { name: "One" })).toBeVisible();
    expect(
      browser.queryByRole("button", { name: "Two" })
    ).not.toBeInTheDocument();

    await user.click(browser.getByRole("button", { name: /^deep 1$/u }));

    expect(browser.getByRole("button", { name: "Two" })).toBeVisible();

    await user.click(work);

    expect(
      browser.queryByRole("button", { name: "One" })
    ).not.toBeInTheDocument();
  });

  it("should sort the notes in a folder by title, with pinned notes first", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "work",
        path: "work/pear.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Pear",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "work",
        path: "work/apple.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Apple",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "work",
        path: "work/zebra.md",
        pinned: true,
        snippet: null,
        tags: [],
        title: "Zebra",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(await browser.findByRole("button", { name: /^work 3$/u }));

    expect(
      browser.getAllByRole("button").map((row) => row.textContent)
    ).toStrictEqual(["work3", "Zebra", "Apple", "Pear"]);
  });

  it("should keep similarly named root folders separate from nested folders", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "work",
        path: "work/one.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "archive/work",
        path: "archive/work/two.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Two",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(await browser.findByRole("button", { name: /^work 1$/u }));

    expect(browser.getByRole("button", { name: "One" })).toBeVisible();
    expect(
      browser.queryByRole("button", { name: "Two" })
    ).not.toBeInTheDocument();
  });

  it("should open the tree on the folder of the note that shows and focus its row", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "work/deep",
        path: "work/deep/two.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Two",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "",
        path: "three.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Three",
        updatedAt: 1,
      },
    ]);

    act(() => {
      openNote("work/deep/two.md");
    });
    await screen.findByRole("heading", { name: "Opened" });
    await user.click(screen.getByRole("button", { name: "browse notes" }));

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    const row = await browser.findByRole("button", { name: "Two" });

    expect(row).toHaveAttribute("aria-current", "page");
    expect(row).toHaveFocus();
  });

  it("should open the tree on the folder of a note opened while the browser was closed", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "work/deep",
        path: "work/deep/two.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Two",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "",
        path: "three.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Three",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );
    await within(
      await screen.findByRole("complementary", { name: "browse notes" })
    ).findByRole("button", { name: "Three" });
    act(() => {
      closeNoteBrowser();
    });
    act(() => {
      openNote("work/deep/two.md");
    });
    await screen.findByRole("heading", { name: "Opened" });
    await user.click(screen.getByRole("button", { name: "browse notes" }));

    const row = await within(
      await screen.findByRole("complementary", { name: "browse notes" })
    ).findByRole("button", { name: "Two" });

    expect(row).toHaveAttribute("aria-current", "page");
    expect(row).toHaveFocus();
  });

  it("should fold a tag apart from a folder of the same name", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "#idea",
        path: "#idea/one.md",
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: "One",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await browser.findByRole("button", { name: /^#idea 1$/u });
    await user.click(screen.getByRole("button", { name: "browse tags" }));
    await user.click(browser.getByRole("button", { name: /^idea 1$/u }));
    await user.click(screen.getByRole("button", { name: "browse folders" }));

    expect(
      await browser.findByRole("button", { name: /^#idea 1$/u })
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("should fold a tag open to the notes that carry it and remember the mode", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned: false,
        snippet: null,
        tags: ["draft", "idea"],
        title: "One",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "",
        path: "two.md",
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: "Two",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await browser.findByRole("button", { name: "One" });
    await user.click(screen.getByRole("button", { name: "browse tags" }));

    const tags = within(browser.getByRole("list", { name: "tags" }));

    expect(tags.getByRole("button", { name: /^draft 1$/u })).toBeVisible();
    expect(tags.queryByRole("button", { name: "One" })).not.toBeInTheDocument();

    await user.click(tags.getByRole("button", { name: /^idea 2$/u }));

    expect(tags.getByRole("button", { name: "One" })).toBeVisible();
    expect(tags.getByRole("button", { name: "Two" })).toBeVisible();
    expect(localStorage.getItem("note-browser-mode")).toBe('"tags"');
  });

  it("should build only the rows near the view when a tag with thousands of notes opens", async () => {
    const user = mount(() =>
      Array.from({ length: 5000 }, (_, index) => ({
        createdAt: 0,
        folder: "",
        path: `${index}.md`,
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(screen.getByRole("button", { name: "browse tags" }));

    const tags = within(await browser.findByRole("list", { name: "tags" }));

    await user.click(tags.getByRole("button", { name: /^idea 5000$/u }));

    expect(tags.getByRole("button", { name: "Note 0" })).toBeVisible();
    expect(tags.getAllByRole("button").length).toBeLessThan(100);
  });

  it("should give each note row its own key when a tag and a file name both hold a bar", async () => {
    const errors = vi.spyOn(console, "error");

    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "c.md",
        pinned: false,
        snippet: null,
        tags: ["a|b"],
        title: "C one",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "",
        path: "b|c.md",
        pinned: false,
        snippet: null,
        tags: ["a"],
        title: "C two",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(screen.getByRole("button", { name: "browse tags" }));
    await user.click(await browser.findByRole("button", { name: /^a 1$/u }));
    await user.click(browser.getByRole("button", { name: /^a\|b 1$/u }));

    expect(browser.getByRole("button", { name: "C one" })).toBeVisible();
    expect(browser.getByRole("button", { name: "C two" })).toBeVisible();
    expect(errors.mock.calls.flat().map(String).join("\n")).not.toContain(
      "same key"
    );
  });

  it("should lay the rows out again when they resize with no render, as when the pointer turns coarse", async () => {
    // The test DOM never reports a resize, so the observer is faked at the DOM boundary and fired by hand.
    const observers: {
      notify: ResizeObserverCallback;
      observer: ResizeObserver;
      targets: Set<Element>;
    }[] = [];

    vi.stubGlobal(
      "ResizeObserver",
      class FakeResizeObserver {
        readonly targets = new Set<Element>();

        constructor(notify: ResizeObserverCallback) {
          observers.push({ notify, observer: this, targets: this.targets });
        }

        disconnect() {
          this.targets.clear();
        }

        observe(target: Element) {
          this.targets.add(target);
        }

        unobserve(target: Element) {
          this.targets.delete(target);
        }
      }
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    const user = mount(() =>
      Array.from({ length: 8 }, (_, index) => ({
        createdAt: 0,
        folder: "",
        path: `${index}.md`,
        pinned: false,
        snippet: null,
        tags: [],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await browser.findByRole("button", { name: "Note 0" });

    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(44);
    act(() => {
      for (const { notify, observer, targets } of observers) {
        const rows = [...targets].filter((target) =>
          target.matches("li[data-index]")
        );

        if (rows.length > 0) {
          notify(
            rows.map((target) => ({
              borderBoxSize: [],
              contentBoxSize: [],
              contentRect: target.getBoundingClientRect(),
              devicePixelContentBoxSize: [],
              target,
            })),
            observer
          );
        }
      }
    });

    expect(
      browser
        .getAllByRole("listitem")
        .map((item) => item.style.getPropertyValue("--row-start"))
    ).toStrictEqual([
      "4px",
      "48px",
      "92px",
      "136px",
      "180px",
      "224px",
      "268px",
      "312px",
    ]);
  });

  it("should keep rows apart at their measured height as the focus moves", async () => {
    const user = mount(() =>
      Array.from({ length: 8 }, (_, index) => ({
        createdAt: 0,
        folder: "",
        path: `${index}.md`,
        pinned: false,
        snippet: null,
        tags: [],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    // A row on a coarse pointer is 44px tall, against the 28px estimate.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(44);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(await browser.findByRole("button", { name: "Note 0" }));
    await user.keyboard("{ArrowDown}");

    expect(
      browser
        .getAllByRole("listitem")
        .map((item) => item.style.getPropertyValue("--row-start"))
    ).toStrictEqual([
      "4px",
      "48px",
      "92px",
      "136px",
      "180px",
      "224px",
      "268px",
      "312px",
    ]);
  });

  it("should move to the last and first rows of a long list with End and Home", async () => {
    const user = mount(() =>
      Array.from({ length: 5000 }, (_, index) => ({
        createdAt: 0,
        folder: "",
        path: `${index}.md`,
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(screen.getByRole("button", { name: "browse tags" }));

    const idea = await browser.findByRole("button", { name: /^idea 5000$/u });

    await user.click(idea);
    await user.keyboard("{End}");

    await waitFor(() => {
      expect(browser.getByRole("button", { name: "Note 999" })).toHaveFocus();
    });

    expect(
      browser.getByRole("button", { name: "Note 999" }).closest("li")
    ).toHaveAttribute("aria-posinset", "5000");

    await user.keyboard("{Home}");

    await waitFor(() => {
      expect(
        browser.getByRole("button", { name: /^idea 5000$/u })
      ).toHaveFocus();
    });
  });

  it("should keep the focus where it went after End, as the list scrolls back and forth", async () => {
    const user = mount(() =>
      Array.from({ length: 5000 }, (_, index) => ({
        createdAt: 0,
        folder: "",
        path: `${index}.md`,
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(screen.getByRole("button", { name: "browse tags" }));

    const idea = await browser.findByRole("button", { name: /^idea 5000$/u });

    await user.click(idea);

    const viewport = idea.closest<HTMLElement>(
      "[data-slot=scroll-area-viewport]"
    );

    if (viewport === null) {
      throw new Error("The browser has no viewport");
    }

    const elsewhere = screen.getByRole("button", { name: "browse tags" });

    // The focus moves on right after End, as a quick click does.
    act(() => {
      idea.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "End" })
      );
      elsewhere.focus();
    });

    expect(
      await browser.findByRole("button", { name: "Note 999" })
    ).toBeInTheDocument();
    expect(elsewhere).toHaveFocus();

    act(() => {
      viewport.scrollTop = 0;
    });
    act(() => {
      viewport.scrollTop = 5000 * 28;
    });

    expect(
      await browser.findByRole("button", { name: "Note 999" })
    ).toBeInTheDocument();
    expect(elsewhere).toHaveFocus();
  });

  it("should focus the last row before the scroll to it lands, and go back to its tag with left", async () => {
    const user = mount(() =>
      Array.from({ length: 5000 }, (_, index) => ({
        createdAt: 0,
        folder: "",
        path: `${index}.md`,
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(screen.getByRole("button", { name: "browse tags" }));
    await user.click(
      await browser.findByRole("button", { name: /^idea 5000$/u })
    );

    // The scroll events wait, so only the key itself can have built the last row.
    const tops = new WeakMap<Element, number>();

    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(
      function scrollTop(this: Element) {
        return tops.get(this) ?? 0;
      }
    );
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(
      function scrollTop(this: Element, top: number) {
        tops.set(this, top);
      }
    );

    await user.keyboard("{End}");

    expect(browser.getByRole("button", { name: "Note 999" })).toHaveFocus();

    await user.keyboard("{ArrowLeft}");

    expect(browser.getByRole("button", { name: /^idea 5000$/u })).toHaveFocus();
  });

  it("should focus the open note's row before the scroll to it lands, and leave the focus where it went after", async () => {
    const user = mount(() =>
      Array.from({ length: 5000 }, (_, index) => ({
        createdAt: 0,
        folder: "",
        path: `${index}.md`,
        pinned: false,
        snippet: null,
        tags: [],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    act(() => {
      openNote("3000.md");
    });
    await screen.findByRole("heading", { name: "Opened" });

    // The scroll events wait, so the open note's row is built only because it is kept.
    const tops = new WeakMap<Element, number>();
    const scrolled: Element[] = [];

    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(
      function scrollTop(this: Element) {
        return tops.get(this) ?? 0;
      }
    );
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(
      function scrollTop(this: Element, top: number) {
        tops.set(this, top);
        scrolled.push(this);
      }
    );

    await user.click(screen.getByRole("button", { name: "browse notes" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Note 3000" })).toHaveFocus();
    });

    const elsewhere = screen.getByRole("button", { name: "browse tags" });

    act(() => {
      elsewhere.focus();
    });
    act(() => {
      for (const element of scrolled) {
        element.dispatchEvent(new Event("scroll"));
      }
    });

    expect(
      screen.getByRole("button", { name: "Note 3000" })
    ).toBeInTheDocument();
    expect(elsewhere).toHaveFocus();
  });

  it("should focus a tag row when it is clicked, since WebKit's click focuses nothing", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned: false,
        snippet: null,
        tags: ["idea", "plan"],
        title: "One",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(screen.getByRole("button", { name: "browse tags" }));

    await waitFor(() => {
      expect(browser.getByRole("button", { name: /^idea 1$/u })).toHaveFocus();
    });

    const plan = browser.getByRole("button", { name: /^plan 1$/u });

    act(() => {
      plan.click();
    });

    expect(plan).toHaveFocus();
  });

  it("should move on from the focused row after it scrolls out of view", async () => {
    const user = mount(() =>
      Array.from({ length: 5000 }, (_, index) => ({
        createdAt: 0,
        folder: "",
        path: `${index}.md`,
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    act(() => {
      openNote("2500.md");
    });
    await screen.findByRole("heading", { name: "Opened" });
    await user.click(screen.getByRole("button", { name: "browse notes" }));

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(screen.getByRole("button", { name: "browse tags" }));

    const idea = await browser.findByRole("button", { name: /^idea 5000$/u });

    await user.click(idea);

    const viewport = idea.closest<HTMLElement>(
      "[data-slot=scroll-area-viewport]"
    );

    if (viewport === null) {
      throw new Error("The browser has no viewport");
    }

    act(() => {
      viewport.scrollTop = 100_000;
    });

    expect(idea).toHaveFocus();

    await user.keyboard("{ArrowDown}");

    await waitFor(() => {
      expect(browser.getByRole("button", { name: "Note 0" })).toHaveFocus();
    });
  });

  it("should open the tree on a note far down its folder and focus its row", async () => {
    const user = mount(() =>
      Array.from({ length: 3000 }, (_, index) => ({
        createdAt: 0,
        folder: "work",
        path: `work/${index}.md`,
        pinned: false,
        snippet: null,
        tags: [],
        title: `Note ${index}`,
        updatedAt: 1,
      }))
    );

    act(() => {
      openNote("work/2999.md");
    });
    await screen.findByRole("heading", { name: "Opened" });
    await user.click(screen.getByRole("button", { name: "browse notes" }));

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await waitFor(() => {
      expect(browser.getByRole("button", { name: "Note 2999" })).toHaveFocus();
    });

    expect(browser.getByRole("button", { name: "Note 2999" })).toHaveAttribute(
      "aria-current",
      "page"
    );
  });

  it("should group every note by the day it was last saved, hold the rows still while one opens, and open a modified click in another tab", async () => {
    const saved = Date.now();

    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: saved,
      },
      {
        createdAt: 0,
        folder: "",
        path: "two.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Two",
        updatedAt: saved + 1000,
      },
      {
        createdAt: 0,
        folder: "",
        path: "three.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Three",
        updatedAt: 1,
      },
    ]);

    act(() => {
      openNote("three.md");
    });
    await screen.findByRole("heading", { name: "Opened" });
    await user.click(screen.getByRole("button", { name: "browse notes" }));
    await user.click(
      await screen.findByRole("button", { name: "browse history" })
    );

    const list = within(await screen.findByRole("list", { name: "history" }));

    expect(
      list.getAllByRole("button").map((row) => row.textContent)
    ).toStrictEqual(["today2", "Two", "One", "older1"]);

    await user.keyboard("{Control>}");
    await user.click(list.getByRole("button", { name: "One" }));
    await user.keyboard("{/Control}");
    await waitFor(() => {
      expect(getTabState().tabs).toHaveLength(2);
    });
    await user.keyboard("{End}");

    expect(list.getByRole("button", { name: "older 1" })).toHaveFocus();

    await user.keyboard("{ArrowRight}");

    expect(list.getByRole("button", { name: "Three" })).toBeVisible();

    await user.keyboard("{ArrowUp}");

    expect(list.getByRole("button", { name: "One" })).toHaveFocus();

    await user.keyboard("{Enter}");

    expect(
      list.getAllByRole("button").map((row) => row.textContent)
    ).toStrictEqual(["today2", "Two", "One", "older1", "Three"]);

    await user.keyboard("{Home}");

    expect(list.getByRole("button", { name: "today 2" })).toHaveFocus();

    await user.keyboard("{ArrowLeft}");

    expect(
      list.getAllByRole("button").map((row) => row.textContent)
    ).toStrictEqual(["today2", "older1", "Three"]);
  });

  it("should move a note to yesterday when the window comes back on the next day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(new Date(2026, 10, 23, 23, 59));

    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: new Date(2026, 10, 23, 23, 0).getTime(),
      },
    ]);

    act(() => {
      openNote("one.md");
    });
    await screen.findByRole("heading", { name: "Opened" });
    await user.click(screen.getByRole("button", { name: "browse notes" }));
    await user.click(
      await screen.findByRole("button", { name: "browse history" })
    );

    const list = within(await screen.findByRole("list", { name: "history" }));

    expect(
      list.getAllByRole("button").map((row) => row.textContent)
    ).toStrictEqual(["today1", "One"]);

    vi.setSystemTime(new Date(2026, 10, 24, 0, 1));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(
      list.getAllByRole("button").map((row) => row.textContent)
    ).toStrictEqual(["yesterday1", "One"]);
  });

  it("should move a note to yesterday when the browser opens again on the next day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(new Date(2026, 10, 23, 23, 59));

    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: new Date(2026, 10, 23, 23, 0).getTime(),
      },
    ]);

    act(() => {
      openNote("one.md");
    });
    await screen.findByRole("heading", { name: "Opened" });
    await user.click(screen.getByRole("button", { name: "browse notes" }));
    await user.click(
      await screen.findByRole("button", { name: "browse history" })
    );

    expect(
      within(await screen.findByRole("list", { name: "history" }))
        .getAllByRole("button")
        .map((row) => row.textContent)
    ).toStrictEqual(["today1", "One"]);

    await user.click(screen.getByRole("button", { name: "browse notes" }));
    vi.setSystemTime(new Date(2026, 10, 24, 0, 1));
    await user.click(screen.getByRole("button", { name: "browse notes" }));

    expect(
      within(await screen.findByRole("list", { name: "history" }))
        .getAllByRole("button")
        .map((row) => row.textContent)
    ).toStrictEqual(["yesterday1", "One"]);
  });

  it("should list only the pinned notes, and say so when nothing is pinned", async () => {
    let pinned = true;

    const user = mount(() => [
      {
        createdAt: 0,
        folder: "work",
        path: "work/one.md",
        pinned,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "",
        path: "two.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Two",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(screen.getByRole("button", { name: "browse pinned" }));

    const list = within(
      await browser.findByRole("list", { name: "pinned notes" })
    );

    expect(
      list.getAllByRole("button").map((row) => row.textContent)
    ).toStrictEqual(["One"]);
    expect(list.queryByLabelText("pinned")).not.toBeInTheDocument();

    pinned = false;
    await act(async () => {
      await user.client.invalidateQueries({ queryKey: noteQueries.index });
    });

    expect(await browser.findByText("no pinned notes yet")).toBeInTheDocument();
  });

  it("should open the browser on a mode from its shortcut", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: "One",
        updatedAt: 1,
      },
    ]);

    await screen.findByRole("button", { name: "browse notes" });
    await user.keyboard("{Control>}{Alt>}2{/Alt}{/Control}");

    expect(
      await screen.findByRole("button", { name: /^idea 1$/u })
    ).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "browse tags", pressed: true })
    ).toBeInTheDocument();
  });

  it("should open the browser on a mode from the palette", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned: false,
        snippet: null,
        tags: ["idea"],
        title: "One",
        updatedAt: 1,
      },
    ]);

    await screen.findByRole("button", { name: "browse notes" });
    await user.keyboard("{Control>}{Shift>}p{/Shift}{/Control}");
    await user.click(
      await screen.findByRole("option", { name: /^browse tags/u })
    );

    expect(
      await screen.findByRole("button", { name: /^idea 1$/u })
    ).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "browse tags", pressed: true })
    ).toBeInTheDocument();
  });

  it("should close the palette from the search button that opened it", async () => {
    const user = mount(() => []);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );
    await user.click(screen.getByRole("button", { name: "find a note" }));
    await screen.findByRole("dialog");
    // The palette hides the rest of the window from assistive tech, but the bar
    // above its backdrop still takes a pointer.
    await user.click(
      screen.getByRole("button", { hidden: true, name: "find a note" })
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("should keep the mode when its lit icon is clicked", async () => {
    const user = mount(() => []);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );
    await screen.findByText("no notes yet");
    await user.click(
      screen.getByRole("button", { name: "browse folders", pressed: true })
    );

    expect(
      screen.getByRole("button", { name: "browse folders", pressed: true })
    ).toBeInTheDocument();
    expect(screen.getByText("no notes yet")).toBeInTheDocument();
  });

  it("should move through the rows with the arrow keys, fold with left and right, and return focus to the editor on Escape", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "work",
        path: "work/one.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: 1,
      },
      {
        createdAt: 0,
        folder: "",
        path: "two.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Two",
        updatedAt: 1,
      },
    ]);

    act(() => {
      openNote("two.md");
    });
    await screen.findByRole("heading", { name: "Opened" });
    await user.click(screen.getByRole("button", { name: "browse notes" }));

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    const work = await browser.findByRole("button", { name: /^work 1$/u });

    await waitFor(() => {
      expect(browser.getByRole("button", { name: "Two" })).toHaveFocus();
    });
    await user.keyboard("{ArrowUp}");

    expect(work).toHaveFocus();

    await user.keyboard("{ArrowRight}{ArrowDown}");

    expect(browser.getByRole("button", { name: "One" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(browser.getByRole("button", { name: "One" })).toHaveAttribute(
        "aria-current",
        "page"
      );
    });

    expect(browser.getByRole("button", { name: "One" })).toHaveFocus();

    await user.keyboard("{ArrowUp}{ArrowLeft}");

    expect(
      browser.queryByRole("button", { name: "One" })
    ).not.toBeInTheDocument();

    await user.keyboard("{Escape}");

    expect(
      screen.queryByRole("complementary", { name: "browse notes" })
    ).not.toBeInTheDocument();

    await waitFor(() => {
      expect(document.activeElement).toHaveClass("ProseMirror");
    });

    expect(localStorage.getItem("note-browser-open")).toBe("false");
  });

  it("should move focus from a row in a folder to the folder with left", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "work",
        path: "work/one.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    const work = await browser.findByRole("button", { name: /^work 1$/u });

    await waitFor(() => {
      expect(work).toHaveFocus();
    });
    await user.keyboard("{ArrowRight}{ArrowDown}{ArrowLeft}");

    expect(work).toHaveFocus();
    expect(work).toHaveAttribute("aria-expanded", "true");
  });

  it("should show a note whose folder the folder list is missing", async () => {
    const user = mount(
      () => [
        {
          createdAt: 0,
          folder: "work",
          path: "work/one.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "One",
          updatedAt: 1,
        },
      ],
      () => []
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await user.click(await browser.findByRole("button", { name: /^work 1$/u }));

    expect(browser.getByRole("button", { name: "One" })).toBeVisible();
  });

  it("should keep the focus in the browser when a refresh removes the focused row", async () => {
    let pinned = true;

    const user = mount(() => [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: 1,
      },
    ]);

    await screen.findByRole("button", { name: "browse notes" });
    await user.keyboard("{Control>}{Alt>}4{/Alt}{/Control}");

    const browser = await screen.findByRole("complementary", {
      name: "browse notes",
    });

    await waitFor(() => {
      expect(
        within(browser).getByRole("button", { name: "One" })
      ).toHaveFocus();
    });
    pinned = false;
    await act(async () => {
      await user.client.invalidateQueries({ queryKey: noteQueries.index });
    });
    await within(browser).findByText("no pinned notes yet");

    await waitFor(() => {
      expect(browser.contains(document.activeElement)).toBeTruthy();
    });
    await user.keyboard("{Escape}");

    expect(
      screen.queryByRole("complementary", { name: "browse notes" })
    ).not.toBeInTheDocument();
  });

  it("should focus the first row that arrives after the browser opened empty", async () => {
    let notes: NoteMeta[] = [];

    const user = mount(() => notes);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await browser.findByText("no notes yet");
    notes = [
      {
        createdAt: 0,
        folder: "",
        path: "one.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: 1,
      },
    ];
    await act(async () => {
      await user.client.invalidateQueries({ queryKey: noteQueries.index });
    });

    await waitFor(() => {
      expect(browser.getByRole("button", { name: "One" })).toHaveFocus();
    });
  });

  it("should keep the listed notes and toast the reason when a refresh fails", async () => {
    let failing = false;

    const user = mount(
      () => {
        if (failing) {
          throw Object.assign(new Error("the disk is busy"), {
            kind: "failed",
          });
        }

        return [
          {
            createdAt: 0,
            folder: "",
            path: "one.md",
            pinned: false,
            snippet: "Preview",
            tags: [],
            title: "One",
            updatedAt: 1,
          },
        ];
      },
      () => []
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await browser.findByText("One");
    failing = true;
    await act(async () => {
      await user.client.invalidateQueries({ queryKey: noteQueries.index });
    });

    expect(
      await screen.findByText("could not refresh the note list")
    ).toBeInTheDocument();
    expect(screen.getAllByText("could not refresh the note list")).toHaveLength(
      1
    );
    expect(screen.getByText("the disk is busy")).toBeInTheDocument();
    expect(browser.getByText("One")).toBeVisible();
    expect(browser.queryByText("could not load notes")).not.toBeInTheDocument();
  });

  it("should read every failed note list again from the toast's retry", async () => {
    let failing = false;
    let reads = 0;

    const user = mount(
      () => {
        reads += 1;

        if (failing) {
          throw Object.assign(new Error("the disk is busy"), {
            kind: "failed",
          });
        }

        return [
          {
            createdAt: 0,
            folder: "",
            path: "one.md",
            pinned: false,
            snippet: "Preview",
            tags: [],
            title: "One",
            updatedAt: 1,
          },
        ];
      },
      () => []
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await browser.findByText("One");
    failing = true;
    await act(async () => {
      await user.client.invalidateQueries({ queryKey: noteQueries.index });
    });
    await screen.findByText("could not refresh the note list");
    failing = false;
    const before = reads;

    await user.click(screen.getByRole("button", { name: "retry" }));

    await waitFor(() => {
      expect(
        user.client
          .getQueryCache()
          .findAll({ predicate: (query) => query.state.status === "error" })
      ).toStrictEqual([]);
    });

    expect(reads - before).toBe(1);
    expect(browser.getByText("One")).toBeVisible();
  });

  it("should keep the empty panel when a refresh fails", async () => {
    let failing = false;

    const user = mount(
      () => {
        if (failing) {
          throw Object.assign(new Error("the disk is busy"), {
            kind: "failed",
          });
        }

        return [];
      },
      () => []
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await browser.findByText("no notes yet");
    failing = true;
    await act(async () => {
      await user.client.invalidateQueries({ queryKey: noteQueries.index });
    });

    expect(
      await screen.findByText("could not refresh the note list")
    ).toBeInTheDocument();
    expect(browser.getByText("no notes yet")).toBeInTheDocument();
    expect(browser.queryByText("could not load notes")).not.toBeInTheDocument();
  });

  it("should leave a modified arrow on a row to the tab shortcuts", async () => {
    const user = mount(() => [
      {
        createdAt: 0,
        folder: "work",
        path: "work/one.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "One",
        updatedAt: 1,
      },
    ]);

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    const work = await browser.findByRole("button", { name: /^work 1$/u });

    await waitFor(() => {
      expect(work).toHaveFocus();
    });
    await user.keyboard("{Control>}{Alt>}{ArrowRight}{/Alt}{/Control}");

    expect(work).toHaveAttribute("aria-expanded", "false");
  });

  it("should keep the focus in the browser when a keyboard retry loads the notes", async () => {
    let failing = true;

    const user = mount(
      () => [
        {
          createdAt: 0,
          folder: "",
          path: "one.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "One",
          updatedAt: 1,
        },
      ],
      () => {
        if (failing) {
          throw Object.assign(new Error("the disk is busy"), {
            kind: "failed",
          });
        }

        return [];
      }
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    await browser.findByRole("alert");
    failing = false;
    browser.getByRole("button", { name: "retry" }).focus();
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(browser.getByRole("button", { name: "One" })).toHaveFocus();
    });
  });

  it("should list pinned notes when the folder list fails to load", async () => {
    mount(
      () => [
        {
          createdAt: 0,
          folder: "",
          path: "one.md",
          pinned: true,
          snippet: null,
          tags: [],
          title: "One",
          updatedAt: 1,
        },
      ],
      () => {
        throw Object.assign(new Error("the disk is busy"), {
          kind: "failed",
        });
      }
    );

    act(() => {
      showNoteBrowserMode("pinned");
    });

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    expect(await browser.findByRole("button", { name: "One" })).toBeVisible();
    expect(browser.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("should say why the notes could not load and read them again on retry", async () => {
    let failing = true;

    const user = mount(
      () => [
        {
          createdAt: 0,
          folder: "work",
          path: "work/one.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "One",
          updatedAt: 1,
        },
      ],
      () => {
        if (failing) {
          throw Object.assign(new Error("the disk is busy"), {
            kind: "failed",
          });
        }

        return ["work"];
      }
    );

    await user.click(
      await screen.findByRole("button", { name: "browse notes" })
    );

    const browser = within(
      await screen.findByRole("complementary", { name: "browse notes" })
    );

    expect(await browser.findByRole("alert")).toHaveTextContent(
      "the disk is busy"
    );

    failing = false;
    await user.click(browser.getByRole("button", { name: "retry" }));

    expect(
      await browser.findByRole("button", { name: /^work 1$/u })
    ).toBeInTheDocument();
    expect(browser.queryByRole("alert")).not.toBeInTheDocument();
  });
});

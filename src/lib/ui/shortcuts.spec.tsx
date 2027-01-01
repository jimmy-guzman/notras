import {
  HotkeysProvider,
  useHotkey,
  useHotkeys,
} from "@tanstack/react-hotkeys";
import { act, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, Fragment, Suspense, startTransition } from "react";
import type { PropsWithChildren } from "react";
import { describe, expect, it, vi } from "vitest";

import { shortcuts } from "@/data/shortcuts";

import { useChordsByName } from "./shortcuts";

const NOOP = () => {};

function RegisteredBindings({ children }: PropsWithChildren) {
  useHotkeys(
    [
      { callback: NOOP, hotkey: "Mod+N" },
      { callback: NOOP, hotkey: "Mod+T" },
    ],
    { meta: { name: "new note" } }
  );
  useHotkeys([{ callback: NOOP, hotkey: "Mod+W" }]);

  return createElement(Fragment, null, children);
}

interface BindingProps {
  enabled: boolean;
  name: string;
  onRun: (name: string) => void;
}

function LiveBindings({ enabled, name, onRun }: BindingProps) {
  useHotkeys([
    {
      callback: () => {
        onRun(name);
      },
      hotkey: "Control+S",
      options: { enabled, meta: { name } },
    },
  ]);
  useHotkeys([
    {
      callback: () => {
        onRun(name);
      },
      hotkey: "Control+O",
      options: { enabled, meta: { name } },
    },
  ]);

  return null;
}

function ChordReader() {
  const chords = useChordsByName();

  return createElement(
    "output",
    null,
    [...chords]
      .map(
        ([name, registrations]) =>
          `${name}: ${registrations.map(({ hotkey }) => hotkey).join(", ")}`
      )
      .join("; ")
  );
}

describe("chords by name", () => {
  it("should collect every chord registered under one name", () => {
    const { result } = renderHook(() => useChordsByName(), {
      wrapper: RegisteredBindings,
    });

    expect(
      result.current.get("new note")?.map(({ hotkey }) => hotkey)
    ).toStrictEqual(["Mod+N", "Mod+T"]);
  });

  it("should leave a name nothing registered absent", () => {
    const { result } = renderHook(() => useChordsByName(), {
      wrapper: RegisteredBindings,
    });

    expect(result.current.get("close tab")).toBeUndefined();
  });
});

describe("the side panels' shortcuts", () => {
  it("should run on the key next to Return on a German keyboard", async () => {
    const user = userEvent.setup({
      keyboardMap: [
        { code: "ControlLeft", key: "Control" },
        { code: "ShiftLeft", key: "Shift" },
        { code: "Backslash", key: "#" },
      ],
    });

    const calls: string[] = [];

    renderHook(() => {
      useHotkey(shortcuts["browse notes"], () => {
        calls.push("browse notes");
      });

      useHotkey(shortcuts["note panel"], () => {
        calls.push("note panel");
      });
    });

    await user.keyboard("{Control>}[Backslash]{/Control}");
    await user.keyboard("{Control>}{Shift>}[Backslash]{/Shift}{/Control}");

    expect(calls).toStrictEqual(["browse notes", "note panel"]);
  });
});

describe("a changed shortcut", () => {
  it("should run the action on the user's chord, under its name, and not on the default", async () => {
    const user = userEvent.setup();
    const calls: string[] = [];

    const { result } = renderHook(
      () => {
        useHotkey(shortcuts["close tab"], () => {
          calls.push("close tab");
        });

        return useChordsByName();
      },
      {
        wrapper: ({ children }: PropsWithChildren) => (
          <HotkeysProvider
            appHotkeys={shortcuts}
            customHotkeys={{ "close tab": "Mod+Shift+K" }}
          >
            {children}
          </HotkeysProvider>
        ),
      }
    );

    expect(
      result.current.get("close tab")?.map(({ hotkey }) => hotkey)
    ).toStrictEqual(["Mod+Shift+K"]);

    await user.keyboard("{Control>}w{/Control}");
    await user.keyboard("{Control>}{Shift>}k{/Shift}{/Control}");

    expect(calls).toStrictEqual(["close tab"]);
  });
});

describe("shortcut registration lifecycle", () => {
  it("should update live chord labels and callbacks without updating another component during render", async ({
    onTestFinished,
  }) => {
    const user = userEvent.setup();
    const warnings = vi.spyOn(console, "error").mockImplementation(NOOP);
    onTestFinished(() => {
      warnings.mockRestore();
    });
    const calls: string[] = [];

    const bindings = (name: string, enabled: boolean) =>
      createElement(
        Fragment,
        null,
        createElement(LiveBindings, {
          enabled,
          name,
          onRun: (value) => {
            calls.push(value);
          },
        }),
        createElement(ChordReader)
      );

    const { rerender } = render(bindings("first", true), {
      reactStrictMode: true,
    });

    expect(screen.getByRole("status")).toHaveTextContent(
      "first: Control+S, Control+O"
    );

    await user.keyboard("{Control>}so{/Control}");
    rerender(bindings("second", false));

    expect(screen.getByRole("status")).toHaveTextContent(
      "second: Control+S, Control+O"
    );
    expect(screen.getByRole("status")).not.toHaveTextContent("first");

    await user.keyboard("{Control>}so{/Control}");

    expect(calls).toStrictEqual(["first", "first"]);

    rerender(bindings("third", true));
    await user.keyboard("{Control>}so{/Control}");

    expect(calls).toStrictEqual(["first", "first", "third", "third"]);
    expect(warnings).not.toHaveBeenCalled();

    rerender(createElement(ChordReader));

    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    await user.keyboard("{Control>}so{/Control}");

    expect(calls).toHaveLength(4);
  });

  it("should keep the committed callbacks and options while a replacement render is suspended", async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers<undefined>();
    const calls: string[] = [];

    function SuspendingBindings({ suspend }: { suspend: boolean }) {
      const name = suspend ? "pending" : "committed";
      useHotkeys([
        {
          callback: () => {
            calls.push(name);
          },
          hotkey: "Control+S",
          options: { enabled: true },
        },
      ]);
      useHotkeys([
        {
          callback: () => {
            calls.push(name);
          },
          hotkey: "Control+O",
          options: { enabled: !suspend },
        },
      ]);

      if (suspend) {
        // oxlint-disable-next-line typescript/only-throw-error -- throwing the promise is how a component suspends
        throw pending.promise;
      }

      return createElement("span", null, name);
    }

    const { container, rerender } = render(
      createElement(
        Suspense,
        { fallback: "loading" },
        createElement(SuspendingBindings, { suspend: false })
      )
    );

    act(() => {
      startTransition(() => {
        rerender(
          createElement(
            Suspense,
            { fallback: "loading" },
            createElement(SuspendingBindings, { suspend: true })
          )
        );
      });
    });

    expect(container.textContent).toBe("committed");

    await user.keyboard("{Control>}so{/Control}");

    expect(calls).toStrictEqual(["committed", "committed"]);
  });
});

describe("shortcut ownership", () => {
  it("should let a component register shortcuts and read its own live labels", async () => {
    const user = userEvent.setup();
    const calls: string[] = [];

    function Owner({ name }: { name: string }) {
      useHotkeys([
        {
          callback: () => {
            calls.push(name);
          },
          hotkey: "Mod+S",
          options: { meta: { name } },
        },
      ]);
      const chords = useChordsByName();

      return createElement("output", null, [...chords.keys()].join(", "));
    }

    const { rerender } = render(createElement(Owner, { name: "save" }));

    expect(screen.getByRole("status").textContent).toBe("save");

    rerender(createElement(Owner, { name: "save capture" }));

    expect(screen.getByRole("status").textContent).toBe("save capture");

    await user.keyboard("{Control>}s{/Control}");

    expect(calls).toStrictEqual(["save capture"]);
  });

  it("should remove replaced list bindings and dispatch each current binding once", async () => {
    const user = userEvent.setup();
    const calls: string[] = [];

    function Owner({ changed }: { changed: boolean }) {
      useHotkeys(
        changed
          ? [
              {
                callback: () => {
                  calls.push("new second");
                },
                hotkey: "Mod+2",
              },
              {
                callback: () => {
                  calls.push("third");
                },
                hotkey: "Mod+3",
              },
            ]
          : [
              {
                callback: () => {
                  calls.push("first");
                },
                hotkey: "Mod+1",
              },
              {
                callback: () => {
                  calls.push("second");
                },
                hotkey: "Mod+2",
              },
            ],
        { meta: { name: "switch tab" } }
      );

      return createElement(ChordReader);
    }

    const { rerender } = render(createElement(Owner, { changed: false }), {
      reactStrictMode: true,
    });

    await user.keyboard("{Control>}12{/Control}");
    rerender(createElement(Owner, { changed: true }));

    expect(screen.getByRole("status").textContent).toBe(
      "switch tab: Mod+2, Mod+3"
    );

    await user.keyboard("{Control>}123{/Control}");

    expect(calls).toStrictEqual(["first", "second", "new second", "third"]);
  });
});

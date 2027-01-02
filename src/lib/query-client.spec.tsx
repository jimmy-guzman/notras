import {
  QueryClientProvider,
  useMutation,
  useQuery,
} from "@tanstack/react-query";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { FileError } from "@/core/errors";

import { createQueryClient } from "./query-client";

function List({ id, read }: { id: string; read: (id: string) => string }) {
  const { data } = useQuery({
    meta: { what: "could not refresh the list" },
    queryFn: () => read(id),
    queryKey: ["list", id],
  });

  return <p>{data}</p>;
}

describe(createQueryClient, () => {
  it("should read while the machine is offline", async () => {
    const client = createQueryClient();

    onTestFinished(() => {
      globalThis.dispatchEvent(new Event("online"));
      client.clear();
    });

    const list = (id: string) => (
      <QueryClientProvider client={client}>
        <List id={id} read={(shown) => `list ${shown}`} />
      </QueryClientProvider>
    );

    const { rerender } = render(list("a"));

    await screen.findByText("list a");

    globalThis.dispatchEvent(new Event("offline"));
    rerender(list("b"));

    expect(await screen.findByText("list b")).toBeInTheDocument();
  });

  it("should save a setting while the machine is offline", async () => {
    const client = createQueryClient();
    const saved: string[] = [];

    onTestFinished(() => {
      globalThis.dispatchEvent(new Event("online"));
      client.clear();
    });

    const { result } = renderHook(
      () =>
        useMutation({
          mutationFn: async (theme: string) => {
            saved.push(theme);
          },
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      }
    );

    globalThis.dispatchEvent(new Event("offline"));
    act(() => {
      result.current.mutate("sunset");
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBeTruthy();
    });

    expect(saved).toStrictEqual(["sunset"]);
  });

  it("should keep a refetch failure on screen while another shown read with its title still fails", async () => {
    const failing = new Set<string>();

    const read = (id: string) => {
      if (failing.has(id)) {
        throw new Error("the disk is busy");
      }

      return `list ${id}`;
    };

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <List id="a" read={read} />
        <List id="b" read={read} />
      </QueryClientProvider>
    );
    await screen.findByText("list a");
    await screen.findByText("list b");

    failing.add("a");
    failing.add("b");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list"] });
    });
    await screen.findByText("could not refresh the list");

    failing.delete("a");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list", "a"] });
    });

    expect(screen.getByText("could not refresh the list")).toBeInTheDocument();

    failing.delete("b");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list", "b"] });
    });

    await waitFor(() => {
      expect(
        screen.queryByText("could not refresh the list")
      ).not.toBeInTheDocument();
    });
  });

  it("should drop a refetch failure once the failed read is no longer shown", async () => {
    const failing = new Set<string>();

    const read = (id: string) => {
      if (failing.has(id)) {
        throw new Error("the disk is busy");
      }

      return `list ${id}`;
    };

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
    });

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <Toaster />
        <List id="a" read={read} />
      </QueryClientProvider>
    );

    await screen.findByText("list a");

    failing.add("a");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list", "a"] });
    });
    await screen.findByText("could not refresh the list");

    rerender(
      <QueryClientProvider client={client}>
        <Toaster />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(
        screen.queryByText("could not refresh the list")
      ).not.toBeInTheDocument();
    });
  });

  it("should not bring a refetch failure back for a read no longer shown", async () => {
    const failing = new Set<string>();

    const read = (id: string) => {
      if (failing.has(id)) {
        throw new Error("the disk is busy");
      }

      return `list ${id}`;
    };

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
    });

    const user = userEvent.setup();

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <Toaster />
        <List id="a" key="a" read={read} />
        <List id="b" key="b" read={read} />
      </QueryClientProvider>
    );

    await screen.findByText("list a");
    await screen.findByText("list b");

    failing.add("a");
    failing.add("b");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list"] });
    });
    await screen.findByText("could not refresh the list");
    rerender(
      <QueryClientProvider client={client}>
        <Toaster />
        <List id="b" key="b" read={read} />
      </QueryClientProvider>
    );
    // Base UI removes a closed toast on a later tick.
    await act(async () => {});

    expect(screen.getByText("could not refresh the list")).toBeInTheDocument();

    failing.delete("b");

    await user.click(screen.getByRole("button", { name: "retry" }));

    await waitFor(() => {
      expect(
        client.getQueryCache().find({ queryKey: ["list", "a"] })?.state
          .fetchStatus
      ).toBe("idle");
    });

    expect(
      screen.queryByText("could not refresh the list")
    ).not.toBeInTheDocument();
  });

  it("should drop a refetch failure while another shown read has failed its first read", async () => {
    const failing = new Set<string>(["c"]);

    const read = (id: string) => {
      if (failing.has(id)) {
        throw new Error("the disk is busy");
      }

      return `list ${id}`;
    };

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <List id="a" read={read} />
        <List id="c" read={read} />
      </QueryClientProvider>
    );

    await screen.findByText("list a");

    failing.add("a");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list", "a"] });
    });
    await screen.findByText("could not refresh the list");

    failing.delete("a");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list", "a"] });
    });

    await waitFor(() => {
      expect(
        screen.queryByText("could not refresh the list")
      ).not.toBeInTheDocument();
    });
  });

  it("should drop a refetch failure once fresh data is written", async () => {
    let failing = false;

    const read = (id: string) => {
      if (failing) {
        throw new Error("the disk is busy");
      }

      return `list ${id}`;
    };

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <List id="a" read={read} />
      </QueryClientProvider>
    );

    await screen.findByText("list a");

    failing = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list", "a"] });
    });
    await screen.findByText("could not refresh the list");

    act(() => {
      client.setQueryData(["list", "a"], "list pushed");
    });

    expect(await screen.findByText("list pushed")).toBeInTheDocument();

    await waitFor(() => {
      expect(
        screen.queryByText("could not refresh the list")
      ).not.toBeInTheDocument();
    });
  });

  it("should log a bug in a read and show generic text for it", async () => {
    const messages: unknown[] = [];
    mockIPC((command, args) => {
      if (command === "plugin:log|log" && args !== undefined) {
        messages.push("message" in args ? args.message : undefined);
      }
    });
    let failing = false;

    const read = (id: string) => {
      if (failing) {
        throw Object.assign(new TypeError("no such block"), {
          stack: "read@app.js:1:37",
        });
      }

      return `list ${id}`;
    };

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <List id="a" read={read} />
      </QueryClientProvider>
    );

    await screen.findByText("list a");

    failing = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["list", "a"] });
    });

    expect(
      await screen.findByText("could not refresh the list")
    ).toBeInTheDocument();
    expect(screen.getByText("An unexpected error")).toBeInTheDocument();
    expect(screen.queryByText(/no such block/u)).not.toBeInTheDocument();
    expect(messages).toStrictEqual([
      "could not refresh the list: TypeError: no such block\nread@app.js:1:37",
    ]);
  });

  it("should log a bug in a read that has no title under its key", async () => {
    const messages: unknown[] = [];
    mockIPC((command, args) => {
      if (command === "plugin:log|log" && args !== undefined) {
        messages.push("message" in args ? args.message : undefined);
      }
    });
    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });

    await expect(
      client.query({
        queryFn: () => {
          throw Object.assign(new TypeError("no such block"), {
            stack: "read@app.js:1:37",
          });
        },
        queryKey: ["tags"],
      })
    ).rejects.toThrow("no such block");
    expect(messages).toStrictEqual([
      'could not read ["tags"]: TypeError: no such block\nread@app.js:1:37',
    ]);
  });

  it("should not log a read that fails for a reason the user is shown", async () => {
    const messages: unknown[] = [];
    mockIPC((command, args) => {
      if (command === "plugin:log|log" && args !== undefined) {
        messages.push("message" in args ? args.message : undefined);
      }
    });
    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });

    await expect(
      client.query({
        queryFn: () => {
          throw new FileError({ kind: "failed", message: "Permission denied" });
        },
        queryKey: ["tags"],
      })
    ).rejects.toThrow("Permission denied");
    expect(messages).toStrictEqual([]);
  });
});

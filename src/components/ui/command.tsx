"use client";

import { Command as CommandPrimitive } from "cmdk";
import { cn } from "cn";
import { CheckIcon, SearchIcon } from "lucide-react";
import type * as React from "react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./dialog";
import { InputGroup, InputGroupAddon } from "./input-group";

function Command({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn(
        "bg-popover text-popover-foreground flex size-full flex-col overflow-hidden p-1",
        className
      )}
      {...props}
    />
  );
}

function CommandDialog({
  title = "command palette",
  description = "search for a command to run…",
  children,
  className,
  showCloseButton = false,
  ...props
}: Omit<React.ComponentProps<typeof Dialog>, "children"> & {
  title?: string;
  description?: string;
  className?: string;
  showCloseButton?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Dialog {...props}>
      <DialogContent
        className={cn(
          "top-1/3 translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl",
          className
        )}
        showCloseButton={showCloseButton}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

function CommandInput({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input>) {
  return (
    <div data-slot="command-input-wrapper" className="border-b px-1">
      <InputGroup
        className="h-9! rounded-none has-[[data-slot=input-group-control]:focus-visible]:outline-hidden *:data-[slot=input-group-addon]:pl-2!"
        variant="bare"
      >
        <CommandPrimitive.Input
          data-slot="command-input"
          className={cn(
            "w-full text-sm outline-hidden disabled:cursor-not-allowed disabled:opacity-50",
            className
          )}
          {...props}
        />
        <InputGroupAddon>
          <SearchIcon className="size-4 shrink-0 opacity-50" />
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}

function CommandList({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        "no-scrollbar max-h-72 scroll-py-1 overflow-x-hidden overflow-y-auto outline-none",
        className
      )}
      {...props}
    />
  );
}

function CommandEmpty({
  className,
  variant = "line",
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Empty> & {
  /** A `line` is one muted sentence where the rows would start; a `notice` centers a larger empty state. */
  variant?: "line" | "notice";
}) {
  return (
    <CommandPrimitive.Empty
      data-slot="command-empty"
      data-variant={variant}
      className={cn(
        "data-[variant=line]:text-muted-foreground text-sm data-[variant=line]:px-3 data-[variant=line]:py-4 data-[variant=notice]:py-6 data-[variant=notice]:text-center",
        className
      )}
      {...props}
    />
  );
}

/** Held back for a moment, so a read that lands quickly never flashes the line. */
function CommandLoading({
  className,
  ...props
}: React.ComponentProps<"output">) {
  return (
    <output
      data-slot="command-loading"
      className={cn(
        "text-muted-foreground animate-in fade-in fill-mode-backwards block px-3 py-4 text-sm delay-300",
        className
      )}
      {...props}
    />
  );
}

function CommandGroup({
  className,
  variant = "label",
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Group> & {
  /** A `label` heading is an uppercase section label; a `title` heading quotes a note's title as written. */
  variant?: "label" | "title";
}) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      data-variant={variant}
      className={cn(
        "text-foreground **:[[cmdk-group-heading]]:text-muted-foreground overflow-hidden p-1 **:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:py-1.5 **:[[cmdk-group-heading]]:text-xs data-[variant=label]:**:[[cmdk-group-heading]]:tracking-wider data-[variant=label]:**:[[cmdk-group-heading]]:uppercase [[data-slot=command-group]~&]:border-t",
        className
      )}
      {...props}
    />
  );
}

function CommandItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        "group/command-item data-selected:bg-accent data-selected:text-accent-foreground data-selected:*:[svg]:text-accent-foreground relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[disabled=true]:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <CheckIcon className="ml-auto opacity-0 group-has-data-[slot=command-shortcut]/command-item:hidden group-data-[checked=true]/command-item:opacity-100" />
    </CommandPrimitive.Item>
  );
}

function CommandShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="command-shortcut"
      className={cn(
        "text-muted-foreground group-data-selected/command-item:text-accent-foreground ml-auto text-xs tracking-widest",
        className
      )}
      {...props}
    />
  );
}

function CommandDetail({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="command-detail"
      className={cn(
        "text-muted-foreground group-data-selected/command-item:text-accent-foreground truncate text-xs tabular-nums",
        className
      )}
      {...props}
    />
  );
}

export {
  Command,
  CommandDetail,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandLoading,
  CommandShortcut,
};

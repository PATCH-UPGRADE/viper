"use client";

import type { LucideIcon } from "lucide-react";
import { type DragEvent, type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";

// ============================================================================
// Types
// ============================================================================

/**
 * Files dragged anywhere over the drawer go to the one tab that has a drop
 * zone. During the drag its trigger lights up and `overlay` covers whatever
 * tab is open. The drop opens the tab and hands over the files.
 */
export interface DrawerDropZone {
  overlay: ReactNode;
  onDrop: (files: File[]) => void;
}

export interface DrawerTab {
  value: string;
  label: string;
  icon: LucideIcon;
  count?: number;
  content: ReactNode;
  /** When true, renders content directly without ScrollArea or padding wrapper. */
  rawContent?: boolean;
  dropZone?: DrawerDropZone;
}

interface DashboardDrawerShellProps {
  open: boolean;
  setOpen: (open: boolean) => void;
  title: ReactNode;
  description: ReactNode;
  tabs: DrawerTab[];
  /** The open tab, for a drawer that switches tabs itself. Leave both out to let the shell do it. */
  tab?: string;
  onTabChange?: (tab: string) => void;
  children?: ReactNode;
}

const dragHasFiles = (event: DragEvent) =>
  Array.from(event.dataTransfer.types).includes("Files");

// ============================================================================
// DashboardDrawerShell
// ============================================================================

export function DashboardDrawerShell({
  open,
  setOpen,
  title,
  description,
  tabs,
  tab,
  onTabChange,
  children,
}: DashboardDrawerShellProps) {
  const isMobile = useIsMobile();
  const [uncontrolledTab, setUncontrolledTab] = useState(tabs[0]?.value);
  // A controlled drawer still hears about the shell's own switches: a drop
  // opens the drop tab, and closing goes back to the first tab.
  const activeTab = tab ?? uncontrolledTab;
  const setActiveTab = (next: string) => {
    setUncontrolledTab(next);
    onTabChange?.(next);
  };
  const [dragging, setDragging] = useState(false);
  const dropTab = tabs.find((tab) => tab.dropZone);
  const dropZone = dropTab?.dropZone;

  const endDrag = () => setDragging(false);
  const dragProps = dropTab &&
    dropZone && {
      onDragEnter: (event: DragEvent) => {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        setDragging(true);
      },
      onDragOver: (event: DragEvent) => {
        if (dragHasFiles(event)) event.preventDefault();
      },
      // Leave fires for every child the drag crosses, so a depth count needs
      // every enter paired with a leave, and a re-render under the pointer
      // breaks the pair. The pointer position decides instead: outside the
      // drawer ends the drag.
      onDragLeave: (event: DragEvent) => {
        if (!dragHasFiles(event)) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const { clientX: x, clientY: y } = event;
        if (
          x <= rect.left ||
          x >= rect.right ||
          y <= rect.top ||
          y >= rect.bottom
        )
          endDrag();
      },
      onDrop: (event: DragEvent) => {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        endDrag();
        const files = Array.from(event.dataTransfer.files);
        if (files.length === 0) return;
        setActiveTab(dropTab.value);
        dropZone.onDrop(files);
      },
    };

  return (
    <Drawer
      direction={isMobile ? "bottom" : "right"}
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          endDrag();
          // The shell stays mounted across rows, so each open starts on
          // the first tab.
          setActiveTab(tabs[0]?.value);
        }
        setOpen(next);
      }}
    >
      {children && <DrawerTrigger asChild>{children}</DrawerTrigger>}
      <DrawerContent
        className={isMobile ? "max-h-[85svh]" : "max-w-[70%]!"}
        {...dragProps}
      >
        <DrawerHeader className="border-b">
          <div className="flex items-center justify-between">
            <div className="space-y-1">
              <DrawerTitle className="text-xl">{title}</DrawerTitle>
              <DrawerDescription className="flex items-center gap-2">
                {description}
              </DrawerDescription>
            </div>
            <DrawerClose asChild>
              <Button variant="outline">Close</Button>
            </DrawerClose>
          </div>
        </DrawerHeader>

        <Tabs
          value={activeTab}
          onValueChange={setActiveTab}
          className="flex flex-1 flex-col min-h-0"
        >
          {/* The row scrolls sideways when the tabs don't fit. Its height is auto and each tab's
              is fixed, so a scrollbar adds height to the row instead of squashing the tabs. */}
          <TabsList className="w-full shrink-0 justify-start overflow-x-auto overflow-y-hidden rounded-none border-b bg-muted group-data-[orientation=horizontal]/tabs:h-auto min-h-10">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              return (
                <TabsTrigger
                  key={tab.value}
                  value={tab.value}
                  data-drop-target={
                    dragging && dropTab?.value === tab.value ? true : undefined
                  }
                  // Grow to fill the row, never shrink below the label. The drop
                  // target fills with the primary color. When it is also the
                  // active tab, the style stacks both attributes to outrank the
                  // active-tab style.
                  className="h-[34px] flex-[1_0_auto] gap-2 data-[drop-target]:bg-primary data-[drop-target]:text-primary-foreground data-[drop-target]:data-[state=active]:bg-primary data-[drop-target]:data-[state=active]:text-primary-foreground data-[drop-target]:[&_[data-slot=badge]]:bg-background data-[drop-target]:[&_[data-slot=badge]]:text-primary"
                  // Bring a tab that's partly scrolled out of view fully into it.
                  onClick={(event) =>
                    event.currentTarget.scrollIntoView({
                      block: "nearest",
                      inline: "nearest",
                      behavior: "smooth",
                    })
                  }
                >
                  <Icon className="h-4 w-4" />
                  {tab.label}
                  {tab.count !== undefined && (
                    <Badge variant="secondary">{tab.count}</Badge>
                  )}
                </TabsTrigger>
              );
            })}
          </TabsList>

          <div className="relative flex min-h-0 flex-1 flex-col">
            {tabs.map((tab) => (
              <TabsContent
                key={tab.value}
                value={tab.value}
                className="flex-1 m-0 overflow-hidden"
              >
                {tab.rawContent ? (
                  tab.content
                ) : (
                  // Radix lays the viewport's content out as a table, so a line that can't wrap (a
                  // truncated description, a wide table) would widen the whole tab instead of
                  // truncating or scrolling on its own. Lay it out as a block.
                  <ScrollArea className="h-full [&_[data-slot=scroll-area-viewport]>div]:block!">
                    <div className="p-6">{tab.content}</div>
                  </ScrollArea>
                )}
              </TabsContent>
            ))}
            {dragging && dropZone && (
              // No pointer events, so the drag keeps hitting the drawer below.
              <div className="pointer-events-none absolute inset-0 z-30 m-3 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-background/90 p-6">
                {dropZone.overlay}
              </div>
            )}
          </div>
        </Tabs>
      </DrawerContent>
    </Drawer>
  );
}

// ============================================================================
// Tab content building blocks
// ============================================================================

/** A tab's sections, stacked. */
export function DrawerSections({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-7">{children}</div>;
}

/**
 * A titled section of a tab. The title sticks while the section scrolls past. It is h-10, so
 * anything else sticky inside the section (an accordion header, say) should stick at top-10.
 */
export function DrawerSection({
  title,
  description,
  action,
  children,
  className,
}: {
  title: string;
  description?: string;
  /** Shown at the right of the title, e.g. a toggle. */
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={className}>
      <div className="sticky top-0 z-20 mb-2 flex h-10 items-center justify-between gap-3 bg-background">
        <h3 className="text-sm font-semibold">{title}</h3>
        {action}
      </div>
      {description && (
        <p className="-mt-1 mb-2.5 text-xs text-muted-foreground">
          {description}
        </p>
      )}
      {children}
    </section>
  );
}

/** Fields in up to three columns. */
export function DrawerFieldGrid({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** One labelled value. An empty value shows as a muted dash. */
export function DrawerField({
  label,
  children,
  footer,
  className,
}: {
  label: string;
  children?: ReactNode;
  /** A small line under the value, shown even when the value is empty. */
  footer?: ReactNode;
  className?: string;
}) {
  const empty = children == null || children === "" || children === false;
  return (
    <div className={cn("min-w-0 text-sm", className)}>
      <div className="mb-0.5 text-xs font-medium text-muted-foreground">
        {label}
      </div>
      <div className="break-words">
        {empty ? <span className="text-muted-foreground">—</span> : children}
        {footer}
      </div>
    </div>
  );
}

/** A tab with nothing to list: a large faded icon over a message, centered. */
export function DrawerEmptyState({
  icon: Icon,
  message,
}: {
  icon: LucideIcon;
  message: string;
}) {
  return (
    <div className="flex items-center justify-center h-full text-muted-foreground">
      <div className="text-center space-y-2">
        <Icon className="h-12 w-12 mx-auto opacity-50" />
        <p className="text-sm">{message}</p>
      </div>
    </div>
  );
}

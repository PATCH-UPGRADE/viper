"use client";

import { BotIcon, EllipsisIcon, PlugIcon } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { CollapsibleSectionCard } from "@/components/collapsible-section-card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { ProvenanceSource } from "@/generated/prisma";
import { AUTOMATION_USER_ID } from "@/lib/automation-user-id";
import { formatScheduled } from "@/lib/date-utils";
import {
  DELETED_USER_NAME,
  SOURCE_TYPE_LABELS,
} from "@/lib/provenance/display";
import { initialsOf } from "@/lib/string-utils";
import { plural } from "@/lib/utils";

export type TimelineActor = {
  name: string | null;
  image?: string | null;
  isAgent: boolean;
  /** An integration, drawn with a plug instead of initials. */
  isIntegration?: boolean;
  /** Shown as a badge after the name. An agent's is "AI Agent". */
  tag?: string;
};

export type TimelineEntry = {
  id: string;
  kind: string;
  createdAt: Date;
  actor: TimelineActor;
  body: ReactNode;
};

const AGENT_DISPLAY_NAME = "VIPER";
const AGENT_TAG = "AI Agent";

export const VIPER_ACTOR: TimelineActor = {
  name: AGENT_DISPLAY_NAME,
  isAgent: true,
};

// For comments, which aren't provenance and have no observation. A write to a
// tracked entity says it was VIPER's with its source: see actorFromObservation.
const isAutomationActor = (user: { id: string }) =>
  user.id === AUTOMATION_USER_ID;

export const actorFromUser = (user: {
  id: string;
  name: string | null;
  image?: string | null;
}): TimelineActor => ({
  name: user.name,
  image: user.image,
  isAgent: isAutomationActor(user),
});

/**
 * Who made a write, from its observation. An integration shows its name at the
 * time, and VIPER's own writes (a rule, an LLM, an email it read) show VIPER.
 */
export const actorFromObservation = (observation: {
  source: ProvenanceSource;
  integrationName: string | null;
  actor: { name: string; image: string | null } | null;
}): TimelineActor => {
  switch (observation.source) {
    case "INTEGRATION":
      return {
        name: observation.integrationName,
        isAgent: false,
        isIntegration: true,
        tag: SOURCE_TYPE_LABELS.INTEGRATION,
      };
    case "AUTOMATION":
    case "EMAIL":
      return VIPER_ACTOR;
    case "MANUAL":
    case "API_CLIENT": {
      const { actor } = observation;
      const person: TimelineActor = actor
        ? { name: actor.name, image: actor.image, isAgent: false }
        : { name: DELETED_USER_NAME, isAgent: false };
      return observation.source === "API_CLIENT"
        ? { ...person, tag: SOURCE_TYPE_LABELS.API_CLIENT }
        : person;
    }
  }
};

const ActorTag = ({ label }: { label: string }) => (
  <Badge
    variant="secondary"
    className="px-1.5 py-0 text-[10px] font-semibold uppercase tracking-wide"
  >
    {label}
  </Badge>
);

export const ActorAvatar = ({ actor }: { actor: TimelineActor }) => {
  if (actor.isAgent) {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
        <BotIcon className="size-4" />
      </span>
    );
  }
  if (actor.isIntegration) {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full border bg-secondary text-secondary-foreground">
        <PlugIcon className="size-4" />
      </span>
    );
  }
  return (
    <Avatar className="size-8 shrink-0 border">
      {actor.image && <AvatarImage src={actor.image} alt={actor.name ?? ""} />}
      <AvatarFallback className="bg-accent text-accent-foreground text-xs">
        {initialsOf(actor.name)}
      </AvatarFallback>
    </Avatar>
  );
};

const TimelineConnector = ({ dashed }: { dashed?: boolean }) => (
  <span
    aria-hidden
    className={
      dashed
        ? "-bottom-4 -translate-x-1/2 absolute top-8 left-4 w-0 border-l border-dashed border-muted-foreground/50"
        : "-bottom-4 -translate-x-1/2 absolute top-8 left-4 w-px bg-border"
    }
  />
);

const TimelineRow = ({
  entry,
  isLast,
}: {
  entry: TimelineEntry;
  isLast: boolean;
}) => {
  const tag = entry.actor.isAgent ? AGENT_TAG : entry.actor.tag;
  return (
    <li
      className="relative flex items-start gap-3 text-sm"
      aria-label={entry.kind}
    >
      {!isLast && <TimelineConnector />}
      <ActorAvatar actor={entry.actor} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-semibold">
            {entry.actor.isAgent ? AGENT_DISPLAY_NAME : entry.actor.name}
          </span>
          {tag && <ActorTag label={tag} />}
          <span className="text-xs text-muted-foreground">
            {formatScheduled(entry.createdAt, "·")}
          </span>
        </div>
        <div className="text-muted-foreground">{entry.body}</div>
      </div>
    </li>
  );
};

/** Stands in for the entries that a paged timeline hasn't shown yet. */
const TimelineGap = ({
  count,
  onLoadMore,
}: {
  count: number;
  onLoadMore: () => void;
}) => (
  <li className="relative flex items-center gap-3 text-sm">
    <TimelineConnector dashed />
    <span className="flex size-8 shrink-0 items-center justify-center rounded-full border border-dashed bg-background text-muted-foreground">
      <EllipsisIcon className="size-4" />
    </span>
    <span className="text-muted-foreground">
      {count} earlier {plural("event", count)}
    </span>
    <Button variant="outline" size="sm" onClick={onLoadMore}>
      Load more
    </Button>
  </li>
);

type TimelineProps = {
  entries: TimelineEntry[];
  composer?: ReactNode;
  empty?: string;
  /**
   * Shows this many of the newest entries, then a gap with "Load more", then
   * the oldest, which created the record. Each "Load more" shows this many
   * more. Leave it out to show every entry.
   */
  pageSize?: number;
};

export const ActivityTimelineBody = ({
  entries,
  composer,
  empty = "No activity yet.",
  pageSize,
}: TimelineProps) => {
  const [shown, setShown] = useState(pageSize ?? 0);
  const newestFirst = [...entries].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
  );
  // The oldest entry stays in view, so a gap hides at least one other.
  const hidden = pageSize ? newestFirst.length - shown - 1 : 0;
  const rows =
    hidden > 0
      ? [...newestFirst.slice(0, shown), ...newestFirst.slice(-1)]
      : newestFirst;

  return (
    <div className="flex flex-col gap-4">
      {composer}
      {rows.length > 0 ? (
        <ul className="flex flex-col gap-4">
          {rows.map((entry, index) => (
            <Fragment key={entry.id}>
              {hidden > 0 && index === shown && (
                <TimelineGap
                  count={hidden}
                  onLoadMore={() => setShown((n) => n + (pageSize ?? 0))}
                />
              )}
              <TimelineRow entry={entry} isLast={index === rows.length - 1} />
            </Fragment>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{empty}</p>
      )}
    </div>
  );
};

export const ActivityTimeline = (props: TimelineProps) => {
  const eventCount = props.entries.length;
  return (
    <CollapsibleSectionCard
      title="Activity"
      meta={`${eventCount} ${plural("event", eventCount)}`}
    >
      <ActivityTimelineBody {...props} />
    </CollapsibleSectionCard>
  );
};

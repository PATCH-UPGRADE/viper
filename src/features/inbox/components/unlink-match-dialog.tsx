"use client";

import { Unlink } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import type { MatchFeedbackTargetType } from "@/generated/prisma";
import { useMarkMatchIncorrect } from "../hooks/use-notifications";

export type UnlinkTarget = {
  targetType: MatchFeedbackTargetType;
  /** The id of the mapping row. */
  id: string;
  label: string;
  noun: "product" | "vulnerability" | "asset";
};

/** Confirms the unlink of `target` from a notification, with an optional reason. */
export function UnlinkMatchDialog({
  notificationId,
  target,
  onClose,
}: {
  notificationId: string;
  target: UnlinkTarget | null;
  onClose: () => void;
}) {
  const [comment, setComment] = useState("");
  const markMatchIncorrect = useMarkMatchIncorrect();

  const close = () => {
    onClose();
    setComment("");
  };

  const confirm = async () => {
    if (!target) return;
    try {
      await markMatchIncorrect.mutateAsync({
        targetType: target.targetType,
        targetId: target.id,
        notificationId,
        comment: comment.trim() || undefined,
      });
      toast.success(`${target.label} unlinked from notification`);
      close();
    } catch {
      // useMarkMatchIncorrect shows the failure toast. The dialog stays open
      // so the user can try again.
    }
  };

  return (
    <Dialog open={!!target} onOpenChange={(open) => !open && close()}>
      <DialogContent className="w-full min-w-0 sm:w-fit sm:min-w-80 sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 wrap-anywhere">
            <Unlink className="size-4 text-destructive shrink-0" />
            Unlink {target?.label}?
          </DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          {target &&
            `This ${target.noun} should not have been attached to this notification`}
        </p>
        <Textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="Add a comment describing the error (optional)"
          rows={3}
        />
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={close}
            disabled={markMatchIncorrect.isPending}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={confirm}
            disabled={markMatchIncorrect.isPending}
          >
            Unlink
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

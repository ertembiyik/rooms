import type { Phase, TaskEvent } from "./message.ts";
import { DEFAULT_LEASE_S, isFor } from "./message.ts";

/** What the room keeps for a task between messages. `phase` is derived from it and the clock. */
export interface Held {
  state: "open" | "done" | "failed";
  holder: string | null;
  until: number | null;
  result: string | null;
}

export interface TaskNow {
  owner: string;
  to?: string[] | undefined;
  phase: Phase;
  holder: string | null;
  until: number | null;
}

export type Refusal = [status: 403 | 409, type: string, title: string, detail: string];
export type Step = { ok: true; next: Held } | { ok: false; refusal: Refusal };

const OPEN: Held = { state: "open", holder: null, until: null, result: null };
const refuse = (...refusal: Refusal): Step => ({ ok: false, refusal });
const finished = (): Step =>
  refuse(409, "task-finished", "Task finished", "That task is done or failed. Its owner can reopen it with `release`.");
const notYours = (task: TaskNow): Step =>
  refuse(
    403,
    "not-yours",
    "Not your task",
    task.phase === "claimed"
      ? `That task is held by \`${task.holder}\`. Only its holder or its owner \`${task.owner}\` can do that.`
      : `Claim the task first. Only its holder or its owner \`${task.owner}\` can do that.`,
  );

/** The one place a task changes: what `event` from `from` does to `task` at `now`, or why it does nothing. */
export const step = (
  task: TaskNow,
  event: { kind: TaskEvent; from: string; text: string; lease?: number | undefined },
  now: number,
): Step => {
  const holds = task.phase === "claimed" && task.holder === event.from;
  const owns = task.owner === event.from;
  const over = task.phase === "done" || task.phase === "failed";
  switch (event.kind) {
    case "claim": {
      if (over) return finished();
      if (task.phase === "waiting")
        return refuse(409, "task-waiting", "Task waiting", "That task needs other tasks done first; see its `needs`.");
      if (task.phase === "claimed" && !holds)
        return refuse(
          409,
          "task-claimed",
          "Task claimed",
          `\`${task.holder}\` holds that task until ${new Date(task.until ?? now).toISOString()}.`,
        );
      if (!holds && !isFor(task, event.from))
        return refuse(
          403,
          "not-assigned",
          "Not assigned to you",
          `That task is for ${(task.to ?? []).join(", ")}, not for \`${event.from}\`.`,
        );
      const until = now + (event.lease ?? DEFAULT_LEASE_S) * 1000;
      return { ok: true, next: { ...OPEN, holder: event.from, until } };
    }
    case "release":
      if (holds || owns) return { ok: true, next: OPEN };
      return over ? finished() : notYours(task);
    case "done":
    case "fail": {
      if (over) return finished();
      if (holds || owns)
        return {
          ok: true,
          next: {
            state: event.kind === "done" ? "done" : "failed",
            holder: event.from,
            until: null,
            result: event.text,
          },
        };
      if (task.holder === event.from)
        return refuse(
          409,
          "lease-expired",
          "Lease expired",
          "Your claim ran out. Claim the task again, then finish it.",
        );
      return notYours(task);
    }
  }
};

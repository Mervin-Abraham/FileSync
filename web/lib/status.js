import { STATUS } from "@/engine/progress";

export const STATUS_LABEL = (role) => ({
  [STATUS.WAITING]: "Waiting",
  [STATUS.SENDING]: role === "send" ? "Sending" : "Receiving",
  [STATUS.VERIFYING]: "Checking",
  [STATUS.DONE]: "Verified",
  [STATUS.DONE_EARLIER]: "Done earlier",
  [STATUS.PRESENT]: "Already there",
  [STATUS.SKIPPED]: "Skipped",
  [STATUS.FAILED]: "Failed",
});

// Tailwind classes for the little status marker in the table.
export const STATUS_TONE = {
  [STATUS.WAITING]: "text-muted-foreground",
  [STATUS.SENDING]: "text-primary",
  [STATUS.VERIFYING]: "text-primary",
  [STATUS.DONE]: "text-verified",
  [STATUS.DONE_EARLIER]: "text-verified",
  [STATUS.PRESENT]: "text-inflight",
  [STATUS.SKIPPED]: "text-muted-foreground",
  [STATUS.FAILED]: "text-attention",
};

export const FILTERS = [
  ["all", "All", null],
  ["active", "In progress", [STATUS.SENDING, STATUS.VERIFYING]],
  ["waiting", "Waiting", [STATUS.WAITING]],
  ["done", "Done", [STATUS.DONE, STATUS.DONE_EARLIER]],
  ["other", "Skipped or there", [STATUS.SKIPPED, STATUS.PRESENT]],
  ["failed", "Failed", [STATUS.FAILED]],
];

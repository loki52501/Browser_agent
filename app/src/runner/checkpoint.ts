import type { Checkpoint, Step } from "../model/types";

/**
 * Create a fresh code-owned checkpoint for a newly started task.
 */
export function createInitialCheckpoint(goal: string): Checkpoint {
  return {
    goal: goal.trim(),
    criteria: [],
    checked: [],
    next: "",
    inflightStep: null,
    finishRejections: 0,
  };
}

/**
 * Append a success criterion to the checkpoint if non-empty and not a
 * case-insensitive duplicate. Existing criteria are never removed or weakened.
 */
export function addCriterion(
  cp: Checkpoint,
  criterion: string,
): { checkpoint: Checkpoint; added: boolean } {
  const trimmed = criterion.trim();
  if (trimmed.length === 0) {
    return { checkpoint: cp, added: false };
  }

  const normalized = trimmed.toLowerCase();
  const duplicate = cp.criteria.some(
    (existing) => existing.trim().toLowerCase() === normalized,
  );
  if (duplicate) {
    return { checkpoint: cp, added: false };
  }

  return {
    checkpoint: {
      ...cp,
      criteria: [...cp.criteria, trimmed],
    },
    added: true,
  };
}

/**
 * Append a verified observation `(item, result)` to the checkpoint.
 * Existing entries are never removed or overwritten; exact `(item, result)` duplicates are skipped.
 */
export function addCheckedItem(
  cp: Checkpoint,
  item: string,
  result: string,
  now?: Date,
): { checkpoint: Checkpoint; added: boolean } {
  const trimmedItem = item.trim();
  const trimmedResult = result.trim();
  if (trimmedItem.length === 0) {
    return { checkpoint: cp, added: false };
  }

  const duplicate = cp.checked.some(
    (existing) =>
      existing.item === trimmedItem && existing.result === trimmedResult,
  );
  if (duplicate) {
    return { checkpoint: cp, added: false };
  }

  const addedAt = (now ?? new Date()).toISOString();
  return {
    checkpoint: {
      ...cp,
      checked: [
        ...cp.checked,
        {
          item: trimmedItem,
          result: trimmedResult,
          addedAt,
        },
      ],
    },
    added: true,
  };
}

/**
 * Overwrite the model's short-term next intention on the checkpoint.
 */
export function setNextIntention(cp: Checkpoint, next: string): Checkpoint {
  return {
    ...cp,
    next: next.trim(),
  };
}

/**
 * Record an in-flight browser step before execution so crash recovery can detect
 * steps whose outcome was not persisted.
 */
export function setInflightStep(
  cp: Checkpoint,
  step: Step,
  toolCallId: string,
  now?: Date,
): Checkpoint {
  return {
    ...cp,
    inflightStep: {
      step: structuredClone(step),
      toolCallId,
      startedAt: (now ?? new Date()).toISOString(),
    },
  };
}

/**
 * Clear the in-flight step marker once the step outcome has been persisted.
 */
export function clearInflightStep(cp: Checkpoint): Checkpoint {
  return {
    ...cp,
    inflightStep: null,
  };
}

/** Write-ahead for a whole run_script: recorded before its first primitive runs. */
export function setInflightScript(cp: Checkpoint, toolCallId: string, purpose: string, now?: Date): Checkpoint {
  return { ...cp, inflightScript: { toolCallId, purpose, startedAt: (now ?? new Date()).toISOString() } };
}

/** Clears the run_script marker once the script's row is written. */
export function clearInflightScript(cp: Checkpoint): Checkpoint {
  const { inflightScript: _done, ...rest } = cp;
  return rest;
}

/**
 * Increment the count of rejected `finish` claims for this task.
 */
export function incrementFinishRejections(cp: Checkpoint): Checkpoint {
  return {
    ...cp,
    finishRejections: cp.finishRejections + 1,
  };
}

/** One-line text for a step, as the checkpoint and the panel show it. */
export function formatStepSummary(step: Step): string {
  switch (step.action) {
    case "click":
    case "fill":
    case "select": {
      const nthSuffix = step.nth !== undefined ? ` #${step.nth}` : "";
      return `${step.action} ${step.role} "${step.name}"${nthSuffix}`;
    }
    case "navigate":
      return `navigate ${step.url}`;
    case "press":
      return `press ${step.key}`;
    case "scroll": {
      const t = step.target;
      if (!t) return `scroll ${step.direction}`;
      if ("role" in t) return `scroll ${step.direction} in ${t.role} "${t.name}"${t.nth !== undefined ? ` #${t.nth}` : ""}`;
      return `scroll ${step.direction} at (${Math.round(t.x)}, ${Math.round(t.y)})`;
    }
    case "back":
      return "back";
    case "wait":
      return `wait ${step.ms}ms`;
    case "click_at":
      return `click_at (${Math.round(step.x)}, ${Math.round(step.y)}) "${step.describe}"`;
    case "wait_for":
      return formatWaitForText(step);
    case "pick_date":
      return `pick_date ${step.date} in ${step.role} "${step.name}"${step.nth !== undefined ? ` #${step.nth}` : ""}`;
    case "dialog":
      return step.accept ? "dialog accept" : "dialog dismiss";
    case "route":
      return `route ${step.skillId}`;
    case "tab":
      return step.op === "switch" ? `tab switch ${step.tab ?? "?"}` : `tab ${step.op}`;
  }
}

/** What a `wait_for` step waits for, as one line. */
export function formatWaitForText(step: Extract<Step, { action: "wait_for" }>): string {
  const parts: string[] = [];
  if (step.appears) parts.push(`${step.appears.role} "${step.appears.name}"`);
  if (step.text !== undefined) parts.push(`text "${step.text}"`);
  if (step.url !== undefined) parts.push(`url ${step.url}`);
  return `wait_for ${parts.length > 0 ? parts.join(", ") : "page"}`;
}

/**
 * Render the code-owned checkpoint as concise structured text for prompt context.
 */
export function renderCheckpointText(cp: Checkpoint): string {
  const lines: string[] = [
    "[Checkpoint]",
    `Goal: ${cp.goal}`,
  ];

  if (cp.criteria.length === 0) {
    lines.push("Criteria: (none recorded yet)");
  } else {
    lines.push("Criteria:");
    for (const c of cp.criteria) {
      lines.push(`- ${c}`);
    }
  }

  if (cp.checked.length === 0) {
    lines.push("Checked: (none yet)");
  } else {
    lines.push("Checked (already verified; do not re-check):");
    for (const entry of cp.checked) {
      lines.push(
        entry.result.length > 0
          ? `- ${entry.item} => ${entry.result}`
          : `- ${entry.item}`,
      );
    }
  }

  lines.push(`Next intention: ${cp.next.length > 0 ? cp.next : "(none)"}`);

  if (cp.composed) {
    lines.push(`Composed text for the owner (type it exactly): ${cp.composed.text}`);
  }

  if (cp.inflightStep !== null) {
    lines.push(
      `WARNING - Interrupted inflight step (outcome unknown; do NOT re-run blindly): ${formatStepSummary(cp.inflightStep.step)} [toolCallId=${cp.inflightStep.toolCallId}, startedAt=${cp.inflightStep.startedAt}]`,
    );
  }

  if (cp.finishRejections > 0) {
    lines.push(`Rejected finish attempts: ${cp.finishRejections}`);
  }

  return lines.join("\n");
}

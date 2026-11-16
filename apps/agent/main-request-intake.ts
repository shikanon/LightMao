import { createHash } from "node:crypto";
import type { SubagentIntakeResult } from "./subagent-intake.ts";
import type { SubagentSourceDeliveryContext } from "./subagent-source-delivery-context.ts";

export interface MainRequestIntakeScope {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  goalId: string;
  contractHash: string;
  currentMainSha256: string;
}
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hex = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const ids = ["ownerId", "projectId", "sessionId", "runId", "goalId"] as const;

/** Host observations only; this predicate never reads, grants, claims or writes.
 * The native reader must still authenticate branches, activity, source and scope. */
export function needsMainRequestIntake(input: {
  scope: MainRequestIntakeScope;
  deliveries: readonly SubagentSourceDeliveryContext[];
  intake?: SubagentIntakeResult;
}): boolean {
  let hasAvailable = false;
  try {
    const { scope, deliveries, intake } = input;
    if (
      !ids.every(
        (key) => typeof scope[key] === "string" && scope[key].length > 0,
      ) ||
      !hex(scope.contractHash) ||
      !hex(scope.currentMainSha256)
    )
      return false;
    const available = deliveries.filter(
      (delivery) =>
        delivery.status === "available" &&
        delivery.goalId === scope.goalId &&
        delivery.contractHash === scope.contractHash &&
        ["reported", "verified", "interrupted"].includes(delivery.taskStatus ?? "") &&
        hex(delivery.taskSha256) &&
        hex(delivery.privateSourceSha256) &&
        (delivery.files?.length ?? 0) > 0 &&
        delivery.referenceOnly === true &&
        delivery.grantsAcceptance === false &&
        delivery.grantsPermissions === false &&
        delivery.taskStatusChanged === false,
    );
    if (!available.length) return false;
    hasAvailable = true;
    if (!intake) return true;
    const { sha256, ...proof } = intake.proof;
    if (
      proof.version !== "subagent-intake-v1" ||
      hash(proof) !== sha256 ||
      intake.referenceOnly !== true ||
      intake.grantsAcceptance !== false ||
      intake.grantsPermissions !== false ||
      intake.applied !== false ||
      !Array.isArray(proof.receipts)
    )
      return true;
    if (
      ([...ids, "contractHash", "currentMainSha256"] as const).some(
        (key) => proof[key] !== scope[key],
      )
    )
      return true;
    return available.some(
      (delivery) =>
        !proof.receipts.some((receipt) => {
          const { sha256: receiptSha256, ...body } = receipt;
          return (
            hash(body) === receiptSha256 &&
            receipt.taskId === delivery.taskId &&
            receipt.taskStatus === delivery.taskStatus &&
            receipt.taskSha256 === delivery.taskSha256 &&
            receipt.privateSha256 === delivery.privateSourceSha256 &&
            receipt.currentMainSha256 === scope.currentMainSha256
          );
        }),
    );
  } catch {
    return hasAvailable;
  }
}

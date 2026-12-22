// What the work queue does when a turn ends without the state machine having
// ended it: the input and error are recorded and the session goes idle, so no
// client keeps waiting and no session keeps counting as running.

import type { SqlEventLog } from "@open-managed-agents/event-log/sql";
import { sessionErrorAlreadyEmitted } from "@open-managed-agents/session-runtime";
import type { SessionRegistry } from "../registry.js";
import {
  noRunningItemGuard,
  type NodeSessionWorkItem,
  type NodeSessionWorkQueueDeps,
} from "./node-session-work-queue.js";

export function turnSettlement(
  registry: Pick<SessionRegistry, "settlementMachine">,
  newEventLog: (sessionId: string) => SqlEventLog,
): Required<Pick<NodeSessionWorkQueueDeps, "onError" | "onAbandoned">> {
  const failTurn = (
    item: NodeSessionWorkItem,
    error: { error: string; message: string },
    logs: { eventLog: SqlEventLog; settleLog?: SqlEventLog },
  ) =>
    registry.settlementMachine(item.sessionId, item.tenantId).failTurn(
      { ...item.event, id: item.eventId } as typeof item.event & { id: string },
      { ...error, work_item_id: item.id },
      { ...logs, pendingSeq: item.pendingSeq },
    );
  return {
    onError: async (item, err, { guard }) => {
      // The machine already ended a turn whose harness failed. Only failures
      // before or around it (sandbox, agent lookup) are settled here.
      if (sessionErrorAlreadyEmitted(err)) return;
      await failTurn(
        item,
        { error: "harness_turn_failed", message: err instanceof Error ? err.message : String(err) },
        { eventLog: newEventLog(item.sessionId).withGuard(guard) },
      );
    },
    onAbandoned: async (item, reason) => {
      const eventLog = newEventLog(item.sessionId);
      await failTurn(
        item,
        {
          error: reason === "dead" ? "turn_abandoned" : "turn_interrupted",
          message:
            reason === "dead"
              ? `turn abandoned after ${item.attempts} attempt(s): the worker running it kept dying before it could finish`
              : "the worker running this turn died after it was interrupted",
        },
        // This item no longer owns the session. If another one started
        // meanwhile, its turn did the reconciliation and will write the idle.
        { eventLog, settleLog: eventLog.withGuard(noRunningItemGuard(item.sessionId)) },
      );
    },
  };
}

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SubagentScheduler } from "../../vendor/subagents/src/schedule.js";
import { ScheduleStore } from "../../vendor/subagents/src/schedule-store.js";

export default function (pi: ExtensionAPI) {
  pi.events.emit("test:subagent-schedule", { SubagentScheduler, ScheduleStore });
}

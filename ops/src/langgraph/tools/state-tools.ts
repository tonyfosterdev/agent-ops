/**
 * LangGraph-compatible state mutation tools.
 *
 * These tools allow agents to signal state transitions within the graph:
 * - report_findings: Log analyzer stores findings for other agents to access
 * - complete_task: Any agent signals task completion
 *
 * In LangGraph, these tools return structured data that the graph can use
 * to update state. The actual state mutation happens in the node that calls
 * the tool, not in the tool itself.
 *
 * Important: LangGraph tools cannot directly mutate state - they return data
 * that the calling node can use to produce state updates.
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";

/**
 * Schema for log analysis findings.
 * This is used for tool validation and matches the LogFindings type in state.ts.
 */
const findingsSchema = z.object({
  service: z.string().describe("Service name where the issue was found"),
  errorType: z
    .string()
    .describe('Type of error (e.g., "TypeError", "ConnectionError")'),
  errorMessage: z.string().describe("The error message"),
  file: z.string().optional().describe("Source file if identified"),
  line: z.number().optional().describe("Line number if identified"),
  stackTrace: z.string().optional().describe("Stack trace if available"),
  timestamp: z.string().optional().describe("When the error occurred"),
  suggestedAction: z.string().describe("Recommended next step"),
});

/**
 * Report findings from log analysis.
 *
 * This tool stores analysis findings that can be passed to other agents.
 * The actual state update happens in the agent node after processing
 * the tool result.
 *
 * IMPORTANT: This tool does not auto-route to the coding agent.
 * The agent should:
 * 1. Call this tool to format findings
 * 2. Present findings to the user
 * 3. Ask if they want to proceed to code investigation
 * 4. The user's response will trigger routing via the router
 */
export const reportFindingsTool = tool(
  async ({ findings }): Promise<string> => {
    // Validate and return the findings
    // The actual state mutation happens in the agent node
    return JSON.stringify({
      success: true,
      action: "report_findings",
      findings,
      message:
        "Findings recorded. Present these to the user and ask if they want to proceed to code investigation.",
    });
  },
  {
    name: "report_findings",
    description:
      "Store log analysis findings for other agents to access. Call this to record what you found. Does NOT automatically hand off to coding agent - ask the user first.",
    schema: z.object({
      findings: findingsSchema.describe("The findings from log analysis"),
    }),
  }
);

/**
 * Signal that the current task is complete.
 *
 * Call this tool when you have finished your work. The agent node will
 * use this signal to set the complete flag in state, which will end
 * the graph execution.
 */
export const completeTaskTool = tool(
  async ({ summary, success, details }): Promise<string> => {
    // Return completion signal
    // The actual state mutation happens in the agent node
    return JSON.stringify({
      success: true,
      action: "complete_task",
      taskSummary: {
        summary,
        success,
        details,
      },
      message: "Task marked as complete. The graph will end after this turn.",
    });
  },
  {
    name: "complete_task",
    description:
      "Signal that your current task is complete. Call this when you have finished your work to stop the graph execution. Include a summary of what was accomplished.",
    schema: z.object({
      summary: z.string().describe("Summary of what was accomplished"),
      success: z
        .boolean()
        .describe("Whether the task was completed successfully"),
      details: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Additional details about the completion"),
    }),
  }
);

/**
 * All state mutation tools as an array for convenient registration.
 */
export const stateTools = [reportFindingsTool, completeTaskTool];

/**
 * Type guard to check if a tool result indicates completion.
 */
export function isCompletionResult(
  result: unknown
): result is { action: "complete_task"; taskSummary: { summary: string; success: boolean; details?: Record<string, unknown> } } {
  if (typeof result !== "object" || result === null) return false;
  const r = result as Record<string, unknown>;
  return r.action === "complete_task" && typeof r.taskSummary === "object";
}

/**
 * Type guard to check if a tool result contains findings.
 */
export function isFindingsResult(
  result: unknown
): result is { action: "report_findings"; findings: z.infer<typeof findingsSchema> } {
  if (typeof result !== "object" || result === null) return false;
  const r = result as Record<string, unknown>;
  return r.action === "report_findings" && typeof r.findings === "object";
}

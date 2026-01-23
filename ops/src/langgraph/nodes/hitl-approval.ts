/**
 * HITL (Human-in-the-Loop) Approval Node for LangGraph.
 *
 * This node handles the pause/resume flow for dangerous tool execution.
 * When a dangerous tool is requested, the graph routes here to pause
 * and wait for human approval.
 *
 * IMPORTANT: The interrupt() call MUST be at the START of the node because
 * LangGraph re-executes the entire node from the beginning when resumed.
 * Any code before interrupt() will run twice - once before pause and once
 * after resume. This pattern avoids duplicate side effects.
 */

import { interrupt } from "@langchain/langgraph";
import type { AgentStateType, ApprovalResult } from "../state";

/**
 * HITL Approval Node function for the StateGraph.
 *
 * Flow:
 * 1. interrupt() pauses execution on first call, returns approval on resume
 * 2. After resume, process the approval decision
 * 3. Return state update with approvalResult and clear pendingApproval
 *
 * @param state - Current agent state with pendingApproval set
 * @returns State update with approvalResult and cleared pendingApproval
 */
export async function hitlApprovalNode(
  state: AgentStateType
): Promise<Partial<AgentStateType>> {
  // CRITICAL: interrupt() must be FIRST because LangGraph re-executes the entire
  // node on resume. If we had side effects before interrupt(), they would run twice.
  //
  // Pattern: interrupt() -> check approval -> execute or reject
  //
  // On first execution: interrupt() pauses and returns control to caller
  // On resume: interrupt() returns the approval decision, execution continues

  // Step 1: Always interrupt first - this is idempotent
  // On initial call: pauses execution, returns to caller
  // On resume: returns the approval decision from Command(resume={...})
  const approval = interrupt({
    type: "tool_approval",
    requestId: state.pendingApproval?.requestId ?? "unknown",
    toolName: state.pendingApproval?.toolName ?? "unknown",
    toolInput: state.pendingApproval?.toolInput ?? {},
    reason: state.pendingApproval?.reason ?? "Requires human approval",
    riskLevel: state.pendingApproval?.riskLevel ?? "medium",
  }) as ApprovalResult;

  // Step 2: Code below only runs AFTER resume with approval decision
  // The approval variable now contains { approved: boolean, feedback?: string }

  if (!state.pendingApproval) {
    // Edge case: node called without pending approval (shouldn't happen in normal flow)
    console.log("[HITL] Warning: hitl-approval node called without pendingApproval");
    return {};
  }

  console.log(
    `[HITL] Approval received for ${state.pendingApproval.toolName}: ${
      approval.approved ? "APPROVED" : "DENIED"
    }${approval.feedback ? ` (feedback: ${approval.feedback})` : ""}`
  );

  // Step 3: Return approval result for the tool to act on
  return {
    approvalResult: approval,
    pendingApproval: null, // Clear pending since we've processed it
  };
}

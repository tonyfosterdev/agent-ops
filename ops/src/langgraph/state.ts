/**
 * LangGraph State Schema for AgentOps.
 *
 * Defines the state structure using LangGraph's Annotation pattern.
 * This is equivalent to the current STATE_KEYS in constants/state-keys.ts
 * but structured for LangGraph's state management.
 */

import { Annotation } from "@langchain/langgraph";
import { BaseMessage } from "@langchain/core/messages";

/**
 * Schema for log analysis findings.
 * Matches the schema in tools/state-tools.ts
 */
export interface LogFindings {
  service: string;
  errorType: string;
  errorMessage: string;
  file?: string;
  line?: number;
  stackTrace?: string;
  timestamp?: string;
  suggestedAction: string;
}

/**
 * Schema for task completion summary.
 */
export interface TaskSummary {
  summary: string;
  success: boolean;
  details?: Record<string, unknown>;
}

/**
 * Completion type values.
 */
export type CompletionType = "agent_completed" | "forced_loop_detection" | null;

/**
 * Schema for pending HITL approval request.
 * This is set when a dangerous tool requires human approval before execution.
 */
export interface PendingApproval {
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  reason: string;
  riskLevel: "high" | "medium";
  createdAt: string;
}

/**
 * Schema for HITL approval result.
 * This is set after human approves or denies a pending approval.
 */
export interface ApprovalResult {
  approved: boolean;
  feedback?: string;
}

/**
 * Agent state schema using LangGraph Annotation pattern.
 *
 * Each field has:
 * - reducer: How to merge updates (typically replace for most fields)
 * - default: Initial value factory
 */
export const AgentState = Annotation.Root({
  // Core conversation - uses append reducer for message history
  messages: Annotation<BaseMessage[]>({
    reducer: (current, update) => [...current, ...update],
    default: () => [],
  }),

  // Routing state - currently active agent
  currentAgent: Annotation<string | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),

  // Log analyzer -> coding agent communication
  logFindings: Annotation<LogFindings | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),

  // Completion tracking
  complete: Annotation<boolean>({
    reducer: (_, update) => update,
    default: () => false,
  }),
  completionType: Annotation<CompletionType>({
    reducer: (_, update) => update,
    default: () => null,
  }),
  taskSummary: Annotation<TaskSummary | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),

  // Loop detection: iterations without meaningful progress
  iterWithoutProgress: Annotation<number>({
    reducer: (_, update) => update,
    default: () => 0,
  }),

  // Metadata for tracing and persistence
  threadId: Annotation<string>({
    reducer: (_, update) => update,
    default: () => "",
  }),
  userId: Annotation<string>({
    reducer: (_, update) => update,
    default: () => "",
  }),
  runId: Annotation<string>({
    reducer: (_, update) => update,
    default: () => "",
  }),

  // HITL (Human-in-the-Loop) state for dangerous tool approval
  pendingApproval: Annotation<PendingApproval | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),
  approvalResult: Annotation<ApprovalResult | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),
});

/**
 * Type for the agent state.
 * Use this for type annotations in nodes and functions.
 */
export type AgentStateType = typeof AgentState.State;

/**
 * Dangerous Tool Wrapper for HITL (Human-in-the-Loop) Approval.
 *
 * This module provides a factory function to wrap tools that require human
 * approval before execution. The wrapper:
 * 1. Validates input first (defense-in-depth)
 * 2. Checks if approval has been granted
 * 3. Executes the tool if approved, returns rejection if denied
 * 4. Requests approval if no decision exists yet
 */

import { randomUUID } from "crypto";
import type { AgentStateType, PendingApproval } from "../state";

/**
 * Result from a validation function.
 */
export interface ValidationResult {
  valid: boolean;
  reason?: string;
}

/**
 * Result from executing a dangerous tool.
 * Can be a successful result, an error, or a pending approval request.
 */
export type DangerousToolResult =
  | { type: "success"; result: unknown }
  | { type: "error"; error: string; toolName: string }
  | { type: "pending"; pendingApproval: PendingApproval }
  | { type: "rejected"; error: string };

/**
 * Creates a dangerous tool handler that integrates with HITL approval flow.
 *
 * The handler follows this logic:
 * 1. Validate the input (blocks dangerous commands before HITL)
 * 2. If approvalResult exists in state:
 *    - If approved: execute the tool and return result
 *    - If denied: return rejection error
 * 3. If no approval exists: set pendingApproval to trigger HITL flow
 *
 * @param toolName - Name of the tool (used in approval request)
 * @param riskLevel - Risk level for this tool ("high" or "medium")
 * @param validateFn - Function to validate input before HITL
 * @param executeFn - Function to execute the tool when approved
 * @returns Handler function for use in agent nodes
 */
export function createDangerousToolHandler<TInput extends Record<string, unknown>>(
  toolName: string,
  riskLevel: "high" | "medium",
  validateFn: (input: TInput) => ValidationResult,
  executeFn: (input: TInput) => Promise<unknown>
): (state: AgentStateType, toolInput: TInput) => Promise<DangerousToolResult> {
  return async (state: AgentStateType, toolInput: TInput): Promise<DangerousToolResult> => {
    // Step 1: Validate input (defense-in-depth - blocks dangerous commands before HITL)
    const validation = validateFn(toolInput);
    if (!validation.valid) {
      console.log(`[DangerousTool] ${toolName} validation failed: ${validation.reason}`);
      return {
        type: "error",
        error: validation.reason || "Validation failed",
        toolName,
      };
    }

    // Step 2: Check if we have approval from previous HITL flow
    if (state.approvalResult) {
      if (state.approvalResult.approved) {
        console.log(`[DangerousTool] ${toolName} approved, executing...`);
        try {
          const result = await executeFn(toolInput);
          return {
            type: "success",
            result,
          };
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          console.error(`[DangerousTool] ${toolName} execution failed: ${errorMessage}`);
          return {
            type: "error",
            error: errorMessage,
            toolName,
          };
        }
      } else {
        // Denied
        const feedback = state.approvalResult.feedback || "No reason provided";
        console.log(`[DangerousTool] ${toolName} denied: ${feedback}`);
        return {
          type: "rejected",
          error: `Tool execution denied: ${feedback}`,
        };
      }
    }

    // Step 3: No approval yet - request it by setting pendingApproval
    console.log(`[DangerousTool] ${toolName} requesting HITL approval...`);
    const reason = (toolInput as Record<string, unknown>).reason as string | undefined;

    return {
      type: "pending",
      pendingApproval: {
        requestId: randomUUID(),
        toolName,
        toolInput: toolInput as Record<string, unknown>,
        reason: reason || `Executing ${toolName} requires human approval`,
        riskLevel,
        createdAt: new Date().toISOString(),
      },
    };
  };
}

/**
 * Helper to check if a result requires HITL approval.
 */
export function isPendingApproval(result: DangerousToolResult): result is { type: "pending"; pendingApproval: PendingApproval } {
  return result.type === "pending";
}

/**
 * Helper to check if a result is successful.
 */
export function isSuccessResult(result: DangerousToolResult): result is { type: "success"; result: unknown } {
  return result.type === "success";
}

/**
 * Helper to check if a result is an error (validation failure or execution error).
 */
export function isErrorResult(result: DangerousToolResult): result is { type: "error"; error: string; toolName: string } {
  return result.type === "error";
}

/**
 * Helper to check if a result was rejected by human.
 */
export function isRejectedResult(result: DangerousToolResult): result is { type: "rejected"; error: string } {
  return result.type === "rejected";
}

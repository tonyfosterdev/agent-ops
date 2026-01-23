/**
 * Shell Execute Tool with HITL (Human-in-the-Loop) Approval.
 *
 * This tool executes shell commands but requires human approval before execution.
 * It uses defense-in-depth by validating commands against an allowlist BEFORE
 * sending them for HITL approval.
 *
 * Security layers:
 * 1. Command validation (allowlist + blocked patterns) - blocks dangerous commands
 * 2. HITL approval - human must approve before execution
 * 3. Timeout and output limits - prevents runaway processes
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { execSync } from "child_process";
import { validateCommand, type ValidationResult } from "../../tools/security";

/**
 * Default workspace root directory.
 * Uses WORK_DIR environment variable (set in docker-compose.yaml) with /workspace fallback.
 */
const WORKSPACE_ROOT = process.env.WORK_DIR || "/workspace";

/**
 * Maximum output size in bytes (1MB).
 */
const MAX_OUTPUT_SIZE = 1024 * 1024;

/**
 * Maximum output length to return (truncated for large outputs).
 */
const MAX_OUTPUT_LENGTH = 10000;

/**
 * Default timeout in seconds.
 */
const DEFAULT_TIMEOUT_SECONDS = 30;

/**
 * Shell execute tool input schema.
 */
export const shellExecuteInputSchema = z.object({
  command: z.string().describe("The shell command to execute"),
  reason: z.string().describe("Why this command needs to be run (shown in approval request)"),
  workingDirectory: z.string().optional().describe("Working directory for command execution (defaults to workspace root)"),
  timeout: z.number().optional().describe("Timeout in seconds (default: 30, max: 300)"),
});

export type ShellExecuteInput = z.infer<typeof shellExecuteInputSchema>;

/**
 * Shell execution result.
 */
export interface ShellExecuteResult {
  success: boolean;
  command: string;
  workingDirectory: string;
  output?: string;
  error?: string;
  stderr?: string;
  exitCode?: number;
  truncated?: boolean;
}

/**
 * Validate shell command input.
 * This is called BEFORE HITL approval to block obviously dangerous commands.
 *
 * @param input - The shell execute input to validate
 * @returns Validation result with reason if invalid
 */
export function validateShellCommand(input: ShellExecuteInput): ValidationResult {
  // Validate the command against the allowlist and blocked patterns
  const commandValidation = validateCommand(input.command);
  if (!commandValidation.valid) {
    return commandValidation;
  }

  // Validate timeout if provided
  if (input.timeout !== undefined) {
    if (input.timeout <= 0 || input.timeout > 300) {
      return {
        valid: false,
        reason: "Timeout must be between 1 and 300 seconds",
      };
    }
  }

  return { valid: true };
}

/**
 * Execute a shell command.
 * This should only be called AFTER HITL approval.
 *
 * @param input - The shell execute input
 * @returns Execution result with output or error
 */
export async function executeShellCommand(input: ShellExecuteInput): Promise<ShellExecuteResult> {
  const cwd = input.workingDirectory || WORKSPACE_ROOT;
  const timeoutSeconds = Math.min(input.timeout || DEFAULT_TIMEOUT_SECONDS, 300);
  const timeoutMs = timeoutSeconds * 1000;

  console.log(`[ShellExecute] Executing: ${input.command}`);
  console.log(`[ShellExecute] Working directory: ${cwd}`);
  console.log(`[ShellExecute] Timeout: ${timeoutSeconds}s`);

  try {
    const output = execSync(input.command, {
      cwd,
      timeout: timeoutMs,
      encoding: "utf-8",
      maxBuffer: MAX_OUTPUT_SIZE,
      // Capture both stdout and stderr
      stdio: ["pipe", "pipe", "pipe"],
    });

    const truncated = output.length > MAX_OUTPUT_LENGTH;
    const truncatedOutput = truncated ? output.slice(0, MAX_OUTPUT_LENGTH) : output;

    console.log(`[ShellExecute] Success, output length: ${output.length}`);

    return {
      success: true,
      command: input.command,
      workingDirectory: cwd,
      output: truncatedOutput,
      truncated,
    };
  } catch (error) {
    const execError = error as {
      message?: string;
      stderr?: string | Buffer;
      stdout?: string | Buffer;
      status?: number;
      signal?: string;
    };

    console.error(`[ShellExecute] Failed: ${execError.message}`);

    // Handle different error types
    let errorMessage = execError.message || "Unknown error";
    let stderr = "";

    if (execError.stderr) {
      stderr = typeof execError.stderr === "string"
        ? execError.stderr
        : execError.stderr.toString("utf-8");
      stderr = stderr.slice(0, MAX_OUTPUT_LENGTH / 2); // Limit stderr length
    }

    // Check for timeout
    if (execError.signal === "SIGTERM" || errorMessage.includes("ETIMEDOUT")) {
      errorMessage = `Command timed out after ${timeoutSeconds} seconds`;
    }

    return {
      success: false,
      command: input.command,
      workingDirectory: cwd,
      error: errorMessage,
      stderr: stderr || undefined,
      exitCode: execError.status,
    };
  }
}

/**
 * LangChain tool definition for requesting shell command execution.
 *
 * This tool does NOT execute the command directly. Instead, it:
 * 1. Validates the command against security rules
 * 2. Returns an "approval_needed" response that triggers HITL flow
 *
 * The actual execution happens after human approval in the agent node.
 */
export const shellCommandRequestTool = tool(
  async (input: ShellExecuteInput): Promise<string> => {
    // Step 1: Validate the command (defense-in-depth)
    const validation = validateShellCommand(input);
    if (!validation.valid) {
      return JSON.stringify({
        type: "validation_error",
        error: validation.reason,
        command: input.command,
      });
    }

    // Step 2: Return approval request (not executing yet!)
    // The agent node will process this and set pendingApproval
    return JSON.stringify({
      type: "approval_needed",
      command: input.command,
      reason: input.reason,
      workingDirectory: input.workingDirectory || WORKSPACE_ROOT,
      timeout: input.timeout || DEFAULT_TIMEOUT_SECONDS,
    });
  },
  {
    name: "shell_command_execute",
    description:
      "Execute a shell command. REQUIRES HUMAN APPROVAL before execution. " +
      "Only commands from the allowlist (ls, cat, npm, git, docker, etc.) are permitted. " +
      "Dangerous patterns like 'rm -rf /' are blocked. " +
      "Provide a clear reason explaining why the command needs to run.",
    schema: shellExecuteInputSchema,
  }
);

/**
 * Type guard to check if a tool result is an approval request.
 */
export function isApprovalNeeded(result: unknown): result is {
  type: "approval_needed";
  command: string;
  reason: string;
  workingDirectory: string;
  timeout: number;
} {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as Record<string, unknown>).type === "approval_needed"
  );
}

/**
 * Type guard to check if a tool result is a validation error.
 */
export function isValidationError(result: unknown): result is {
  type: "validation_error";
  error: string;
  command: string;
} {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as Record<string, unknown>).type === "validation_error"
  );
}

/**
 * All shell tools as an array for convenient registration.
 */
export const shellTools = [shellCommandRequestTool];

/**
 * Write File Tool with HITL (Human-in-the-Loop) Approval.
 *
 * This tool writes files but requires human approval before execution.
 * It uses defense-in-depth by validating paths against the workspace
 * allowlist BEFORE sending them for HITL approval.
 *
 * Security layers:
 * 1. Path validation (workspace root + sensitive pattern check) - blocks dangerous paths
 * 2. HITL approval - human must approve before execution
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { validatePath } from "../../tools/security";

/**
 * Write file tool input schema.
 */
export const writeFileInputSchema = z.object({
  path: z.string().describe("Absolute path to the file to write"),
  content: z.string().describe("Content to write to the file"),
  reason: z.string().describe("Why this file needs to be written (shown in approval request)"),
  createDirectories: z.boolean().optional().default(false).describe("Create parent directories if they do not exist (default: false)"),
});

export type WriteFileInput = z.infer<typeof writeFileInputSchema>;

/**
 * Write file execution result.
 */
export interface WriteFileResult {
  success: boolean;
  path: string;
  size?: number;
  created?: boolean;
  error?: string;
  hint?: string;
}

/**
 * Execute a write file operation.
 * This should only be called AFTER HITL approval.
 *
 * @param input - The write file input
 * @returns Execution result with file info or error
 */
export async function executeWriteFile(input: WriteFileInput): Promise<WriteFileResult> {
  const filePath = input.path;

  console.log(`[WriteFile] Writing: ${filePath}`);
  console.log(`[WriteFile] Content length: ${input.content.length}`);
  console.log(`[WriteFile] Create directories: ${input.createDirectories}`);

  try {
    // Check if file exists (for reporting created vs overwritten)
    let fileExisted = false;
    try {
      await fs.stat(filePath);
      fileExisted = true;
    } catch {
      // File doesn't exist, which is fine
    }

    // Create parent directories if requested
    if (input.createDirectories) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
    }

    // Check if parent directory exists
    const parentDir = path.dirname(filePath);
    try {
      await fs.access(parentDir);
    } catch {
      return {
        success: false,
        error: "Parent directory does not exist",
        path: filePath,
        hint: "Set createDirectories: true to create parent directories automatically",
      };
    }

    await fs.writeFile(filePath, input.content, "utf-8");

    const stats = await fs.stat(filePath);

    console.log(`[WriteFile] Success, size: ${stats.size}, created: ${!fileExisted}`);

    return {
      success: true,
      path: filePath,
      size: stats.size,
      created: !fileExisted,
    };
  } catch (err) {
    const error = err as NodeJS.ErrnoException;

    console.error(`[WriteFile] Failed: ${error.message}`);

    if (error.code === "EACCES") {
      return {
        success: false,
        error: "Permission denied",
        path: filePath,
      };
    }
    if (error.code === "ENOENT") {
      return {
        success: false,
        error: "Parent directory does not exist",
        path: filePath,
        hint: "Set createDirectories: true to create parent directories automatically",
      };
    }

    return {
      success: false,
      error: `Failed to write file: ${error.message}`,
      path: filePath,
    };
  }
}

/**
 * LangChain tool definition for requesting file write.
 *
 * This tool does NOT write the file directly. Instead, it:
 * 1. Validates the path against security rules
 * 2. Returns an "approval_needed" response that triggers HITL flow
 *
 * The actual write happens after human approval in the agent node.
 */
export const writeFileRequestTool = tool(
  async (input: WriteFileInput): Promise<string> => {
    // Step 1: Validate the path (defense-in-depth)
    const pathValidation = validatePath(input.path);
    if (!pathValidation.valid) {
      return JSON.stringify({
        type: "validation_error",
        error: pathValidation.reason,
        path: input.path,
      });
    }

    // Step 2: Return approval request (not writing yet!)
    // The agent node will process this and set pendingApproval
    return JSON.stringify({
      type: "write_approval_needed",
      path: pathValidation.resolved,
      content: input.content,
      reason: input.reason,
      createDirectories: input.createDirectories ?? false,
    });
  },
  {
    name: "write_file_request",
    description:
      "Write content to a file. REQUIRES HUMAN APPROVAL before execution. " +
      "The file will be created if it does not exist, or overwritten if it does. " +
      "Path must be within the workspace directory. " +
      "Provide a clear reason explaining why this file needs to be written.",
    schema: writeFileInputSchema,
  }
);

/**
 * Type guard to check if a tool result is a write file approval request.
 */
export function isWriteApprovalNeeded(result: unknown): result is {
  type: "write_approval_needed";
  path: string;
  content: string;
  reason: string;
  createDirectories: boolean;
} {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as Record<string, unknown>).type === "write_approval_needed"
  );
}

/**
 * All write file tools as an array for convenient registration.
 */
export const writeFileTools = [writeFileRequestTool];

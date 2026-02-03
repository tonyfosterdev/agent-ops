/**
 * Docker Compose Restart Tool with HITL (Human-in-the-Loop) Approval.
 *
 * This tool restarts Docker Compose services but requires human approval
 * before execution. It uses defense-in-depth by validating service names
 * against an allowlist BEFORE sending them for HITL approval.
 *
 * Security layers:
 * 1. Service allowlist validation - blocks unauthorized services
 * 2. HITL approval - human must approve before execution
 * 3. Post-restart health check - verifies service is running
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { execSync } from "node:child_process";
import {
  validateServiceRestart,
  ALLOWED_SERVICES,
  getComposeFilePath,
  getComposeProjectName,
} from "../../tools/security";

/**
 * Maximum number of lines to return from docker output.
 */
const MAX_OUTPUT_LINES = 100;

/**
 * Truncate output to the last N lines.
 */
function truncateOutput(output: string, maxLines: number = MAX_OUTPUT_LINES): string {
  const lines = output.split("\n");
  if (lines.length <= maxLines) {
    return output;
  }

  const truncatedLines = lines.slice(-maxLines);
  const droppedCount = lines.length - maxLines;
  return `[... ${droppedCount} lines truncated ...]\n${truncatedLines.join("\n")}`;
}

/**
 * Docker restart tool input schema.
 */
export const dockerRestartInputSchema = z.object({
  service: z
    .enum(ALLOWED_SERVICES)
    .describe("The service to restart (store-api, warehouse-alpha, warehouse-beta, bookstore-ui)"),
  reason: z.string().describe("Why this service needs to be restarted (shown in approval request)"),
});

export type DockerRestartInput = z.infer<typeof dockerRestartInputSchema>;

/**
 * Docker restart execution result.
 */
export interface DockerRestartResult {
  success: boolean;
  service: string;
  containerStatus?: string;
  output?: string;
  error?: string;
  healthError?: string;
  message?: string;
  stderr?: string;
  stdout?: string;
  exitCode?: number;
}

/**
 * Execute a docker compose restart.
 * This should only be called AFTER HITL approval.
 *
 * @param input - The docker restart input
 * @returns Execution result with container status or error
 */
export async function executeDockerRestart(input: DockerRestartInput): Promise<DockerRestartResult> {
  const { service, reason } = input;
  const composeFile = getComposeFilePath();
  const projectName = getComposeProjectName();

  console.log(`[DockerRestart] Restarting service: ${service}`);
  console.log(`[DockerRestart] Reason: ${reason}`);
  console.log(`[DockerRestart] Compose file: ${composeFile}`);
  console.log(`[DockerRestart] Project name: ${projectName}`);

  try {
    const command = `docker compose -p "${projectName}" -f "${composeFile}" up -d --build --force-recreate --no-deps "${service}"`;

    const rawOutput = execSync(command, {
      encoding: "utf-8",
      timeout: 300000, // 5 minute timeout for build
      maxBuffer: 50 * 1024 * 1024, // 50MB buffer for build output
    });

    // Truncate output to prevent overwhelming the LLM
    const output = truncateOutput(rawOutput);

    // Check if service is actually running after restart
    const health = checkServiceHealth(service, projectName, composeFile);

    if (!health.running) {
      console.error(`[DockerRestart] Service failed to start: ${health.status}`);
      return {
        success: false,
        error: "Service failed to start after restart",
        service,
        containerStatus: health.status,
        healthError: health.error,
        output,
      };
    }

    console.log(`[DockerRestart] Success, status: ${health.status}`);

    return {
      success: true,
      service,
      containerStatus: health.status,
      message: `Service ${service} restarted and running`,
      output,
    };
  } catch (err) {
    const error = err as Error & {
      status?: number;
      stderr?: string;
      stdout?: string;
    };

    console.error(`[DockerRestart] Failed: ${error.message}`);

    // Truncate error output as well
    const stderr = error.stderr ? truncateOutput(error.stderr) : undefined;
    const stdout = error.stdout ? truncateOutput(error.stdout) : undefined;

    return {
      success: false,
      error: "Docker compose restart failed",
      message: error.message,
      exitCode: error.status,
      stderr,
      stdout,
      service,
    };
  }
}

/**
 * Check if a service is running and healthy after restart.
 */
function checkServiceHealth(
  serviceName: string,
  projectName: string,
  composeFile: string
): { running: boolean; status: string; error?: string } {
  try {
    const output = execSync(
      `docker compose -p "${projectName}" -f "${composeFile}" ps --format json "${serviceName}"`,
      {
        encoding: "utf-8",
        timeout: 10000,
      }
    );

    const lines = output.trim().split("\n").filter(Boolean);
    if (lines.length === 0) {
      return { running: false, status: "not found" };
    }

    const container = JSON.parse(lines[0]);
    const state = container.State?.toLowerCase() || "unknown";
    const isRunning = state === "running";

    return {
      running: isRunning,
      status: state,
    };
  } catch (err) {
    const error = err as Error;
    return {
      running: false,
      status: "error",
      error: error.message,
    };
  }
}

/**
 * LangChain tool definition for requesting docker compose restart.
 *
 * This tool does NOT restart the service directly. Instead, it:
 * 1. Validates the service name against security rules
 * 2. Returns an "approval_needed" response that triggers HITL flow
 *
 * The actual restart happens after human approval in the agent node.
 */
export const dockerRestartRequestTool = tool(
  async (input: DockerRestartInput): Promise<string> => {
    // Step 1: Validate the service (defense-in-depth)
    const validation = validateServiceRestart(input.service);
    if (!validation.valid) {
      return JSON.stringify({
        type: "validation_error",
        error: validation.reason,
        service: input.service,
      });
    }

    // Step 2: Return approval request (not restarting yet!)
    // The agent node will process this and set pendingApproval
    return JSON.stringify({
      type: "docker_restart_approval_needed",
      service: input.service,
      reason: input.reason,
    });
  },
  {
    name: "docker_compose_restart_request",
    description:
      "Restart a Docker Compose service with rebuild. REQUIRES HUMAN APPROVAL before execution. " +
      "Use this after making code changes to apply them. " +
      "Only specific services are allowed: store-api, warehouse-alpha, warehouse-beta, bookstore-ui. " +
      "Provide a clear reason explaining why this service needs to be restarted.",
    schema: dockerRestartInputSchema,
  }
);

/**
 * Type guard to check if a tool result is a docker restart approval request.
 */
export function isDockerRestartApprovalNeeded(result: unknown): result is {
  type: "docker_restart_approval_needed";
  service: string;
  reason: string;
} {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as Record<string, unknown>).type === "docker_restart_approval_needed"
  );
}

/**
 * All docker restart tools as an array for convenient registration.
 */
export const dockerRestartTools = [dockerRestartRequestTool];

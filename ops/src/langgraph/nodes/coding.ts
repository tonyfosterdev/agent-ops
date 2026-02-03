/**
 * Coding Agent Node for LangGraph.
 *
 * This agent specializes in code analysis, debugging, and repairs.
 * Includes dangerous tool execution with HITL (Human-in-the-Loop) approval.
 *
 * HITL Flow:
 * 1. Agent calls shell_command_execute tool
 * 2. Tool validates and returns "approval_needed"
 * 3. Node sets pendingApproval state, graph routes to hitl-approval
 * 4. After human approval, graph returns to this node
 * 5. Node checks approvalResult and executes/rejects command
 */

import { ChatAnthropic } from "@langchain/anthropic";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import { randomUUID } from "crypto";
import type { AgentStateType, PendingApproval } from "../state";
import {
  readFileTool,
  findFilesTool,
  searchCodeTool,
  completeTaskTool,
  isCompletionResult,
  shellCommandRequestTool,
  isApprovalNeeded,
  executeShellCommand,
  type ShellExecuteInput,
  writeFileRequestTool,
  isWriteApprovalNeeded,
  executeWriteFile,
  type WriteFileInput,
  dockerRestartRequestTool,
  isDockerRestartApprovalNeeded,
  executeDockerRestart,
  type DockerRestartInput,
} from "../tools";
import { codingSystemPrompt } from "../../prompts/codingPrompt";

/**
 * Lazy-initialized model for coding tasks.
 * Using Claude Sonnet for good balance of capability and speed.
 */
let _codingModel: ChatAnthropic | null = null;

function getCodingModel(): ChatAnthropic {
  if (!_codingModel) {
    _codingModel = new ChatAnthropic({
      model: "claude-sonnet-4-20250514",
      maxTokens: 4096,
    });
  }
  return _codingModel;
}

/**
 * Tools available to the coding agent.
 * Includes both safe (read-only) and dangerous (HITL required) tools.
 */
const tools = [
  readFileTool,
  findFilesTool,
  searchCodeTool,
  completeTaskTool,
  shellCommandRequestTool, // Requires HITL approval
  writeFileRequestTool, // Requires HITL approval
  dockerRestartRequestTool, // Requires HITL approval
];

/**
 * Create the ReAct agent for coding tasks.
 *
 * The agent is created fresh each time to allow for dynamic system prompts
 * based on state (e.g., including log findings context).
 */
function createCodingAgent(logFindings: unknown | null) {
  const systemPrompt = codingSystemPrompt({ logFindings });

  return createReactAgent({
    llm: getCodingModel(),
    tools,
    messageModifier: systemPrompt,
  });
}

/**
 * Coding Agent Node function for the StateGraph.
 *
 * This node:
 * 1. Checks for pending HITL approval result and executes if approved
 * 2. Creates a ReAct agent with coding tools
 * 3. Passes log findings context if available
 * 4. Invokes the agent with current messages
 * 5. Processes tool results to extract state updates
 * 6. Detects HITL approval requests and sets pendingApproval
 */
export async function codingAgentNode(
  state: AgentStateType
): Promise<Partial<AgentStateType>> {
  // Check if we're resuming after HITL approval
  if (state.approvalResult) {
    return handleApprovalResult(state);
  }

  // Create agent with log findings context
  const agent = createCodingAgent(state.logFindings);

  // Invoke the agent with current messages
  const result = await agent.invoke({ messages: state.messages });

  // Start building state updates
  const stateUpdate: Partial<AgentStateType> = {
    messages: result.messages,
    currentAgent: "coding",
    // Reset loop detection counter - agent ran successfully
    iterWithoutProgress: 0,
  };

  // Process tool results to extract state changes
  for (const message of result.messages) {
    if (message instanceof ToolMessage) {
      try {
        const content =
          typeof message.content === "string"
            ? JSON.parse(message.content)
            : message.content;

        // Check for completion signal
        if (isCompletionResult(content)) {
          stateUpdate.complete = true;
          stateUpdate.completionType = "agent_completed";
          stateUpdate.taskSummary = content.taskSummary;
        }

        // Check for HITL approval request (shell command)
        if (isApprovalNeeded(content)) {
          console.log(`[Coding] Shell command requires approval: ${content.command}`);
          stateUpdate.pendingApproval = {
            requestId: randomUUID(),
            toolName: "shell_command_execute",
            toolInput: {
              command: content.command,
              reason: content.reason,
              workingDirectory: content.workingDirectory,
              timeout: content.timeout,
            },
            reason: content.reason,
            riskLevel: "high",
            createdAt: new Date().toISOString(),
          };
        }

        // Check for HITL approval request (write file)
        if (isWriteApprovalNeeded(content)) {
          console.log(`[Coding] Write file requires approval: ${content.path}`);
          stateUpdate.pendingApproval = {
            requestId: randomUUID(),
            toolName: "write_file",
            toolInput: {
              path: content.path,
              content: content.content,
              reason: content.reason,
              createDirectories: content.createDirectories,
            },
            reason: content.reason,
            riskLevel: "medium",
            createdAt: new Date().toISOString(),
          };
        }

        // Check for HITL approval request (docker restart)
        if (isDockerRestartApprovalNeeded(content)) {
          console.log(`[Coding] Docker restart requires approval: ${content.service}`);
          stateUpdate.pendingApproval = {
            requestId: randomUUID(),
            toolName: "docker_compose_restart",
            toolInput: {
              service: content.service,
              reason: content.reason,
            },
            reason: content.reason,
            riskLevel: "high",
            createdAt: new Date().toISOString(),
          };
        }
      } catch {
        // Not JSON or not a state-changing tool result
        continue;
      }
    }
  }

  return stateUpdate;
}

/**
 * Handle the result of HITL approval.
 *
 * If approved, executes the pending shell command.
 * If denied, returns a rejection message.
 */
async function handleApprovalResult(
  state: AgentStateType
): Promise<Partial<AgentStateType>> {
  const { approvalResult } = state;

  // Get the pending approval info from the last message context
  // We need to find the original shell command request
  const lastPendingApproval = findLastPendingApprovalFromMessages(state);

  if (!approvalResult) {
    console.log("[Coding] No approval result found");
    return {
      currentAgent: "coding",
      approvalResult: null,
    };
  }

  if (approvalResult.approved) {
    const toolName = lastPendingApproval?.toolName;
    console.log(`[Coding] Approval granted, executing ${toolName}...`);

    let resultMessage: string;

    if (toolName === "write_file") {
      const toolInput = lastPendingApproval?.toolInput as WriteFileInput | undefined;
      if (!toolInput?.path) {
        console.error("[Coding] No pending write file input found");
        return {
          messages: [new AIMessage("Error: Approval received but no pending write file input found.")],
          currentAgent: "coding",
          approvalResult: null,
        };
      }
      const result = await executeWriteFile(toolInput);
      resultMessage = result.success
        ? `File written successfully: ${result.path} (${result.size} bytes, ${result.created ? "created" : "overwritten"})`
        : `File write failed: ${result.error}${result.hint ? `\nHint: ${result.hint}` : ""}`;
      console.log(`[Coding] Write file execution: ${result.success ? "SUCCESS" : "FAILED"}`);
    } else if (toolName === "docker_compose_restart") {
      const toolInput = lastPendingApproval?.toolInput as DockerRestartInput | undefined;
      if (!toolInput?.service) {
        console.error("[Coding] No pending docker restart input found");
        return {
          messages: [new AIMessage("Error: Approval received but no pending docker restart input found.")],
          currentAgent: "coding",
          approvalResult: null,
        };
      }
      const result = await executeDockerRestart(toolInput);
      resultMessage = result.success
        ? `Service ${result.service} restarted successfully (status: ${result.containerStatus})\n${result.output ? `\`\`\`\n${result.output}\n\`\`\`` : ""}`
        : `Docker restart failed: ${result.error}${result.stderr ? `\nStderr: ${result.stderr}` : ""}`;
      console.log(`[Coding] Docker restart execution: ${result.success ? "SUCCESS" : "FAILED"}`);
    } else {
      // Default: shell command execution
      const toolInput = lastPendingApproval?.toolInput as ShellExecuteInput | undefined;
      if (!toolInput?.command) {
        console.error("[Coding] No pending command found to execute");
        return {
          messages: [new AIMessage("Error: Approval received but no pending command found to execute.")],
          currentAgent: "coding",
          approvalResult: null,
        };
      }
      const result = await executeShellCommand(toolInput);
      resultMessage = result.success
        ? `Command executed successfully:\n\`\`\`\n${result.output || "(no output)"}\n\`\`\``
        : `Command failed:\n${result.error}${result.stderr ? `\nStderr: ${result.stderr}` : ""}`;
      console.log(`[Coding] Shell command execution: ${result.success ? "SUCCESS" : "FAILED"}`);
    }

    return {
      messages: [new AIMessage(resultMessage)],
      currentAgent: "coding",
      approvalResult: null, // Clear for next iteration
    };
  } else {
    // Denied
    const feedback = approvalResult.feedback || "No reason provided";
    console.log(`[Coding] Approval denied: ${feedback}`);

    return {
      messages: [
        new AIMessage(
          `Shell command execution was denied by human reviewer: ${feedback}`
        ),
      ],
      currentAgent: "coding",
      approvalResult: null, // Clear for next iteration
    };
  }
}

/**
 * Find the last pending approval from message history.
 *
 * This looks through recent tool messages to find the approval_needed response
 * that triggered the HITL flow.
 */
function findLastPendingApprovalFromMessages(
  state: AgentStateType
): PendingApproval | null {
  // First, check if we have it stored in state (set before HITL)
  // Note: pendingApproval is cleared by HITL node, so we need to reconstruct
  // from the last tool message with approval_needed

  // Search backwards through messages for the last approval-needed tool result
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const message = state.messages[i];
    if (message instanceof ToolMessage) {
      try {
        const content =
          typeof message.content === "string"
            ? JSON.parse(message.content)
            : message.content;

        if (isApprovalNeeded(content)) {
          return {
            requestId: randomUUID(),
            toolName: "shell_command_execute",
            toolInput: {
              command: content.command,
              reason: content.reason,
              workingDirectory: content.workingDirectory,
              timeout: content.timeout,
            },
            reason: content.reason,
            riskLevel: "high",
            createdAt: new Date().toISOString(),
          };
        }

        if (isWriteApprovalNeeded(content)) {
          return {
            requestId: randomUUID(),
            toolName: "write_file",
            toolInput: {
              path: content.path,
              content: content.content,
              reason: content.reason,
              createDirectories: content.createDirectories,
            },
            reason: content.reason,
            riskLevel: "medium",
            createdAt: new Date().toISOString(),
          };
        }

        if (isDockerRestartApprovalNeeded(content)) {
          return {
            requestId: randomUUID(),
            toolName: "docker_compose_restart",
            toolInput: {
              service: content.service,
              reason: content.reason,
            },
            reason: content.reason,
            riskLevel: "high",
            createdAt: new Date().toISOString(),
          };
        }
      } catch {
        continue;
      }
    }
  }

  return null;
}

/**
 * Export the node and related utilities.
 */
export { createCodingAgent };

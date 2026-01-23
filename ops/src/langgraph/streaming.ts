/**
 * LangGraph Streaming Handler for AgentOps.
 *
 * This module provides message-level SSE streaming for agent responses.
 * Events are emitted for complete messages, tool calls, agent switches,
 * and HITL requests - NOT token-by-token deltas.
 *
 * Event Types:
 * - run.started: Agent run begins
 * - agent.switched: Router changed active agent
 * - message.complete: Full assistant message ready
 * - tool.called: Tool was invoked (with result)
 * - hitl.requested: Approval needed for dangerous operation
 * - hitl.resolved: Approval was given or denied
 * - run.completed: Agent run finished successfully
 * - run.failed: Agent run failed with error
 */

import { createAgentGraph } from "./graph";
import { HumanMessage, AIMessage, ToolMessage, BaseMessage } from "@langchain/core/messages";
import { randomUUID } from "crypto";

/**
 * Stream event structure for SSE.
 */
export interface StreamEvent {
  event: string;
  data: unknown;
  timestamp: number;
  sequenceNumber: number;
  id: string;
}

/**
 * Data payload for run.started event.
 */
export interface RunStartedData {
  runId: string;
  threadId: string;
  userId: string;
}

/**
 * Data payload for agent.switched event.
 */
export interface AgentSwitchedData {
  previousAgent: string | null;
  currentAgent: string;
  reason: "router_decision" | "continuation";
}

/**
 * Data payload for message.complete event.
 */
export interface MessageCompleteData {
  messageId: string;
  role: "assistant";
  content: string;
  agentName: string | null;
}

/**
 * Data payload for tool.called event.
 */
export interface ToolCalledData {
  toolCallId: string;
  toolName: string;
  toolInput?: Record<string, unknown>;
  toolResult?: string;
  agentName: string | null;
}

/**
 * Data payload for hitl.requested event.
 */
export interface HitlRequestedData {
  requestId: string;
  runId: string;
  threadId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  reason: string;
  riskLevel: string;
  expiresAt: string;
}

/**
 * Data payload for hitl.resolved event.
 */
export interface HitlResolvedData {
  runId: string;
  threadId: string;
  approved: boolean;
  feedback?: string;
}

/**
 * Data payload for run.completed event.
 */
export interface RunCompletedData {
  runId: string;
  threadId: string;
  agentName: string | null;
}

/**
 * Data payload for run.failed event.
 */
export interface RunFailedData {
  runId: string;
  threadId: string;
  error: string;
  stack?: string;
}

/**
 * Helper to check if a message is an AIMessage.
 */
function isAIMessage(msg: BaseMessage): msg is AIMessage {
  return msg instanceof AIMessage || msg._getType?.() === "ai";
}

/**
 * Helper to check if a message is a ToolMessage.
 */
function isToolMessage(msg: BaseMessage): msg is ToolMessage {
  return msg instanceof ToolMessage || msg._getType?.() === "tool";
}

/**
 * Stream agent response with message-level SSE events.
 *
 * Uses graph.stream() with streamMode: "updates" to get node-level updates.
 * Each update contains the output from a single node execution.
 *
 * @param userMessage - The user's message content
 * @param threadId - Thread ID for conversation persistence
 * @param userId - User identifier
 * @yields StreamEvent objects for SSE transmission
 */
export async function* streamAgentResponse(
  userMessage: string,
  threadId: string,
  userId: string
): AsyncGenerator<StreamEvent> {
  const graph = await createAgentGraph();
  const runId = randomUUID();
  let sequenceNumber = 0;
  let previousAgent: string | null = null;

  const config = {
    configurable: { thread_id: threadId },
    streamMode: "updates" as const,
  };

  /**
   * Helper to emit a stream event.
   */
  const emit = (event: string, data: unknown): StreamEvent => ({
    event,
    data,
    timestamp: Date.now(),
    sequenceNumber: sequenceNumber++,
    id: randomUUID(),
  });

  // Emit run.started
  yield emit("run.started", {
    runId,
    threadId,
    userId,
  } satisfies RunStartedData);

  try {
    const stream = await graph.stream(
      {
        messages: [new HumanMessage(userMessage)],
        threadId,
        userId,
        runId,
      },
      config
    );

    for await (const update of stream) {
      // update is { [nodeName]: nodeOutput }
      for (const [nodeName, output] of Object.entries(update)) {
        const nodeOutput = output as Record<string, unknown>;

        // Detect agent switch
        if (nodeOutput.currentAgent && nodeOutput.currentAgent !== previousAgent) {
          yield emit("agent.switched", {
            previousAgent,
            currentAgent: nodeOutput.currentAgent as string,
            reason: nodeName === "router" ? "router_decision" : "continuation",
          } satisfies AgentSwitchedData);
          previousAgent = nodeOutput.currentAgent as string;
        }

        // Emit complete messages (not deltas)
        if (nodeOutput.messages && Array.isArray(nodeOutput.messages)) {
          for (const msg of nodeOutput.messages as BaseMessage[]) {
            if (isAIMessage(msg)) {
              // Check if this is a tool call message
              const toolCalls = msg.tool_calls || (msg.additional_kwargs as Record<string, unknown>)?.tool_calls;
              if (toolCalls && Array.isArray(toolCalls) && toolCalls.length > 0) {
                for (const toolCall of toolCalls) {
                  yield emit("tool.called", {
                    toolCallId: toolCall.id,
                    toolName: toolCall.name,
                    toolInput: toolCall.args,
                    agentName: previousAgent,
                  } satisfies ToolCalledData);
                }
              } else {
                // Regular assistant message
                yield emit("message.complete", {
                  messageId: msg.id || randomUUID(),
                  role: "assistant",
                  content:
                    typeof msg.content === "string"
                      ? msg.content
                      : JSON.stringify(msg.content),
                  agentName: previousAgent,
                } satisfies MessageCompleteData);
              }
            } else if (isToolMessage(msg)) {
              // Tool result message
              yield emit("tool.called", {
                toolCallId: msg.tool_call_id,
                toolName: msg.name || "unknown",
                toolResult:
                  typeof msg.content === "string"
                    ? msg.content
                    : JSON.stringify(msg.content),
                agentName: previousAgent,
              } satisfies ToolCalledData);
            }
          }
        }

        // Check for HITL interrupt
        if (nodeOutput.pendingApproval) {
          const pending = nodeOutput.pendingApproval as {
            requestId: string;
            toolName: string;
            toolInput: Record<string, unknown>;
            reason: string;
            riskLevel: string;
          };
          yield emit("hitl.requested", {
            requestId: pending.requestId,
            runId,
            threadId,
            toolName: pending.toolName,
            toolInput: pending.toolInput,
            reason: pending.reason,
            riskLevel: pending.riskLevel,
            expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(), // 4 hours
          } satisfies HitlRequestedData);
        }

        // Check for HITL resolution
        if (nodeOutput.approvalResult) {
          const result = nodeOutput.approvalResult as {
            approved: boolean;
            feedback?: string;
          };
          yield emit("hitl.resolved", {
            runId,
            threadId,
            approved: result.approved,
            feedback: result.feedback,
          } satisfies HitlResolvedData);
        }
      }
    }

    yield emit("run.completed", {
      runId,
      threadId,
      agentName: previousAgent,
    } satisfies RunCompletedData);
  } catch (error: unknown) {
    const err = error as Error;
    yield emit("run.failed", {
      runId,
      threadId,
      error: err.message,
      stack: process.env.NODE_ENV === "development" ? err.stack : undefined,
    } satisfies RunFailedData);
  }
}

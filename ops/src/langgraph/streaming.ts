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
import { trace, context, SpanStatusCode, type Span } from "@opentelemetry/api";
import { OTelCallbackHandler } from "./otel-callback";
import { syncToHistory, ensureThread } from "./history-sync";

const tracer = trace.getTracer("langgraph");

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
  let eventCount = 0;

  // Create callback handler for LangChain-level tracing (LLM, tool, chain spans)
  const otelCallback = new OTelCallbackHandler(threadId, userId);

  const config = {
    configurable: { thread_id: threadId },
    streamMode: "updates" as const,
    callbacks: [otelCallback],
  };

  /**
   * Helper to emit a stream event.
   */
  const emit = (event: string, data: unknown): StreamEvent => {
    eventCount++;
    return {
      event,
      data,
      timestamp: Date.now(),
      sequenceNumber: sequenceNumber++,
      id: randomUUID(),
    };
  };

  // Start the top-level run span
  const runSpan = tracer.startSpan("langgraph.run", {
    attributes: {
      "langgraph.thread_id": threadId,
      "langgraph.user_id": userId,
      "langgraph.run_id": runId,
    },
  });
  const runCtx = trace.setSpan(context.active(), runSpan);

  // Track current node span for approximate node execution duration
  let currentNodeSpan: Span | null = null;

  /**
   * End the current node span if one is active.
   */
  const endCurrentNodeSpan = (): void => {
    if (currentNodeSpan) {
      currentNodeSpan.setStatus({ code: SpanStatusCode.OK });
      currentNodeSpan.end();
      currentNodeSpan = null;
    }
  };

  // Ensure thread exists in historyAdapter for REST API access
  await ensureThread(threadId, userId);

  // Emit run.started
  yield emit("run.started", {
    runId,
    threadId,
    userId,
  } satisfies RunStartedData);

  // Track messages for history sync
  const collectedMessages: BaseMessage[] = [new HumanMessage(userMessage)];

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

        // End previous node span, start a new one for this node
        endCurrentNodeSpan();
        const outputKeys = Object.keys(nodeOutput).join(",");
        currentNodeSpan = tracer.startSpan(
          `langgraph.node.${nodeName}`,
          {
            attributes: {
              "langgraph.node.name": nodeName,
              "langgraph.node.output_keys": outputKeys,
            },
          },
          runCtx
        );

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
          // Collect messages for history sync
          collectedMessages.push(...(nodeOutput.messages as BaseMessage[]));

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

          // Record HITL request as span event on the run span
          runSpan.addEvent("hitl.requested", {
            "langgraph.hitl.tool_name": pending.toolName,
            "langgraph.hitl.risk_level": pending.riskLevel,
            "langgraph.hitl.request_id": pending.requestId,
          });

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

          // Record HITL resolution as span event on the run span
          runSpan.addEvent("hitl.resolved", {
            "langgraph.hitl.approved": result.approved,
          });

          yield emit("hitl.resolved", {
            runId,
            threadId,
            approved: result.approved,
            feedback: result.feedback,
          } satisfies HitlResolvedData);
        }
      }
    }

    // End final node span
    endCurrentNodeSpan();

    // Sync messages to history adapter for REST API access
    // This enables dashboard thread listing and message viewing
    try {
      const syncResult = await syncToHistory(threadId, userId, collectedMessages);
      runSpan.setAttributes({
        "langgraph.history_sync.synced": syncResult.synced,
        "langgraph.history_sync.skipped": syncResult.skipped,
      });
    } catch (syncError) {
      // Log but don't fail the run if history sync fails
      console.warn("[LangGraph] History sync failed:", syncError);
      runSpan.addEvent("history_sync_failed", {
        error: syncError instanceof Error ? syncError.message : String(syncError),
      });
    }

    // Set completion attributes on run span
    runSpan.setAttributes({
      "langgraph.event_count": eventCount,
      "langgraph.final_agent": previousAgent || "none",
    });
    runSpan.setStatus({ code: SpanStatusCode.OK });
    runSpan.end();
    otelCallback.flush();

    yield emit("run.completed", {
      runId,
      threadId,
      agentName: previousAgent,
    } satisfies RunCompletedData);
  } catch (error: unknown) {
    const err = error as Error;

    // End any active node span
    endCurrentNodeSpan();

    // Record error on run span
    runSpan.setAttributes({
      "langgraph.event_count": eventCount,
      "langgraph.final_agent": previousAgent || "none",
    });
    runSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    runSpan.recordException(err);
    runSpan.end();
    otelCallback.flush();

    yield emit("run.failed", {
      runId,
      threadId,
      error: err.message,
      stack: process.env.NODE_ENV === "development" ? err.stack : undefined,
    } satisfies RunFailedData);
  }
}

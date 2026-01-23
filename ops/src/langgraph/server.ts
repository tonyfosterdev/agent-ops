/**
 * LangGraph Server Routes for AgentOps.
 *
 * This module provides HTTP endpoints for LangGraph operations:
 * - POST /api/langgraph/chat - SSE streaming endpoint for chat
 * - POST /api/langgraph/approve - Resume with approval decision
 * - GET /api/langgraph/state/:threadId - Get thread state for debugging/UI
 *
 * These routes are mounted under the main server when USE_LANGGRAPH=true.
 */

import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { Command } from "@langchain/langgraph";
import { streamAgentResponse } from "./streaming";
import { createAgentGraph } from "./graph";
import { closeCheckpointer } from "./checkpointer";

/**
 * UUID v4 regex pattern for validation.
 */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidUUID(value: string): boolean {
  return typeof value === "string" && UUID_REGEX.test(value);
}

/**
 * Maximum message length (64KB).
 */
const MAX_MESSAGE_LENGTH = 65536;

function isValidMessage(value: string): { valid: boolean; reason?: string } {
  if (typeof value !== "string") {
    return { valid: false, reason: "message must be a string" };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { valid: false, reason: "message cannot be empty" };
  }
  if (value.length > MAX_MESSAGE_LENGTH) {
    return { valid: false, reason: `message exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters` };
  }
  return { valid: true };
}

/**
 * Create Hono app with LangGraph routes.
 */
const app = new Hono();

/**
 * SSE streaming endpoint for LangGraph chat.
 *
 * Request body:
 * - userMessage: { content: string } - The user's message
 * - threadId: string - Thread ID for conversation persistence
 * - userId: string - User identifier
 *
 * Response: Server-Sent Events stream with the following event types:
 * - run.started: Agent run begins
 * - agent.switched: Router changed active agent
 * - message.complete: Full assistant message ready
 * - tool.called: Tool was invoked (with result)
 * - hitl.requested: Approval needed for dangerous operation
 * - hitl.resolved: Approval was given or denied
 * - run.completed: Agent run finished successfully
 * - run.failed: Agent run failed with error
 */
app.post("/api/langgraph/chat", async (c) => {
  let body: {
    userMessage: { content: string };
    threadId: string;
    userId: string;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const { userMessage, threadId, userId } = body;

  // Validate userMessage
  if (!userMessage || !userMessage.content) {
    return c.json({ error: "userMessage with content is required" }, 400);
  }
  const messageValidation = isValidMessage(userMessage.content);
  if (!messageValidation.valid) {
    return c.json({ error: messageValidation.reason }, 400);
  }

  // Validate threadId
  if (!threadId) {
    return c.json({ error: "threadId is required" }, 400);
  }

  // Validate userId
  if (!userId) {
    return c.json({ error: "userId is required" }, 400);
  }

  return streamSSE(c, async (stream) => {
    // Send initial comment to establish connection (important for proxies)
    await stream.writeSSE({
      event: "connected",
      data: JSON.stringify({ threadId, userId }),
      id: "0",
    });

    try {
      for await (const event of streamAgentResponse(userMessage.content, threadId, userId)) {
        await stream.writeSSE({
          event: event.event,
          data: JSON.stringify(event.data),
          id: event.id,
        });
      }
    } catch (error) {
      const err = error as Error;
      console.error("[LangGraph] Stream error:", err);
      await stream.writeSSE({
        event: "run.failed",
        data: JSON.stringify({
          error: err.message,
          stack: process.env.NODE_ENV === "development" ? err.stack : undefined,
        }),
        id: "error",
      });
    }
  });
});

/**
 * Approval endpoint for HITL flow.
 *
 * Request body:
 * - threadId: string - Thread ID with pending approval
 * - approved: boolean - Whether the tool execution is approved
 * - feedback?: string - Optional feedback message
 *
 * Response:
 * - success: true if approval was processed
 * - error: string if something went wrong
 */
app.post("/api/langgraph/approve", async (c) => {
  let body: {
    threadId: string;
    approved: boolean;
    feedback?: string;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const { threadId, approved, feedback } = body;

  // Validate threadId
  if (!threadId) {
    return c.json({ error: "threadId is required" }, 400);
  }

  // Validate approved
  if (typeof approved !== "boolean") {
    return c.json({ error: "approved must be a boolean" }, 400);
  }

  try {
    const graph = await createAgentGraph();
    const config = { configurable: { thread_id: threadId } };

    // Resume with approval decision
    await graph.invoke(new Command({ resume: { approved, feedback } }), config);

    return c.json({ success: true });
  } catch (error) {
    const err = error as Error;
    console.error("[LangGraph] Approval error:", err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * Get thread state for debugging/UI.
 *
 * Path params:
 * - threadId: string - Thread ID to get state for
 *
 * Response:
 * - threadId: string
 * - pendingApproval: PendingApproval | null
 * - complete: boolean
 * - currentAgent: string | null
 * - messageCount: number
 */
app.get("/api/langgraph/state/:threadId", async (c) => {
  const threadId = c.req.param("threadId");

  if (!threadId) {
    return c.json({ error: "threadId is required" }, 400);
  }

  try {
    const graph = await createAgentGraph();
    const config = { configurable: { thread_id: threadId } };

    const state = await graph.getState(config);

    // Handle case where no state exists for this thread
    if (!state || !state.values) {
      return c.json({
        threadId,
        pendingApproval: null,
        complete: false,
        currentAgent: null,
        messageCount: 0,
        exists: false,
      });
    }

    return c.json({
      threadId,
      pendingApproval: state.values.pendingApproval || null,
      complete: state.values.complete || false,
      currentAgent: state.values.currentAgent || null,
      messageCount: state.values.messages?.length || 0,
      exists: true,
    });
  } catch (error) {
    const err = error as Error;
    console.error("[LangGraph] Get state error:", err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * Health check endpoint specific to LangGraph.
 */
app.get("/api/langgraph/health", (c) => {
  return c.json({
    status: "ok",
    service: "langgraph",
    timestamp: new Date().toISOString(),
  });
});

/**
 * Cleanup function for graceful shutdown.
 */
export async function cleanupLangGraph(): Promise<void> {
  console.log("[LangGraph] Cleaning up...");
  await closeCheckpointer();
  console.log("[LangGraph] Cleanup complete");
}

/**
 * Export the Hono app for mounting in main server.
 */
export { app as langgraphApp };

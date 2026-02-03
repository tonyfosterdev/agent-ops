/**
 * Agent Server for AgentOps.
 *
 * Provides HTTP endpoints for:
 * - LangGraph chat with SSE streaming
 * - Thread management for conversation persistence
 * - HITL tool approval via LangGraph
 * - Health checks for container orchestration
 *
 * ## Endpoints
 *
 * ### Chat
 * - POST /api/chat - Send message (forwards to LangGraph SSE endpoint)
 * - POST /api/langgraph/chat - Direct LangGraph chat endpoint
 *
 * ### HITL Approval
 * - POST /api/langgraph/approve - Approve or deny tool execution
 *
 * ### Thread Management
 * - POST /api/threads - Create a new conversation thread
 * - GET /api/threads - List threads for a user (userId in query param)
 * - GET /api/threads/:userId - List threads for a user (userId in path)
 * - GET /api/threads/:threadId/history - Get history for a thread
 * - GET /api/thread/:threadId/messages - Get messages for a thread
 * - DELETE /api/threads/:threadId - Delete a thread
 *
 * ### Operations
 * - GET /api/health - Health check endpoint
 */

import { Hono } from 'hono';
import { serve as serveHono } from '@hono/node-server';
import { cors } from 'hono/cors';
import { historyAdapter } from './db/index';
import { ensureSchema } from './db/postgres';
import { config, validateConfig } from './config';
import { langgraphApp, cleanupLangGraph } from './langgraph/server';

/**
 * Input Validation Helpers
 */

// UUID v4 regex pattern
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidUUID(value: string): boolean {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

const app = new Hono();

// CORS configuration for dashboard access
app.use(
  '*',
  cors({
    origin: ['http://localhost:3001', 'http://localhost:5173', 'http://agents.localhost', 'http://dashboard.localhost'],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
    exposeHeaders: ['Content-Length'],
    maxAge: 86400,
    credentials: true,
  })
);

// Health check endpoint
app.get('/api/health', (c) =>
  c.json({
    status: 'ok',
    service: 'agent-server',
    timestamp: new Date().toISOString(),
  })
);

// Mount LangGraph routes
// These are available at /api/langgraph/* for direct access
app.route('/', langgraphApp);

/**
 * Chat endpoint - forwards to LangGraph SSE endpoint.
 *
 * Request body:
 * - userMessage: { id, content, role } - The user's message
 * - threadId: Optional thread ID for conversation continuity
 * - userId: User identifier for channel scoping
 *
 * Response: SSE stream of events
 */
app.post('/api/chat', async (c) => {
  console.log('[Server] Forwarding /api/chat to LangGraph');
  const url = new URL(c.req.url);
  url.pathname = '/api/langgraph/chat';
  const body = await c.req.json();
  const headers = new Headers(c.req.raw.headers);
  headers.set('Content-Type', 'application/json');
  const forwardRequest = new Request(url.toString(), {
    method: 'POST',
    body: JSON.stringify(body),
    headers,
  });
  return langgraphApp.fetch(forwardRequest);
});

// Thread Management Endpoints

/**
 * Create a new conversation thread.
 */
app.post('/api/threads', async (c) => {
  try {
    const body = await c.req.json();
    const { userId, title } = body as { userId: string; title?: string };

    if (!userId) {
      return c.json({ error: 'userId is required' }, 400);
    }

    const threadId = await historyAdapter.createThread(userId, title);
    return c.json({ threadId });
  } catch (error) {
    console.error('Failed to create thread:', error);
    return c.json({ error: 'Failed to create thread' }, 500);
  }
});

/**
 * List threads for a user (useAgents format).
 * Gets userId from query parameter.
 */
app.get('/api/threads', async (c) => {
  try {
    const userId = c.req.query('userId');
    if (!userId) {
      return c.json({ error: 'userId query parameter is required' }, 400);
    }
    const limit = Number(c.req.query('limit')) || 50;

    const threads = await historyAdapter.listThreads(userId, limit);
    return c.json({ threads });
  } catch (error) {
    console.error('Failed to list threads:', error);
    return c.json({ error: 'Failed to list threads' }, 500);
  }
});

/**
 * List threads for a user (legacy format with userId in path).
 */
app.get('/api/threads/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');
    const limit = Number(c.req.query('limit')) || 50;

    const threads = await historyAdapter.listThreads(userId, limit);
    return c.json({ threads });
  } catch (error) {
    console.error('Failed to list threads:', error);
    return c.json({ error: 'Failed to list threads' }, 500);
  }
});

/**
 * Get history for a thread (useAgents format).
 */
app.get('/api/threads/:threadId/history', async (c) => {
  try {
    const threadId = c.req.param('threadId');
    if (!isValidUUID(threadId)) {
      return c.json({ error: 'threadId must be a valid UUID' }, 400);
    }
    const limit = c.req.query('limit');

    let messages;
    if (limit) {
      messages = await historyAdapter.getRecentMessages(threadId, Number(limit));
    } else {
      messages = await historyAdapter.get(threadId);
    }

    return c.json({ messages });
  } catch (error) {
    console.error('Failed to get thread history:', error);
    return c.json({ error: 'Failed to get thread history' }, 500);
  }
});

/**
 * Delete a thread (useAgents format).
 */
app.delete('/api/threads/:threadId', async (c) => {
  try {
    const threadId = c.req.param('threadId');
    if (!isValidUUID(threadId)) {
      return c.json({ error: 'threadId must be a valid UUID' }, 400);
    }

    await historyAdapter.deleteThread(threadId);
    return c.json({ success: true });
  } catch (error) {
    console.error('Failed to delete thread:', error);
    return c.json({ error: 'Failed to delete thread' }, 500);
  }
});

/**
 * Get messages for a thread.
 */
app.get('/api/thread/:threadId/messages', async (c) => {
  try {
    const threadId = c.req.param('threadId');
    const limit = c.req.query('limit');

    let messages;
    if (limit) {
      messages = await historyAdapter.getRecentMessages(threadId, Number(limit));
    } else {
      messages = await historyAdapter.get(threadId);
    }

    return c.json({ messages });
  } catch (error) {
    console.error('Failed to get messages:', error);
    return c.json({ error: 'Failed to get messages' }, 500);
  }
});

// Validate configuration and start server
validateConfig();

const port = config.server.port;
const host = config.server.host;

async function startServer() {
  try {
    await ensureSchema();

    console.log(`Agent server starting on ${host}:${port}`);
    console.log(`  Health check: http://localhost:${port}/api/health`);
    console.log(`  Chat endpoint: http://localhost:${port}/api/chat`);
    console.log(`  LangGraph chat: http://localhost:${port}/api/langgraph/chat`);
    console.log(`  LangGraph approve: http://localhost:${port}/api/langgraph/approve`);
    console.log(`  LangGraph state: http://localhost:${port}/api/langgraph/state/:threadId`);

    // Handle graceful shutdown
    const shutdown = async () => {
      console.log('\nShutting down...');
      await cleanupLangGraph();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    serveHono({
      fetch: app.fetch,
      port,
      hostname: host,
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();

export default app;

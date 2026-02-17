/**
 * History Sync Module - Bridges LangGraph checkpointer with HistoryAdapter.
 *
 * ## Purpose
 *
 * LangGraph uses PostgreSQL checkpointer for graph state persistence (durability,
 * crash recovery, HITL resume). The HistoryAdapter provides REST API endpoints
 * for thread management (listing conversations, viewing history in dashboard).
 *
 * This module syncs messages between the two systems:
 * - After LangGraph runs complete, sync new messages to agent_messages table
 * - This enables the dashboard to display conversation history via REST API
 * - Deduplication via checksums prevents duplicate inserts on retries
 *
 * ## Architecture
 *
 * ```
 * ┌─────────────────────┐     ┌──────────────────────┐
 * │ LangGraph Graph     │     │ REST API Endpoints   │
 * │ (checkpointer)      │     │ (historyAdapter)     │
 * └─────────┬───────────┘     └──────────┬───────────┘
 *           │                            │
 *           │  langgraph.checkpoints     │  public.agent_messages
 *           │  langgraph.checkpoint_*    │  public.agent_threads
 *           │                            │
 *           └────────────┬───────────────┘
 *                        │
 *                   history-sync
 *                   (this module)
 * ```
 *
 * ## When to Call
 *
 * Call `syncToHistory()` after a LangGraph run completes successfully.
 * The sync is idempotent - safe to call multiple times for the same messages.
 */

import { historyAdapter, type MessageRole } from '../db/index';
import type { BaseMessage } from '@langchain/core/messages';

/**
 * Validate that a string is a valid UUID.
 * The agent_threads table uses UUID primary keys, so non-UUID thread IDs
 * cannot be synced to the history adapter.
 */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isValidUUID(value: string): boolean {
  return UUID_REGEX.test(value);
}

/**
 * Ensure thread exists in historyAdapter before syncing messages.
 *
 * Creates the thread if it doesn't exist, does nothing if it already exists.
 * This ensures the REST API can find the thread for listing/viewing.
 *
 * @param threadId - UUID of the thread (from LangGraph config)
 * @param userId - User ID who owns this thread
 */
export async function ensureThread(threadId: string, userId: string): Promise<void> {
  if (!isValidUUID(threadId)) {
    // Skip history sync for non-UUID thread IDs (e.g. test harnesses)
    return;
  }
  await historyAdapter.ensureThread(threadId, userId);
}

/**
 * Extract the agent name from a LangGraph message.
 *
 * LangGraph stores agent attribution in additional_kwargs or the name field.
 */
function extractAgentName(msg: BaseMessage): string | undefined {
  // Check additional_kwargs first (where we store it in streaming)
  const additionalKwargs = msg.additional_kwargs as Record<string, unknown> | undefined;
  if (additionalKwargs?.agentName && typeof additionalKwargs.agentName === 'string') {
    return additionalKwargs.agentName;
  }

  // Fall back to name field (some messages have this)
  if ('name' in msg && typeof msg.name === 'string') {
    return msg.name;
  }

  return undefined;
}

/**
 * Map LangGraph message type to HistoryAdapter role.
 */
function mapMessageRole(msg: BaseMessage): MessageRole {
  const type = msg._getType();

  switch (type) {
    case 'human':
      return 'user';
    case 'ai':
      return 'assistant';
    case 'system':
      return 'system';
    case 'tool':
      return 'tool';
    default:
      // Default to assistant for unknown types
      return 'assistant';
  }
}

/**
 * Extract content from a LangGraph message.
 *
 * Handles both string content and complex content blocks (multi-modal).
 */
function extractContent(msg: BaseMessage): unknown {
  const content = msg.content;

  // String content - return as-is
  if (typeof content === 'string') {
    return content;
  }

  // Array content (multi-modal messages) - extract text blocks
  if (Array.isArray(content)) {
    const textBlocks = content
      .filter((block): block is { type: 'text'; text: string } =>
        typeof block === 'object' && block !== null && block.type === 'text'
      )
      .map(block => block.text);

    if (textBlocks.length === 1) {
      return textBlocks[0];
    }
    if (textBlocks.length > 1) {
      return textBlocks.join('\n');
    }

    // If no text blocks, return the raw array for tool results etc.
    return content;
  }

  // Object content (tool calls, etc.) - return as-is for JSONB storage
  return content;
}

/**
 * Sync LangGraph messages to the HistoryAdapter.
 *
 * This enables the REST API to serve conversation history to the dashboard.
 * Messages are deduplicated by checksum, so calling multiple times is safe.
 *
 * @param threadId - UUID of the thread
 * @param userId - User ID who owns this thread
 * @param messages - Array of LangGraph messages to sync
 * @param options - Optional configuration
 */
export async function syncToHistory(
  threadId: string,
  userId: string,
  messages: BaseMessage[],
  options: {
    /** Only sync the last N messages (optimization for long conversations) */
    lastN?: number;
    /** Skip messages that already have checksums in DB (default: true via ON CONFLICT) */
  } = {}
): Promise<{ synced: number; skipped: number }> {
  // Skip sync for non-UUID thread IDs (e.g. test harnesses)
  if (!isValidUUID(threadId)) {
    return { synced: 0, skipped: messages.length };
  }

  // Ensure thread exists first
  await ensureThread(threadId, userId);

  // Optionally limit to last N messages
  const messagesToSync = options.lastN
    ? messages.slice(-options.lastN)
    : messages;

  let synced = 0;
  let skipped = 0;

  for (const msg of messagesToSync) {
    const role = mapMessageRole(msg);
    const content = extractContent(msg);
    const agentName = extractAgentName(msg);

    // appendMessage returns null if deduplicated (checksum collision)
    const messageId = await historyAdapter.appendMessage(
      threadId,
      role,
      content,
      agentName
    );

    if (messageId) {
      synced++;
    } else {
      skipped++;
    }
  }

  return { synced, skipped };
}

/**
 * Load message history from HistoryAdapter as LangGraph messages.
 *
 * This can be used to pre-populate a LangGraph conversation from
 * existing history (e.g., when migrating from Inngest or for
 * threads that predate LangGraph).
 *
 * Note: The LangGraph checkpointer is the primary source of truth
 * for active conversations. This is mainly for migration scenarios.
 *
 * @param threadId - UUID of the thread
 * @returns Array of messages in LangGraph format, or empty if thread doesn't exist
 */
export async function loadFromHistory(threadId: string): Promise<BaseMessage[]> {
  // Dynamic import to avoid circular dependencies
  const { HumanMessage, AIMessage, SystemMessage, ToolMessage } = await import(
    '@langchain/core/messages'
  );

  const storedMessages = await historyAdapter.get(threadId);

  return storedMessages.map(stored => {
    const content = typeof stored.content === 'string'
      ? stored.content
      : JSON.stringify(stored.content);

    const additionalKwargs = stored.agentName
      ? { agentName: stored.agentName }
      : undefined;

    switch (stored.role) {
      case 'user':
        return new HumanMessage({ content, additional_kwargs: additionalKwargs });
      case 'assistant':
        return new AIMessage({ content, additional_kwargs: additionalKwargs });
      case 'system':
        return new SystemMessage({ content, additional_kwargs: additionalKwargs });
      case 'tool':
        // Tool messages need a tool_call_id - use message ID as fallback
        return new ToolMessage({
          content,
          tool_call_id: stored.id,
          additional_kwargs: additionalKwargs,
        });
      default:
        return new AIMessage({ content, additional_kwargs: additionalKwargs });
    }
  });
}

/**
 * Check if a thread exists in the HistoryAdapter.
 *
 * @param threadId - UUID of the thread
 * @returns true if thread exists, false otherwise
 */
export async function threadExists(threadId: string): Promise<boolean> {
  const thread = await historyAdapter.getThread(threadId);
  return thread !== null;
}

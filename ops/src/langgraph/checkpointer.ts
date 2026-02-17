/**
 * LangGraph PostgreSQL Checkpointer Configuration.
 *
 * This module provides a PostgreSQL-backed checkpointer for LangGraph
 * that enables:
 * - Crash recovery: State persists across process restarts
 * - Thread-based conversations: Multiple threads can run independently
 * - Resume capability: Interrupted workflows can be resumed
 *
 * The checkpointer uses a dedicated 'langgraph' schema to isolate
 * checkpoint tables from the application's schema.
 */

import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { config } from "../config";

/** Singleton checkpointer instance */
let checkpointer: PostgresSaver | null = null;

/**
 * Get or create the PostgreSQL checkpointer instance.
 *
 * Uses lazy initialization to avoid connecting to the database
 * until the checkpointer is actually needed. The checkpointer
 * is configured to use the 'langgraph' schema.
 *
 * @returns Promise resolving to the checkpointer instance
 */
export async function getCheckpointer(): Promise<PostgresSaver> {
  if (!checkpointer) {
    console.log("[Checkpointer] Initializing PostgresSaver...");
    console.log(`[Checkpointer] Database URL: ${config.database.url.replace(/:[^:@]*@/, ':****@')}`);

    // Use the 'langgraph' schema to isolate checkpoint tables from app tables
    checkpointer = PostgresSaver.fromConnString(config.database.url, {
      schema: "langgraph",
    });

    // Create tables in langgraph schema if they don't exist
    await checkpointer.setup();
    console.log("[Checkpointer] PostgresSaver initialized and tables created");
  }

  return checkpointer;
}

/**
 * Close the checkpointer connection.
 *
 * Should be called during graceful shutdown to release database connections.
 */
export async function closeCheckpointer(): Promise<void> {
  if (checkpointer) {
    console.log("[Checkpointer] Closing connection...");
    await checkpointer.end();
    checkpointer = null;
    console.log("[Checkpointer] Connection closed");
  }
}

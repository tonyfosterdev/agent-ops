/**
 * Durability Test for LangGraph Checkpointer.
 *
 * This test verifies that:
 * 1. State persists across graph instances (crash recovery)
 * 2. Conversations can be resumed using the same thread_id
 * 3. Messages from previous turns are preserved
 *
 * Run with: npm run test:durability
 *
 * Prerequisites:
 * - Docker stack running: ./scripts/start.sh --build -d
 * - Environment configured: source ../.env
 * - Database accessible: ops-db container healthy
 */

import { HumanMessage, AIMessage, BaseMessage } from "@langchain/core/messages";
import { createAgentGraph, type AgentGraph } from "./graph";
import { closeCheckpointer } from "./checkpointer";
import { config, validateConfig } from "../config";
import { randomUUID } from "crypto";

/**
 * Color codes for terminal output.
 */
const colors = {
  reset: "\x1b[0m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

function log(color: keyof typeof colors, message: string) {
  console.log(`${colors[color]}${message}${colors.reset}`);
}

/**
 * Count messages by type for verification.
 */
function countMessagesByType(messages: BaseMessage[]): { human: number; ai: number; other: number } {
  let human = 0;
  let ai = 0;
  let other = 0;

  for (const msg of messages) {
    if (msg instanceof HumanMessage || msg._getType() === "human") {
      human++;
    } else if (msg instanceof AIMessage || msg._getType() === "ai") {
      ai++;
    } else {
      other++;
    }
  }

  return { human, ai, other };
}

/**
 * Main durability test.
 */
async function main() {
  console.log(`${colors.cyan}`);
  console.log(`╔══════════════════════════════════════════════════════════════╗`);
  console.log(`║           LangGraph Durability Test                          ║`);
  console.log(`╚══════════════════════════════════════════════════════════════╝`);
  console.log(`${colors.reset}`);

  // Validate configuration
  try {
    validateConfig();
    log("green", "✓ Configuration validated");
  } catch (error) {
    log("red", `✗ Configuration error: ${error}`);
    console.log("\nMake sure ANTHROPIC_API_KEY is set in your environment.");
    process.exit(1);
  }

  console.log(`\nConfiguration:`);
  console.log(`  Database URL: ${config.database.url.replace(/:[^:@]*@/, ':****@')}`);
  console.log(`  Loki URL: ${config.services.lokiUrl}`);

  // Generate a unique thread ID for this test
  const threadId = `durability-test-${randomUUID()}`;
  const userId = "test-user";

  console.log(`\n  Thread ID: ${threadId}`);

  let testPassed = true;

  try {
    // ===== STEP 1: Initial conversation =====
    console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
    log("cyan", "Step 1: Start initial conversation");

    console.log("\nCreating first graph instance...");
    const graph1 = await createAgentGraph();

    console.log("Invoking graph with initial message...");
    const result1 = await graph1.invoke(
      {
        messages: [new HumanMessage("Hello, remember the number 42 for later.")],
        threadId,
        userId,
        runId: `run-1-${Date.now()}`,
      },
      {
        configurable: {
          thread_id: threadId,
        },
      }
    );

    console.log(`\nStep 1 Result:`);
    console.log(`  Messages: ${result1.messages.length}`);
    console.log(`  Complete: ${result1.complete}`);

    const step1Counts = countMessagesByType(result1.messages);
    console.log(`  Message types: ${step1Counts.human} human, ${step1Counts.ai} AI, ${step1Counts.other} other`);

    if (result1.messages.length < 2) {
      log("red", "✗ Expected at least 2 messages (human + AI response)");
      testPassed = false;
    } else {
      log("green", "✓ Initial conversation recorded");
    }

    // ===== STEP 2: Close and create new graph (simulates restart) =====
    console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
    log("cyan", "Step 2: Simulate restart (close and recreate graph)");

    console.log("\nClosing checkpointer connection...");
    await closeCheckpointer();
    log("green", "✓ Checkpointer closed (simulating process restart)");

    console.log("\nCreating NEW graph instance (fresh start)...");
    const graph2 = await createAgentGraph();
    log("green", "✓ New graph instance created");

    // ===== STEP 3: Resume conversation =====
    console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
    log("cyan", "Step 3: Resume conversation with same thread_id");

    console.log("\nInvoking graph with follow-up message...");
    const result2 = await graph2.invoke(
      {
        messages: [new HumanMessage("What number did I ask you to remember?")],
        threadId,
        userId,
        runId: `run-2-${Date.now()}`,
      },
      {
        configurable: {
          thread_id: threadId,
        },
      }
    );

    console.log(`\nStep 3 Result:`);
    console.log(`  Total messages: ${result2.messages.length}`);
    console.log(`  Complete: ${result2.complete}`);

    const step3Counts = countMessagesByType(result2.messages);
    console.log(`  Message types: ${step3Counts.human} human, ${step3Counts.ai} AI, ${step3Counts.other} other`);

    // ===== VERIFICATION =====
    console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
    log("cyan", "Verification");

    // Check that messages from step 1 are preserved
    // After step 1: at least 2 messages (human + AI)
    // After step 3: at least 4 messages (2 from step 1 + 2 from step 3)
    const minExpectedMessages = 4;

    if (result2.messages.length >= minExpectedMessages) {
      log("green", `✓ Messages preserved across restart (${result2.messages.length} messages, expected >= ${minExpectedMessages})`);
    } else {
      log("red", `✗ Messages NOT preserved: got ${result2.messages.length}, expected >= ${minExpectedMessages}`);
      testPassed = false;
    }

    // Check we have at least 2 human messages (from both steps)
    if (step3Counts.human >= 2) {
      log("green", `✓ Both human messages preserved (${step3Counts.human} human messages)`);
    } else {
      log("red", `✗ Human messages lost: got ${step3Counts.human}, expected >= 2`);
      testPassed = false;
    }

    // Print all messages for debugging
    console.log(`\n${colors.yellow}All messages in thread:${colors.reset}`);
    result2.messages.forEach((msg, i) => {
      const type = msg._getType();
      const content =
        typeof msg.content === "string"
          ? msg.content.slice(0, 100)
          : JSON.stringify(msg.content).slice(0, 100);
      console.log(`  ${i + 1}. [${type}] ${content}${content.length >= 100 ? "..." : ""}`);
    });

  } catch (error) {
    log("red", `\n✗ Test failed with error: ${error}`);
    if (error instanceof Error) {
      console.log(`  Stack: ${error.stack}`);
    }
    testPassed = false;
  } finally {
    // Cleanup
    console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
    log("cyan", "Cleanup");
    await closeCheckpointer();
    log("green", "✓ Checkpointer closed");
  }

  // Summary
  console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  if (testPassed) {
    log("green", "\n✓ Durability test PASSED");
    console.log("\nThe checkpointer successfully:");
    console.log("  - Persisted state to PostgreSQL");
    console.log("  - Recovered state after simulated restart");
    console.log("  - Preserved conversation history across graph instances");
    console.log("\nNext steps:");
    console.log("  - Verify checkpoints in database:");
    console.log('    docker compose exec ops-db psql -U opsuser -d ops_db -c "SELECT thread_id, created_at FROM langgraph.checkpoints LIMIT 5;"');
    process.exit(0);
  } else {
    log("red", "\n✗ Durability test FAILED");
    console.log("\nCheck the logs above for details.");
    process.exit(1);
  }
}

// Run the test
main().catch((error) => {
  console.error("Durability test failed:", error);
  process.exit(1);
});

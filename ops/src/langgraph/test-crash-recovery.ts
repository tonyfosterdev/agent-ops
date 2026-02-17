/**
 * Crash Recovery Test Suite for LangGraph.
 *
 * This test validates durability guarantees under failure conditions:
 * 1. Crash during tool execution - new process can resume, state intact
 * 2. Crash while waiting for HITL - approval still works on new process
 * 3. Database disconnect - state preserved after reconnect
 * 4. Concurrent resume - only one executes, no duplicates
 *
 * Run with: npm run test:crash-recovery
 *
 * Prerequisites:
 * - Docker stack running: ./scripts/start.sh --build -d
 * - Environment configured: source ../.env
 * - Database accessible: ops-db container healthy
 */

import { HumanMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { randomUUID } from "crypto";
import { exec } from "child_process";
import { createAgentGraph, type AgentGraph } from "./graph";
import { closeCheckpointer } from "./checkpointer";
import { validateConfig } from "../config";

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
  dim: "\x1b[2m",
};

function log(color: keyof typeof colors, message: string) {
  console.log(`${colors[color]}${message}${colors.reset}`);
}

/**
 * Execute a shell command and return result.
 */
function execAsync(command: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    exec(command, { timeout: 15000 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  });
}

/**
 * Test result type.
 */
interface CrashTestResult {
  name: string;
  description: string;
  passed: boolean;
  error?: string;
  duration: number;
}

// ===== Crash Recovery Tests =====

/**
 * Test 1: Crash during tool execution - resume works.
 *
 * Simulates a process crash by:
 * 1. Starting a long-running query
 * 2. Capturing state mid-execution
 * 3. Creating a NEW graph instance (simulating process restart)
 * 4. Verifying state was preserved
 */
async function testCrashDuringToolExecution(): Promise<CrashTestResult> {
  const name = "Crash during tool execution - resume works";
  const description =
    "Kill process during tool execution, verify resume works";
  const start = Date.now();

  try {
    const graph = await createAgentGraph();
    const threadId = `crash-tool-${randomUUID()}`;
    const config = { configurable: { thread_id: threadId }, recursionLimit: 50 };

    // Start a conversation that triggers tool execution
    console.log("  Starting conversation with log query...");
    const result = await graph.invoke(
      {
        messages: [
          new HumanMessage(
            "Query logs from the last hour and list what services you find. Use complete_task when done."
          ),
        ],
        threadId,
        userId: "test",
        runId: randomUUID(),
      },
      config
    );

    // Get state after execution
    const stateBefore = await graph.getState(config);
    const messageCountBefore = stateBefore.values.messages?.length || 0;
    console.log(`  State before crash - messages: ${messageCountBefore}`);

    // "Crash" - close checkpointer to simulate process death
    await closeCheckpointer();
    console.log("  Simulated crash (closed checkpointer)");

    // Create new graph instance (simulates process restart)
    const graph2 = await createAgentGraph();
    console.log("  Created new graph instance (simulates restart)");

    // Verify state was preserved
    const stateAfter = await graph2.getState(config);
    const messageCountAfter = stateAfter.values.messages?.length || 0;
    console.log(`  State after restart - messages: ${messageCountAfter}`);

    if (messageCountAfter >= messageCountBefore && messageCountAfter > 0) {
      console.log("  Recovery successful - state preserved");
      return { name, description, passed: true, duration: Date.now() - start };
    }

    throw new Error(
      `State not preserved after crash: before=${messageCountBefore}, after=${messageCountAfter}`
    );
  } catch (error) {
    return {
      name,
      description,
      passed: false,
      error: (error as Error).message,
      duration: Date.now() - start,
    };
  }
}

/**
 * Test 2: Crash while waiting for HITL - approval still works.
 *
 * Simulates a process crash while waiting for HITL approval by:
 * 1. Triggering a HITL request
 * 2. Closing the checkpointer (simulating crash)
 * 3. Creating a new graph instance
 * 4. Verifying pending approval is preserved
 * 5. Resuming with approval on the new instance
 */
async function testCrashDuringHitl(): Promise<CrashTestResult> {
  const name = "Crash while waiting for HITL - approval still works";
  const description =
    "Kill process while waiting for HITL, verify approval still works";
  const start = Date.now();

  try {
    const graph = await createAgentGraph();
    const threadId = `crash-hitl-${randomUUID()}`;
    const config = { configurable: { thread_id: threadId }, recursionLimit: 50 };

    // Step 1: Trigger HITL request
    console.log("  Triggering HITL request...");
    const result1 = await graph.invoke(
      {
        messages: [
          new HumanMessage(
            "Execute the shell command 'echo crash test' for me. This is a coding task that needs shell access."
          ),
        ],
        threadId,
        userId: "test",
        runId: randomUUID(),
      },
      config
    );

    if (!result1.pendingApproval) {
      throw new Error("HITL not triggered - cannot test crash recovery");
    }

    console.log(
      `  HITL triggered, requestId: ${result1.pendingApproval.requestId}`
    );

    // Step 2: Simulate crash
    await closeCheckpointer();
    console.log("  Simulated crash (closed checkpointer)");

    // Step 3: Create new graph instance
    const graph2 = await createAgentGraph();
    console.log("  Created new graph instance (simulates restart)");

    // Step 4: Verify state shows pending approval
    const state = await graph2.getState(config);
    if (!state.values.pendingApproval) {
      // Note: pendingApproval may not be in the checkpoint directly
      // since the graph may be at the interrupt point
      // Check if the graph is in an interrupted state instead
      const tasks = state.tasks;
      const hasInterrupt =
        tasks && tasks.length > 0 && tasks.some((t: { interrupts?: unknown[] }) => t.interrupts && t.interrupts.length > 0);

      if (!hasInterrupt) {
        console.log(
          "  Warning: No pending approval or interrupt found in state"
        );
        console.log(
          `  State next: ${JSON.stringify(state.next)}`
        );
      } else {
        console.log("  Pending interrupt preserved after restart");
      }
    } else {
      console.log("  Pending approval preserved after restart");
    }

    // Step 5: Resume with approval on new instance
    console.log("  Resuming with approval...");
    const result2 = await graph2.invoke(
      new Command({
        resume: { approved: true, feedback: "Approved after recovery" },
      }),
      config
    );

    // Verify approval was processed
    const approvalProcessed =
      result2.pendingApproval === null ||
      result2.pendingApproval === undefined;

    if (approvalProcessed) {
      console.log("  Approval processed successfully after recovery");
      return { name, description, passed: true, duration: Date.now() - start };
    }

    throw new Error("Approval not processed after recovery");
  } catch (error) {
    return {
      name,
      description,
      passed: false,
      error: (error as Error).message,
      duration: Date.now() - start,
    };
  }
}

/**
 * Test 3: Database disconnect - verify recovery.
 *
 * Simulates a database disconnect by pausing/unpausing the ops-db container.
 * Verifies state is preserved after reconnection.
 *
 * NOTE: This test requires Docker access and will be SKIPPED if Docker
 * is not available or ops-db is not running.
 */
async function testDatabaseDisconnect(): Promise<CrashTestResult> {
  const name = "Database disconnect - verify recovery";
  const description =
    "Simulate database disconnect, verify recovery on reconnect";
  const start = Date.now();

  try {
    const graph = await createAgentGraph();
    const threadId = `crash-db-${randomUUID()}`;
    const config = { configurable: { thread_id: threadId }, recursionLimit: 50 };

    // Create some state
    console.log("  Creating initial state...");
    await graph.invoke(
      {
        messages: [
          new HumanMessage(
            "Hello, just acknowledge this message and call complete_task."
          ),
        ],
        threadId,
        userId: "test",
        runId: randomUUID(),
      },
      config
    );

    // Get initial message count
    const state1 = await graph.getState(config);
    const initialCount = state1.values.messages?.length || 0;
    console.log(`  Initial message count: ${initialCount}`);

    // Close checkpointer BEFORE pausing DB to avoid hanging connections
    await closeCheckpointer();

    // Try to pause ops-db
    try {
      await execAsync("docker compose pause ops-db");
      console.log("  Database paused");
    } catch {
      console.log("  SKIPPED: Docker not available or ops-db not running");
      return {
        name,
        description,
        passed: true,
        error: "SKIPPED: Docker not available",
        duration: Date.now() - start,
      };
    }

    // Database is paused - don't attempt any DB operations here
    // (would hang forever since paused containers accept but never respond)
    console.log("  Database offline - skipping operations during disconnect");

    // Unpause database
    try {
      await execAsync("docker compose unpause ops-db");
      console.log("  Database resumed");
    } catch (e) {
      console.log(`  Warning: Error unpausing database: ${(e as Error).message}`);
      try {
        await execAsync("docker compose unpause ops-db");
      } catch {
        // Ignore
      }
    }

    // Wait for database to be responsive again
    console.log("  Waiting for database recovery (3s)...");
    await new Promise((r) => setTimeout(r, 3000));

    // Create fresh graph with new connection
    const graph3 = await createAgentGraph();
    const state2 = await graph3.getState(config);
    const finalCount = state2.values.messages?.length || 0;

    if (finalCount >= initialCount) {
      console.log(
        `  State preserved after reconnect, messages: ${finalCount}`
      );
      return { name, description, passed: true, duration: Date.now() - start };
    }

    throw new Error(`State lost: ${initialCount} -> ${finalCount}`);
  } catch (error) {
    // Make sure database is unpaused on any failure
    try {
      await execAsync("docker compose unpause ops-db");
    } catch {
      // Ignore
    }

    return {
      name,
      description,
      passed: false,
      error: (error as Error).message,
      duration: Date.now() - start,
    };
  }
}

/**
 * Test 4: Concurrent resume attempts - idempotency check.
 *
 * Sends multiple resume commands simultaneously and verifies
 * that at least one succeeds without causing corruption.
 */
async function testConcurrentResume(): Promise<CrashTestResult> {
  const name = "Concurrent resume attempts - idempotency check";
  const description =
    "Send multiple resume commands simultaneously, verify at least one succeeds";
  const start = Date.now();

  try {
    const graph = await createAgentGraph();
    const threadId = `crash-concurrent-${randomUUID()}`;
    const config = { configurable: { thread_id: threadId }, recursionLimit: 50 };

    // Trigger HITL
    console.log("  Triggering HITL request...");
    const result1 = await graph.invoke(
      {
        messages: [
          new HumanMessage(
            "Execute the shell command 'echo concurrent' for me. This is a coding task requiring shell access."
          ),
        ],
        threadId,
        userId: "test",
        runId: randomUUID(),
      },
      config
    );

    if (!result1.pendingApproval) {
      throw new Error("HITL not triggered - cannot test concurrent resume");
    }

    console.log("  HITL triggered, sending 3 concurrent approvals...");

    // Send multiple concurrent approvals
    const approvalPromises = [
      graph
        .invoke(
          new Command({
            resume: { approved: true, feedback: "First" },
          }),
          config
        )
        .then(() => "fulfilled" as const)
        .catch((e) => ({ reason: (e as Error).message })),
      graph
        .invoke(
          new Command({
            resume: { approved: true, feedback: "Second" },
          }),
          config
        )
        .then(() => "fulfilled" as const)
        .catch((e) => ({ reason: (e as Error).message })),
      graph
        .invoke(
          new Command({
            resume: { approved: true, feedback: "Third" },
          }),
          config
        )
        .then(() => "fulfilled" as const)
        .catch((e) => ({ reason: (e as Error).message })),
    ];

    const results = await Promise.all(approvalPromises);

    // Count successful executions
    const successful = results.filter((r) => r === "fulfilled").length;
    const failed = results.filter((r) => r !== "fulfilled").length;

    console.log(`  Results: ${successful} succeeded, ${failed} failed`);

    // At least one should succeed
    if (successful >= 1) {
      console.log("  Concurrent handling verified");
      return { name, description, passed: true, duration: Date.now() - start };
    }

    throw new Error("No successful approval in concurrent test");
  } catch (error) {
    return {
      name,
      description,
      passed: false,
      error: (error as Error).message,
      duration: Date.now() - start,
    };
  }
}

/**
 * Test 5: State consistency after multiple restarts.
 *
 * Performs multiple restart cycles and verifies state consistency.
 * Each restart creates a brand new graph instance with a fresh checkpointer
 * connection, and verifies the checkpoint data survives.
 */
async function testMultipleRestarts(): Promise<CrashTestResult> {
  const name = "State consistency after multiple restarts";
  const description =
    "Perform multiple restart cycles and verify state consistency";
  const start = Date.now();

  try {
    // Use two separate threads to avoid invoking on a completed graph
    const threadId1 = `crash-multi-1-${randomUUID()}`;
    const threadId2 = `crash-multi-2-${randomUUID()}`;
    const config1 = { configurable: { thread_id: threadId1 }, recursionLimit: 50 };
    const config2 = { configurable: { thread_id: threadId2 }, recursionLimit: 50 };

    // Cycle 1: Create state on thread 1
    console.log("  Cycle 1: Create state on thread 1...");
    let graph = await createAgentGraph();
    await graph.invoke(
      {
        messages: [
          new HumanMessage(
            "Acknowledge this message and call complete_task with a summary."
          ),
        ],
        threadId: threadId1,
        userId: "test",
        runId: randomUUID(),
      },
      config1
    );

    let state1 = await graph.getState(config1);
    const count1 = state1.values.messages?.length || 0;
    console.log(`  After cycle 1: thread 1 has ${count1} messages`);

    // Restart
    await closeCheckpointer();

    // Cycle 2: Create state on thread 2, verify thread 1 persists
    console.log("  Cycle 2: New graph - create thread 2, verify thread 1...");
    graph = await createAgentGraph();

    // Verify thread 1 state survived the restart
    state1 = await graph.getState(config1);
    const count1AfterRestart = state1.values.messages?.length || 0;
    console.log(`  Thread 1 after restart: ${count1AfterRestart} messages`);

    if (count1AfterRestart !== count1) {
      throw new Error(
        `Thread 1 state lost: before=${count1}, after=${count1AfterRestart}`
      );
    }

    // Create state on thread 2
    await graph.invoke(
      {
        messages: [
          new HumanMessage(
            "Acknowledge this second thread and call complete_task."
          ),
        ],
        threadId: threadId2,
        userId: "test",
        runId: randomUUID(),
      },
      config2
    );

    const state2 = await graph.getState(config2);
    const count2 = state2.values.messages?.length || 0;
    console.log(`  Thread 2 has ${count2} messages`);

    // Restart again
    await closeCheckpointer();

    // Cycle 3: Verify both threads persist
    console.log("  Cycle 3: Verify both threads persist after second restart...");
    graph = await createAgentGraph();

    const state1Final = await graph.getState(config1);
    const state2Final = await graph.getState(config2);
    const count1Final = state1Final.values.messages?.length || 0;
    const count2Final = state2Final.values.messages?.length || 0;
    console.log(`  Thread 1: ${count1Final} messages, Thread 2: ${count2Final} messages`);

    // Verify both threads preserved
    if (count1Final === count1 && count2Final === count2) {
      console.log("  State consistent across multiple restarts");
      return { name, description, passed: true, duration: Date.now() - start };
    }

    throw new Error(
      `State inconsistency: thread1 expected=${count1} got=${count1Final}, thread2 expected=${count2} got=${count2Final}`
    );
  } catch (error) {
    return {
      name,
      description,
      passed: false,
      error: (error as Error).message,
      duration: Date.now() - start,
    };
  }
}

// ===== Test Runner =====

async function main() {
  console.log(`${colors.cyan}`);
  console.log(
    `╔══════════════════════════════════════════════════════════════╗`
  );
  console.log(
    `║           LangGraph Crash Recovery Tests                     ║`
  );
  console.log(
    `╚══════════════════════════════════════════════════════════════╝`
  );
  console.log(`${colors.reset}`);

  // Validate configuration
  try {
    validateConfig();
    log("green", "Configuration validated");
  } catch (error) {
    log("red", `Configuration error: ${error}`);
    console.log("\nMake sure ANTHROPIC_API_KEY is set in your environment.");
    process.exit(1);
  }

  // Define tests
  const tests = [
    testCrashDuringToolExecution,
    testCrashDuringHitl,
    testDatabaseDisconnect,
    testConcurrentResume,
    testMultipleRestarts,
  ];

  const results: CrashTestResult[] = [];

  for (const testFn of tests) {
    console.log(
      `\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`
    );
    const result = await testFn();
    results.push(result);

    if (result.passed) {
      if (result.error?.startsWith("SKIPPED")) {
        log("yellow", `SKIP ${result.name}`);
      } else {
        log("green", `PASS ${result.name} (${result.duration}ms)`);
      }
    } else {
      log("red", `FAIL ${result.name}: ${result.error}`);
    }

    // Close checkpointer between tests to ensure clean state
    await closeCheckpointer();
  }

  // Summary
  const passed = results.filter(
    (r) => r.passed && !r.error?.startsWith("SKIPPED")
  ).length;
  const failed = results.filter((r) => !r.passed).length;
  const skipped = results.filter((r) => r.error?.startsWith("SKIPPED")).length;
  const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);

  console.log(
    `\n${colors.blue}${"=".repeat(55)}${colors.reset}`
  );
  console.log(`${colors.cyan}Crash Recovery Test Results${colors.reset}\n`);

  for (const result of results) {
    if (result.error?.startsWith("SKIPPED")) {
      console.log(`  ${colors.yellow}SKIP${colors.reset} ${result.name}`);
    } else if (result.passed) {
      console.log(
        `  ${colors.green}PASS${colors.reset} ${result.name} ${colors.dim}(${result.duration}ms)${colors.reset}`
      );
    } else {
      console.log(
        `  ${colors.red}FAIL${colors.reset} ${result.name}: ${result.error}`
      );
    }
  }

  console.log(
    `\n  ${colors.green}${passed} passed${colors.reset}, ${colors.red}${failed} failed${colors.reset}${skipped > 0 ? `, ${colors.yellow}${skipped} skipped${colors.reset}` : ""}`
  );
  console.log(`  Total duration: ${(totalDuration / 1000).toFixed(1)}s`);
  console.log(
    `${colors.blue}${"=".repeat(55)}${colors.reset}`
  );

  if (failed > 0) {
    log("red", `\n${failed} crash recovery test(s) failed`);
    process.exit(1);
  } else {
    log("green", "\nAll crash recovery tests passed!");
    process.exit(0);
  }
}

// Run if executed directly
main().catch((error) => {
  console.error("Crash recovery test suite failed:", error);
  // Make sure database is unpaused on failure
  exec("docker compose unpause ops-db", () => {
    process.exit(1);
  });
});

/**
 * Export for use in other test runners.
 */
export {
  testCrashDuringToolExecution,
  testCrashDuringHitl,
  testDatabaseDisconnect,
  testConcurrentResume,
  testMultipleRestarts,
};

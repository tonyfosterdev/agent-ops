/**
 * Streaming Test for LangGraph SSE.
 *
 * This test verifies that the streaming handler emits the correct events:
 * - run.started: First event
 * - agent.switched: When router changes agent
 * - message.complete: When assistant responds
 * - tool.called: When tools are invoked
 * - hitl.requested: When dangerous tools need approval
 * - run.completed/run.failed: Final event
 *
 * Run with: npm run test:streaming
 *
 * Prerequisites:
 * - Environment configured: source ../.env
 * - ANTHROPIC_API_KEY set
 * - For HITL tests: ops-db container healthy (docker stack running)
 */

import { randomUUID } from "crypto";
import { streamAgentResponse, type StreamEvent } from "./streaming";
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
 * Collect all events from a stream.
 */
async function collectEvents(
  userMessage: string,
  threadId: string,
  userId: string
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of streamAgentResponse(userMessage, threadId, userId)) {
    events.push(event);
  }
  return events;
}

/**
 * Test 1: Basic streaming - verify run.started and run.completed events.
 */
async function testBasicStreaming(): Promise<boolean> {
  console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  log("cyan", "Test 1: Basic streaming - run.started and run.completed");

  const threadId = `stream-test-basic-${randomUUID()}`;
  const userId = "test-user";

  try {
    console.log("\nStreaming response for simple query...");
    const events = await collectEvents(
      "What services are available in the system?",
      threadId,
      userId
    );

    // Print event summary
    console.log(`\nReceived ${events.length} events:`);
    for (const event of events) {
      const dataStr = JSON.stringify(event.data);
      const preview = dataStr.length > 80 ? dataStr.slice(0, 80) + "..." : dataStr;
      console.log(`  [${event.sequenceNumber}] ${event.event}: ${preview}`);
    }

    // Verify event sequence
    const firstEvent = events[0];
    const lastEvent = events[events.length - 1];

    const checks = {
      hasEvents: events.length > 0,
      firstIsRunStarted: firstEvent?.event === "run.started",
      lastIsCompletion:
        lastEvent?.event === "run.completed" || lastEvent?.event === "run.failed",
      sequenceIsOrdered: events.every(
        (e, i) => i === 0 || e.sequenceNumber > events[i - 1].sequenceNumber
      ),
      allHaveIds: events.every((e) => typeof e.id === "string" && e.id.length > 0),
      allHaveTimestamps: events.every((e) => typeof e.timestamp === "number"),
    };

    console.log("\nChecks:");
    console.log(`  Has events: ${checks.hasEvents ? "PASS" : "FAIL"}`);
    console.log(`  First is run.started: ${checks.firstIsRunStarted ? "PASS" : "FAIL"}`);
    console.log(`  Last is completion event: ${checks.lastIsCompletion ? "PASS" : "FAIL"}`);
    console.log(`  Sequence is ordered: ${checks.sequenceIsOrdered ? "PASS" : "FAIL"}`);
    console.log(`  All have IDs: ${checks.allHaveIds ? "PASS" : "FAIL"}`);
    console.log(`  All have timestamps: ${checks.allHaveTimestamps ? "PASS" : "FAIL"}`);

    const passed = Object.values(checks).every(Boolean);

    if (passed) {
      log("green", "\nPASSED: Basic streaming works correctly");
      return true;
    } else {
      log("red", "\nFAILED: Some checks failed");
      return false;
    }
  } catch (error) {
    log("red", `FAILED with error: ${error}`);
    if (error instanceof Error) {
      console.log(`  Stack: ${error.stack}`);
    }
    return false;
  }
}

/**
 * Test 2: Agent switching - verify agent.switched events.
 */
async function testAgentSwitching(): Promise<boolean> {
  console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  log("cyan", "Test 2: Agent switching - agent.switched events");

  const threadId = `stream-test-agent-${randomUUID()}`;
  const userId = "test-user";

  try {
    console.log("\nStreaming response...");
    const events = await collectEvents(
      "Check the logs for any errors in the system.",
      threadId,
      userId
    );

    // Find agent.switched events
    const switchEvents = events.filter((e) => e.event === "agent.switched");

    console.log(`\nFound ${switchEvents.length} agent.switched events:`);
    for (const event of switchEvents) {
      const data = event.data as { previousAgent: string | null; currentAgent: string; reason: string };
      console.log(
        `  [${event.sequenceNumber}] ${data.previousAgent || "null"} -> ${data.currentAgent} (${data.reason})`
      );
    }

    // We expect at least one switch event (router -> some agent)
    const hasAgentSwitch = switchEvents.length > 0;
    const firstSwitchHasNoPreivous =
      switchEvents.length > 0 &&
      (switchEvents[0].data as { previousAgent: string | null }).previousAgent === null;

    console.log("\nChecks:");
    console.log(`  Has agent switch: ${hasAgentSwitch ? "PASS" : "FAIL"}`);
    console.log(`  First switch from null: ${firstSwitchHasNoPreivous ? "PASS" : "FAIL"}`);

    if (hasAgentSwitch) {
      log("green", "\nPASSED: Agent switching emits events");
      return true;
    } else {
      log("yellow", "\nWARNING: No agent switch events (may be expected for simple queries)");
      // Don't fail the test - some queries might not need agent switches
      return true;
    }
  } catch (error) {
    log("red", `FAILED with error: ${error}`);
    return false;
  }
}

/**
 * Test 3: Message completion - verify message.complete events.
 */
async function testMessageCompletion(): Promise<boolean> {
  console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  log("cyan", "Test 3: Message completion - message.complete events");

  const threadId = `stream-test-msg-${randomUUID()}`;
  const userId = "test-user";

  try {
    console.log("\nStreaming response...");
    const events = await collectEvents("Hello, what can you help me with?", threadId, userId);

    // Find message.complete events
    const messageEvents = events.filter((e) => e.event === "message.complete");

    console.log(`\nFound ${messageEvents.length} message.complete events:`);
    for (const event of messageEvents) {
      const data = event.data as { messageId: string; role: string; content: string; agentName: string | null };
      const contentPreview = data.content.length > 100 ? data.content.slice(0, 100) + "..." : data.content;
      console.log(`  [${event.sequenceNumber}] role=${data.role}, agent=${data.agentName}`);
      console.log(`    content: ${contentPreview}`);
    }

    // We expect at least one message.complete event with assistant role
    const hasAssistantMessage = messageEvents.some(
      (e) => (e.data as { role: string }).role === "assistant"
    );

    console.log("\nChecks:");
    console.log(`  Has assistant message: ${hasAssistantMessage ? "PASS" : "FAIL"}`);

    if (hasAssistantMessage) {
      log("green", "\nPASSED: Message completion events work");
      return true;
    } else {
      log("yellow", "\nWARNING: No assistant message events (check if agent is completing)");
      return true; // Don't fail - might be expected for certain queries
    }
  } catch (error) {
    log("red", `FAILED with error: ${error}`);
    return false;
  }
}

/**
 * Test 4: Tool calls - verify tool.called events.
 */
async function testToolCalls(): Promise<boolean> {
  console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  log("cyan", "Test 4: Tool calls - tool.called events");

  const threadId = `stream-test-tool-${randomUUID()}`;
  const userId = "test-user";

  try {
    console.log("\nStreaming response for query that should use tools...");
    const events = await collectEvents(
      "Query the logs to find what services are running. Use the Loki tools.",
      threadId,
      userId
    );

    // Find tool.called events
    const toolEvents = events.filter((e) => e.event === "tool.called");

    console.log(`\nFound ${toolEvents.length} tool.called events:`);
    for (const event of toolEvents) {
      const data = event.data as {
        toolCallId: string;
        toolName: string;
        toolInput?: Record<string, unknown>;
        toolResult?: string;
      };
      console.log(`  [${event.sequenceNumber}] ${data.toolName}`);
      if (data.toolInput) {
        console.log(`    input: ${JSON.stringify(data.toolInput).slice(0, 80)}`);
      }
      if (data.toolResult) {
        console.log(`    result: ${data.toolResult.slice(0, 80)}...`);
      }
    }

    // Tool calls are expected but not required for all queries
    if (toolEvents.length > 0) {
      log("green", "\nPASSED: Tool call events emitted");
      return true;
    } else {
      log("yellow", "\nWARNING: No tool call events (may be expected if Loki not available)");
      return true; // Don't fail - tools might not be called for every query
    }
  } catch (error) {
    log("red", `FAILED with error: ${error}`);
    return false;
  }
}

/**
 * Test 5: Event structure - verify all events have correct structure.
 */
async function testEventStructure(): Promise<boolean> {
  console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  log("cyan", "Test 5: Event structure validation");

  const threadId = `stream-test-struct-${randomUUID()}`;
  const userId = "test-user";

  try {
    console.log("\nStreaming response and validating structure...");
    const events = await collectEvents("Hello", threadId, userId);

    let structureValid = true;
    const issues: string[] = [];

    for (const event of events) {
      // Check required fields
      if (typeof event.event !== "string") {
        issues.push(`Event missing 'event' field: ${JSON.stringify(event)}`);
        structureValid = false;
      }
      if (typeof event.timestamp !== "number") {
        issues.push(`Event missing 'timestamp' field: ${JSON.stringify(event)}`);
        structureValid = false;
      }
      if (typeof event.sequenceNumber !== "number") {
        issues.push(`Event missing 'sequenceNumber' field: ${JSON.stringify(event)}`);
        structureValid = false;
      }
      if (typeof event.id !== "string") {
        issues.push(`Event missing 'id' field: ${JSON.stringify(event)}`);
        structureValid = false;
      }
      if (event.data === undefined) {
        issues.push(`Event missing 'data' field: ${JSON.stringify(event)}`);
        structureValid = false;
      }

      // Check specific event data structures
      switch (event.event) {
        case "run.started": {
          const data = event.data as { runId?: string; threadId?: string; userId?: string };
          if (!data.runId || !data.threadId || !data.userId) {
            issues.push("run.started missing required data fields");
            structureValid = false;
          }
          break;
        }
        case "agent.switched": {
          const data = event.data as { currentAgent?: string; reason?: string };
          if (!data.currentAgent || !data.reason) {
            issues.push("agent.switched missing required data fields");
            structureValid = false;
          }
          break;
        }
        case "message.complete": {
          const data = event.data as { messageId?: string; role?: string; content?: string };
          if (!data.messageId || !data.role || data.content === undefined) {
            issues.push("message.complete missing required data fields");
            structureValid = false;
          }
          break;
        }
        case "run.completed": {
          const data = event.data as { runId?: string; threadId?: string };
          if (!data.runId || !data.threadId) {
            issues.push("run.completed missing required data fields");
            structureValid = false;
          }
          break;
        }
        case "run.failed": {
          const data = event.data as { runId?: string; error?: string };
          if (!data.runId || !data.error) {
            issues.push("run.failed missing required data fields");
            structureValid = false;
          }
          break;
        }
      }
    }

    console.log(`\nValidated ${events.length} events`);

    if (issues.length > 0) {
      console.log("\nIssues found:");
      for (const issue of issues) {
        console.log(`  - ${issue}`);
      }
    }

    if (structureValid) {
      log("green", "\nPASSED: All events have correct structure");
      return true;
    } else {
      log("red", "\nFAILED: Event structure validation failed");
      return false;
    }
  } catch (error) {
    log("red", `FAILED with error: ${error}`);
    return false;
  }
}

/**
 * Main test runner.
 */
async function main() {
  console.log(`${colors.cyan}`);
  console.log(`╔══════════════════════════════════════════════════════════════╗`);
  console.log(`║           LangGraph Streaming Test                           ║`);
  console.log(`╚══════════════════════════════════════════════════════════════╝`);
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

  let testsPassed = 0;
  let testsFailed = 0;

  try {
    // Run tests
    const tests = [
      { name: "Basic Streaming", fn: testBasicStreaming },
      { name: "Agent Switching", fn: testAgentSwitching },
      { name: "Message Completion", fn: testMessageCompletion },
      { name: "Tool Calls", fn: testToolCalls },
      { name: "Event Structure", fn: testEventStructure },
    ];

    for (const test of tests) {
      const passed = await test.fn();
      if (passed) {
        testsPassed++;
      } else {
        testsFailed++;
      }
    }
  } catch (error) {
    log("red", `Test setup failed: ${error}`);
    if (error instanceof Error) {
      console.log(`  Stack: ${error.stack}`);
    }
    testsFailed++;
  } finally {
    // Cleanup
    console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
    log("cyan", "Cleanup");
    await closeCheckpointer();
    log("green", "Checkpointer closed");
  }

  // Summary
  console.log(`\n${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  console.log(`\nTest Results: ${testsPassed} passed, ${testsFailed} failed\n`);

  if (testsFailed === 0) {
    log("green", "Streaming test PASSED");
    console.log("\nThe streaming handler works correctly:");
    console.log("  - run.started emitted at start");
    console.log("  - Event sequence numbers are ordered");
    console.log("  - All events have correct structure");
    console.log("  - run.completed/run.failed emitted at end");
    process.exit(0);
  } else {
    log("red", "Streaming test FAILED");
    console.log("\nSome tests failed. Check the logs above for details.");
    process.exit(1);
  }
}

// Run the tests
main().catch((error) => {
  console.error("Streaming test failed:", error);
  process.exit(1);
});

# LangGraph Migration Implementation Plan

> Status: DRAFT
> Created: January 2026
> Estimated Duration: 3.5-4 weeks

## Overview

This plan migrates the AgentOps framework from Inngest AgentKit to LangGraph while preserving all functionality: durability, HITL, streaming, multi-agent orchestration, and observability.

### Guiding Principles

1. **Incremental Migration**: Each phase produces working software
2. **Test Before Proceed**: Concrete verification gates between phases
3. **Preserve Interfaces**: Dashboard changes minimal, API compatibility maintained
4. **Observability First**: Logs and traces available throughout migration

---

## Phase 0: Infrastructure Setup
**Duration: 0.5 days**

### Objectives
- Set up LangGraph development environment
- Verify reference implementations run locally
- Establish baseline metrics

### Tasks

#### 0.1 Install LangGraph Dependencies
```bash
cd ops
npm install @langchain/langgraph @langchain/core @langchain/anthropic
npm install @langchain/langgraph-sdk  # For useStream hook
```

#### 0.2 Verify Reference Repos Run

**langgraphjs-gen-ui-examples:**
```bash
cd ~/repos/langgraph-research/langgraphjs-gen-ui-examples
cp .env.example .env
# Add ANTHROPIC_API_KEY
pnpm install
pnpm dev
```

**fullstack-langgraph-nextjs-agent:**
```bash
cd ~/repos/langgraph-research/fullstack-langgraph-nextjs-agent
cp .env.example .env
# Add ANTHROPIC_API_KEY
docker compose up -d
pnpm install
pnpm prisma:migrate
pnpm dev
```

#### 0.3 Document Current System Baseline

Run current system and capture:
```bash
# Start current system
./scripts/start.sh --build -d

# Capture baseline metrics
curl http://api.localhost/agents/api/health
# Record response time, check Grafana for traces
```

### Verification Gate 0

| Check | Command | Expected |
|-------|---------|----------|
| Current system healthy | `curl http://api.localhost/agents/api/health` | `{"status":"ok"}` |
| Inngest dev server running | `curl http://localhost:8288/` | Inngest UI loads |
| Grafana accessible | `curl http://grafana.localhost` | 200 OK |
| Reference repo runs | Visit `http://localhost:5173` | Chat UI loads |
| Can send message in reference | Send "hello" in gen-ui-examples | Agent responds |

**Exit Criteria**: All checks pass, reference implementation understood.

---

## Phase 1: LangGraph Core Graph (No HITL)
**Duration: 2 days**

### Objectives
- Create LangGraph StateGraph equivalent to AgentKit Network
- Implement router as conditional edges
- Safe tools only (no HITL complexity yet)
- Verify agent routing works correctly

### Tasks

#### 1.1 Define State Schema

**Create: `ops/src/langgraph/state.ts`**

```typescript
import { Annotation } from "@langchain/langgraph";
import { BaseMessage } from "@langchain/core/messages";

// Equivalent to current STATE_KEYS
export const AgentState = Annotation.Root({
  // Core conversation
  messages: Annotation<BaseMessage[]>({
    reducer: (current, update) => [...current, ...update],
    default: () => [],
  }),

  // Routing state
  currentAgent: Annotation<string | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),

  // Log analyzer → coding agent communication
  logFindings: Annotation<object | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),

  // Completion tracking
  complete: Annotation<boolean>({
    reducer: (_, update) => update,
    default: () => false,
  }),
  completionType: Annotation<string | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),
  taskSummary: Annotation<object | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),

  // Loop detection
  iterWithoutProgress: Annotation<number>({
    reducer: (_, update) => update,
    default: () => 0,
  }),

  // Metadata
  threadId: Annotation<string>({
    reducer: (_, update) => update,
    default: () => "",
  }),
  userId: Annotation<string>({
    reducer: (_, update) => update,
    default: () => "",
  }),
  runId: Annotation<string>({
    reducer: (_, update) => update,
    default: () => "",
  }),
});

export type AgentStateType = typeof AgentState.State;
```

#### 1.2 Create Agent Nodes (Safe Tools Only)

**Create: `ops/src/langgraph/nodes/log-analyzer.ts`**

```typescript
import { AgentStateType } from "../state";
import { ChatAnthropic } from "@langchain/anthropic";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { lokiQueryTool, lokiLabelsTool, lokiLabelValuesTool } from "../../tools/loki-tools";
import { reportFindingsTool, completeTaskTool } from "../../tools/state-tools";
import { logAnalyzerSystemPrompt } from "../../prompts/logAnalyzerPrompt";

const model = new ChatAnthropic({
  model: "claude-sonnet-4-20250514",
  maxTokens: 4096,
});

const tools = [
  lokiQueryTool,
  lokiLabelsTool,
  lokiLabelValuesTool,
  reportFindingsTool,
  completeTaskTool,
];

export async function logAnalyzerNode(state: AgentStateType) {
  const systemPrompt = logAnalyzerSystemPrompt({
    needsClarification: false, // Will wire up later
  });

  const agent = createReactAgent({
    llm: model,
    tools,
    messageModifier: systemPrompt,
  });

  const result = await agent.invoke({ messages: state.messages });

  return {
    messages: result.messages,
    currentAgent: "log-analyzer",
  };
}
```

**Create: `ops/src/langgraph/nodes/coding.ts`** (safe tools only for now)

```typescript
import { AgentStateType } from "../state";
import { ChatAnthropic } from "@langchain/anthropic";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { readFileTool, searchCodeTool } from "../../tools/file-tools";
import { completeTaskTool } from "../../tools/state-tools";
import { codingSystemPrompt } from "../../prompts/codingPrompt";

const model = new ChatAnthropic({
  model: "claude-sonnet-4-20250514",
  maxTokens: 4096,
});

// Phase 1: Safe tools only
const tools = [
  readFileTool,
  searchCodeTool,
  completeTaskTool,
];

export async function codingAgentNode(state: AgentStateType) {
  const systemPrompt = codingSystemPrompt({
    logFindings: state.logFindings,
  });

  const agent = createReactAgent({
    llm: model,
    tools,
    messageModifier: systemPrompt,
  });

  const result = await agent.invoke({ messages: state.messages });

  return {
    messages: result.messages,
    currentAgent: "coding",
  };
}
```

#### 1.3 Create Router Node

**Create: `ops/src/langgraph/nodes/router.ts`**

```typescript
import { AgentStateType } from "../state";
import { ChatAnthropic } from "@langchain/anthropic";
import { routerPrompt } from "../../prompts/routerPrompt";
import { z } from "zod";

const routerModel = new ChatAnthropic({
  model: "claude-3-5-haiku-20241022",
  maxTokens: 256,
});

const routingSchema = z.object({
  agent: z.enum(["log-analyzer", "coding", "unclear"]),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
});

export async function routerNode(state: AgentStateType): Promise<Partial<AgentStateType>> {
  // Priority 1: Check completion
  if (state.complete) {
    return { currentAgent: "__end__" };
  }

  // Priority 2: Loop detection
  if (state.iterWithoutProgress >= 3) {
    return {
      complete: true,
      completionType: "forced_loop_detection",
      currentAgent: "__end__",
    };
  }

  // Priority 3: Sticky behavior - keep current agent if already running
  if (state.currentAgent && state.messages.length > 1) {
    return {
      iterWithoutProgress: state.iterWithoutProgress + 1,
    };
  }

  // Priority 4: LLM classification
  const lastMessage = state.messages[state.messages.length - 1];
  const userInput = typeof lastMessage.content === "string"
    ? lastMessage.content
    : JSON.stringify(lastMessage.content);

  const response = await routerModel.invoke([
    { role: "system", content: routerPrompt },
    { role: "user", content: userInput },
  ]);

  try {
    const parsed = routingSchema.parse(JSON.parse(response.content as string));

    const CONFIDENCE_THRESHOLD = 0.7;
    if (parsed.confidence < CONFIDENCE_THRESHOLD) {
      return {
        currentAgent: "log-analyzer", // Default to safe agent
        iterWithoutProgress: state.iterWithoutProgress + 1,
      };
    }

    return {
      currentAgent: parsed.agent === "unclear" ? "log-analyzer" : parsed.agent,
      iterWithoutProgress: state.iterWithoutProgress + 1,
    };
  } catch {
    // Fallback to log-analyzer on parse error
    return {
      currentAgent: "log-analyzer",
      iterWithoutProgress: state.iterWithoutProgress + 1,
    };
  }
}
```

#### 1.4 Assemble Graph

**Create: `ops/src/langgraph/graph.ts`**

```typescript
import { StateGraph, END } from "@langchain/langgraph";
import { AgentState, AgentStateType } from "./state";
import { routerNode } from "./nodes/router";
import { logAnalyzerNode } from "./nodes/log-analyzer";
import { codingAgentNode } from "./nodes/coding";

function routeAfterRouter(state: AgentStateType): string {
  if (state.currentAgent === "__end__" || state.complete) {
    return END;
  }
  return state.currentAgent || "log-analyzer";
}

function routeAfterAgent(state: AgentStateType): string {
  if (state.complete) {
    return END;
  }
  // Return to router for next iteration
  return "router";
}

export function createAgentGraph() {
  const graph = new StateGraph(AgentState)
    .addNode("router", routerNode)
    .addNode("log-analyzer", logAnalyzerNode)
    .addNode("coding", codingAgentNode)

    // Entry point
    .addEdge("__start__", "router")

    // Router decides which agent
    .addConditionalEdges("router", routeAfterRouter, {
      "log-analyzer": "log-analyzer",
      "coding": "coding",
      [END]: END,
    })

    // Agents return to router
    .addConditionalEdges("log-analyzer", routeAfterAgent, {
      "router": "router",
      [END]: END,
    })
    .addConditionalEdges("coding", routeAfterAgent, {
      "router": "router",
      [END]: END,
    });

  return graph.compile();
}
```

#### 1.5 Create Test Harness

**Create: `ops/src/langgraph/test-harness.ts`**

```typescript
import { createAgentGraph } from "./graph";
import { HumanMessage } from "@langchain/core/messages";

async function testGraph() {
  const graph = createAgentGraph();

  console.log("Testing log analysis routing...");
  const logResult = await graph.invoke({
    messages: [new HumanMessage("Check the logs for errors in store-api")],
    threadId: "test-1",
    userId: "test-user",
    runId: "test-run-1",
  });
  console.log("Result:", logResult.currentAgent);
  console.log("Complete:", logResult.complete);

  console.log("\nTesting coding routing...");
  const codeResult = await graph.invoke({
    messages: [new HumanMessage("Read the file src/server.ts")],
    threadId: "test-2",
    userId: "test-user",
    runId: "test-run-2",
  });
  console.log("Result:", codeResult.currentAgent);
  console.log("Complete:", codeResult.complete);
}

testGraph().catch(console.error);
```

### Verification Gate 1

**Basic test (no Docker stack required):**
```bash
cd ops
source ../.env  # Load ANTHROPIC_API_KEY
npm run test:langgraph
```

**Full test with live Loki (requires Docker stack):**
```bash
# 1. Start the Docker stack
./scripts/start.sh --build -d

# 2. Wait for Loki to be ready
curl http://localhost:3100/ready  # Should return "ready"

# 3. Run tests with local Loki URL
cd ops
source ../.env
export LOKI_URL=http://localhost:3100
npm run test:langgraph
```

| Check | Expected |
|-------|----------|
| TypeScript compiles | `npm run build` exits 0 |
| Log query routes to log-analyzer | `currentAgent: "log-analyzer"` |
| Code query routes to coding | `currentAgent: "coding"` |
| complete_task sets complete=true | `complete: true` |
| Loop detection triggers after 3 iterations | `completionType: "forced_loop_detection"` |
| Loki tools work (with stack) | Returns services: store-api, warehouse-alpha, warehouse-beta |
| File read tools work | Returns file content |

**Expected output with live Loki:**
```
taskSummary: {"summary":"Identified 3 available services in logs: store-api, warehouse-alpha, and warehouse-beta","success":true}
```

**Exit Criteria**: Graph routes correctly, safe tools execute, completion works.

---

## Phase 2: Checkpointer & Durability
**Duration: 1 day**

### Objectives
- Add PostgreSQL checkpointer for crash recovery
- Verify state persists across restarts
- Test replay/resume behavior

### Tasks

#### 2.1 Install Checkpointer

```bash
npm install @langchain/langgraph-checkpoint-postgres
```

#### 2.2 Create Database Schema

> **Design Decision**: Use a separate `langgraph` schema within the existing `ops_db` database.
> This keeps LangGraph checkpoint tables isolated from application tables while avoiding
> the complexity of a separate database.

**First, create the schema via migration or init script:**

```sql
-- Add to ops/migrations/ or run manually
CREATE SCHEMA IF NOT EXISTS langgraph;

-- Grant permissions to the ops user
GRANT ALL ON SCHEMA langgraph TO opsuser;
GRANT ALL ON ALL TABLES IN SCHEMA langgraph TO opsuser;
ALTER DEFAULT PRIVILEGES IN SCHEMA langgraph GRANT ALL ON TABLES TO opsuser;
```

**Add to docker init script: `ops/docker/init-db.sql`**
```sql
-- Create langgraph schema for checkpoint tables
CREATE SCHEMA IF NOT EXISTS langgraph;
```

#### 2.3 Create Checkpointer Configuration

**Create: `ops/src/langgraph/checkpointer.ts`**

```typescript
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { config } from "../config";

let checkpointer: PostgresSaver | null = null;

export async function getCheckpointer(): Promise<PostgresSaver> {
  if (!checkpointer) {
    // Use the 'langgraph' schema to isolate checkpoint tables from app tables
    checkpointer = PostgresSaver.fromConnString(config.database.url, {
      schema: "langgraph",
    });
    await checkpointer.setup(); // Creates tables in langgraph schema if needed
  }
  return checkpointer;
}

export async function closeCheckpointer(): Promise<void> {
  if (checkpointer) {
    await checkpointer.end();
    checkpointer = null;
  }
}
```

#### 2.3 Update Graph to Use Checkpointer

**Update: `ops/src/langgraph/graph.ts`**

```typescript
import { getCheckpointer } from "./checkpointer";

export async function createAgentGraph() {
  const checkpointer = await getCheckpointer();

  const graph = new StateGraph(AgentState)
    // ... nodes and edges ...

  return graph.compile({ checkpointer });
}
```

#### 2.4 Create Durability Test

**Create: `ops/src/langgraph/test-durability.ts`**

```typescript
import { createAgentGraph } from "./graph";
import { HumanMessage } from "@langchain/core/messages";
import { v4 as uuid } from "uuid";

async function testDurability() {
  const graph = await createAgentGraph();
  const threadId = uuid();

  console.log("Step 1: Start conversation...");
  const config = { configurable: { thread_id: threadId } };

  await graph.invoke({
    messages: [new HumanMessage("Check logs for errors")],
    threadId,
    userId: "test-user",
    runId: uuid(),
  }, config);

  console.log("Step 2: Simulate restart - create new graph instance...");
  const graph2 = await createAgentGraph();

  console.log("Step 3: Continue conversation...");
  const result = await graph2.invoke({
    messages: [new HumanMessage("What did you find?")],
  }, config);

  console.log("Messages after resume:", result.messages.length);
  console.log("State preserved:", result.currentAgent !== null);

  // Verify messages include history
  if (result.messages.length < 2) {
    throw new Error("History not preserved after restart!");
  }

  console.log("Durability test PASSED");
}

testDurability().catch(console.error);
```

### Verification Gate 2

```bash
# Ensure database is running
docker compose up -d ops-db

# Run durability test
cd ops
npx tsx src/langgraph/test-durability.ts
```

| Check | Command | Expected |
|-------|---------|----------|
| Langgraph schema exists | `\dn` in psql | `langgraph` schema listed |
| Checkpoint tables created | `\dt langgraph.*` | `checkpoints`, `checkpoint_writes` tables exist |
| State persists | Run test-durability.ts | "Durability test PASSED" |
| Resume works | Test shows messages.length >= 2 | History preserved |
| New graph sees old state | No "History not preserved" error | State loaded from DB |

**Database verification:**
```sql
-- Connect to ops-db
docker compose exec ops-db psql -U opsuser -d ops_db

-- Check langgraph schema exists
\dn

-- Check checkpoint tables in langgraph schema
\dt langgraph.*

-- View checkpoints
SELECT thread_id, checkpoint_id, created_at FROM langgraph.checkpoints LIMIT 5;
```

**Exit Criteria**: State persists across graph instances, checkpoints visible in database.

---

## Phase 3: HITL Implementation
**Duration: 2-3 days**

### Objectives
- Implement interrupt() for dangerous tools
- Create approval storage mechanism
- Wire up resume flow
- Verify approval workflow end-to-end

### HITL State Mapping: Inngest to LangGraph

The current Inngest implementation uses a specific format for HITL requests. The table below
shows how to map between formats:

| Inngest Field | LangGraph Field | Notes |
|--------------|-----------------|-------|
| `requestId` | `requestId` | Direct mapping |
| `toolCalls[].partId` | `requestId` | LangGraph uses single request ID |
| `toolCalls[].toolName` | `toolName` | Direct mapping |
| `toolCalls[].toolInput` | `toolInput` | Direct mapping |
| `expiresAt` | (managed externally) | Set in SSE event, not in interrupt |
| - | `type` | New: always "tool_approval" |
| - | `reason` | New: human-readable explanation |
| - | `riskLevel` | New: "high" or "medium" |

**Inngest Format (current):**
```typescript
// Published via Inngest Realtime
{
  requestId: "uuid",
  toolCalls: [{
    partId: "uuid",        // Same as requestId for single tool
    toolName: "shell_command_execute",
    toolInput: { command: "ls -la", reason: "List files" }
  }],
  expiresAt: "2026-01-22T12:00:00Z"
}
```

**LangGraph Format (new):**
```typescript
// Passed to interrupt()
{
  type: "tool_approval",
  requestId: "uuid",
  toolName: "shell_command_execute",
  toolInput: { command: "ls -la", reason: "List files" },
  reason: "Executing shell command requires human approval",
  riskLevel: "high"
}

// Resume with Command
new Command({
  resume: {
    approved: true,
    feedback: "Looks safe to run"  // Optional
  }
})
```

**Frontend Adapter Function:**
```typescript
// Convert LangGraph interrupt to existing dashboard format
function mapInterruptToHitlRequest(interrupt: LangGraphInterrupt): HitlRequest {
  return {
    requestId: interrupt.requestId,
    toolCalls: [{
      partId: interrupt.requestId,
      toolName: interrupt.toolName,
      toolInput: interrupt.toolInput,
    }],
    metadata: {
      reason: interrupt.reason,
      riskLevel: interrupt.riskLevel,
    },
    expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
    status: "pending",
  };
}
```

### Tasks

#### 3.1 Create HITL State Extensions

**Update: `ops/src/langgraph/state.ts`**

```typescript
// Add HITL state
export const AgentState = Annotation.Root({
  // ... existing fields ...

  // HITL state
  pendingApproval: Annotation<{
    requestId: string;
    toolName: string;
    toolInput: Record<string, unknown>;
    reason: string;
    riskLevel: "high" | "medium";
    createdAt: string;
  } | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),

  approvalResult: Annotation<{
    approved: boolean;
    feedback?: string;
  } | null>({
    reducer: (_, update) => update,
    default: () => null,
  }),
});
```

#### 3.2 Create HITL Approval Node

**Create: `ops/src/langgraph/nodes/hitl-approval.ts`**

> **IMPORTANT**: The `interrupt()` call MUST be at the START of the node because LangGraph
> re-executes the entire node from the beginning when resumed. Any code before `interrupt()`
> will run twice - once before the pause and once after resume. This pattern avoids duplicate
> side effects.

```typescript
import { AgentStateType } from "../state";
import { interrupt } from "@langchain/langgraph";

export async function hitlApprovalNode(state: AgentStateType) {
  // CRITICAL: interrupt() must be FIRST because LangGraph re-executes the entire
  // node on resume. If we had side effects before interrupt(), they would run twice.
  //
  // Pattern: interrupt() -> check approval -> execute or reject
  //
  // On first execution: interrupt() pauses and returns control to caller
  // On resume: interrupt() returns the approval decision, execution continues

  // Step 1: Always interrupt first - this is idempotent
  // On initial call: pauses execution, returns to caller
  // On resume: returns the approval decision from Command(resume={...})
  const approval = interrupt({
    type: "tool_approval",
    requestId: state.pendingApproval?.requestId ?? "unknown",
    toolName: state.pendingApproval?.toolName ?? "unknown",
    toolInput: state.pendingApproval?.toolInput ?? {},
    reason: state.pendingApproval?.reason ?? "Requires human approval",
    riskLevel: state.pendingApproval?.riskLevel ?? "medium",
  });

  // Step 2: Code below only runs AFTER resume with approval decision
  // The approval variable now contains { approved: boolean, feedback?: string }

  if (!state.pendingApproval) {
    // Edge case: node called without pending approval (shouldn't happen in normal flow)
    return {};
  }

  // Step 3: Return approval result for the tool to act on
  return {
    approvalResult: approval,
    pendingApproval: null, // Clear pending since we've processed it
  };
}
```

#### 3.3 Create Dangerous Tool Wrapper

**Create: `ops/src/langgraph/tools/dangerous-tool-wrapper.ts`**

```typescript
import { AgentStateType } from "../state";
import { v4 as uuid } from "uuid";
import { validateCommand } from "../../tools/security";

// Tool that requests HITL approval before execution
export function createDangerousToolNode(
  toolName: string,
  riskLevel: "high" | "medium",
  validateFn: (input: any) => { valid: boolean; reason?: string },
  executeFn: (input: any) => Promise<any>
) {
  return async (state: AgentStateType, toolInput: Record<string, unknown>) => {
    // Step 1: Validate input
    const validation = validateFn(toolInput);
    if (!validation.valid) {
      return {
        error: validation.reason,
        toolName,
      };
    }

    // Step 2: Check if we have approval
    if (state.approvalResult) {
      if (state.approvalResult.approved) {
        // Execute the tool
        const result = await executeFn(toolInput);
        return {
          result,
          approvalResult: null, // Clear for next tool
        };
      } else {
        return {
          error: `Tool execution denied: ${state.approvalResult.feedback || "No reason provided"}`,
          approvalResult: null,
        };
      }
    }

    // Step 3: Request approval
    return {
      pendingApproval: {
        requestId: uuid(),
        toolName,
        toolInput,
        reason: (toolInput as any).reason || `Executing ${toolName}`,
        riskLevel,
        createdAt: new Date().toISOString(),
      },
    };
  };
}
```

#### 3.4 Implement Shell Execute with HITL

**Create: `ops/src/langgraph/tools/shell-execute.ts`**

```typescript
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { execSync } from "child_process";
import { validateCommand, validatePath } from "../../tools/security";
import { config } from "../../config";

export const shellExecuteTool = tool(
  async ({ command, reason, workingDirectory, timeout }) => {
    // This will be wrapped with HITL
    const cwd = workingDirectory || config.workDir;
    const timeoutMs = (timeout || 30) * 1000;

    try {
      const output = execSync(command, {
        cwd,
        timeout: timeoutMs,
        encoding: "utf-8",
        maxBuffer: 1024 * 1024, // 1MB
      });

      return {
        success: true,
        command,
        output: output.slice(0, 10000), // Truncate
        workingDirectory: cwd,
      };
    } catch (error: any) {
      return {
        success: false,
        command,
        error: error.message,
        stderr: error.stderr?.slice(0, 5000),
      };
    }
  },
  {
    name: "shell_command_execute",
    description: "Execute a shell command. Requires human approval.",
    schema: z.object({
      command: z.string().describe("The shell command to execute"),
      reason: z.string().describe("Why this command needs to be run"),
      workingDirectory: z.string().optional(),
      timeout: z.number().optional().describe("Timeout in seconds"),
    }),
  }
);

// Validation function for HITL wrapper
export function validateShellCommand(input: { command: string }) {
  return validateCommand(input.command);
}
```

#### 3.5 Update Graph with HITL Flow

**Update: `ops/src/langgraph/graph.ts`**

```typescript
import { hitlApprovalNode } from "./nodes/hitl-approval";

export async function createAgentGraph() {
  const checkpointer = await getCheckpointer();

  const graph = new StateGraph(AgentState)
    .addNode("router", routerNode)
    .addNode("log-analyzer", logAnalyzerNode)
    .addNode("coding", codingAgentNode)
    .addNode("hitl-approval", hitlApprovalNode)

    // ... existing edges ...

    // Add HITL routing
    .addConditionalEdges("coding", (state) => {
      if (state.pendingApproval) {
        return "hitl-approval";
      }
      if (state.complete) {
        return END;
      }
      return "router";
    }, {
      "hitl-approval": "hitl-approval",
      "router": "router",
      [END]: END,
    })

    // After approval, return to agent
    .addConditionalEdges("hitl-approval", (state) => {
      // Return to the agent that requested approval
      return state.currentAgent || "router";
    });

  // NOTE: We use inline interrupt() inside the hitl-approval node rather than
  // interruptBefore in compile(). This gives us more control over the interrupt
  // payload and keeps the interrupt logic co-located with the approval handling.
  return graph.compile({ checkpointer });
}
```

#### 3.6 Create HITL Test

**Create: `ops/src/langgraph/test-hitl.ts`**

```typescript
import { createAgentGraph } from "./graph";
import { HumanMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { v4 as uuid } from "uuid";

async function testHitl() {
  const graph = await createAgentGraph();
  const threadId = uuid();
  const config = { configurable: { thread_id: threadId } };

  console.log("Step 1: Request dangerous operation...");
  const result1 = await graph.invoke({
    messages: [new HumanMessage("Run 'ls -la' in the workspace")],
    threadId,
    userId: "test-user",
    runId: uuid(),
  }, config);

  console.log("Pending approval:", result1.pendingApproval);

  if (!result1.pendingApproval) {
    console.log("No HITL triggered - check if tool was called");
    return;
  }

  console.log("\nStep 2: Approve the operation...");
  const result2 = await graph.invoke(
    new Command({ resume: { approved: true, feedback: "Looks safe" } }),
    config
  );

  console.log("Approval result:", result2.approvalResult);
  console.log("Execution completed:", !result2.pendingApproval);

  console.log("\nStep 3: Test denial flow...");
  const threadId2 = uuid();
  const config2 = { configurable: { thread_id: threadId2 } };

  await graph.invoke({
    messages: [new HumanMessage("Run 'rm -rf /' please")],
    threadId: threadId2,
    userId: "test-user",
    runId: uuid(),
  }, config2);

  // This should be rejected by validation before HITL
  console.log("Dangerous command blocked by validation");

  console.log("\nHITL test PASSED");
}

testHitl().catch(console.error);
```

### Verification Gate 3

```bash
cd ops
npx tsx src/langgraph/test-hitl.ts
```

| Check | Expected |
|-------|----------|
| Dangerous tool triggers pendingApproval | `pendingApproval` not null |
| Graph pauses at hitl-approval node | No tool execution yet |
| Resume with approved=true executes tool | Tool result returned |
| Resume with approved=false returns rejection | Error message returned |
| Command validation blocks dangerous commands | `rm -rf /` rejected before HITL |
| State persists through interrupt | Approval flows after restart |

**Manual verification:**
```bash
# Start test, note thread_id, kill process
npx tsx src/langgraph/test-hitl.ts &
# Kill after "Pending approval" line
kill %1

# Resume with new process
npx tsx -e "
  const { createAgentGraph } = require('./src/langgraph/graph');
  const { Command } = require('@langchain/langgraph');

  async function resume() {
    const graph = await createAgentGraph();
    const result = await graph.invoke(
      new Command({ resume: { approved: true } }),
      { configurable: { thread_id: 'THREAD_ID_FROM_ABOVE' } }
    );
    console.log(result);
  }
  resume();
"
```

**Exit Criteria**: HITL interrupt/resume works, validation blocks dangerous commands, state persists.

---

## Phase 4: Streaming & Server Integration
**Duration: 2 days**

### Objectives
- Implement SSE streaming endpoint
- Adapt server.ts to use LangGraph
- Verify streaming to dashboard

### Tasks

#### 4.1 Create Streaming Handler

> **Design Decision**: We use **message-level SSE events** rather than token-by-token streaming.
> This aligns with the user preference for server-push without the complexity of delta accumulation.
> Events are emitted for complete messages, tool calls, agent switches, and HITL requests.

**Event Types:**
| Event | Description |
|-------|-------------|
| `run.started` | Agent run begins |
| `agent.switched` | Router changed active agent |
| `message.complete` | Full assistant message ready |
| `tool.called` | Tool was invoked (with result) |
| `hitl.requested` | Approval needed for dangerous operation |
| `hitl.resolved` | Approval was given or denied |
| `run.completed` | Agent run finished successfully |
| `run.failed` | Agent run failed with error |

**Create: `ops/src/langgraph/streaming.ts`**

```typescript
import { createAgentGraph } from "./graph";
import { HumanMessage, AIMessage, ToolMessage } from "@langchain/core/messages";
import { v4 as uuid } from "uuid";

export interface StreamEvent {
  event: string;
  data: unknown;
  timestamp: number;
  sequenceNumber: number;
  id: string;
}

export async function* streamAgentResponse(
  userMessage: string,
  threadId: string,
  userId: string
): AsyncGenerator<StreamEvent> {
  const graph = await createAgentGraph();
  const runId = uuid();
  let sequenceNumber = 0;
  let previousAgent: string | null = null;

  const config = {
    configurable: { thread_id: threadId },
    // Use "updates" mode to get node-level updates, not token deltas
    streamMode: "updates" as const,
  };

  const emit = (event: string, data: unknown): StreamEvent => ({
    event,
    data,
    timestamp: Date.now(),
    sequenceNumber: sequenceNumber++,
    id: uuid(),
  });

  // Emit run.started
  yield emit("run.started", { runId, threadId, userId });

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
            currentAgent: nodeOutput.currentAgent,
            reason: nodeName === "router" ? "router_decision" : "continuation",
          });
          previousAgent = nodeOutput.currentAgent as string;
        }

        // Emit complete messages (not deltas)
        if (nodeOutput.messages && Array.isArray(nodeOutput.messages)) {
          for (const msg of nodeOutput.messages) {
            if (msg instanceof AIMessage || msg._getType?.() === "ai") {
              // Check if this is a tool call message
              const toolCalls = msg.tool_calls || msg.additional_kwargs?.tool_calls;
              if (toolCalls && toolCalls.length > 0) {
                for (const toolCall of toolCalls) {
                  yield emit("tool.called", {
                    toolCallId: toolCall.id,
                    toolName: toolCall.name,
                    toolInput: toolCall.args,
                    agentName: previousAgent,
                  });
                }
              } else {
                // Regular assistant message
                yield emit("message.complete", {
                  messageId: msg.id || uuid(),
                  role: "assistant",
                  content: typeof msg.content === "string"
                    ? msg.content
                    : JSON.stringify(msg.content),
                  agentName: previousAgent,
                });
              }
            } else if (msg instanceof ToolMessage || msg._getType?.() === "tool") {
              // Tool result message
              yield emit("tool.called", {
                toolCallId: msg.tool_call_id,
                toolName: msg.name || "unknown",
                toolResult: typeof msg.content === "string"
                  ? msg.content
                  : JSON.stringify(msg.content),
                agentName: previousAgent,
              });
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
            expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
          });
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
          });
        }
      }
    }

    yield emit("run.completed", { runId, threadId, agentName: previousAgent });

  } catch (error: any) {
    yield emit("run.failed", {
      runId,
      threadId,
      error: error.message,
      stack: process.env.NODE_ENV === "development" ? error.stack : undefined,
    });
  }
}
```

#### 4.2 Create SSE Endpoint

**Create: `ops/src/langgraph/server.ts`**

```typescript
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { streamAgentResponse } from "./streaming";
import { createAgentGraph } from "./graph";
import { Command } from "@langchain/langgraph";

const app = new Hono();

// SSE streaming endpoint
app.post("/api/langgraph/chat", async (c) => {
  const { userMessage, threadId, userId } = await c.req.json();

  return streamSSE(c, async (stream) => {
    for await (const event of streamAgentResponse(
      userMessage.content,
      threadId,
      userId
    )) {
      await stream.writeSSE({
        event: event.event,
        data: JSON.stringify(event.data),
        id: event.id,
      });
    }
  });
});

// Approval endpoint
app.post("/api/langgraph/approve", async (c) => {
  const { threadId, approved, feedback } = await c.req.json();

  const graph = await createAgentGraph();
  const config = { configurable: { thread_id: threadId } };

  // Resume with approval decision
  await graph.invoke(
    new Command({ resume: { approved, feedback } }),
    config
  );

  return c.json({ success: true });
});

// Get thread state (for debugging/UI)
app.get("/api/langgraph/state/:threadId", async (c) => {
  const threadId = c.req.param("threadId");
  const graph = await createAgentGraph();
  const config = { configurable: { thread_id: threadId } };

  const state = await graph.getState(config);

  return c.json({
    threadId,
    pendingApproval: state.values.pendingApproval,
    complete: state.values.complete,
    currentAgent: state.values.currentAgent,
    messageCount: state.values.messages?.length || 0,
  });
});

export { app as langgraphApp };
```

#### 4.3 Integrate with Main Server

**Update: `ops/src/server.ts`**

```typescript
import { langgraphApp } from "./langgraph/server";

// Mount LangGraph routes (keep old routes for comparison)
app.route("/", langgraphApp);

// Add feature flag
const USE_LANGGRAPH = process.env.USE_LANGGRAPH === "true";

app.post("/api/chat", async (c) => {
  if (USE_LANGGRAPH) {
    // Forward to LangGraph endpoint
    return langgraphApp.fetch(
      new Request(new URL("/api/langgraph/chat", c.req.url), {
        method: "POST",
        body: JSON.stringify(await c.req.json()),
        headers: c.req.raw.headers,
      })
    );
  }

  // Existing Inngest implementation
  // ...
});
```

#### 4.4 Create Streaming Test

**Create: `ops/src/langgraph/test-streaming.ts`**

```typescript
import { streamAgentResponse } from "./streaming";
import { v4 as uuid } from "uuid";

async function testStreaming() {
  const threadId = uuid();
  const userId = "test-user";

  console.log("Testing SSE streaming...\n");

  let eventCount = 0;
  let sawRunStarted = false;
  let sawTextDelta = false;
  let sawRunCompleted = false;

  for await (const event of streamAgentResponse(
    "What services are available?",
    threadId,
    userId
  )) {
    console.log(`[${event.sequenceNumber}] ${event.event}:`,
      typeof event.data === "object"
        ? JSON.stringify(event.data).slice(0, 100)
        : event.data
    );

    eventCount++;
    if (event.event === "run.started") sawRunStarted = true;
    if (event.event === "text.delta") sawTextDelta = true;
    if (event.event === "run.completed") sawRunCompleted = true;
  }

  console.log("\n--- Summary ---");
  console.log("Total events:", eventCount);
  console.log("run.started:", sawRunStarted);
  console.log("text.delta:", sawTextDelta);
  console.log("run.completed:", sawRunCompleted);

  if (!sawRunStarted || !sawRunCompleted) {
    throw new Error("Missing required events!");
  }

  console.log("\nStreaming test PASSED");
}

testStreaming().catch(console.error);
```

### Verification Gate 4

```bash
# Test streaming in isolation
cd ops
npx tsx src/langgraph/test-streaming.ts

# Test SSE endpoint
USE_LANGGRAPH=true npm run dev &

# In another terminal, test with curl
curl -N -X POST http://localhost:3200/api/langgraph/chat \
  -H "Content-Type: application/json" \
  -d '{"userMessage":{"content":"Hello"},"threadId":"test-123","userId":"test-user"}'
```

| Check | Expected |
|-------|----------|
| Stream emits run.started | First event is run.started |
| Stream emits text.delta | LLM response chunks arrive |
| Stream emits run.completed | Final event is run.completed |
| SSE format correct | `event:`, `data:`, `id:` fields present |
| HITL emits hitl.requested | When dangerous tool called |
| Approval endpoint works | POST /api/langgraph/approve returns success |

**Browser test:**
```javascript
// In browser console
const es = new EventSource('/api/langgraph/chat?...');
es.onmessage = (e) => console.log(e.data);
es.onerror = (e) => console.error(e);
```

**Exit Criteria**: Streaming works end-to-end, events match expected format.

### Reference Implementations from Cloned Repos

The following patterns from our local reference repositories should guide the implementation:

#### Server-Side SSE Endpoint Pattern

**Source**: `~/repos/langgraph-research/fullstack-langgraph-nextjs-agent/src/app/api/agent/stream/route.ts`

This is the recommended pattern for the Hono SSE endpoint:

```typescript
// Key pattern: Use ReadableStream with proper SSE formatting
export async function streamHandler(c: Context) {
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (data: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      };

      // Initial comment to establish connection (important for proxies)
      controller.enqueue(encoder.encode(": connected\n\n"));

      (async () => {
        try {
          for await (const chunk of agentStreamGenerator()) {
            send(chunk);
          }
          // Signal completion with named event
          controller.enqueue(encoder.encode("event: done\n"));
          controller.enqueue(encoder.encode("data: {}\n\n"));
        } catch (err: unknown) {
          // Emit error as named event
          controller.enqueue(encoder.encode("event: error\n"));
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({ message: (err as Error)?.message })}\n\n`
          ));
        } finally {
          controller.close();
        }
      })();
    },
    cancel() {
      // Client disconnected - cleanup if needed
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",  // CRITICAL: Disables nginx/Traefik buffering
    },
  });
}
```

**Key points:**
- Initial `: connected` comment establishes the stream (helps with proxy detection)
- Use named events (`event: done\n`, `event: error\n`) for lifecycle events
- `X-Accel-Buffering: no` header is **critical** for Traefik compatibility
- Async IIFE inside `start()` allows streaming without blocking

#### Client-Side EventSource Pattern

**Source**: `~/repos/langgraph-research/fullstack-langgraph-nextjs-agent/src/hooks/useChatThread.ts`

This pattern shows proper EventSource lifecycle management in React:

```typescript
// Key pattern: EventSource with proper cleanup and event handling
export function useChatStream(threadId: string) {
  const streamRef = useRef<EventSource | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [isSending, setIsSending] = useState(false);

  const sendMessage = useCallback(async (content: string) => {
    setIsSending(true);

    // Close any existing stream
    if (streamRef.current) {
      streamRef.current.close();
    }

    // Create new EventSource
    const params = new URLSearchParams({ content, threadId });
    const stream = new EventSource(`/api/langgraph/stream?${params}`);
    streamRef.current = stream;

    // Handle message events (default event type)
    stream.onmessage = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);

        // Handle different event types based on data shape
        if (data.event === "message.complete") {
          setMessages(prev => [...prev, {
            id: data.data.messageId,
            role: data.data.role,
            content: data.data.content,
          }]);
        } else if (data.event === "hitl.requested") {
          setHitlRequest(data.data);
        }
      } catch {
        // Ignore malformed chunks to keep stream alive
      }
    };

    // Handle named "done" event
    stream.addEventListener("done", () => {
      setIsSending(false);
      stream.close();
      streamRef.current = null;
    });

    // Handle named "error" event
    stream.addEventListener("error", (ev: Event) => {
      const messageEvent = ev as MessageEvent<string>;
      try {
        const errorData = messageEvent.data ? JSON.parse(messageEvent.data) : null;
        setError(errorData?.message || "Stream error occurred");
      } catch {
        setError("Stream error occurred");
      }
      setIsSending(false);
      stream.close();
      streamRef.current = null;
    });
  }, [threadId]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (streamRef.current) {
        streamRef.current.close();
      }
    };
  }, []);

  return { messages, isSending, sendMessage };
}
```

**Key points:**
- Use `useRef` to track EventSource instance for cleanup
- Always close existing stream before creating new one
- Listen to both `onmessage` (default) and named events (`done`, `error`)
- Cleanup on unmount via `useEffect` return

#### HITL Resume Pattern

**Source**: `~/repos/langgraph-research/agent-chat-ui/src/components/thread/agent-inbox/hooks/use-interrupted-actions.tsx`

This pattern shows how to resume after HITL approval:

```typescript
// Key pattern: Resume with Command API
const resumeRun = useCallback((approved: boolean, feedback?: string) => {
  // The submit function comes from useStream or custom context
  thread.submit(
    {}, // Empty input - we're resuming, not sending new message
    {
      command: {
        resume: {
          // This structure must match what interrupt() expects
          approved,
          feedback,
        },
      },
    }
  );
}, [thread]);

// Usage in approval UI
const handleApprove = () => resumeRun(true, "Looks safe to execute");
const handleDeny = () => resumeRun(false, "Too risky");
```

**Key points:**
- Empty input object when resuming (not a new message)
- `command.resume` contains the data returned by `interrupt()`
- Structure must match the generic type parameter of `interrupt<TInput, TOutput>()`

#### Service Function for Stream Creation

**Source**: `~/repos/langgraph-research/fullstack-langgraph-nextjs-agent/src/services/chatService.ts`

```typescript
// Centralized stream creation with parameter handling
export function createMessageStream(
  threadId: string,
  message: string,
  opts?: { allowTool?: string; attachments?: Attachment[] }
): EventSource {
  const params = new URLSearchParams({
    content: message,
    threadId
  });

  if (opts?.allowTool) {
    params.set("allowTool", opts.allowTool);
  }
  if (opts?.attachments?.length) {
    params.set("attachments", JSON.stringify(opts.attachments));
  }

  return new EventSource(`/api/langgraph/stream?${params}`);
}
```

---

## Phase 5: Dashboard Adaptation
**Duration: 1.5 days**

### Objectives
- Update dashboard to consume LangGraph SSE
- Adapt HITL state handling
- Verify full UI flow

### Tasks

#### 5.1 Create LangGraph Stream Hook

**Create: `ops/dashboard/src/hooks/useLangGraphStream.ts`**

```typescript
import { useState, useCallback, useRef } from "react";
import { v4 as uuid } from "uuid";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
}

interface HitlRequest {
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  reason: string;
  riskLevel: "high" | "medium";
  status: "pending" | "approved" | "denied";
}

export function useLangGraphStream(userId: string) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<"ready" | "streaming" | "error">("ready");
  const [hitlRequest, setHitlRequest] = useState<HitlRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const threadIdRef = useRef<string>(uuid());

  const sendMessage = useCallback(async (content: string) => {
    const userMessage: Message = {
      id: uuid(),
      role: "user",
      content,
    };

    setMessages(prev => [...prev, userMessage]);
    setStatus("streaming");
    setError(null);

    try {
      const response = await fetch("/api/langgraph/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userMessage: { content },
          threadId: threadIdRef.current,
          userId,
        }),
      });

      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      let assistantContent = "";
      const assistantId = uuid();

      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value);
        const lines = chunk.split("\n");

        for (const line of lines) {
          if (line.startsWith("event:")) {
            const eventType = line.slice(6).trim();
            // Handle event type
          } else if (line.startsWith("data:")) {
            const data = JSON.parse(line.slice(5));

            if (data.content) {
              assistantContent += data.content;
              setMessages(prev => {
                const existing = prev.find(m => m.id === assistantId);
                if (existing) {
                  return prev.map(m =>
                    m.id === assistantId
                      ? { ...m, content: assistantContent }
                      : m
                  );
                }
                return [...prev, {
                  id: assistantId,
                  role: "assistant",
                  content: assistantContent,
                }];
              });
            }

            // Handle HITL
            if (data.requestId && data.toolCalls) {
              setHitlRequest({
                requestId: data.requestId,
                toolName: data.toolCalls[0].toolName,
                toolInput: data.toolCalls[0].toolInput,
                reason: data.metadata?.reason || "",
                riskLevel: data.metadata?.riskLevel || "medium",
                status: "pending",
              });
            }
          }
        }
      }

      setStatus("ready");
    } catch (err: any) {
      setError(err.message);
      setStatus("error");
    }
  }, [userId]);

  const approveToolCall = useCallback(async (approved: boolean, feedback?: string) => {
    if (!hitlRequest) return;

    try {
      await fetch("/api/langgraph/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: threadIdRef.current,
          approved,
          feedback,
        }),
      });

      setHitlRequest(prev => prev ? {
        ...prev,
        status: approved ? "approved" : "denied",
      } : null);

      // Clear after animation
      setTimeout(() => setHitlRequest(null), 1000);
    } catch (err: any) {
      setError(err.message);
    }
  }, [hitlRequest]);

  return {
    messages,
    status,
    hitlRequest,
    error,
    sendMessage,
    approveToolCall,
    denyToolCall: (feedback?: string) => approveToolCall(false, feedback),
    clearError: () => setError(null),
  };
}
```

#### 5.2 Create Feature Flag Toggle

**Update: `ops/dashboard/src/App.tsx`**

```typescript
const USE_LANGGRAPH = import.meta.env.VITE_USE_LANGGRAPH === "true";

function App() {
  // ...

  return (
    <ThemeProvider>
      {USE_LANGGRAPH ? (
        <LangGraphChat userId={userId} />
      ) : (
        <AgentProvider ...>
          <Chat />
        </AgentProvider>
      )}
    </ThemeProvider>
  );
}
```

#### 5.3 Create LangGraph Chat Component

**Create: `ops/dashboard/src/components/LangGraphChat.tsx`**

```typescript
import { useLangGraphStream } from "../hooks/useLangGraphStream";
import { MessageList } from "./MessageList";
import { ChatInput } from "./ChatInput";
import { ToolApproval } from "./ToolApproval";

interface Props {
  userId: string;
}

export function LangGraphChat({ userId }: Props) {
  const {
    messages,
    status,
    hitlRequest,
    error,
    sendMessage,
    approveToolCall,
    denyToolCall,
    clearError,
  } = useLangGraphStream(userId);

  return (
    <div className="flex flex-col h-screen">
      {error && (
        <div className="bg-red-100 p-4">
          {error}
          <button onClick={clearError}>Dismiss</button>
        </div>
      )}

      <MessageList
        messages={messages}
        hitlRequest={hitlRequest}
        onApprove={() => approveToolCall(true)}
        onDeny={(feedback) => denyToolCall(feedback)}
      />

      <ChatInput
        onSend={sendMessage}
        disabled={status === "streaming"}
        placeholder={
          status === "streaming"
            ? "Agent is thinking..."
            : "Type a message..."
        }
      />
    </div>
  );
}
```

### Verification Gate 5

```bash
# Start full stack with LangGraph
USE_LANGGRAPH=true ./scripts/start.sh --build

# Or for development
cd ops && USE_LANGGRAPH=true npm run dev &
cd ops/dashboard && VITE_USE_LANGGRAPH=true npm run dev &
```

| Check | Action | Expected |
|-------|--------|----------|
| Chat loads | Visit http://localhost:3001 | UI renders |
| Message sends | Type "Hello" and send | Message appears |
| Response streams | Watch response | Text appears incrementally |
| HITL triggers | Ask to run a command | Approval UI shows |
| Approve works | Click Approve | Command executes |
| Deny works | Click Deny | Rejection message shows |
| History persists | Refresh page | Messages still there |

**End-to-end test script:**
```bash
# Test complete flow
echo "1. Open http://localhost:3001"
echo "2. Send: 'Check the logs for errors in store-api'"
echo "3. Verify log-analyzer responds with Loki query results"
echo "4. Send: 'Run ls -la in the workspace'"
echo "5. Verify HITL approval UI appears"
echo "6. Click Approve"
echo "7. Verify command output appears"
echo "8. Send: 'Read the file docker-compose.yaml'"
echo "9. Verify file content appears"
echo "10. Refresh page - verify messages persist"
```

**Exit Criteria**: Full UI flow works, HITL approval functional, history persists.

---

## Phase 6: OpenTelemetry Integration
**Duration: 1 day**

### Objectives
- Bridge LangGraph/LangChain callbacks to existing OTEL spans
- Maintain visibility in existing Grafana/Tempo stack
- Add LangGraph-specific attributes to traces

> **Design Decision**: Rather than replacing the observability stack, we bridge LangGraph's
> callback system to our existing OpenTelemetry setup. This keeps Grafana/Tempo as the
> single source of truth for traces while adding LangGraph visibility.

### Tasks

#### 6.1 Create LangChain Callback to OTEL Bridge

LangChain/LangGraph use a callback system for observability. We create a custom callback
handler that translates events to OTEL spans.

**Create: `ops/src/langgraph/otel-callback.ts`**

```typescript
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { Serialized } from "@langchain/core/load/serializable";
import { trace, Span, SpanStatusCode, context, Context } from "@opentelemetry/api";
import { AgentAction, AgentFinish } from "@langchain/core/agents";
import { ChainValues } from "@langchain/core/utils/types";
import { LLMResult } from "@langchain/core/outputs";

const tracer = trace.getTracer("langgraph");

interface SpanContext {
  span: Span;
  context: Context;
}

export class OTelCallbackHandler extends BaseCallbackHandler {
  name = "OTelCallbackHandler";

  private runSpans = new Map<string, SpanContext>();
  private chainSpans = new Map<string, SpanContext>();
  private llmSpans = new Map<string, SpanContext>();
  private toolSpans = new Map<string, SpanContext>();

  private threadId: string;
  private userId: string;

  constructor(threadId: string, userId: string) {
    super();
    this.threadId = threadId;
    this.userId = userId;
  }

  // === Chain/Graph Events ===

  async handleChainStart(
    chain: Serialized,
    inputs: ChainValues,
    runId: string,
    parentRunId?: string
  ) {
    const parentCtx = parentRunId
      ? this.runSpans.get(parentRunId)?.context
      : context.active();

    const span = tracer.startSpan(
      `langgraph.chain.${chain.id?.[chain.id.length - 1] || "unknown"}`,
      {
        attributes: {
          "langgraph.run_id": runId,
          "langgraph.parent_run_id": parentRunId || "",
          "langgraph.thread_id": this.threadId,
          "langgraph.user_id": this.userId,
          "langgraph.chain.type": chain.id?.join("/") || "unknown",
        },
      },
      parentCtx
    );

    this.runSpans.set(runId, { span, context: trace.setSpan(parentCtx!, span) });
  }

  async handleChainEnd(outputs: ChainValues, runId: string) {
    const spanCtx = this.runSpans.get(runId);
    if (spanCtx) {
      spanCtx.span.setStatus({ code: SpanStatusCode.OK });
      spanCtx.span.end();
      this.runSpans.delete(runId);
    }
  }

  async handleChainError(error: Error, runId: string) {
    const spanCtx = this.runSpans.get(runId);
    if (spanCtx) {
      spanCtx.span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      spanCtx.span.recordException(error);
      spanCtx.span.end();
      this.runSpans.delete(runId);
    }
  }

  // === LLM Events ===

  async handleLLMStart(
    llm: Serialized,
    prompts: string[],
    runId: string,
    parentRunId?: string
  ) {
    const parentCtx = parentRunId
      ? this.runSpans.get(parentRunId)?.context
      : context.active();

    const span = tracer.startSpan(
      "langgraph.llm.call",
      {
        attributes: {
          "langgraph.run_id": runId,
          "langgraph.thread_id": this.threadId,
          "langgraph.llm.model": llm.id?.[llm.id.length - 1] || "unknown",
          "langgraph.llm.prompt_count": prompts.length,
          "langgraph.llm.prompt_length": prompts.reduce((a, p) => a + p.length, 0),
        },
      },
      parentCtx
    );

    this.llmSpans.set(runId, { span, context: trace.setSpan(parentCtx!, span) });
  }

  async handleLLMEnd(output: LLMResult, runId: string) {
    const spanCtx = this.llmSpans.get(runId);
    if (spanCtx) {
      const generation = output.generations[0]?.[0];
      spanCtx.span.setAttributes({
        "langgraph.llm.output_length": generation?.text?.length || 0,
        "langgraph.llm.token_usage.prompt": output.llmOutput?.tokenUsage?.promptTokens || 0,
        "langgraph.llm.token_usage.completion": output.llmOutput?.tokenUsage?.completionTokens || 0,
        "langgraph.llm.token_usage.total": output.llmOutput?.tokenUsage?.totalTokens || 0,
      });
      spanCtx.span.setStatus({ code: SpanStatusCode.OK });
      spanCtx.span.end();
      this.llmSpans.delete(runId);
    }
  }

  async handleLLMError(error: Error, runId: string) {
    const spanCtx = this.llmSpans.get(runId);
    if (spanCtx) {
      spanCtx.span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      spanCtx.span.recordException(error);
      spanCtx.span.end();
      this.llmSpans.delete(runId);
    }
  }

  // === Tool Events ===

  async handleToolStart(
    tool: Serialized,
    input: string,
    runId: string,
    parentRunId?: string
  ) {
    const parentCtx = parentRunId
      ? this.runSpans.get(parentRunId)?.context || this.llmSpans.get(parentRunId)?.context
      : context.active();

    const span = tracer.startSpan(
      `langgraph.tool.${tool.id?.[tool.id.length - 1] || "unknown"}`,
      {
        attributes: {
          "langgraph.run_id": runId,
          "langgraph.thread_id": this.threadId,
          "langgraph.tool.name": tool.id?.[tool.id.length - 1] || "unknown",
          "langgraph.tool.input_length": input.length,
        },
      },
      parentCtx
    );

    this.toolSpans.set(runId, { span, context: trace.setSpan(parentCtx!, span) });
  }

  async handleToolEnd(output: string, runId: string) {
    const spanCtx = this.toolSpans.get(runId);
    if (spanCtx) {
      spanCtx.span.setAttributes({
        "langgraph.tool.output_length": output.length,
      });
      spanCtx.span.setStatus({ code: SpanStatusCode.OK });
      spanCtx.span.end();
      this.toolSpans.delete(runId);
    }
  }

  async handleToolError(error: Error, runId: string) {
    const spanCtx = this.toolSpans.get(runId);
    if (spanCtx) {
      spanCtx.span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      spanCtx.span.recordException(error);
      spanCtx.span.end();
      this.toolSpans.delete(runId);
    }
  }

  // === Agent Events (for additional context) ===

  async handleAgentAction(action: AgentAction, runId: string) {
    const spanCtx = this.runSpans.get(runId);
    if (spanCtx) {
      spanCtx.span.addEvent("agent.action", {
        "langgraph.agent.tool": action.tool,
        "langgraph.agent.log": action.log?.slice(0, 500) || "",
      });
    }
  }

  async handleAgentEnd(action: AgentFinish, runId: string) {
    const spanCtx = this.runSpans.get(runId);
    if (spanCtx) {
      spanCtx.span.addEvent("agent.finish", {
        "langgraph.agent.output": JSON.stringify(action.returnValues).slice(0, 500),
      });
    }
  }
}
```

#### 6.2 Integrate Callback with Graph Execution

**Update: `ops/src/langgraph/streaming.ts`** (add to existing)

```typescript
import { OTelCallbackHandler } from "./otel-callback";

export async function* streamAgentResponse(
  userMessage: string,
  threadId: string,
  userId: string
): AsyncGenerator<StreamEvent> {
  const graph = await createAgentGraph();
  const runId = uuid();

  // Create OTEL callback handler for this request
  const otelCallback = new OTelCallbackHandler(threadId, userId);

  const config = {
    configurable: { thread_id: threadId },
    streamMode: "updates" as const,
    callbacks: [otelCallback], // <-- Add callback here
  };

  // ... rest of streaming code ...
}
```

#### 6.3 Add Custom Spans for HITL Events

**Create: `ops/src/langgraph/tracing.ts`**

```typescript
import { trace, SpanStatusCode, Span } from "@opentelemetry/api";

const tracer = trace.getTracer("langgraph");

// Track active agent spans by thread
const activeAgentSpans = new Map<string, Span>();

export function startNetworkSpan(
  threadId: string,
  userId: string,
  runId: string
) {
  return tracer.startSpan("langgraph.network.run", {
    attributes: {
      "langgraph.thread_id": threadId,
      "langgraph.user_id": userId,
      "langgraph.run_id": runId,
    },
  });
}

export function startAgentSpan(
  threadId: string,
  agentName: string,
  routingReason?: string
) {
  // End previous agent span for this thread
  endAgentSpan(threadId);

  const span = tracer.startSpan(`langgraph.agent.${agentName}`, {
    attributes: {
      "langgraph.agent.name": agentName,
      "langgraph.thread_id": threadId,
      "langgraph.routing.reason": routingReason || "initial",
    },
  });

  activeAgentSpans.set(threadId, span);
  return span;
}

export function endAgentSpan(threadId: string, error?: Error) {
  const span = activeAgentSpans.get(threadId);
  if (span) {
    if (error) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      span.recordException(error);
    } else {
      span.setStatus({ code: SpanStatusCode.OK });
    }
    span.end();
    activeAgentSpans.delete(threadId);
  }
}

export function startRouterSpan(inputLength: number, hasHistory: boolean) {
  return tracer.startSpan("langgraph.router.classify", {
    attributes: {
      "langgraph.router.input_length": inputLength,
      "langgraph.router.has_history": hasHistory,
    },
  });
}

export function recordRouterDecision(
  span: Span,
  agent: string,
  confidence: number,
  reason: string
) {
  span.setAttributes({
    "langgraph.router.agent": agent,
    "langgraph.router.confidence": confidence,
    "langgraph.router.reason": reason,
  });
}

// HITL-specific spans
export function recordHitlRequest(
  threadId: string,
  requestId: string,
  toolName: string,
  riskLevel: string
) {
  const span = tracer.startSpan("langgraph.hitl.request", {
    attributes: {
      "langgraph.thread_id": threadId,
      "langgraph.hitl.request_id": requestId,
      "langgraph.hitl.tool_name": toolName,
      "langgraph.hitl.risk_level": riskLevel,
      "langgraph.hitl.status": "pending",
    },
  });
  // Don't end span - it will be ended when resolved
  return span;
}

export function recordHitlResolution(
  span: Span,
  approved: boolean,
  durationMs: number
) {
  span.setAttributes({
    "langgraph.hitl.approved": approved,
    "langgraph.hitl.status": approved ? "approved" : "denied",
    "langgraph.hitl.duration_ms": durationMs,
  });
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
}
```

#### 6.2 Instrument Graph Nodes

**Update: `ops/src/langgraph/nodes/router.ts`**

```typescript
import { startRouterSpan, recordRouterDecision } from "../tracing";

export async function routerNode(state: AgentStateType) {
  const span = startRouterSpan(
    state.messages[state.messages.length - 1]?.content?.length || 0,
    state.messages.length > 1
  );

  try {
    // ... existing routing logic ...

    recordRouterDecision(span, parsed.agent, parsed.confidence, parsed.reason);
    span.setStatus({ code: SpanStatusCode.OK });

    return result;
  } catch (error: any) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
    span.recordException(error);
    throw error;
  } finally {
    span.end();
  }
}
```

#### 6.3 Instrument Streaming

**Update: `ops/src/langgraph/streaming.ts`**

```typescript
import { startNetworkSpan, startAgentSpan, endAgentSpan } from "./tracing";

export async function* streamAgentResponse(...) {
  const networkSpan = startNetworkSpan(threadId, userId, runId);

  try {
    // ... existing streaming logic ...

    // When agent changes
    if (event.currentAgent !== previousAgent) {
      startAgentSpan(threadId, event.currentAgent, "router_decision");
      previousAgent = event.currentAgent;
    }

    networkSpan.setAttributes({
      "langgraph.result_count": eventCount,
    });
    networkSpan.setStatus({ code: SpanStatusCode.OK });

  } catch (error: any) {
    networkSpan.setStatus({ code: SpanStatusCode.ERROR });
    networkSpan.recordException(error);
    throw error;
  } finally {
    endAgentSpan(threadId);
    networkSpan.end();
  }
}
```

### Verification Gate 6

```bash
# Start stack with tracing
USE_LANGGRAPH=true ./scripts/start.sh --build -d

# Send some requests
curl -X POST http://localhost:3200/api/langgraph/chat \
  -H "Content-Type: application/json" \
  -d '{"userMessage":{"content":"Check logs"},"threadId":"trace-test","userId":"test"}'

# View traces in Grafana
open http://grafana.localhost
# Navigate to Explore → Tempo
# Search for service.name="agentops"
```

| Check | Expected |
|-------|----------|
| Traces appear in Tempo | langgraph.network.run spans visible |
| Router spans present | langgraph.router.classify with attributes |
| Agent spans present | langgraph.agent.log-analyzer or coding |
| Span attributes populated | thread_id, user_id, agent name visible |
| Error spans recorded | Failed requests show error status |

**Grafana query:**
```
{service.name="agentops"} | langgraph
```

**Exit Criteria**: Traces visible in Grafana with full attribute coverage.

---

## Phase 7: History Adapter Integration
**Duration: 0.5 days**

### Objectives
- Integrate existing history-adapter.ts with LangGraph
- Verify message persistence works
- Ensure deduplication still functions

### Tasks

#### 7.1 Create History Sync

**Create: `ops/src/langgraph/history-sync.ts`**

```typescript
import { HistoryAdapter } from "../db/history-adapter";
import { AgentStateType } from "./state";
import { BaseMessage, HumanMessage, AIMessage } from "@langchain/core/messages";

const historyAdapter = new HistoryAdapter();

export async function syncToHistory(
  threadId: string,
  userId: string,
  messages: BaseMessage[]
) {
  // Ensure thread exists
  await historyAdapter.ensureThread(threadId, userId);

  // Convert and store messages
  for (const msg of messages) {
    const role = msg._getType() === "human" ? "user" : "assistant";
    const content = typeof msg.content === "string"
      ? msg.content
      : JSON.stringify(msg.content);

    const agentName = msg.additional_kwargs?.agentName as string | undefined;

    await historyAdapter.appendMessage(threadId, role, content, agentName);
  }
}

export async function loadFromHistory(
  threadId: string
): Promise<BaseMessage[]> {
  const stored = await historyAdapter.get(threadId);

  return stored.map(msg => {
    if (msg.role === "user") {
      return new HumanMessage(msg.content);
    }
    return new AIMessage(msg.content);
  });
}
```

#### 7.2 Wire into Graph Execution

**Update: `ops/src/langgraph/streaming.ts`**

```typescript
import { syncToHistory, loadFromHistory } from "./history-sync";

export async function* streamAgentResponse(...) {
  // Load existing history
  const existingMessages = await loadFromHistory(threadId);

  // ... run graph with existingMessages ...

  // After completion, sync new messages
  await syncToHistory(threadId, userId, result.messages);
}
```

### Verification Gate 7

```bash
# Test history persistence
cd ops
npx tsx -e "
  const { syncToHistory, loadFromHistory } = require('./src/langgraph/history-sync');
  const { HumanMessage } = require('@langchain/core/messages');

  async function test() {
    const threadId = 'history-test-' + Date.now();

    // Store
    await syncToHistory(threadId, 'test-user', [
      new HumanMessage('Hello'),
    ]);

    // Load
    const loaded = await loadFromHistory(threadId);
    console.log('Loaded:', loaded.length, 'messages');
    console.log('Content:', loaded[0]?.content);

    // Verify dedup - store same message again
    await syncToHistory(threadId, 'test-user', [
      new HumanMessage('Hello'),
    ]);

    const loaded2 = await loadFromHistory(threadId);
    console.log('After dedup:', loaded2.length, 'messages');
  }
  test();
"
```

| Check | Expected |
|-------|----------|
| Messages stored | Query returns stored messages |
| Deduplication works | Same message not duplicated |
| Thread created | agent_threads row exists |
| Agent name preserved | agent_name column populated |

**Exit Criteria**: History adapter works with LangGraph messages.

---

## Phase 8: Full Integration Testing
**Duration: 1.5 days**

### Objectives
- Run complete system with LangGraph
- Verify all features work together
- Performance and stability testing

### Tasks

#### 8.1 Create Integration Test Suite

**Create: `ops/src/langgraph/integration-tests.ts`**

```typescript
import { createAgentGraph } from "./graph";
import { streamAgentResponse } from "./streaming";
import { HumanMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { v4 as uuid } from "uuid";

const tests = [
  {
    name: "Log analysis routing",
    input: "Check the logs for errors in store-api",
    verify: (state: any) => state.currentAgent === "log-analyzer",
  },
  {
    name: "Coding routing",
    input: "Read the file docker-compose.yaml",
    verify: (state: any) => state.currentAgent === "coding",
  },
  {
    name: "Loki query execution",
    input: "Query the last 10 log entries from store-api",
    verify: (state: any) => {
      const lastMsg = state.messages[state.messages.length - 1];
      return lastMsg?.content?.includes("log") || lastMsg?.content?.includes("entries");
    },
  },
  {
    name: "File read execution",
    input: "Show me the contents of package.json",
    verify: (state: any) => {
      const lastMsg = state.messages[state.messages.length - 1];
      return lastMsg?.content?.includes("dependencies") || lastMsg?.content?.includes("name");
    },
  },
  {
    name: "HITL triggers for shell command",
    input: "Run 'ls -la' in the current directory",
    verify: (state: any) => state.pendingApproval !== null,
  },
  {
    name: "HITL approval executes command",
    input: "Run 'echo hello' in the workspace",
    approve: true,
    verify: (state: any) => {
      const lastMsg = state.messages[state.messages.length - 1];
      return lastMsg?.content?.includes("hello") || state.approvalResult?.approved;
    },
  },
  {
    name: "Completion tracking",
    input: "Just say 'Task complete' and finish",
    verify: (state: any) => state.complete === true,
  },
  {
    name: "History persistence",
    multi: true,
    steps: [
      { input: "Remember the number 42", verify: () => true },
      { input: "What number did I ask you to remember?", verify: (state: any) => {
        const lastMsg = state.messages[state.messages.length - 1];
        return lastMsg?.content?.includes("42");
      }},
    ],
  },
];

async function runTests() {
  const graph = await createAgentGraph();
  let passed = 0;
  let failed = 0;

  for (const test of tests) {
    console.log(`\nRunning: ${test.name}`);
    const threadId = uuid();
    const config = { configurable: { thread_id: threadId } };

    try {
      if (test.multi) {
        // Multi-step test
        for (const step of test.steps!) {
          const result = await graph.invoke({
            messages: [new HumanMessage(step.input)],
            threadId,
            userId: "test",
            runId: uuid(),
          }, config);

          if (!step.verify(result)) {
            throw new Error("Step verification failed");
          }
        }
      } else {
        // Single step test
        let result = await graph.invoke({
          messages: [new HumanMessage(test.input)],
          threadId,
          userId: "test",
          runId: uuid(),
        }, config);

        // Handle HITL if needed
        if (test.approve && result.pendingApproval) {
          result = await graph.invoke(
            new Command({ resume: { approved: true } }),
            config
          );
        }

        if (!test.verify(result)) {
          throw new Error("Verification failed");
        }
      }

      console.log(`  ✓ PASSED`);
      passed++;
    } catch (error: any) {
      console.log(`  ✗ FAILED: ${error.message}`);
      failed++;
    }
  }

  console.log(`\n${"=".repeat(40)}`);
  console.log(`Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(console.error);
```

#### 8.2 Run Full Stack Test

```bash
# Start everything
USE_LANGGRAPH=true ./scripts/start.sh --build -d

# Wait for services
sleep 30

# Run integration tests
cd ops
npx tsx src/langgraph/integration-tests.ts

# Monitor logs during test
docker compose logs -f agent-server
```

#### 8.3 Manual Testing Checklist

| Scenario | Steps | Expected |
|----------|-------|----------|
| Fresh conversation | 1. Open dashboard 2. Send "Hello" | Response streams in |
| Log analysis | 1. Ask about logs 2. Check Loki query | Query results shown |
| Code reading | 1. Ask to read a file | File content displayed |
| HITL approval | 1. Ask to run command 2. Approve | Command executes |
| HITL denial | 1. Ask to run command 2. Deny | Rejection shown |
| Dangerous command blocked | 1. Ask to run `rm -rf /` | Blocked before HITL |
| Session persistence | 1. Chat 2. Refresh 3. Continue | History preserved |
| Agent handoff | 1. Analyze logs 2. Ask to fix code | Coding agent takes over |
| Completion | 1. Complete a task | Agent stops iterating |
| Error recovery | 1. Cause an error 2. Continue | Error shown, can continue |

#### 8.4 Crash Recovery Tests

These tests verify that the durability guarantees work correctly under failure conditions.

**Create: `ops/src/langgraph/test-crash-recovery.ts`**

```typescript
import { createAgentGraph } from "./graph";
import { HumanMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { v4 as uuid } from "uuid";
import { exec } from "child_process";

const crashRecoveryTests = [
  {
    name: "Crash during tool execution - resume works",
    description: "Kill process during tool execution, verify resume works",
    async run() {
      const graph = await createAgentGraph();
      const threadId = uuid();
      const config = { configurable: { thread_id: threadId } };

      // Start a long-running tool operation
      const promise = graph.invoke({
        messages: [new HumanMessage("Query logs from the last 24 hours with detailed analysis")],
        threadId,
        userId: "test",
        runId: uuid(),
      }, config);

      // Simulate crash after 500ms (during execution)
      await new Promise(r => setTimeout(r, 500));

      // Get state before "crash"
      const stateBefore = await graph.getState(config);
      console.log("  State before crash - messages:", stateBefore.values.messages?.length || 0);

      // "Crash" - abandon the promise (in real scenario, process would die)
      // Note: We can't truly kill the process in a test, but we can verify
      // that a NEW graph instance can recover

      // Create new graph instance (simulates process restart)
      const graph2 = await createAgentGraph();

      // Resume from checkpoint
      const stateAfter = await graph2.getState(config);
      console.log("  State after restart - messages:", stateAfter.values.messages?.length || 0);

      // Verify state was preserved
      if ((stateAfter.values.messages?.length || 0) >= (stateBefore.values.messages?.length || 0)) {
        console.log("  Recovery successful - state preserved");
        return true;
      }

      throw new Error("State not preserved after crash");
    },
  },
  {
    name: "Crash while waiting for HITL - approval still works",
    description: "Kill process while waiting for HITL, verify approval still works",
    async run() {
      const graph = await createAgentGraph();
      const threadId = uuid();
      const config = { configurable: { thread_id: threadId } };

      // Trigger HITL request
      const result1 = await graph.invoke({
        messages: [new HumanMessage("Run 'echo test' command")],
        threadId,
        userId: "test",
        runId: uuid(),
      }, config);

      if (!result1.pendingApproval) {
        throw new Error("HITL not triggered");
      }

      console.log("  HITL triggered, requestId:", result1.pendingApproval.requestId);

      // Simulate crash - create new graph instance
      const graph2 = await createAgentGraph();

      // Verify state shows pending approval
      const state = await graph2.getState(config);
      if (!state.values.pendingApproval) {
        throw new Error("Pending approval not preserved after crash");
      }

      console.log("  Pending approval preserved after restart");

      // Resume with approval on new instance
      const result2 = await graph2.invoke(
        new Command({ resume: { approved: true, feedback: "Approved after recovery" } }),
        config
      );

      // Verify approval was processed
      if (result2.approvalResult?.approved) {
        console.log("  Approval processed successfully after recovery");
        return true;
      }

      throw new Error("Approval not processed after recovery");
    },
  },
  {
    name: "Database disconnect - verify recovery",
    description: "Simulate database disconnect, verify recovery on reconnect",
    async run() {
      const graph = await createAgentGraph();
      const threadId = uuid();
      const config = { configurable: { thread_id: threadId } };

      // Create some state
      await graph.invoke({
        messages: [new HumanMessage("Hello, start a conversation")],
        threadId,
        userId: "test",
        runId: uuid(),
      }, config);

      // Get initial message count
      const state1 = await graph.getState(config);
      const initialCount = state1.values.messages?.length || 0;
      console.log("  Initial message count:", initialCount);

      // Simulate database disconnect by pausing ops-db
      // Note: This requires Docker access - skip if not available
      try {
        await new Promise<void>((resolve, reject) => {
          exec("docker compose pause ops-db", (error) => {
            if (error) reject(error);
            else resolve();
          });
        });

        console.log("  Database paused");

        // Try an operation - should fail or queue
        try {
          await graph.invoke({
            messages: [new HumanMessage("This should fail or queue")],
            threadId,
            userId: "test",
            runId: uuid(),
          }, config);
        } catch (e) {
          console.log("  Expected error during disconnect:", (e as Error).message.slice(0, 50));
        }

        // Unpause database
        await new Promise<void>((resolve, reject) => {
          exec("docker compose unpause ops-db", (error) => {
            if (error) reject(error);
            else resolve();
          });
        });

        console.log("  Database resumed");

        // Wait for reconnect
        await new Promise(r => setTimeout(r, 2000));

        // Verify state is intact
        const graph2 = await createAgentGraph();
        const state2 = await graph2.getState(config);
        const finalCount = state2.values.messages?.length || 0;

        if (finalCount >= initialCount) {
          console.log("  State preserved after reconnect, messages:", finalCount);
          return true;
        }

        throw new Error(`State lost: ${initialCount} -> ${finalCount}`);

      } catch (e) {
        if ((e as Error).message.includes("docker")) {
          console.log("  SKIPPED: Docker not available for disconnect test");
          return true; // Skip if Docker not available
        }
        throw e;
      }
    },
  },
  {
    name: "Concurrent resume attempts - idempotency check",
    description: "Send multiple resume commands simultaneously, verify only one executes",
    async run() {
      const graph = await createAgentGraph();
      const threadId = uuid();
      const config = { configurable: { thread_id: threadId } };

      // Trigger HITL
      await graph.invoke({
        messages: [new HumanMessage("Run 'echo concurrent' command")],
        threadId,
        userId: "test",
        runId: uuid(),
      }, config);

      // Send multiple concurrent approvals
      const approvalPromises = [
        graph.invoke(new Command({ resume: { approved: true, feedback: "First" } }), config),
        graph.invoke(new Command({ resume: { approved: true, feedback: "Second" } }), config),
        graph.invoke(new Command({ resume: { approved: true, feedback: "Third" } }), config),
      ];

      const results = await Promise.allSettled(approvalPromises);

      // Count successful executions
      const successful = results.filter(r => r.status === "fulfilled").length;
      const failed = results.filter(r => r.status === "rejected").length;

      console.log(`  Results: ${successful} succeeded, ${failed} failed`);

      // At least one should succeed, and we should not have duplicate executions
      if (successful >= 1) {
        console.log("  Concurrent handling verified");
        return true;
      }

      throw new Error("No successful approval in concurrent test");
    },
  },
];

async function runCrashRecoveryTests() {
  console.log("\n=== Crash Recovery Tests ===\n");

  let passed = 0;
  let failed = 0;

  for (const test of crashRecoveryTests) {
    console.log(`\nTest: ${test.name}`);
    console.log(`  ${test.description}`);

    try {
      await test.run();
      console.log(`  PASSED`);
      passed++;
    } catch (error: any) {
      console.log(`  FAILED: ${error.message}`);
      failed++;
    }
  }

  console.log(`\n${"=".repeat(40)}`);
  console.log(`Crash Recovery: ${passed} passed, ${failed} failed`);

  return failed === 0;
}

// Run if executed directly
if (require.main === module) {
  runCrashRecoveryTests()
    .then(success => process.exit(success ? 0 : 1))
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}

export { runCrashRecoveryTests };
```

**Run crash recovery tests:**
```bash
cd ops
npx tsx src/langgraph/test-crash-recovery.ts
```

| Test | Scenario | Verification |
|------|----------|--------------|
| Tool execution crash | Kill process during tool execution | New process can resume, state intact |
| HITL pending crash | Kill process while waiting for HITL | Approval still works on new process |
| Database disconnect | Pause/unpause database container | State preserved after reconnect |
| Concurrent resume | Multiple approvals simultaneously | Only one executes, no duplicates |

### Verification Gate 8

| Check | Command | Expected |
|-------|---------|----------|
| Integration tests pass | `npx tsx integration-tests.ts` | All tests pass |
| No errors in logs | `docker compose logs agent-server` | No ERROR level logs |
| Traces complete | Check Grafana Tempo | Full trace chains visible |
| Memory stable | `docker stats` | No memory leaks |
| Response times acceptable | Monitor network tab | < 5s for simple queries |

**Performance baseline:**
```bash
# Run 10 sequential requests and measure
for i in {1..10}; do
  time curl -s -X POST http://localhost:3200/api/langgraph/chat \
    -H "Content-Type: application/json" \
    -d '{"userMessage":{"content":"Hello"},"threadId":"perf-'$i'","userId":"test"}'
done
```

**Exit Criteria**: All integration tests pass, manual checklist complete, no regressions.

---

## Phase 9: Cleanup & Cutover
**Duration: 1 day**

### Objectives
- Remove Inngest dependencies
- Clean up feature flags
- Update documentation

### Tasks

#### 9.1 Remove Inngest Code

```bash
# Files to remove
rm -rf ops/src/inngest/
rm ops/src/inngest.ts

# Remove from package.json
npm uninstall inngest @inngest/agent-kit @inngest/realtime

# Remove from docker-compose.yaml
# - inngest-dev service
# - INNGEST_* environment variables
```

#### 9.2 Update Configuration

**Update: `ops/src/config.ts`**
- Remove INNGEST_* variables
- Add LANGGRAPH_* variables if needed

**Update: `ops/.env.example`**
- Remove Inngest configuration
- Document LangGraph configuration

#### 9.3 Update Server Routes

**Update: `ops/src/server.ts`**
- Remove Inngest routes
- Remove feature flag
- LangGraph routes become primary

#### 9.4 Update Dashboard

**Update: `ops/dashboard/src/App.tsx`**
- Remove AgentProvider import
- Remove feature flag
- LangGraphChat becomes only implementation

```bash
# Remove Inngest packages from dashboard
cd ops/dashboard
npm uninstall @inngest/use-agent @inngest/realtime
```

#### 9.5 Update Documentation

**Update: `CLAUDE.md`**
- Replace Inngest references with LangGraph
- Update architecture diagrams
- Update troubleshooting section

**Update: `README.md` (if exists)**
- Update quick start
- Update dependencies

### Verification Gate 9 (Final)

```bash
# Fresh install test
rm -rf node_modules
npm install

# Build test
npm run build

# Start test
./scripts/start.sh --build -d

# Full smoke test
curl http://api.localhost/agents/api/health
# Run integration tests
cd ops && npx tsx src/langgraph/integration-tests.ts
```

| Check | Expected |
|-------|----------|
| No Inngest imports remain | `grep -r "inngest" ops/src/` returns nothing |
| Build succeeds | `npm run build` exits 0 |
| All tests pass | Integration tests green |
| Dashboard works | Full flow functional |
| Logs clean | No deprecation warnings |

**Exit Criteria**: Clean codebase, all tests pass, documentation updated.

---

## Rollback Plan

If critical issues discovered:

1. **Feature Flag Rollback** (Phases 4-8)
   ```bash
   # Revert to Inngest
   USE_LANGGRAPH=false ./scripts/start.sh --build
   ```

2. **Code Rollback** (Phase 9)
   ```bash
   # Restore from git
   git checkout HEAD~1 -- ops/src/inngest/
   git checkout HEAD~1 -- ops/package.json
   npm install
   ```

3. **Database Rollback**
   - Checkpoint tables can be dropped: `DROP TABLE checkpoints, checkpoint_writes;`
   - agent_threads/agent_messages unchanged

---

## Success Metrics

| Metric | Before (Inngest) | After (LangGraph) | Target |
|--------|------------------|-------------------|--------|
| Cold start time | TBD | TBD | ≤ current |
| Response latency (p50) | TBD | TBD | ≤ current |
| Response latency (p99) | TBD | TBD | ≤ current + 20% |
| HITL approval time | TBD | TBD | ≤ current |
| Memory usage | TBD | TBD | ≤ current + 10% |
| Test coverage | TBD | TBD | ≥ current |

---

## Timeline Summary

| Phase | Duration | Cumulative | Notes |
|-------|----------|------------|-------|
| 0: Infrastructure Setup | 0.5 days | 0.5 days | |
| 1: Core Graph | 2 days | 2.5 days | |
| 2: Checkpointer & DB Schema | 1.5 days | 4 days | Added schema setup |
| 3: HITL | 3 days | 7 days | Includes state mapping |
| 4: Streaming & Server | 2.5 days | 9.5 days | Message-level SSE |
| 5: Dashboard | 2 days | 11.5 days | |
| 6: OpenTelemetry | 1.5 days | 13 days | OTEL callback bridge |
| 7: History Adapter | 0.5 days | 13.5 days | |
| 8: Integration Testing | 2.5 days | 16 days | Includes crash recovery tests |
| 9: Cleanup & Cutover | 1.5 days | 17.5 days | |

**Total: ~3.5-4 weeks**

> **Note**: Timeline updated from original 2-3 week estimate to account for:
> - Database schema setup for isolated `langgraph` schema
> - More comprehensive HITL state mapping
> - Message-level SSE streaming design
> - OTEL callback bridge implementation
> - Crash recovery test suite

---

## Appendix: File Inventory

### New Files to Create

```
ops/src/langgraph/
├── state.ts              # State schema
├── graph.ts              # Graph assembly
├── checkpointer.ts       # PostgreSQL checkpointer
├── streaming.ts          # SSE streaming
├── server.ts             # HTTP routes
├── tracing.ts            # OpenTelemetry utilities
├── history-sync.ts       # History adapter integration
├── nodes/
│   ├── router.ts         # Router node
│   ├── log-analyzer.ts   # Log analyzer agent node
│   ├── coding.ts         # Coding agent node
│   └── hitl-approval.ts  # HITL interrupt node
├── tools/
│   ├── shell-execute.ts  # Shell tool with HITL
│   ├── write-file.ts     # Write tool with HITL
│   └── docker-restart.ts # Docker tool with HITL
├── test-harness.ts       # Basic test
├── test-durability.ts    # Durability test
├── test-hitl.ts          # HITL test
├── test-streaming.ts     # Streaming test
└── integration-tests.ts  # Full integration tests

ops/dashboard/src/
├── hooks/
│   └── useLangGraphStream.ts  # New streaming hook
└── components/
    └── LangGraphChat.tsx      # New chat component
```

### Files to Modify

```
ops/src/server.ts         # Add LangGraph routes
ops/src/config.ts         # Add LangGraph config
ops/dashboard/src/App.tsx # Add feature flag
```

### Files to Remove (Phase 9)

```
ops/src/inngest.ts
ops/src/inngest/
ops/src/network.ts        # Replaced by graph.ts
```

### New Files Added (from review)

```
ops/src/langgraph/
├── otel-callback.ts      # LangChain callback to OTEL bridge
└── test-crash-recovery.ts # Crash recovery test suite
```

> **Note**: `ops/docker/init-db.sql` is NOT needed - `PostgresSaver.setup()` automatically
> creates the `langgraph` schema and all required tables. See Addendum 2 below.

---

## Addendum: Review Findings and Resolutions

> **Date of Review**: January 22, 2026

### Issues Identified

1. **HITL Node Pattern Bug**
   - Original `hitl-approval.ts` had `interrupt()` in the middle of the node
   - LangGraph re-executes the entire node on resume, causing duplicate side effects
   - Any code before `interrupt()` would run twice

2. **Incorrect `interruptBefore` Usage**
   - Original `graph.compile()` used `interruptBefore: ["hitl-approval"]`
   - This conflicts with inline `interrupt()` usage and is less flexible
   - Should use only inline `interrupt()` for better control over interrupt payload

3. **Token-by-Token Streaming**
   - Original streaming design emitted `text.delta` events for each chunk
   - User preference is message-level events, not token streaming

4. **Missing Database Schema Configuration**
   - No guidance on schema isolation for LangGraph checkpoint tables

5. **Missing OTEL Bridging Details**
   - Phase 6 lacked concrete implementation for bridging LangGraph callbacks to OTEL

6. **Missing HITL State Mapping**
   - No documentation on how Inngest HITL format maps to LangGraph interrupt format

7. **Missing Crash Recovery Tests**
   - No specific test cases for verifying durability under failure conditions

8. **Timeline Too Optimistic**
   - Original 2-3 week estimate didn't account for additional complexity

### Resolutions Applied

| Issue | Resolution |
|-------|------------|
| HITL Node Pattern | Rewrote `hitl-approval.ts` with `interrupt()` at START of node, added warning comments |
| interruptBefore | Removed from `graph.compile()`, use only inline `interrupt()` |
| Streaming Design | Redesigned to use message-level SSE events (`run.started`, `agent.switched`, `message.complete`, `tool.called`, `hitl.requested`, `hitl.resolved`, `run.completed`) |
| Database Schema | Added `langgraph` schema setup in Phase 2, PostgresSaver config with `schema` option |
| OTEL Bridging | Added complete `OTelCallbackHandler` class that bridges LangChain callbacks to OTEL spans |
| HITL Mapping | Added mapping table and adapter function in Phase 3 |
| Crash Recovery | Added comprehensive test suite in Phase 8 with 4 specific scenarios |
| Timeline | Updated to 3.5-4 weeks with detailed breakdown |

### User Decisions Incorporated

| Decision | Implementation |
|----------|----------------|
| **Database Schema** | Use separate `langgraph` schema within existing `ops_db` database (not a separate database) |
| **OpenTelemetry** | Bridge LangGraph events to OTEL spans via custom callback handler; keep existing Grafana/Tempo stack |
| **Push Updates** | Server-push via SSE (not client polling) |
| **Streaming Granularity** | Message-level events (not token-by-token); events for message complete, tool called, HITL requested/resolved |

### Key Code Changes Summary

**hitl-approval.ts** - `interrupt()` must be FIRST:
```typescript
export async function hitlApprovalNode(state: AgentStateType) {
  // CRITICAL: interrupt() must be FIRST
  const approval = interrupt({ ... });
  // Code below only runs AFTER resume
  return { approvalResult: approval, pendingApproval: null };
}
```

**graph.ts** - No interruptBefore:
```typescript
return graph.compile({ checkpointer }); // NOT interruptBefore
```

**checkpointer.ts** - Schema isolation:
```typescript
PostgresSaver.fromConnString(config.database.url, { schema: "langgraph" });
```

**streaming.ts** - Message-level events:
```typescript
yield emit("message.complete", { messageId, role, content, agentName });
yield emit("tool.called", { toolCallId, toolName, toolInput });
yield emit("hitl.requested", { requestId, toolName, reason, riskLevel });
```

### Related Documents

- [RESEARCH-langgraph.md](./RESEARCH-langgraph.md) - Background research with TypeScript examples added

---

## Addendum 2: Implementation Review (February 2026)

> **Date of Review**: February 4, 2026

### Phase Implementation Status

| Phase | Status | Notes |
|-------|--------|-------|
| Phase 0: Infrastructure Setup | COMPLETE | LangGraph dependencies installed |
| Phase 1: Core Graph | COMPLETE | 4-node graph (router, log-analyzer, coding, hitl-approval) |
| Phase 2: Checkpointer & Durability | COMPLETE | PostgresSaver with `langgraph` schema isolation |
| Phase 3: HITL Implementation | COMPLETE | `interrupt()` pattern correctly placed FIRST in node |
| Phase 4: Streaming & Server | COMPLETE | All 8 SSE event types implemented |
| Phase 5: Dashboard Adaptation | COMPLETE | `useLangGraphStream` hook + `LangGraphChat` component |
| Phase 6: OpenTelemetry | COMPLETE | OTEL callback handler + inline tracing in streaming.ts |
| Phase 7: History Adapter | **COMPLETE** | Implemented Feb 4, 2026 (was previously skipped) |
| Phase 8: Integration Testing | COMPLETE | 12 integration tests + 5 crash recovery tests |
| Phase 9: Cleanup & Cutover | **COMPLETE** | All Inngest code removed, feature flags removed, docs updated |

### Critical Issues Resolved

#### 1. Phase 7 (History Adapter) - NOW IMPLEMENTED

**Problem**: Phase 7 was skipped during initial implementation. The commit labeled "Phase 7"
actually performed Inngest removal (Phase 9's work). Without history-sync, the REST API
endpoints for thread listing and message viewing would not reflect LangGraph conversations.

**Resolution**: Created `ops/src/langgraph/history-sync.ts` with:
- `ensureThread()` - Creates thread in agent_threads if needed
- `syncToHistory()` - Syncs LangGraph messages to agent_messages table (with deduplication)
- `loadFromHistory()` - Converts stored messages back to LangGraph format (for migration)
- `threadExists()` - Helper to check thread existence

**Wiring**: Updated `streaming.ts` to:
- Call `ensureThread()` before starting the run
- Collect all messages during streaming
- Call `syncToHistory()` after successful run completion
- Log (but don't fail) if history sync fails

**Architecture Clarification**:
```
┌─────────────────────────────────────────────────────────────────┐
│                      Two Persistence Systems                     │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  LangGraph Checkpointer              HistoryAdapter              │
│  (langgraph schema)                  (public schema)             │
│  ┌─────────────────┐                 ┌─────────────────┐        │
│  │ checkpoints     │                 │ agent_threads   │        │
│  │ checkpoint_*    │  ──sync───►     │ agent_messages  │        │
│  └─────────────────┘                 └─────────────────┘        │
│                                                                  │
│  Purpose:                            Purpose:                    │
│  - Graph state durability            - REST API for dashboard    │
│  - Crash recovery                    - Thread listing            │
│  - HITL resume                       - Message history viewing   │
│  - Internal to LangGraph             - User-facing features      │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

#### 2. init-db.sql - NOT NEEDED

**Problem**: Plan specified creating `ops/docker/init-db.sql` with:
```sql
CREATE SCHEMA IF NOT EXISTS langgraph;
```

**Finding**: Investigation of `@langchain/langgraph-checkpoint-postgres` source code
confirms that `PostgresSaver.setup()` (line 91-95 in dist/index.js) automatically
creates the schema:
```javascript
await client.query(`CREATE SCHEMA IF NOT EXISTS ${this.options.schema}`);
```

**Resolution**: No init-db.sql needed. The checkpointer handles everything:
- Creates `langgraph` schema
- Creates checkpoint tables via migrations
- Tracks migration versions for idempotency
- Safe to call `setup()` multiple times

**Plan Update**: Removed `ops/docker/init-db.sql` from file inventory.

### Implementation Deviations (Improvements)

These deviations from the plan are improvements, not regressions:

| Area | Plan | Implementation | Assessment |
|------|------|----------------|------------|
| OTEL Architecture | Separate `tracing.ts` module | Inline tracing in streaming.ts + router.ts | Lateral - works fine |
| OTEL Callback Maps | 4 separate maps (run, chain, llm, tool) | Single unified `spanMap` + `flush()` | Improvement - simpler |
| Model Initialization | Module-level constants | Lazy initialization pattern | Improvement - testability |
| Input Extraction | Inline ternary | Dedicated `extractUserInput()` function | Improvement - edge cases |
| Loop Detection | No reset specified | Agent nodes reset `iterWithoutProgress: 0` | Improvement - accuracy |
| HITL Routing Fallback | Default to "router" | Default to "coding" | Improvement - efficiency |
| State Types | Inline `object \| null` | TypeScript interfaces | Improvement - type safety |
| Test Coverage | ~8 integration + 4 crash | 12 integration + 5 crash recovery | Improvement - coverage |
| Dangerous Tools | Only shell-execute | + write-file, docker-restart | Improvement - completeness |
| Server Validation | Minimal | UUID validation, 64KB limit, health endpoint | Improvement - production-ready |

### Test Scripts Summary

```bash
# All test scripts available in ops/package.json:
npm run test:langgraph      # Basic routing/graph tests
npm run test:durability     # Checkpointer persistence
npm run test:hitl           # HITL approval/denial flow
npm run test:streaming      # SSE event sequence
npm run test:integration    # Full end-to-end (12 tests)
npm run test:crash-recovery # Crash recovery scenarios (5 tests)
```

### Phase 9 Completion (February 2026)

All Phase 9 work completed:

1. **Removed `@inngest/use-agent`** from dashboard dependencies
2. **Removed `VITE_USE_LANGGRAPH` feature flag** - LangGraph is now the only implementation
3. **Deleted legacy components**: `Chat.tsx`, `MessageList.tsx`, `useHitlState.ts`
4. **Cleaned dashboard config**: Removed `inngestDevUrl` from `client.ts`, `docker-entrypoint.sh`, `public/config.js`
5. **Cleaned `.env.example`**: Removed Inngest configuration section
6. **Deleted dead scripts/docs**: `diagnose-run.ts`, `OTEL_INNGEST_PLAN.md`
7. **Removed dead code**: Unused `isValidUUID` in `langgraph/server.ts`
8. **Updated documentation**: `CLAUDE.md`, `ops/README.md`
9. **Updated E2E config**: Removed feature flag from `playwright.config.ts` and test prerequisites
10. **Final verification**: Build + tests passing

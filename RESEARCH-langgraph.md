# LangGraph Migration Research

> Research conducted: January 2026
> Purpose: Evaluate migration from Inngest AgentKit to LangGraph with durability

**Implementation Plan**: See [PLAN-langgraph-migration.md](./PLAN-langgraph-migration.md) for detailed phased implementation with verification gates.

---

## Local Reference Repositories

The following repositories have been cloned locally for reference:

| Repository | Local Path | Commit |
|------------|------------|--------|
| langgraphjs-gen-ui-examples | `~/repos/langgraph-research/langgraphjs-gen-ui-examples` | `82397760` |
| fullstack-langgraph-nextjs-agent | `~/repos/langgraph-research/fullstack-langgraph-nextjs-agent` | `82e10ec1` |
| assistant-ui | `~/repos/langgraph-research/assistant-ui` | `b77fa7c1` |
| agent-chat-ui | `~/repos/langgraph-research/agent-chat-ui` | `1a0e8af7` |

**Key files to study:**

```
# HITL patterns (Email agent)
~/repos/langgraph-research/langgraphjs-gen-ui-examples/src/agents/email/

# Tool approval UI (Open Code agent)
~/repos/langgraph-research/langgraphjs-gen-ui-examples/src/agents/open-code/

# Production HITL with PostgreSQL
~/repos/langgraph-research/fullstack-langgraph-nextjs-agent/src/

# React component primitives
~/repos/langgraph-research/assistant-ui/packages/react/

# LangGraph runtime integration
~/repos/langgraph-research/assistant-ui/packages/react-langgraph/
```

---

## Table of Contents

1. [Executive Summary](#executive-summary)
2. [Current Architecture (Inngest AgentKit)](#current-architecture-inngest-agentkit)
3. [LangGraph Equivalents](#langgraph-equivalents)
4. [Frontend Options](#frontend-options)
5. [Generative UI Explained](#generative-ui-explained)
6. [Example Repositories](#example-repositories)
7. [HITL Implementation Patterns](#hitl-implementation-patterns)
8. [Migration Path](#migration-path)
9. [Gap Analysis](#gap-analysis)
10. [Sources](#sources)

---

## Executive Summary

### Migration Feasibility: ✅ VIABLE

LangGraph provides equivalent functionality for all core features:

| Feature | Inngest AgentKit | LangGraph | Status |
|---------|------------------|-----------|--------|
| Durability | `step.run()` | PostgresSaver checkpointer | ✅ Native |
| HITL | `step.waitForEvent()` | `interrupt()` + `Command(resume)` | ✅ Native |
| Streaming | Inngest Realtime | SSE via `astream_events()` | ✅ Native |
| Multi-Agent | Network + Router | StateGraph + conditional edges | ✅ Native |
| Message History | Custom PostgreSQL | Keep existing + checkpointer | ✅ Easy |
| OpenTelemetry | InngestSpanProcessor | LangChain callbacks | ⚠️ Medium |

### Recommended Approach

**Use `useStream()` hook + keep existing dashboard components**

- Minimizes throwaway work
- Your `ToolApproval.tsx` is already good generative UI
- `useStream()` handles streaming, state, and interrupts
- Estimated effort: 4-6 days

---

## Current Architecture (Inngest AgentKit)

### Key Files

| File | Purpose |
|------|---------|
| `ops/src/inngest.ts` | Inngest client, event schemas, middleware |
| `ops/src/inngest/functions.ts` | Main `agentChat` function with durable execution |
| `ops/src/inngest/realtime.ts` | Realtime channel definitions |
| `ops/src/network.ts` | Agent network factory, LLM router |
| `ops/src/server.ts` | HTTP endpoints (chat, approval, threads) |
| `ops/src/agents/coding.ts` | Coding agent with dangerous tools |
| `ops/src/agents/log-analyzer.ts` | Log analyzer (safe tools only) |
| `ops/src/tools/shell-tools.ts` | HITL workflow pattern example |
| `ops/src/db/history-adapter.ts` | Message persistence with deduplication |
| `ops/src/telemetry.ts` | OpenTelemetry setup |

### HITL Workflow Pattern

```typescript
// Current pattern in shell-tools.ts
handler: async ({ command, reason }, { step, network }) => {
  // 1. Validate command against allowlist
  const validation = validateCommand(command);
  if (!validation.valid) return { error: '...' };

  // 2. Generate durable ID (same on replay)
  const inputHash = crypto.createHash('md5')
    .update(JSON.stringify({ command, workingDirectory }))
    .digest('hex').slice(0, 8);
  const toolCallId = await step.run(`generate-shell-tool-id-${inputHash}`, () =>
    crypto.randomUUID()
  );

  // 3. Publish HITL request via realtime
  await step.run(`publish-hitl-${toolCallId}`, async () => {
    await publish(createHitlRequestedEvent({
      requestId: toolCallId,
      toolCalls: [{ partId: toolCallId, toolName: 'shell_command_execute', toolInput: { command, reason } }],
      expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
    }));
  });

  // 4. Wait for approval with event filtering
  const approval = await step.waitForEvent(`wait-for-shell-approval-${toolCallId}`, {
    event: 'agentops/tool.approval',
    if: `async.data.toolCallId == "${toolCallId}"`,
    timeout: '4h',
  });

  // 5. Execute if approved
  if (!approval?.data.approved) return { status: 'rejected' };

  return await step.run(`execute-shell-command-${toolCallId}`, async () => {
    const output = execSync(command, { ... });
    return { success: true, output };
  });
}
```

### Durability Model

- **Execution Journal**: All state in Inngest durable execution logs
- **Checkpointing**: Each `step.run()` is checkpointed
- **Replay**: Completed steps return cached results on restart
- **Resume**: Incomplete steps resume from where they left off

### Streaming Model

- **Inngest Realtime**: `publish()` to channels
- **Channel per user**: `user:${userId}`
- **Events**: `run.started`, `run.completed`, `part.created`, `text.delta`, `hitl.requested`, `hitl.resolved`

---

## LangGraph Equivalents

> **Note**: The examples below show both Python and TypeScript equivalents. Since this project
> uses TypeScript/Node.js, the TypeScript versions are the primary reference.

### Durability: Checkpointers

**Python** (reference):
```python
from langgraph.checkpoint.postgres import PostgresSaver

checkpointer = PostgresSaver.from_conn_string(
    "postgres://opsuser:opspassword@ops-db:5432/ops_db"
)

graph = StateGraph(AgentState)
# ... define nodes and edges
app = graph.compile(checkpointer=checkpointer)
```

**TypeScript** (use this):
```typescript
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { StateGraph } from "@langchain/langgraph";

const checkpointer = PostgresSaver.fromConnString(
  "postgres://opsuser:opspassword@ops-db:5432/ops_db"
);

const graph = new StateGraph(AgentState);
// ... define nodes and edges
const app = graph.compile({ checkpointer });
```

**Crash recovery**: State persisted after each node. On restart, graph resumes from last checkpoint.

### HITL: interrupt() + Command(resume)

**Python** (reference):
```python
from langgraph.types import interrupt, Command

def dangerous_tool_node(state):
    tool_call = state["pending_tool_call"]

    # Pause for approval
    approval = interrupt({
        "tool_name": tool_call.name,
        "tool_input": tool_call.args,
        "reason": "Requires human approval",
        "request_id": tool_call.id,
    })

    if approval["approved"]:
        result = execute_tool(tool_call)
        return {"messages": [result]}
    else:
        return {"messages": [ToolMessage(
            content=f"Rejected: {approval.get('reason')}",
            tool_call_id=tool_call.id
        )]}

# Resumption when user approves
result = await app.ainvoke(
    Command(resume={"approved": True, "reason": "Looks safe"}),
    config={"configurable": {"thread_id": thread_id}}
)
```

**TypeScript** (use this):
```typescript
import { interrupt, Command } from "@langchain/langgraph";
import { ToolMessage } from "@langchain/core/messages";

async function dangerousToolNode(state: AgentState) {
  const toolCall = state.pendingToolCall;

  // IMPORTANT: interrupt() must be at the START of the node because
  // LangGraph re-executes the entire node on resume
  const approval = interrupt({
    toolName: toolCall.name,
    toolInput: toolCall.args,
    reason: "Requires human approval",
    requestId: toolCall.id,
  });

  // Code below only runs AFTER resume
  if (approval.approved) {
    const result = await executeTool(toolCall);
    return { messages: [result] };
  } else {
    return {
      messages: [
        new ToolMessage({
          content: `Rejected: ${approval.reason || "No reason provided"}`,
          tool_call_id: toolCall.id,
        }),
      ],
    };
  }
}

// Resumption when user approves
const result = await app.invoke(
  new Command({ resume: { approved: true, reason: "Looks safe" } }),
  { configurable: { thread_id: threadId } }
);
```

### Streaming: SSE Native

- **SSE is native** to LangGraph Platform
- **WebSocket** requires community/custom implementation
- **Resumable streams**: Clients can reconnect and continue

```python
# Server-side
async for event in app.astream_events(input, config):
    yield event

# Client-side (React)
const thread = useStream({
  apiUrl: "/api/langgraph",
  assistantId: "ops-agent",
  threadId,
});
```

### Multi-Agent: StateGraph

```python
from langgraph.graph import StateGraph, END

def route_after_classification(state) -> str:
    if state["complete"]:
        return END
    if state["classification"]["agent"] == "coding":
        return "coding_agent"
    return "log_analyzer"

graph = StateGraph(AgentState)
graph.add_node("classifier", classify_intent)
graph.add_node("coding_agent", coding_agent_node)
graph.add_node("log_analyzer", log_analyzer_node)

graph.add_conditional_edges(
    "classifier",
    route_after_classification,
    {"coding_agent": "coding_agent", "log_analyzer": "log_analyzer", END: END}
)
```

---

## Frontend Options

### Option 1: assistant-ui (RECOMMENDED)

**Repository**: https://github.com/assistant-ui/assistant-ui

TypeScript/React library specifically for AI chat. Officially recommended by LangChain.

**Packages:**
```
@assistant-ui/react          - Core primitives & components
@assistant-ui/react-langgraph - LangGraph-specific runtime
```

**Components:**
- `ThreadPrimitive` - Chat thread container
- `MessagePrimitive` - Individual messages
- `ComposerPrimitive` - Input area
- `ActionBarPrimitive` - Message actions
- `BranchPickerPrimitive` - Conversation branching UI

**Why it fits:**
- Bring your own styling (keeps existing look)
- Native interrupt/HITL support
- Handles LangGraph state sync
- Built-in streaming message accumulation

**Quick start:**
```bash
npx assistant-ui@latest create -t langgraph
```

**Documentation**: https://www.assistant-ui.com/docs

### Option 2: CopilotKit

**Repository**: https://github.com/CopilotKit/CopilotKit

Full framework for AI copilots with pre-built components.

**Components:**
- `<CopilotChat />` - Full chat UI
- `<CopilotSidebar />` - Sidebar variant
- `<CopilotPopup />` - Floating chat
- Headless hooks for full control

**HITL via AG-UI Protocol:**
- Agent state updates
- Tool call events
- Intermediate results
- Approval workflows

**Caveat**: Documented ToolMessage format incompatibility issues requiring workarounds.

**Documentation**: https://docs.copilotkit.ai/

### Option 3: Agent Chat UI (Official Reference)

**Repository**: https://github.com/langchain-ai/agent-chat-ui

LangChain's official reference implementation.

**Out of the box:**
- Chat interface with streaming
- Message visibility controls
- Artifact rendering (side panels)
- Multi-auth support

**NOT out of the box:**
- No explicit HITL approval UI
- Basic interrupt handling only

**Good for**: Starting point to fork and customize.

### Option 4: useStream() Hook (Primitive)

The lowest-level option from `@langchain/langgraph-sdk/react`.

```tsx
import { useStream } from "@langchain/langgraph-sdk/react";

const thread = useStream<{ messages: Message[] }>({
  apiUrl: "http://localhost:2024",
  assistantId: "agent",
  messagesKey: "messages",
});

// Provides:
thread.messages      // Accumulated messages
thread.isLoading     // Loading state
thread.error         // Error state
thread.submit()      // Send message
thread.interrupt     // Current interrupt (for HITL)
```

**You build**: Message rendering, input, HITL approval UI yourself.

**Best for**: Full custom UI (closest to current dashboard approach).

### Comparison Matrix

| Option | HITL Support | Effort | Customization | Best For |
|--------|--------------|--------|---------------|----------|
| assistant-ui | ✅ Native | Low | High | Production apps |
| CopilotKit | ✅ Native (quirks) | Low | Medium | Rapid prototyping |
| Agent Chat UI | ⚠️ Limited | Medium | High (fork) | Starting point |
| useStream() | ❌ DIY | Higher | Full | Custom dashboards |

---

## Generative UI Explained

### What It Is

Generative UI allows **agents to render rich UI components instead of just text**. The UI adapts based on conversation flow and AI responses.

**NOT about**: Generating React code
**IS about**: Agents returning structured data that maps to pre-built components

### How It Works

```tsx
// Agent returns structured tool calls
// Frontend maps tool names → React components

const toolUIMap = {
  'show_portfolio': PortfolioChart,
  'hotel_options': HotelSelector,
  'request_approval': ApprovalCard,  // ← HITL UI
};

// When tool call arrives, render the component
{toolCalls.map(tc => {
  const Component = toolUIMap[tc.name];
  return <Component {...tc.args} onAction={handleAction} />;
})}
```

### Use Cases from langgraphjs-gen-ui-examples

| Agent | Renders | Why |
|-------|---------|-----|
| **Stockbroker** | Portfolio charts, buy order forms | Financial data needs visualization |
| **Trip Planner** | Hotel cards, restaurant selection | Users pick visually |
| **Email Agent** | Email preview + approve/edit/reject | HITL with context |
| **Pizza Order** | Order form, confirmation cards | Structured input |
| **Open Code** | Plan display, code cards + accept/reject | Like your tool approval |
| **Writer** | Side-panel artifact streaming | Long-form content |

### Relevance to Current System

Your `ToolApproval.tsx` **IS generative UI**:
- Agent calls `shell_command_execute`
- UI renders approval card with command details
- User approves/denies
- Agent continues

LangGraph Generative UI formalizes this pattern.

---

## Example Repositories

> **Note**: All high-priority repositories have been cloned locally to `~/repos/langgraph-research/`. See [Local Reference Repositories](#local-reference-repositories) at the top of this document.

### Production-Ready Templates

#### 1. fullstack-langgraph-nextjs-agent *(cloned locally)* ⭐ **BEST FOR SSE PATTERNS**
**URL**: https://github.com/agentailor/fullstack-langgraph-nextjs-agent
**Local**: `~/repos/langgraph-research/fullstack-langgraph-nextjs-agent`

**Features:**
- ✅ Human-in-the-loop approval workflows
- ✅ PostgreSQL persistent memory
- ✅ SSE real-time streaming
- ✅ MCP integration for dynamic tools
- ✅ Multimodal uploads (images, PDFs)

**Stack**: Next.js 15, React 19, TypeScript, Prisma, Tailwind, shadcn/ui

**HITL Implementation:**
- Agent requests tool → Interface displays parameters
- User decides (allow/deny/modify) → Execution proceeds or stops

**Key Files for SSE/React Patterns:**

| File | Purpose | Key Pattern |
|------|---------|-------------|
| `src/hooks/useChatThread.ts` | React hook for SSE | EventSource lifecycle, message accumulation, error handling |
| `src/services/chatService.ts` | Service layer | `createMessageStream()` factory for EventSource |
| `src/app/api/agent/stream/route.ts` | Server SSE endpoint | ReadableStream + SSE formatting, Traefik headers |
| `src/services/agentService.ts` | LangGraph integration | AsyncGenerator wrapper for LangGraph stream |

**SSE Server Pattern (from `route.ts`):**
```typescript
// Critical headers for proxy compatibility
headers: {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",  // Disables Traefik/nginx buffering
}
```

**SSE Client Pattern (from `useChatThread.ts`):**
```typescript
// EventSource with named event listeners
stream.onmessage = (event) => { /* handle data */ };
stream.addEventListener("done", () => { stream.close(); });
stream.addEventListener("error", (ev) => { /* handle error */ });
```

**Quick Start:**
```bash
git clone https://github.com/agentailor/fullstack-langgraph-nextjs-agent.git
cd fullstack-langgraph-nextjs-agent
pnpm install
docker compose up -d
pnpm prisma:migrate
pnpm dev
```

#### 2. langgraphjs-gen-ui-examples *(cloned locally)*
**URL**: https://github.com/langchain-ai/langgraphjs-gen-ui-examples
**Local**: `~/repos/langgraph-research/langgraphjs-gen-ui-examples`

**Features:**
- 7 example agents with custom UI
- HITL via HumanInterrupt schema
- Generative UI patterns
- shadcn/ui components

**Agents:**
- Supervisor (router)
- Stockbroker (financial UI)
- Trip Planner (travel UI)
- Open Code (code review UI)
- Pizza Order (forms)
- Email (HITL)
- Writer (artifacts)

**Stack**: React, TypeScript (93%), Tailwind, Vite

#### 3. agent-chat-ui *(cloned locally)* ⭐ **BEST FOR HITL/INTERRUPT PATTERNS**
**URL**: https://github.com/langchain-ai/agent-chat-ui
**Local**: `~/repos/langgraph-research/agent-chat-ui`

Official LangGraph chat reference implementation.

**Features:**
- Streaming messages
- Artifact rendering
- Auth patterns
- Interrupt/resume handling

**Key Files for HITL Patterns:**

| File | Purpose | Key Pattern |
|------|---------|-------------|
| `src/providers/Stream.tsx` | useStream() wrapper | Official SDK hook with interrupt detection |
| `src/components/thread/agent-inbox/hooks/use-interrupted-actions.tsx` | HITL approval | `thread.submit()` with `command.resume` |

**Interrupt Resume Pattern (from `use-interrupted-actions.tsx`):**
```typescript
// Resume after HITL approval
const resumeRun = (decisions: Decision[]) => {
  thread.submit(
    {},  // Empty input - resuming, not new message
    {
      command: {
        resume: { decisions }
      }
    }
  );
};
```

**useStream() with Interrupt Detection (from `Stream.tsx`):**
```typescript
const streamValue = useTypedStream({
  apiUrl,
  assistantId,
  threadId,
  onCustomEvent: (event, options) => {
    // Handle custom UI events
  },
  onThreadId: (id) => {
    setThreadId(id);
  },
});
// streamValue.interrupt contains pending HITL request
```

#### 4. assistant-ui *(cloned locally)* ⭐ **BEST FOR SSE INTERNALS & MESSAGE ACCUMULATION**
**URL**: https://github.com/assistant-ui/assistant-ui
**Local**: `~/repos/langgraph-research/assistant-ui`

TypeScript/React component library for AI chat. Monorepo structure.

**Key packages:**
- `packages/react/` - Core primitives
- `packages/react-langgraph/` - LangGraph runtime
- `packages/assistant-stream/` - SSE encoding/decoding utilities
- `examples/` - Example implementations

**Key Files for Stream Internals:**

| File | Purpose | Key Pattern |
|------|---------|-------------|
| `packages/assistant-stream/src/core/utils/stream/SSE.ts` | SSE codec | `SSEEncoder`/`SSEDecoder` classes using Web Streams API |
| `packages/react-langgraph/src/useLangGraphMessages.ts` | Message hook | Event loop pattern with message accumulation |

**SSE Encoder Pattern (for server-side):**
```typescript
// Proper SSE formatting using TransformStream
class SSEEncoder extends TransformStream<T, Uint8Array> {
  transform(chunk, controller) {
    controller.enqueue(`data: ${JSON.stringify(chunk)}\n\n`);
  }
}
```

**Message Accumulation Pattern (from `useLangGraphMessages.ts`):**
```typescript
// Event loop for consuming LangGraph stream
for await (const chunk of response) {
  switch (chunk.event) {
    case "messages_partial":
    case "messages_complete":
      setMessages(accumulator.addMessages(chunk.data));
      break;
    case "updates":
      setInterrupt(chunk.data.__interrupt__?.[0]);
      break;
  }
}
```

#### 5. LangGraphPy-x-ReactJS
**URL**: https://github.com/shiv248/LangGraphPy-x-ReactJS

Python backend + React frontend starter.

**Features:**
- FastAPI + WebSockets
- Streaming tokens
- Visual aids (spinners, progress)

#### 6. minimal-copilotkit-langgraph
**URL**: https://github.com/jrhicks/minimal-copilotkit-langgraph

Minimal AG-UI starter with CopilotKit.

**Features:**
- Self-hosted CopilotKit Runtime
- LangGraph Agent with FastAPI
- Agentic chat demo

### Other Resources

| Resource | URL |
|----------|-----|
| LangChain + Next.js Starter | https://vercel.com/templates/next.js/langchain-starter |
| Google Gemini Fullstack Quickstart | https://github.com/google-gemini/gemini-fullstack-langgraph-quickstart |
| gen-ui-python | https://github.com/bracesproul/gen-ui-python |

---

## HITL Implementation Patterns

### Pattern 1: LangGraph interrupt() (Recommended)

```python
from langgraph.types import interrupt, Command

def tool_approval_node(state):
    pending = state["pending_tool_calls"]

    for tool_call in pending:
        if is_dangerous(tool_call):
            # Pause execution
            approval = interrupt({
                "type": "tool_approval",
                "tool_name": tool_call.name,
                "tool_input": tool_call.args,
                "risk_level": get_risk_level(tool_call.name),
            })

            if not approval.get("approved"):
                return {"rejected_tools": [tool_call.id]}

    return {"approved_tools": [tc.id for tc in pending]}
```

### Pattern 2: HumanInterrupt Schema (from gen-ui-examples)

```typescript
// Standard schema for HITL
interface HumanInterrupt {
  action_request: {
    action: string;
    args: Record<string, unknown>;
  };
  config: {
    allow_accept: boolean;
    allow_edit: boolean;
    allow_respond: boolean;
    allow_ignore: boolean;
  };
  description?: string;
}

// Agent Chat UI auto-detects and renders approval UI
```

### Pattern 3: Frontend Handling

```tsx
// Using useStream()
const thread = useStream({ ... });

useEffect(() => {
  if (thread.interrupt) {
    // Map to HITL state
    setHitlRequest({
      requestId: thread.interrupt.request_id,
      toolName: thread.interrupt.tool_name,
      toolInput: thread.interrupt.tool_input,
      riskLevel: thread.interrupt.risk_level,
      status: 'pending',
    });
  }
}, [thread.interrupt]);

// Approval handler
const handleApprove = async (approved: boolean, reason?: string) => {
  await thread.submit(
    Command({ resume: { approved, reason } })
  );
};
```

---

## Migration Path

### Phase 1: Core Graph Structure (Days 1-2)

1. Define `StateGraph` with `coding_agent` and `log_analyzer` nodes
2. Implement conditional routing edges
3. Set up `PostgresSaver` checkpointer
4. Port agent system prompts

### Phase 2: HITL Implementation (Days 2-3)

1. Create approval node using `interrupt()`
2. Build approval endpoint calling `Command(resume=...)`
3. Map interrupt format to existing HITL state

### Phase 3: Frontend Integration (Days 3-4)

1. Replace Inngest Realtime with `useStream()` hook
2. Adapt `useHitlState.ts` to handle `thread.interrupt`
3. Keep existing `ToolApproval.tsx` component
4. Update API endpoints

### Phase 4: History & OTEL (Days 4-5)

1. Integrate existing `history-adapter.ts`
2. Add LangChain callbacks for OTEL
3. Recreate custom spans

### Phase 5: Testing & Polish (Days 5-6)

1. End-to-end testing
2. Error handling
3. Edge cases

---

## Gap Analysis

### What Maps Directly

| Current Code | LangGraph Equivalent |
|--------------|---------------------|
| `useHitlState.ts` | `thread.interrupt` from `useStream()` |
| `ToolApproval.tsx` | Keep as-is (minimal changes) |
| SSE consumption | Built into `useStream()` |
| Thread management | Built into LangGraph SDK |
| Message rendering | Keep or use assistant-ui primitives |
| Tool validation (`security.ts`) | Reusable (no change) |

### What Needs Rework

| Current Code | Change Required |
|--------------|-----------------|
| Inngest Realtime subscription | Replace with `useStream()` hook |
| `POST /api/approve-tool` | New endpoint with `Command(resume=...)` |
| Event format (`hitl.requested`) | Map to LangGraph interrupt format |
| Channel/topic model | Thread-based routing |
| `step.run()` patterns | Node-based with checkpointer |

### Feature Parity Checklist

| Feature | Coverage | Notes |
|---------|----------|-------|
| SSE streaming | ✅ Well covered | Multiple examples |
| Message history | ✅ Well covered | PostgreSQL patterns |
| HITL single approval | ✅ Well covered | Email agent, fullstack template |
| Tool approval UI | ✅ Well covered | Open Code agent |
| Risk level badges | ⚠️ Partial | Adapt from examples |
| Realtime token refresh | ⚠️ Different | LangGraph uses different auth |
| Exact current UX | ❌ Custom | Dashboard is custom regardless |

---

## Sources

### Official Documentation

- [LangGraph Self-Hosted Concepts](https://langchain-ai.github.io/langgraphjs/concepts/self_hosted/)
- [SSE Streaming in LangGraph](https://deepwiki.com/langchain-ai/langgraph-fullstack-python/2.3-sse-streaming)
- [useStream() Documentation](https://langchain-ai.github.io/langgraphjs/cloud/how-tos/use_stream_react/)
- [LangGraph Generative UI Docs](https://docs.langchain.com/langgraph-platform/generative-ui-react)
- [assistant-ui Documentation](https://www.assistant-ui.com/docs)
- [assistant-ui LangGraph Runtime](https://github.com/assistant-ui/assistant-ui/blob/main/apps/docs/content/docs/runtimes/langgraph/index.mdx)

### Repositories

- [langgraphjs-gen-ui-examples](https://github.com/langchain-ai/langgraphjs-gen-ui-examples) - Official generative UI examples
- [fullstack-langgraph-nextjs-agent](https://github.com/agentailor/fullstack-langgraph-nextjs-agent) - Production template with HITL
- [agent-chat-ui](https://github.com/langchain-ai/agent-chat-ui) - Official chat reference
- [assistant-ui](https://github.com/assistant-ui/assistant-ui) - React chat components
- [CopilotKit](https://github.com/CopilotKit/CopilotKit) - AI copilot framework
- [LangGraphPy-x-ReactJS](https://github.com/shiv248/LangGraphPy-x-ReactJS) - Python + React starter
- [minimal-copilotkit-langgraph](https://github.com/jrhicks/minimal-copilotkit-langgraph) - Minimal AG-UI starter

### Articles & Tutorials

- [LangChain Blog: assistant-ui Integration](https://blog.langchain.com/assistant-ui/)
- [Fullstack AI Agent with LangGraph.js and Next.js](https://techwithibrahim.medium.com/building-a-fullstack-ai-agent-with-langgraph-js-and-next-js-mcp-hitl-15b2d1a59a9a)
- [CopilotKit + LangGraph.js HITL Guide](https://chanmeng666.medium.com/copilotkit-langgraph-js-hitl-integration-guide-964468f1ed5c)
- [Building an Agent Chat UI with AG-UI](https://medium.com/data-science-collective/building-an-agent-chat-ui-with-ag-ui-fastapi-and-langgraph-7404fcbd8f9b)
- [Connecting LangGraph to React UI](https://medium.com/@martin.hodges/connecting-a-langgraph-workflow-to-a-react-user-interface-aea74bfbbe45)

### Version Information

- LangGraph: v1.0.5 (January 2026)
- LangGraph.js: v1.0.7
- assistant-ui: Latest
- CopilotKit: Latest

---

## Appendix: Code Snippets

### Current Inngest Event Subscription (to replace)

```typescript
// dashboard/src/hooks/useAgentStream.ts (conceptual)
useEffect(() => {
  const channel = inngest.realtime.subscribe(`user:${userId}`);

  channel.on('hitl.requested', (data) => {
    setHitlRequests(prev => {
      const next = new Map(prev);
      data.toolCalls.forEach(tc => {
        next.set(tc.partId, {
          requestId: data.requestId,
          toolName: tc.toolName,
          toolInput: tc.toolInput,
          status: 'pending',
        });
      });
      return next;
    });
  });

  channel.on('hitl.resolved', (data) => {
    // Update status
  });

  return () => channel.unsubscribe();
}, [userId]);
```

### New useStream() Pattern

```typescript
// After migration
import { useStream } from "@langchain/langgraph-sdk/react";

function useAgentChat(threadId: string) {
  const thread = useStream<AgentState>({
    apiUrl: "/api/langgraph",
    assistantId: "ops-agent",
    threadId,
    messagesKey: "messages",
  });

  // HITL handling
  useEffect(() => {
    if (thread.interrupt) {
      // Convert to existing HITL format
      const hitlData = mapInterruptToHitl(thread.interrupt);
      setHitlRequest(hitlData);
    }
  }, [thread.interrupt]);

  const approve = async (approved: boolean, reason?: string) => {
    await thread.submit(
      Command({ resume: { approved, reason } })
    );
  };

  return {
    messages: thread.messages,
    isLoading: thread.isLoading,
    error: thread.error,
    sendMessage: thread.submit,
    hitlRequest,
    approve,
  };
}
```

### Approval Endpoint (New)

```typescript
// POST /api/langgraph/approve
app.post('/api/langgraph/approve', async (c) => {
  const { threadId, approved, reason } = await c.req.json();

  const client = new Client({ apiUrl: LANGGRAPH_URL });

  await client.runs.create(threadId, {
    command: { resume: { approved, reason } },
  });

  return c.json({ success: true });
});
```

---

## Addendum: Review Findings and Resolutions

> **Date of Review**: January 22, 2026

### Issues Identified

1. **Python/TypeScript Confusion**
   - The "LangGraph Equivalents" section (lines 162-206) contained only Python examples
   - This project uses TypeScript/Node.js, so TypeScript examples are the primary reference

2. **Missing HITL Pattern Guidance**
   - No explicit warning about `interrupt()` placement in node functions
   - LangGraph re-executes the entire node on resume, which can cause duplicate side effects if code precedes `interrupt()`

### Resolutions Applied

1. **Added TypeScript Equivalents**
   - Added TypeScript code examples alongside Python for all "LangGraph Equivalents" section
   - Added clarifying note that TypeScript versions are the primary reference for this project

2. **HITL Pattern Documentation**
   - Added explicit warning that `interrupt()` must be at the START of the node function
   - Included explanation of why: node re-execution on resume causes code before `interrupt()` to run twice
   - TypeScript HITL example now demonstrates the correct pattern

### User Decisions Incorporated

| Decision | Implementation |
|----------|----------------|
| Database Schema | Use separate `langgraph` schema within existing `ops_db` database |
| OpenTelemetry | Bridge LangGraph events to OTEL spans (keep existing Grafana/Tempo stack) |
| Push Updates | SSE with message-level events (not token-by-token streaming) |
| Event Types | `run.started`, `agent.switched`, `message.complete`, `tool.called`, `hitl.requested`, `hitl.resolved`, `run.completed` |

### Related Documents

- [PLAN-langgraph-migration.md](./PLAN-langgraph-migration.md) - Updated with all implementation details

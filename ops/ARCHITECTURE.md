# AgentOps — Architecture Overview

AgentOps is a **durable multi-agent framework** that uses a distributed bookstore application as its operating environment. Agents analyze logs, read code, execute shell commands, and restart services — with dangerous operations gated by human approval.

The system is built on **LangGraph** (LangChain's stateful orchestration framework), persisted to **PostgreSQL**, streamed over **SSE**, and traced via **OpenTelemetry**.

---

## High-Level Architecture

```mermaid
graph TB
    subgraph Client["Browser (React + Vite)"]
        Dashboard["LangGraphChat Component"]
        Hook["useLangGraphStream Hook"]
        Dashboard --> Hook
    end

    subgraph Server["Node.js Server (Hono, port 3200)"]
        Routes["HTTP Routes<br/>/api/langgraph/chat<br/>/api/langgraph/approve<br/>/api/threads/*"]
        Streaming["streaming.ts<br/>SSE Generator"]
        Routes --> Streaming
    end

    subgraph LangGraph["LangGraph StateGraph"]
        Router["Router Node<br/>(Claude Haiku)"]
        LogAnalyzer["Log Analyzer Node<br/>(Claude Sonnet)"]
        Coding["Coding Agent Node<br/>(Claude Sonnet)"]
        HITL["HITL Approval Node<br/>(interrupt)"]
    end

    subgraph Tools["Tool Layer"]
        SafeTools["Safe Tools<br/>loki_query, read_file,<br/>find_files, search_code"]
        DangerousTools["Dangerous Tools<br/>shell_command_execute,<br/>write_file, docker_restart"]
    end

    subgraph Persistence["PostgreSQL (ops-db)"]
        LGSchema["langgraph schema<br/>checkpoints, checkpoint_writes"]
        PubSchema["public schema<br/>agent_threads, agent_messages"]
    end

    subgraph Observability["Observability Stack"]
        Loki["Grafana Loki<br/>(Log Aggregation)"]
        Tempo["Grafana Tempo<br/>(Distributed Tracing)"]
        Grafana["Grafana<br/>(Visualization)"]
    end

    Hook -- "SSE stream" --> Routes
    Hook -- "POST approve/deny" --> Routes
    Streaming --> Router
    Router --> LogAnalyzer
    Router --> Coding
    LogAnalyzer --> HITL
    Coding --> HITL
    LogAnalyzer --> SafeTools
    Coding --> SafeTools
    Coding --> DangerousTools
    SafeTools -- "LogQL queries" --> Loki
    Streaming -- "OTEL spans" --> Tempo
    Streaming -- "syncToHistory()" --> PubSchema
    LangGraph -- "checkpointer" --> LGSchema
    Grafana --> Loki
    Grafana --> Tempo
```

---

## Technology Stack

| Layer | Technology | Role |
|-------|-----------|------|
| **LLM** | Claude Haiku 3.5 | Router classification (fast, cheap) |
| **LLM** | Claude Sonnet 4 | Agent reasoning + tool calling |
| **Orchestration** | LangGraph (`@langchain/langgraph`) | StateGraph, conditional edges, `interrupt()` |
| **Durability** | `@langchain/langgraph-checkpoint-postgres` | PostgresSaver with schema isolation |
| **Server** | Hono + `@hono/node-server` | HTTP server, SSE streaming |
| **Dashboard** | React 18 + Vite 6 + Tailwind CSS | Chat UI with HITL approval |
| **Database** | PostgreSQL 16 | Dual-schema persistence |
| **Log Aggregation** | Grafana Loki | LogQL queries, label discovery |
| **Tracing** | OpenTelemetry → Grafana Tempo | Distributed traces |
| **Visualization** | Grafana | Logs + traces dashboard |
| **Reverse Proxy** | Traefik v2.11 | Route domains to services |
| **E2E Testing** | Playwright | Browser-based E2E tests |

---

## The StateGraph

The core of the system is a 4-node LangGraph `StateGraph` with conditional routing edges:

```mermaid
stateDiagram-v2
    [*] --> Router
    Router --> LogAnalyzer: intent = "log-analyzer"
    Router --> Coding: intent = "coding"
    Router --> [*]: complete or loop detected

    LogAnalyzer --> Router: needs re-routing
    LogAnalyzer --> HITLApproval: pendingApproval set
    LogAnalyzer --> [*]: task complete

    Coding --> Router: needs re-routing
    Coding --> HITLApproval: pendingApproval set
    Coding --> [*]: task complete

    HITLApproval --> Coding: resume (was coding)
    HITLApproval --> LogAnalyzer: resume (was log-analyzer)

    note right of Router
        Claude Haiku classifies intent.
        Sticky routing keeps same agent
        unless task shifts domain.
        Loop detection after 3 iterations
        without progress.
    end note

    note right of HITLApproval
        interrupt() pauses graph.
        State persists to PostgreSQL.
        Resume via POST /api/langgraph/approve.
    end note
```

### State Schema

The graph state uses LangGraph's `Annotation.Root()` with one append-reducer field (`messages`) and all others using replace semantics:

```
messages            BaseMessage[]       (append)    Conversation history
currentAgent        string | null       (replace)   Active agent name
pendingApproval     PendingApproval     (replace)   Tool awaiting human decision
approvalResult      ApprovalResult      (replace)   Human's approve/deny decision
complete            boolean             (replace)   Task finished flag
completionType      string              (replace)   "agent_completed" | "forced_loop_detection"
taskSummary         TaskSummary         (replace)   Summary of result
logFindings         LogFindings         (replace)   Cross-agent context from log-analyzer
iterWithoutProgress number              (replace)   Loop detection counter
threadId, userId, runId                 (replace)   Identifiers
```

---

## Dual Persistence Architecture

Two independent persistence systems serve different purposes:

```mermaid
graph LR
    subgraph LangGraphSchema["langgraph schema"]
        CP["checkpoints"]
        CW["checkpoint_writes"]
        CB["checkpoint_blobs"]
        CM["checkpoint_migrations"]
    end

    subgraph PublicSchema["public schema"]
        AT["agent_threads"]
        AM["agent_messages"]
    end

    Graph["LangGraph Graph"] -- "PostgresSaver<br/>(automatic)" --> LangGraphSchema
    Streaming["streaming.ts"] -- "syncToHistory()<br/>(after run)" --> PublicSchema
    RestAPI["REST API<br/>/api/threads/*"] -- "historyAdapter" --> PublicSchema
    Resume["HITL Resume<br/>Crash Recovery"] -- "getState()" --> LangGraphSchema

    style LangGraphSchema fill:#e1f5fe
    style PublicSchema fill:#f3e5f5
```

| System | Schema | Purpose | Managed By |
|--------|--------|---------|------------|
| **LangGraph Checkpointer** | `langgraph` | Graph state durability, crash recovery, HITL resume | `PostgresSaver.setup()` |
| **History Adapter** | `public` | REST API for dashboard thread listing, message viewing | `ensureSchema()` in `postgres.ts` |

Messages are synced from checkpointer to history adapter after each run completes. Deduplication via SHA-256 checksums prevents duplicates on retries.

---

## How a Query is Processed

Here's the complete lifecycle of a user sending **"Check the logs for errors in store-api"**:

```mermaid
sequenceDiagram
    participant User as Browser
    participant Hook as useLangGraphStream
    participant Server as Hono Server
    participant Stream as streaming.ts
    participant Graph as StateGraph
    participant Router as Router (Haiku)
    participant LA as Log Analyzer (Sonnet)
    participant Loki as Grafana Loki
    participant PG as PostgreSQL
    participant OTEL as Tempo

    User->>Hook: sendMessage("Check the logs...")
    Hook->>Server: POST /api/langgraph/chat (SSE)
    Server->>Stream: streamAgentResponse()

    Note over Stream: Create OTelCallbackHandler
    Stream->>PG: ensureThread(threadId, userId)
    Stream->>Graph: graph.stream({ messages: [HumanMessage] })

    Note over Stream: emit "run.started" SSE event
    Stream-->>Hook: SSE: run.started

    Graph->>Router: routerNode(state)
    Note over Router: Claude Haiku classifies intent
    Router->>Router: "log-analyzer" (confidence: 0.9)
    Router->>OTEL: span: langgraph.router.classify

    Note over Stream: emit "agent.switched" SSE event
    Stream-->>Hook: SSE: agent.switched {agent: "log-analyzer"}
    Hook->>User: Shows "log-analyzer" badge

    Graph->>LA: logAnalyzerNode(state)
    Note over LA: Claude Sonnet with ReAct agent
    LA->>Loki: loki_labels()
    Loki-->>LA: ["service", "level", ...]
    LA->>Loki: loki_query({query: '{service="store-api"} |= "error"'})
    Loki-->>LA: [log entries...]

    Note over Stream: emit "tool.called" SSE events
    Stream-->>Hook: SSE: tool.called {tool: "loki_query"}
    Hook->>User: Shows tool call card

    LA->>LA: report_findings({service: "store-api", ...})
    LA->>LA: complete_task({summary: "Found 3 errors...", success: true})

    Note over Graph: state.complete = true
    Note over Graph: routeAfterAgent -> END

    Note over Stream: emit "message.complete" SSE event
    Stream-->>Hook: SSE: message.complete {content: "I found..."}
    Hook->>User: Shows assistant response

    Stream->>PG: syncToHistory(threadId, userId, messages)
    Stream->>OTEL: End all spans

    Note over Stream: emit "run.completed" SSE event
    Stream-->>Hook: SSE: run.completed
    Hook->>User: Status -> "Connected"
```

### Layer-by-Layer Walkthrough

**1. Browser (React + `useLangGraphStream` hook)**
- User types message, hook generates a `threadId` via `crypto.randomUUID()`
- Opens `fetch()` to `POST /api/langgraph/chat` and reads the response as a stream
- Parses SSE frames (`event:`, `data:`, `id:` lines) and dispatches to React state

**2. Hono Server (`server.ts` → `langgraph/server.ts`)**
- Validates request body (message content, threadId, userId)
- Opens SSE connection via `streamSSE()` from `hono/streaming`
- Delegates to `streamAgentResponse()` async generator

**3. Streaming Layer (`streaming.ts`)**
- Ensures thread exists in history adapter
- Creates `OTelCallbackHandler` for tracing LangChain internals
- Calls `graph.stream()` with `streamMode: "updates"` (node-level, not token-level)
- Iterates graph updates, translates each into typed SSE events
- After completion: syncs messages to history adapter, ends OTEL spans

**4. Router Node (`nodes/router.ts` — Claude 3.5 Haiku)**
- Checks termination conditions: already complete? loop detected (3 iterations)?
- Applies sticky routing: if an agent is active and making progress, keep it
- Falls through to LLM classification: sends user message to Haiku with Zod-structured output
- Returns `{ agent: "log-analyzer", confidence: 0.9, reason: "..." }`
- Creates OTEL span with routing decision attributes

**5. Log Analyzer Node (`nodes/log-analyzer.ts` — Claude Sonnet 4)**
- Uses LangGraph's `createReactAgent` (ReAct loop: think → act → observe → repeat)
- Has 5 tools: `loki_query`, `loki_labels`, `loki_label_values`, `report_findings`, `complete_task`
- Sonnet decides which tools to call and in what order
- Tool results are parsed for completion signals (`complete_task`) and findings (`report_findings`)
- Findings stored in `state.logFindings` for cross-agent handoff to coding agent

**6. Tool Layer (`langgraph/tools/`)**
- **Loki tools**: HTTP requests to Loki API (`/loki/api/v1/query_range`, `/labels`, `/label/{name}/values`)
- **State tools**: Return structured JSON that agent nodes parse to update graph state
- All tools are LangChain `DynamicStructuredTool` instances with Zod input schemas

**7. Checkpointer (`PostgresSaver`)**
- After each node execution, graph state is automatically checkpointed to `langgraph.checkpoints`
- On crash/restart, `graph.getState(config)` recovers the exact state
- On HITL interrupt, the checkpoint preserves the paused state until approval arrives

**8. OTEL Tracing**
- `OTelCallbackHandler` creates spans for every chain, LLM call, and tool invocation
- `streaming.ts` creates parent `langgraph.run` span and child `langgraph.node.<name>` spans
- Router creates `langgraph.router.classify` span with agent/confidence/reason attributes
- All spans exported to Tempo via `BatchSpanProcessor` + `OTLPTraceExporter`

---

## HITL Approval Flow

When the coding agent calls a dangerous tool (shell command, file write, docker restart):

```mermaid
sequenceDiagram
    participant User as Browser
    participant Hook as useLangGraphStream
    participant Server as Hono Server
    participant Graph as StateGraph
    participant Coding as Coding Agent
    participant HITL as HITL Node
    participant PG as PostgreSQL

    Coding->>Coding: shell_command_execute("ls -la")
    Note over Coding: Tool returns {type: "approval_needed"}
    Coding->>Graph: state.pendingApproval = {toolName, toolInput, riskLevel: "high"}

    Note over Graph: routeAfterAgent() -> hitl-approval

    HITL->>HITL: interrupt({type: "tool_approval", ...})
    Note over HITL: Graph PAUSES here
    HITL->>PG: Checkpoint saved with paused state

    Graph-->>Server: Stream yields hitl.requested event
    Server-->>Hook: SSE: hitl.requested
    Hook->>User: Shows ToolApproval component

    Note over User: User reviews command and clicks "Approve"

    User->>Hook: approveToolCall()
    Hook->>Server: POST /api/langgraph/approve {approved: true}
    Server->>Graph: graph.invoke(Command({resume: {approved: true}}))

    Note over HITL: interrupt() returns {approved: true}
    HITL->>Graph: state.approvalResult = {approved: true}

    Note over Graph: routeAfterHitlApproval() -> coding

    Coding->>Coding: handleApprovalResult() -> executeShellCommand("ls -la")
    Coding->>Graph: Adds result message, clears approvalResult
```

### Two-Phase Tool Execution

Dangerous tools use a **request/execute** pattern:

1. **Request phase** (during agent reasoning): Tool validates the command and returns `{ type: "approval_needed", command, reason }` — no side effects
2. **Execute phase** (after human approval): `handleApprovalResult()` in the coding node calls the actual `executeShellCommand()` function

This ensures the LLM never directly triggers dangerous operations.

### Security Layer

All shell commands pass through `security.ts`:
- **Allowlist**: 27 approved base commands (`ls`, `cat`, `git`, `docker`, `npm`, etc.)
- **Blocked patterns**: `rm -rf /`, redirects to `/etc/`, `chmod 777`, `curl | sh`
- **Path validation**: Must be within `/workspace`, blocks `.env`, `.git/config`, credentials files
- **Injection protection**: Blocks shell metacharacters in service names

---

## SSE Event Protocol

The server emits 8 event types over the SSE stream:

```mermaid
graph LR
    subgraph Lifecycle
        RS["run.started"] --> AS["agent.switched"]
        AS --> MC["message.complete"]
        AS --> TC["tool.called"]
        TC --> MC
        TC --> HR["hitl.requested"]
        HR --> HRes["hitl.resolved"]
        HRes --> TC
        MC --> RC["run.completed"]
        RC --> Done["Stream closes"]
    end

    subgraph Error
        RF["run.failed"]
    end

    style RS fill:#e8f5e9
    style RC fill:#e8f5e9
    style HR fill:#fff3e0
    style HRes fill:#fff3e0
    style RF fill:#ffebee
```

| Event | Payload | Trigger |
|-------|---------|---------|
| `run.started` | `{threadId, runId}` | Graph invocation begins |
| `agent.switched` | `{agent, previousAgent, reason}` | Router changes active agent |
| `message.complete` | `{messageId, role, content, agentName}` | AI produces a text response |
| `tool.called` | `{toolCallId, toolName, toolInput, toolResult}` | Tool invoked and returned |
| `hitl.requested` | `{requestId, toolName, toolInput, reason, riskLevel, expiresAt}` | Dangerous tool needs approval |
| `hitl.resolved` | `{requestId, approved, feedback}` | Human approved or denied |
| `run.completed` | `{threadId, summary, messageCount}` | Graph reached END |
| `run.failed` | `{error, stack?}` | Unhandled error |

---

## Observability

```mermaid
graph TB
    subgraph Application
        AgentServer["Agent Server"]
        StoreAPI["Store API"]
        WH_A["Warehouse Alpha"]
        WH_B["Warehouse Beta"]
    end

    subgraph Collection
        LokiPlugin["Docker Loki Plugin"]
        OTELExporter["OTLP Exporter<br/>(BatchSpanProcessor)"]
        CallbackHandler["OTelCallbackHandler<br/>(LangChain -> OTEL bridge)"]
    end

    subgraph Storage
        Loki["Grafana Loki<br/>(logs)"]
        Tempo["Grafana Tempo<br/>(traces)"]
    end

    subgraph Visualization
        Grafana["Grafana<br/>grafana.localhost"]
    end

    StoreAPI -- "structured JSON logs" --> LokiPlugin
    WH_A -- "structured JSON logs" --> LokiPlugin
    WH_B -- "structured JSON logs" --> LokiPlugin
    LokiPlugin --> Loki

    AgentServer --> CallbackHandler
    CallbackHandler --> OTELExporter
    OTELExporter -- "HTTP /v1/traces" --> Tempo

    Loki --> Grafana
    Tempo --> Grafana

    AgentServer -- "LogQL queries<br/>(loki_query tool)" --> Loki
```

The `OTelCallbackHandler` bridges LangChain's callback system to OpenTelemetry by creating nested spans:

```
langgraph.run (parent)
├── langgraph.node.router
│   └── langgraph.router.classify
│       └── langgraph.llm.invoke (Haiku)
├── langgraph.node.log-analyzer
│   ├── langgraph.chain.RunnableAgent
│   │   ├── langgraph.llm.invoke (Sonnet, turn 1)
│   │   ├── langgraph.tool.loki_labels
│   │   ├── langgraph.llm.invoke (Sonnet, turn 2)
│   │   ├── langgraph.tool.loki_query
│   │   ├── langgraph.llm.invoke (Sonnet, turn 3)
│   │   └── langgraph.tool.complete_task
```

Each span carries attributes like `thread_id`, `user_id`, `model`, `token_usage.prompt`, `token_usage.completion`, `tool.input_length`, `router.confidence`, etc.

---

## Tool Inventory

### Log Analyzer Tools (all safe)

| Tool | Description |
|------|-------------|
| `loki_query` | Execute LogQL queries against Grafana Loki |
| `loki_labels` | List available Loki labels |
| `loki_label_values` | Get values for a specific label |
| `report_findings` | Store findings for cross-agent handoff |
| `complete_task` | Signal task completion with summary |

### Coding Agent Tools

| Tool | Description | HITL |
|------|-------------|------|
| `read_file` | Read file contents from workspace | No |
| `find_files` | Glob pattern file discovery | No |
| `search_code` | Text/regex search in files | No |
| `complete_task` | Signal task completion | No |
| `shell_command_execute` | Execute a shell command | **Yes (high)** |
| `write_file_request` | Write content to a file | **Yes (medium)** |
| `docker_compose_restart_request` | Restart a Docker Compose service | **Yes (high)** |

---

## File Structure

```
ops/
├── src/
│   ├── server.ts                    # Main Hono server, thread CRUD
│   ├── config.ts                    # Configuration from env vars
│   ├── telemetry.ts                 # OpenTelemetry SDK setup
│   ├── db/
│   │   ├── postgres.ts              # PostgreSQL connection, schema
│   │   ├── history-adapter.ts       # Thread/message CRUD for REST API
│   │   └── index.ts                 # Re-exports
│   ├── langgraph/
│   │   ├── graph.ts                 # StateGraph assembly + routing functions
│   │   ├── state.ts                 # State schema (Annotation.Root)
│   │   ├── checkpointer.ts          # PostgresSaver singleton
│   │   ├── streaming.ts             # SSE event generator
│   │   ├── server.ts                # LangGraph HTTP routes
│   │   ├── history-sync.ts          # Dual persistence sync
│   │   ├── otel-callback.ts         # LangChain -> OTEL bridge
│   │   ├── nodes/
│   │   │   ├── router.ts            # Intent classification (Haiku)
│   │   │   ├── log-analyzer.ts      # Log analysis agent (Sonnet)
│   │   │   ├── coding.ts            # Coding agent (Sonnet)
│   │   │   └── hitl-approval.ts     # interrupt() node
│   │   └── tools/
│   │       ├── loki-tools.ts        # Loki query/labels/values
│   │       ├── file-tools.ts        # read/find/search files
│   │       ├── state-tools.ts       # report_findings, complete_task
│   │       ├── shell-execute.ts     # Shell command (HITL)
│   │       ├── write-file.ts        # File write (HITL)
│   │       ├── docker-restart.ts    # Docker restart (HITL)
│   │       └── dangerous-tool-wrapper.ts
│   ├── tools/
│   │   └── security.ts             # Command allowlist, path validation
│   └── prompts/
│       ├── routerPrompt.ts          # Router system prompt
│       ├── logAnalyzerPrompt.ts     # Log analyzer system prompt
│       └── codingPrompt.ts          # Coding agent system prompt
├── dashboard/
│   ├── src/
│   │   ├── App.tsx                  # Root component, theme, health check
│   │   ├── api/client.ts            # API client (fetch wrappers)
│   │   ├── hooks/
│   │   │   └── useLangGraphStream.ts # SSE client hook
│   │   └── components/
│   │       ├── LangGraphChat.tsx     # Chat interface
│   │       ├── ToolApproval.tsx      # HITL approval UI
│   │       ├── LoadingSpinner.tsx    # Spinner component
│   │       └── StatusMessage.tsx     # Status indicators
│   ├── e2e/
│   │   └── langgraph-chat.spec.ts   # Playwright E2E tests (11 tests)
│   └── playwright.config.ts         # E2E test configuration
└── ARCHITECTURE.md                  # This document
```

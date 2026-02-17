# AgentOps - Durable Agent Framework

A durable agent framework built on LangGraph with human-in-the-loop approval. Agents can pause for human review, survive server restarts via PostgreSQL checkpointer, and export traces to Tempo via OpenTelemetry.

## Architecture

This is a **flattened structure** (not a monorepo):

- **src/**: Agent server with LangGraph StateGraph
  - `langgraph/`: Graph definition, nodes, streaming, checkpointer
  - `langgraph/nodes/`: Router, log-analyzer, coding agent nodes
  - `langgraph/tools/`: LangChain-compatible tool wrappers (shell, file, docker)
  - `tools/`: Core tool implementations (Loki, file, security)
  - `db/`: PostgreSQL connection and history adapter
- **dashboard/**: React dashboard with SSE streaming chat UI

## Quick Start

### Development

```bash
# Install dependencies
cd ops && npm install
cd dashboard && npm install

# Run server
npm run dev:server

# Run dashboard (in another terminal)
cd dashboard && npm run dev
```

### Via Docker

```bash
# Start all services
docker compose up --build agent-server agent-dashboard
```

## Key Technologies

- **LangGraph**: Multi-agent orchestration with durable execution via StateGraph
- **PostgreSQL Checkpointer**: Crash recovery and state persistence
- **OpenTelemetry**: Distributed tracing exported to Tempo
- **PostgreSQL**: Conversation history persistence (dual: checkpointer + history adapter)
- **Hono**: Lightweight HTTP server with SSE streaming
- **React**: Real-time chat UI with HITL approval

## Environment Variables

```env
# Required
ANTHROPIC_API_KEY=your-api-key

# Database (dedicated agent PostgreSQL)
OPS_DB_HOST=ops-db
OPS_DB_PORT=5432
OPS_DB_USERNAME=opsuser
OPS_DB_PASSWORD=opspassword
OPS_DB_DATABASE=ops_db

# OpenTelemetry
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://tempo:4318/v1/traces
OTEL_SERVICE_NAME=agentops

# External Services
LOKI_URL=http://loki:3100
```

## Testing

```bash
# Basic graph tests (routing, loop detection)
cd ops && npm run test:langgraph

# Full test with live Loki (requires Docker stack)
./scripts/start.sh --build -d
cd ops
source ../.env
export LOKI_URL=http://localhost:3100
npm run test:langgraph

# E2E dashboard tests
cd ops/dashboard && npx playwright test
```

## License

MIT

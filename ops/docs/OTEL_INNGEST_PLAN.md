# Plan: Add OpenTelemetry Support for Inngest and AgentKit

## Summary

Add distributed tracing support for Inngest function execution and AgentKit agent runs, sending traces to the existing Tempo instance.

## Current State

**Already Working:**
- Tempo running in docker-compose (ports 4317 gRPC, 4318 HTTP)
- Grafana configured with Tempo datasource (includes traces-to-logs linking)
- OpenTelemetry SDK initialized in `ops/src/telemetry.ts`
- Agent-server exports basic traces via auto-instrumentation
- Environment variables configured: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://tempo:4318/v1/traces`

**Missing:**
- `InngestSpanProcessor` - links Inngest function execution to trace context
- `extendedTracesMiddleware()` - captures each `step.run()` as a span
- Custom spans for AgentKit agent runs and tool executions

## Implementation Plan

### Step 1: Add Inngest Extended Traces Middleware

**File:** `ops/src/inngest.ts`

Add `extendedTracesMiddleware()` from `inngest/experimental` to capture step-level spans:

```typescript
import { extendedTracesMiddleware } from 'inngest/experimental';

export const inngest = new Inngest({
  id: 'agentops',
  schemas: agentOpsEventSchemas,
  middleware: [
    realtimeMiddleware(),
    extendedTracesMiddleware(),  // Captures step.run() as spans
  ],
});
```

### Step 2: Add InngestSpanProcessor to Telemetry Setup

**File:** `ops/src/telemetry.ts`

Add `InngestSpanProcessor` to link Inngest function spans to the distributed trace.

**Import Strategy:** Use top-level await to dynamically import the inngest client. This avoids initialization order issues since telemetry.ts is loaded via `--import` flag before other modules.

```typescript
import { InngestSpanProcessor } from 'inngest/experimental';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';

// Dynamic import to ensure OTEL SDK initializes before inngest client
const { inngest } = await import('./inngest.js');

const sdk = new NodeSDK({
  resource: new Resource({ ... }),
  traceExporter: new OTLPTraceExporter({ ... }),
  spanProcessors: [
    new InngestSpanProcessor(inngest),  // Link Inngest spans to trace context
  ],
  instrumentations: [ ... ],
});
```

**Note:** The `InngestSpanProcessor` constructor requires the inngest client instance and implements `SpanProcessor` interface from `@opentelemetry/sdk-trace-base`.

### Step 3: Install Required Dependencies

**File:** `ops/package.json`

```bash
cd ops && npm install @opentelemetry/api @opentelemetry/sdk-trace-base
```

These packages are required for:
- `@opentelemetry/api` - Creating custom spans, getting tracers
- `@opentelemetry/sdk-trace-base` - SpanProcessor interface used by InngestSpanProcessor

### Step 4: Add Custom Spans for AgentKit Network Runs

**File:** `ops/src/inngest/functions.ts`

```typescript
import { trace, SpanStatusCode } from '@opentelemetry/api';

const tracer = trace.getTracer('agentkit');

// Inside agentChat function, wrap the network.run() call
await tracer.startActiveSpan('agentkit.network.run', {
  attributes: {
    'agentkit.thread_id': threadId,
    'agentkit.user_id': userId,
  }
}, async (span) => {
  try {
    const result = await agentNetwork.run(userMessage.content, options);
    span.setStatus({ code: SpanStatusCode.OK });
    return result;
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.recordException(error as Error);
    throw error;
  } finally {
    span.end();
  }
});
```

### Step 5: Add Custom Spans for Router LLM Calls

**File:** `ops/src/network.ts`

Wrap the `classifyIntentWithLLM` call in the router to trace routing decisions:

```typescript
import { trace, SpanStatusCode } from '@opentelemetry/api';

const tracer = trace.getTracer('agentkit');

// In classifyIntentWithLLM function, wrap the Anthropic API call
async function classifyIntentWithLLM(...) {
  return tracer.startActiveSpan('agentkit.router.classify', {
    attributes: {
      'agentkit.router.input_length': input.length,
      'agentkit.router.has_history': !!recentHistory,
    }
  }, async (span) => {
    try {
      const response = await client.messages.create(...);
      span.setAttributes({
        'agentkit.router.agent': parsed.data.agent,
        'agentkit.router.confidence': parsed.data.confidence,
      });
      span.setStatus({ code: SpanStatusCode.OK });
      return parsed.data;
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.recordException(error as Error);
      throw error;
    } finally {
      span.end();
    }
  });
}
```

## Files to Modify

| File | Change |
|------|--------|
| `ops/src/inngest.ts` | Add `extendedTracesMiddleware()` to middleware array |
| `ops/src/telemetry.ts` | Add `InngestSpanProcessor` with dynamic inngest import |
| `ops/src/inngest/functions.ts` | Wrap `agentNetwork.run()` with custom span |
| `ops/src/network.ts` | Wrap `classifyIntentWithLLM()` with custom span |
| `ops/package.json` | Add `@opentelemetry/api` and `@opentelemetry/sdk-trace-base` |

## Compatibility Notes

**WebSocket/Realtime Streaming:** Unchanged. The OTEL additions are independent:
- `realtimeMiddleware()` + `publish()` → Dashboard (WebSocket streaming)
- `extendedTracesMiddleware()` + `InngestSpanProcessor` → Tempo (OTEL traces)

These systems don't interfere with each other.

## Verification

1. **Build and start:**
   ```bash
   cd ops && npm run build
   ./scripts/start.sh --build
   ```

2. **Trigger an agent chat:** Use the dashboard to send a message

3. **View traces in Grafana:**
   - Open http://grafana.localhost
   - Navigate to Explore > Tempo
   - Search for service `agentops`
   - Verify spans include:
     - HTTP request spans (existing)
     - Inngest function execution spans (new)
     - Step-level spans like `step.run("...")` (new)

4. **Expected trace hierarchy:**
   ```
   POST /api/chat
   └── inngest.function.agent-chat
       └── step.run("create-bound-publish")
       └── agentkit.network.run
           └── agentkit.router.classify
           └── step.run("agent-coding")
           └── step.run("tool-shell-execute")
   ```

## Risks and Considerations

1. **Experimental API:** `inngest/experimental` may change in future versions
2. **Performance:** Additional spans add minimal overhead
3. **Trace volume:** Extended traces increase data sent to Tempo; current 72h retention should suffice

## Sources

- [Inngest OpenTelemetry Blog Post](https://www.inngest.com/blog/opentelemetry-nodejs-tracing-express-inngest)
- [OpenTelemetry Node.js Documentation](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/)

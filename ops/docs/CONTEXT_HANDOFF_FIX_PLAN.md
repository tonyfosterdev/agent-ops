# Fix Agent Context Loss and Looping Issues

## Problem Summary

When user says "fix the error" after the agent finds an error:
1. **Context loss** - Agent doesn't remember prior conversation
2. **Looping** - Agent loops instead of asking for clarification

## Root Causes

### Issue 1: Context Loss
`convertToAgentResults()` in `network.ts:103` skips user messages:
```typescript
if (msg.role === 'user') continue;  // <-- BUG
```

Result: LLM sees prior assistant responses but NOT what user asked, so "fix the error" has no context.

### Issue 2: Looping
- `maxIter: 15` is too high - allows many iterations before stopping
- Agents may forget to call `complete_task` when confused
- Clarification prompt doesn't ensure completion after asking

---

## Implementation Plan

### 1. Include User Messages in History
**File**: `ops/src/network.ts`

Modify `convertToAgentResults()` (lines 98-131) to include user messages as AgentResult objects:

```typescript
function convertToAgentResults(messages: StoredMessage[]): AgentResult[] {
  const results: AgentResult[] = [];

  for (const msg of messages) {
    // NEW: Include user messages as AgentResult with user-role output
    if (msg.role === 'user') {
      const userMessage = {
        type: 'text' as const,
        role: 'user' as const,
        content: typeof msg.content === 'string'
          ? msg.content
          : JSON.stringify(msg.content),
      };

      results.push(
        new AgentResult(
          'user',
          [userMessage],
          [],
          msg.createdAt,
          undefined,
          undefined,
          undefined,
          msg.id
        )
      );
      continue;
    }

    // Existing logic for assistant/tool messages (unchanged)
    if (msg.role === 'assistant' || msg.role === 'tool') {
      // ... existing code ...
    }
  }
  return results;
}
```

### 2. Lower Max Iterations
**File**: `ops/src/network.ts`

Change line 266:
```typescript
maxIter: 5,  // Was 15
```

### 3. Add Loop Detection
**File**: `ops/src/network.ts`

Add to router function (after line 351):
```typescript
// Track iterations without progress
const iterWithoutProgress = (state.get('iter_without_progress') as number) || 0;

if (iterWithoutProgress >= 3) {
  console.warn('[router] Loop detected: forcing completion');
  state.set('complete', true);
  return undefined;
}

state.set('iter_without_progress', iterWithoutProgress + 1);
```

### 4. Reset Counter on Completion
**File**: `ops/src/tools/state-tools.ts`

In `completeTaskTool` handler, add:
```typescript
network.state.kv.delete('iter_without_progress');
```

### 5. Fix Clarification Flow
**File**: `ops/src/agents/log-analyzer.ts`

Update clarification prompt (lines 66-79) to ensure `complete_task` is called:
```typescript
clarificationPrefix = `IMPORTANT: The user's request is ambiguous.

You MUST:
1. Ask for clarification
2. Immediately call complete_task - do NOT wait for response

The user will respond in their next message.
`;
```

### 6. Add Clarification Handling to Coding Agent
**File**: `ops/src/agents/coding.ts`

Add to system prompt:
```
## When You Need More Information

If the request is unclear (e.g., "fix the error" without context):
1. Check conversation history for context
2. If still unclear, ask a clarifying question
3. Call complete_task immediately after asking
```

---

## Files to Modify

| File | Changes |
|------|---------|
| `ops/src/network.ts` | Include user messages in history, lower maxIter, add loop detection |
| `ops/src/tools/state-tools.ts` | Reset loop counter on completion |
| `ops/src/agents/log-analyzer.ts` | Ensure complete_task called after clarification |
| `ops/src/agents/coding.ts` | Add clarification handling |

---

## Testing

1. **Context test**: Ask about error → say "fix it" → verify agent knows which error
2. **Loop test**: Send ambiguous "help" → verify agent asks clarification and stops
3. **Multi-turn test**: Have 3-4 turn conversation → verify all turns visible

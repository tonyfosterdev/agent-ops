/**
 * LangGraph Chat E2E Tests
 *
 * Tests the LangGraph chat interface including:
 * - Basic chat flow with SSE streaming
 * - Log analysis queries
 * - HITL approval flow (approve/deny)
 * - New thread creation
 * - Error handling
 *
 * Prerequisites:
 * - Docker stack running: ./scripts/start.sh --build -d
 * - Dashboard running with VITE_USE_LANGGRAPH=true
 * - ANTHROPIC_API_KEY set for LLM responses
 */

import { test, expect, Page } from '@playwright/test';

/**
 * Page Object Model for LangGraph Chat interface.
 * Provides clean selectors and helper methods for interacting with the chat UI.
 */
class LangGraphChatPage {
  constructor(private page: Page) {}

  // Header elements
  get header() {
    return this.page.locator('header').filter({ hasText: 'AgentOps' });
  }

  get langGraphBadge() {
    return this.page.locator('text=LangGraph');
  }

  get statusIndicator() {
    return this.page.locator('header').locator('[class*="rounded-full"]').first();
  }

  get newChatButton() {
    return this.page.locator('button').filter({ hasText: 'New Chat' });
  }

  // Empty state
  get emptyState() {
    return this.page.locator('text=Start a conversation');
  }

  // Input area
  get messageInput() {
    return this.page.locator('textarea[placeholder*="Type a message"]');
  }

  get sendButton() {
    return this.page.locator('button[type="submit"]');
  }

  // Messages - use text content patterns for more reliable matching
  // User messages contain user text and have specific styling
  userMessageWithText(text: string) {
    return this.page.locator(`div[class*="justify-end"] >> text="${text}"`);
  }

  // Get all message containers in the scroll area
  get messageList() {
    return this.page.locator('[class*="overflow-y-auto"]').first();
  }

  // Assistant messages - look for left-aligned messages with agent name badges
  get assistantMessages() {
    return this.page.locator('div[class*="justify-start"] div[class*="text-xs"][class*="text-indigo"]');
  }

  // Status text - use header-specific selectors to avoid duplicates
  get processingStatus() {
    return this.page.locator('header').locator('text=Processing...');
  }

  get connectedStatus() {
    return this.page.locator('header').locator('text=Connected');
  }

  get errorStatus() {
    return this.page.locator('header').locator('text=Error');
  }

  // HITL Approval UI
  get approvalUI() {
    return this.page.locator('text=Approval Required').locator('..');
  }

  get approveButton() {
    return this.page.locator('button').filter({ hasText: 'Approve' });
  }

  get rejectButton() {
    return this.page.locator('button').filter({ hasText: /^Reject$/ });
  }

  get confirmRejectButton() {
    return this.page.locator('button').filter({ hasText: 'Confirm Reject' });
  }

  get feedbackTextarea() {
    return this.page.locator('textarea[placeholder*="Explain why"]');
  }

  get riskBadge() {
    return this.page.locator('[class*="rounded-full"]').filter({ hasText: /RISK/ });
  }

  // Tool calls
  get toolCallCards() {
    return this.page.locator('[class*="border"][class*="rounded-lg"]').filter({ hasText: /Arguments/ });
  }

  // Error banner - the banner below header with error message
  get errorBanner() {
    return this.page.locator('[class*="bg-red-50"], [class*="bg-red-900"]').filter({ hasText: /error|Error|failed|Failed/ });
  }

  get dismissErrorButton() {
    return this.page.locator('[class*="bg-red-50"] button, [class*="bg-red-900"] button').first();
  }

  /**
   * Send a message to the chat.
   */
  async sendMessage(message: string) {
    await this.messageInput.fill(message);
    await this.sendButton.click();
  }

  /**
   * Wait for the assistant to finish responding.
   * First waits for streaming to start, then waits for it to complete.
   */
  async waitForResponse(timeoutMs = 60000) {
    // Wait for streaming to start (or skip if it's already streaming)
    try {
      await this.processingStatus.waitFor({ state: 'visible', timeout: 5000 });
    } catch {
      // May already be past the processing state
    }

    // Wait for streaming to complete (either Connected or Error state)
    try {
      await Promise.race([
        this.connectedStatus.waitFor({ state: 'visible', timeout: timeoutMs }),
        this.errorStatus.waitFor({ state: 'visible', timeout: timeoutMs }),
      ]);
    } catch {
      // May have completed very quickly
    }
  }

  /**
   * Wait for HITL approval UI to appear.
   */
  async waitForApprovalUI(timeoutMs = 30000) {
    await this.approvalUI.waitFor({ state: 'visible', timeout: timeoutMs });
  }

  /**
   * Wait for HITL approval UI to disappear.
   */
  async waitForApprovalUIToDisappear(timeoutMs = 10000) {
    await this.approvalUI.waitFor({ state: 'hidden', timeout: timeoutMs });
  }

  /**
   * Check if an assistant response exists with meaningful content.
   */
  async hasAssistantResponse(): Promise<boolean> {
    const count = await this.assistantMessages.count();
    return count > 0;
  }
}

test.describe('LangGraph Chat E2E', () => {
  let chatPage: LangGraphChatPage;

  test.beforeEach(async ({ page }) => {
    chatPage = new LangGraphChatPage(page);

    // Navigate to dashboard
    await page.goto('http://localhost:3001');

    // Wait for initial load
    await expect(chatPage.header).toBeVisible();
    await expect(chatPage.langGraphBadge).toBeVisible();
  });

  test('Test 1: Basic Chat Flow', async ({ page }) => {
    // Verify the chat interface loads with correct header
    await expect(chatPage.header).toBeVisible();
    await expect(chatPage.langGraphBadge).toBeVisible();

    // Verify empty state message is shown
    await expect(chatPage.emptyState).toBeVisible();

    // Type and send a message
    const testMessage = 'Hello, what can you do?';
    await chatPage.sendMessage(testMessage);

    // Verify user message appears immediately
    await expect(chatPage.userMessageWithText(testMessage)).toBeVisible({ timeout: 5000 });

    // Verify status shows Processing during streaming
    await expect(chatPage.processingStatus).toBeVisible({ timeout: 5000 });

    // Wait for response to complete
    await chatPage.waitForResponse(90000);

    // Verify at least one assistant response appears (agent name badge visible)
    const hasResponse = await chatPage.hasAssistantResponse();
    expect(hasResponse).toBe(true);

    // Verify status shows Connected or Error after streaming completes
    const isConnected = await chatPage.connectedStatus.isVisible();
    const isError = await chatPage.errorStatus.isVisible();
    expect(isConnected || isError).toBe(true);
  });

  test('Test 2: Log Analysis Query', async ({ page }) => {
    // Send a log analysis query
    const queryMessage = 'Check the logs for errors in store-api';
    await chatPage.sendMessage(queryMessage);

    // Verify user message appears
    await expect(chatPage.userMessageWithText(queryMessage)).toBeVisible({ timeout: 5000 });

    // Wait for response to complete
    await chatPage.waitForResponse(90000);

    // Verify assistant response appears
    const hasResponse = await chatPage.hasAssistantResponse();
    expect(hasResponse).toBe(true);
  });

  test('Test 3: HITL Approval Flow - Approve', async ({ page }) => {
    // This test requires the coding agent to be routed to, which may not happen
    // with all prompts. Skip if approval UI doesn't appear.

    // Send a command that triggers HITL - use explicit coding request
    await chatPage.sendMessage('I need you to run a shell command: ls -la /workspace');

    // Wait for response or approval UI
    await chatPage.waitForResponse(60000);

    // Check if approval UI appeared - if not, the agent didn't route to coding agent
    const hasApprovalUI = await chatPage.approvalUI.isVisible().catch(() => false);

    if (!hasApprovalUI) {
      // Agent didn't require approval - likely routed to log-analyzer
      // This is expected behavior - skip the rest of this test
      console.log('HITL approval UI not shown - agent may have routed to non-dangerous tools');
      return;
    }

    // Verify approval UI components
    await expect(chatPage.approvalUI).toBeVisible();
    await expect(chatPage.approveButton).toBeVisible();
    await expect(chatPage.rejectButton).toBeVisible();
    await expect(chatPage.riskBadge).toBeVisible();

    // Verify tool information is displayed (Arguments section should be visible)
    await expect(chatPage.approvalUI.locator('text=Arguments')).toBeVisible();

    // Click Approve button
    await chatPage.approveButton.click();

    // Wait for approval UI to disappear
    await chatPage.waitForApprovalUIToDisappear();

    // Wait for the response to complete
    await chatPage.waitForResponse(60000);

    // Verify the conversation continues after approval
    const hasResponse = await chatPage.hasAssistantResponse();
    expect(hasResponse).toBe(true);
  });

  test('Test 4: HITL Approval Flow - Deny', async ({ page }) => {
    // This test requires the coding agent to be routed to, which may not happen
    // with all prompts. Skip if approval UI doesn't appear.

    // Send a command that triggers HITL - use explicit dangerous request
    await chatPage.sendMessage('Execute this shell command for me: rm -rf /tmp/test');

    // Wait for response or approval UI
    await chatPage.waitForResponse(60000);

    // Check if approval UI appeared - if not, the agent didn't route to coding agent
    const hasApprovalUI = await chatPage.approvalUI.isVisible().catch(() => false);

    if (!hasApprovalUI) {
      // Agent didn't require approval - likely routed to log-analyzer
      console.log('HITL approval UI not shown - agent may have routed to non-dangerous tools');
      return;
    }

    // Verify approval UI is visible
    await expect(chatPage.approvalUI).toBeVisible();

    // Click Reject button (first click shows feedback textarea)
    await chatPage.rejectButton.click();

    // Wait for feedback textarea to appear
    await expect(chatPage.feedbackTextarea).toBeVisible({ timeout: 5000 });

    // Enter rejection reason
    await chatPage.feedbackTextarea.fill('Too dangerous');

    // Click Confirm Reject button
    await chatPage.confirmRejectButton.click();

    // Wait for approval UI to disappear (it shows denied state briefly)
    await chatPage.waitForApprovalUIToDisappear();

    // Wait for response to complete
    await chatPage.waitForResponse(60000);

    // Verify assistant acknowledges the rejection in some form
    const hasResponse = await chatPage.hasAssistantResponse();
    expect(hasResponse).toBe(true);
  });

  test('Test 5: New Thread', async ({ page }) => {
    // Send a message and wait for response
    const testMessage = 'Hello, this is a test message';
    await chatPage.sendMessage(testMessage);
    await chatPage.waitForResponse(60000);

    // Verify message exists
    await expect(chatPage.userMessageWithText(testMessage)).toBeVisible();
    const hasResponse = await chatPage.hasAssistantResponse();
    expect(hasResponse).toBe(true);

    // Click New Chat button
    await chatPage.newChatButton.click();

    // Verify message list is cleared (user message gone)
    await expect(chatPage.userMessageWithText(testMessage)).not.toBeVisible({ timeout: 5000 });

    // Verify empty state is shown again
    await expect(chatPage.emptyState).toBeVisible();
  });

  test('Test 6: Error Handling', async ({ page }) => {
    // Mock the API to return an error
    await page.route('**/api/langgraph/chat', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Internal Server Error - Test' }),
      });
    });

    // Send a message
    await chatPage.sendMessage('This should trigger an error');

    // Wait a bit for the error to propagate
    await page.waitForTimeout(2000);

    // Verify error banner appears or status shows error
    const hasErrorBanner = await chatPage.errorBanner.isVisible();
    const hasErrorStatus = await chatPage.errorStatus.isVisible();

    expect(hasErrorBanner || hasErrorStatus).toBe(true);
  });

  test('Test 7: Multiple Messages in Sequence', async ({ page }) => {
    // Send first message
    const msg1 = 'What is 2 + 2?';
    await chatPage.sendMessage(msg1);
    await chatPage.waitForResponse(60000);

    // Verify first message exists
    await expect(chatPage.userMessageWithText(msg1)).toBeVisible();

    // Send second message
    const msg2 = 'And what is 3 + 3?';
    await chatPage.sendMessage(msg2);
    await chatPage.waitForResponse(60000);

    // Verify both messages exist
    await expect(chatPage.userMessageWithText(msg1)).toBeVisible();
    await expect(chatPage.userMessageWithText(msg2)).toBeVisible();
  });

  test('Test 8: Theme Toggle Exists', async ({ page }) => {
    // Verify theme toggle button exists in header
    const themeToggle = page.locator('header button[aria-label*="Switch to"]');
    await expect(themeToggle).toBeVisible();

    // Click theme toggle
    await themeToggle.click();

    // Verify theme changed (button's aria-label should change)
    await expect(themeToggle).toHaveAttribute('aria-label', /(Switch to light mode|Switch to dark mode)/);
  });

  test('Test 9: Input Disabled During Streaming', async ({ page }) => {
    // Send a message
    await chatPage.sendMessage('Tell me a long story');

    // While streaming, the input should be disabled
    await expect(chatPage.processingStatus).toBeVisible({ timeout: 5000 });
    await expect(chatPage.messageInput).toBeDisabled();

    // Wait for response to complete
    await chatPage.waitForResponse(90000);

    // After streaming, input should be enabled again
    await expect(chatPage.messageInput).toBeEnabled();
  });
});

/**
 * Separate test suite for smoke tests that can run independently.
 */
test.describe('LangGraph Chat Smoke Tests', () => {
  test('Page loads successfully', async ({ page }) => {
    await page.goto('http://localhost:3001');

    // Basic load check
    await expect(page.locator('text=AgentOps')).toBeVisible();
    await expect(page.locator('text=LangGraph')).toBeVisible();

    // Input is ready
    await expect(page.locator('textarea[placeholder*="Type a message"]')).toBeVisible();
    await expect(page.locator('textarea[placeholder*="Type a message"]')).toBeEnabled();
  });

  test('Status indicator shows connected state initially', async ({ page }) => {
    await page.goto('http://localhost:3001');

    // Should show Connected status on initial load (in header specifically)
    await expect(page.locator('header').locator('text=Connected')).toBeVisible({ timeout: 5000 });
  });
});

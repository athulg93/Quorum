import { expect, test } from '@playwright/test';

const BASE_URL = process.env.QUORUM_E2E_BASE_URL || 'http://127.0.0.1:43310';

async function getAuthHeaders(request) {
  const response = await request.get('/api/v1/session', {
    headers: {
      Origin: BASE_URL,
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  expect(response.ok()).toBeTruthy();
  const { token } = await response.json();
  expect(token).toBeTruthy();
  return { Authorization: `Bearer ${token}` };
}

async function createSequentialRoom(request, title) {
  const headers = await getAuthHeaders(request);
  const stateResponse = await request.get('/api/v1/state', { headers });
  expect(stateResponse.ok()).toBeTruthy();
  const state = await stateResponse.json();
  const player = state.players[0];
  expect(player).toBeTruthy();

  const response = await request.post('/api/v1/rooms', {
    headers,
    data: {
      title,
      description: 'Playwright Phase 3 smoke test',
      mode: 'sequential',
      agents: [
        {
          playerId: player.id,
          name: player.name,
          role: player.role,
          seniority: player.seniority,
          tags: player.tags,
          customInstructions: player.description,
          adapterId: 'adapter_manual_relay',
          model: 'human-relay',
          reasoningLevel: 'auto',
          permissions: player.permissions,
          isSupervisor: Boolean(player.isSupervisor),
        },
      ],
    },
  });
  expect(response.status()).toBe(201);
  const { room } = await response.json();
  return { room, headers };
}

test.describe('Quorum Phase 3 browser smoke', () => {
  test('loading failure is recoverable and the main app loads', async ({ page }) => {
    let failInitialState = true;
    await page.route('**/api/v1/state', async (route) => {
      if (failInitialState) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'simulated initial state failure' }),
        });
      } else {
        await route.continue();
      }
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Unable to load Quorum' })).toBeVisible();
    await expect(page.getByText('simulated initial state failure')).toBeVisible();

    failInitialState = false;
    await page.getByRole('button', { name: 'Retry connection' }).click();
    await expect(page.getByRole('button', { name: 'New Chat' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Vendors & Models/ })).toBeVisible();
  });

  test('empty state renders the first-chat path', async ({ page }) => {
    await page.route('**/api/v1/state', async (route) => {
      const response = await route.fetch();
      const state = await response.json();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...state,
          rooms: [],
          approvals: [],
          artifacts: [],
        }),
      });
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'No Chats Yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: '1. Manage Players' })).toBeVisible();
    await expect(page.getByRole('button', { name: '2. Start First Chat' })).toBeVisible();
  });

  test('room creation preserves player selection across SSE reconnect', async ({ page, context }) => {
    const title = `E2E modal stability ${Date.now()}`;
    await page.goto('/');
    await page.getByRole('button', { name: 'New Chat' }).click();
    await page.getByRole('button', { name: /Maya Chen Lead Product Manager/ }).click();

    await expect(page.getByRole('heading', { name: /Assign Players/ })).toContainText('3 selected');
    await context.setOffline(true);
    await page.waitForTimeout(1_200);
    await context.setOffline(false);
    await page.waitForTimeout(6_500);
    await expect(page.getByRole('heading', { name: /Assign Players/ })).toContainText('3 selected');

    await page.getByPlaceholder(/Q3 Launch Campaign Review/).fill(title);
    await page.locator('select').filter({ has: page.locator('option[value="sequential"]') }).selectOption('sequential');
    await page.getByRole('button', { name: 'Start Chat (3 Players)' }).click();
    await expect(page.locator('h1', { hasText: title })).toBeVisible();
  });

  test('prompt and Manual Relay preserve drafts on failure and recover', async ({ page, request }) => {
    const title = `E2E relay ${Date.now()}`;
    const { room } = await createSequentialRoom(request, title);
    await page.goto('/');
    await expect(page.locator('h1', { hasText: title })).toBeVisible();

    const composer = page.getByPlaceholder(/Describe the task to run in Sequential mode/);
    await composer.fill('Review this workflow end to end.');
    await page.route('**/api/v1/rooms/*/messages', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'simulated prompt failure' }),
      });
    });
    await page.getByRole('button', { name: 'Run Sequential' }).click();
    await expect(composer).toHaveValue('Review this workflow end to end.');
    await expect(page.getByText('simulated prompt failure').first()).toBeVisible();
    await page.unroute('**/api/v1/rooms/*/messages');

    await page.getByRole('button', { name: 'Run Sequential' }).click();
    const relayReply = page.getByPlaceholder(/Paste or type .* response here/);
    await relayReply.waitFor({ state: 'visible' });
    await relayReply.fill('Manual relay smoke response.');

    await page.route('**/api/v1/rooms/*/conduct/relay', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'simulated relay failure' }),
      });
    });
    await page.getByRole('button', { name: 'Submit Turn', exact: true }).click();
    await expect(relayReply).toHaveValue('Manual relay smoke response.');
    await expect(page.getByText('simulated relay failure').first()).toBeVisible();
    await page.unroute('**/api/v1/rooms/*/conduct/relay');

    await page.getByRole('button', { name: 'Submit Turn', exact: true }).click();
    await expect(
      page.getByRole('paragraph').filter({ hasText: 'Manual relay smoke response.' })
    ).toBeVisible();
    await expect(page.getByText('Manual Relay · Waiting for')).toHaveCount(0);
  });

  test('approval gate writes to workspace and preserves unsaved edits across reconnect', async ({
    page,
    context,
    request,
  }) => {
    const title = `E2E approval ${Date.now()}`;
    const { room, headers } = await createSequentialRoom(request, title);
    const artifactResponse = await request.post('/api/v1/artifacts', {
      headers,
      data: {
        roomId: room.id,
        title: 'Playwright approval artifact',
        type: 'decision_brief',
        language: 'markdown',
        content: '# Approved by Playwright\n',
      },
    });
    expect(artifactResponse.status()).toBe(201);
    const { artifact } = await artifactResponse.json();

    const proposalResponse = await request.post(
      `/api/v1/artifacts/${encodeURIComponent(artifact.id)}/propose-workspace`,
      {
        headers,
        data: { targetPath: 'e2e/playwright-approved.md' },
      }
    );
    expect(proposalResponse.status()).toBe(201);

    await page.goto('/');
    await expect(page.locator('h1', { hasText: title })).toBeVisible();
    await expect(page.getByText('Human Approval Gate · Execution Paused')).toBeVisible();
    await page.getByRole('button', { name: 'Approve & Apply' }).click();
    await expect(page.getByText('Approved:')).toBeVisible();

    await page.getByRole('button', { name: 'Workspace Sandbox' }).click();
    await page.getByRole('button', { name: 'e2e/playwright-approved.md' }).click();
    const editor = page.locator('textarea').last();
    await expect(editor).toHaveValue('# Approved by Playwright');
    await editor.fill('# unsaved Playwright draft');
    await expect(page.getByText('Unsaved changes')).toBeVisible();

    await context.setOffline(true);
    await page.waitForTimeout(1_200);
    await context.setOffline(false);
    await page.waitForTimeout(6_500);
    await expect(editor).toHaveValue('# unsaved Playwright draft');
    await expect(page.getByText('Unsaved changes')).toBeVisible();
  });
});

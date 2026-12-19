// Shared setup: every test signs in as a brand-new user (isolated history) and deletes that account afterwards.
import { test as base, expect } from '@playwright/test';

export const test = base.extend({
  user: async ({ page }, use) => {
    const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@hariat.test`;
    await page.goto('/');
    await page.getByPlaceholder('Email').fill(email);
    await page.getByText('Developer tools (not in production)').click();
    await page.getByRole('button', { name: 'Quick demo sign-in (no password)' }).click();
    await expect(page.getByRole('heading', { name: 'Hariat Navigator' })).toBeVisible();
    await expect(page.getByText('maps: mock')).toBeVisible(); // simulated provider, never real data in tests

    await use({ email });

    // Cleanup: delete the test account and all its data (uses the session's refresh cookie).
    const r = await page.request.post('/api/auth/refresh', { data: {} });
    if (r.ok()) {
      const { accessToken } = await r.json();
      await page.request.delete('/api/me', { headers: { Authorization: `Bearer ${accessToken}` }, data: {} });
    }
  },
});

export { expect };

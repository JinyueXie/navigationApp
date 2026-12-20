// Account security in a real browser: create an account (password typed twice), turn on two-step
// verification by QR code, and sign in again with an authenticator code.
import { test, expect } from '@playwright/test';
import { totpAt, totpStep } from '../../server/src/lib/authCrypto.js';

const PASSWORD = 'Harbour-lights-over-the-narrows-2026';

test('create account (password twice) -> turn on two-step verification with a QR code -> sign in with a code', async ({ page }) => {
  const email = `e2e-mfa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@hariat.test`;
  await page.goto('/');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByPlaceholder('Email').fill(email);
  await page.getByPlaceholder('Password (12+ characters)').fill(PASSWORD);
  await page.getByPlaceholder('Confirm password').fill(PASSWORD + 'x');               // a typo
  await expect(page.getByText('The passwords do not match.')).toBeVisible();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('The two passwords do not match')).toBeVisible();     // not sent
  await page.getByPlaceholder('Confirm password').fill(PASSWORD);
  await expect(page.getByText('The passwords do not match.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.locator('.form-title')).toHaveText('Welcome back');

  // Sign in with the password.
  await page.getByPlaceholder('Email').fill(email);
  await page.getByPlaceholder('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('maps: mock')).toBeVisible();

  // Turn on two-step verification: a QR code (drawn in the browser) and the key as a fallback.
  await page.getByRole('button', { name: 'Security' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  const qr = page.getByAltText(/QR code to add Hariat Navigator/);
  await expect(qr).toBeVisible();
  expect(await qr.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  await page.getByText("Can't scan? Enter the key instead").click();
  const secret = (await page.locator('code.secret').innerText()).replace(/\s+/g, '');
  expect(secret).toMatch(/^[A-Z2-7]{32}$/);
  const step = totpStep();
  await page.getByPlaceholder('123456').fill(totpAt(secret, step));
  await page.getByRole('button', { name: 'Verify and turn on' }).click();
  await expect(page.getByText('Save these recovery codes now.')).toBeVisible();
  await page.getByRole('button', { name: 'I have saved them' }).click();
  await expect(page.locator('.ok', { hasText: 'On' })).toBeVisible();

  // Sign out and back in: the password alone is not enough, the authenticator code is asked for.
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await page.getByPlaceholder('Email').fill(email);
  await page.getByPlaceholder('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const codeBox = page.getByPlaceholder('6-digit code or recovery code');
  await expect(codeBox).toBeVisible();
  await codeBox.fill(totpAt(secret, step + 1));     // the next code (the one used to turn it on cannot be replayed)
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('maps: mock')).toBeVisible();

  // Cleanup: delete the account (password re-entry required).
  const r = await page.request.post('/api/auth/refresh', { data: {} });
  const { accessToken } = await r.json();
  const del = await page.request.delete('/api/me', { headers: { Authorization: `Bearer ${accessToken}` }, data: { password: PASSWORD } });
  expect(del.status()).toBe(204);
});

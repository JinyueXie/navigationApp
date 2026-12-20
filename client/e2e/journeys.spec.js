// Key user journeys, end to end in a real browser: React app -> Express API -> PostgreSQL,
// with simulated maps and the keyless scripted model (see playwright.config.js).
import { test, expect } from './fixtures.js';

test('ambiguous request -> pick a mall -> confirm -> trip appears in History', async ({ page, user }) => {
  const agent = page.locator('section.agent');
  await agent.getByRole('textbox').fill('Take me to the mall and stop for gas');
  await agent.getByRole('button', { name: 'Plan trip' }).click();

  // The planner does not guess: it asks which mall and offers verified options.
  await expect(agent.getByText('Which mall?')).toBeVisible();
  const options = agent.locator('ul.candidates button');
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toContainText('Avalon Mall');
  await expect(options.nth(1)).toContainText('Village Shopping Centre');

  await options.filter({ hasText: 'Avalon Mall' }).click();

  // A proposed plan with a gas stop; nothing is saved until Confirm.
  await expect(agent.locator('ol.plan-stops')).toContainText('Kenmount Fuel');
  await expect(agent.locator('ol.plan-stops')).toContainText('Avalon Mall');
  await agent.getByRole('button', { name: 'Confirm & save' }).click();
  await expect(agent.getByText('Saved to history.')).toBeVisible();

  await page.getByRole('button', { name: 'History & privacy' }).click();
  // The History tab also shows the "Saved preferences" table: look only at the trip table.
  const row = page.locator('div', { has: page.getByRole('heading', { name: 'Trip history' }) }).last().locator('table tbody tr');
  await expect(row).toHaveCount(1);
  await expect(row.first()).toContainText('Avalon Mall');
});

test('AI unavailable -> manual fallback, and the typed request is kept', async ({ page, user }) => {
  const agent = page.locator('section.agent');
  const request = 'Drive me to the Village Shopping Centre please';
  await agent.getByRole('textbox').fill(request);
  await agent.getByRole('button', { name: 'Plan trip' }).click();

  // Clear fallback message, and the user's text is still there.
  await expect(agent.locator('.fallback')).toContainText('AI unavailable');
  await expect(agent.locator('.fallback')).toContainText('MODEL_UNAVAILABLE');
  await expect(agent.getByRole('textbox')).toHaveValue(request);

  // The manual planner right below still works end to end.
  await expect(page.getByRole('heading', { name: 'or plan manually' })).toBeVisible();
  await expect(page.locator('.chosen').first()).toContainText('Current location');
  await page.getByPlaceholder('e.g. Avalon Mall').fill('Village Shopping Centre');
  await page.getByPlaceholder('e.g. Avalon Mall').press('Enter');
  await page.locator('.place-search ul.candidates button').filter({ hasText: 'Village Shopping Centre' }).first().click();
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await expect(page.locator('section.summary')).toContainText('ETA');
});

test('simulated drive -> goes off route -> route is recalculated', async ({ page, user }) => {
  // Plan a route manually (start = the browser's location, granted in the config).
  await expect(page.locator('.chosen').first()).toContainText('Current location');
  await page.getByPlaceholder('e.g. Avalon Mall').fill('Avalon Mall');
  await page.getByPlaceholder('e.g. Avalon Mall').press('Enter');
  await page.locator('.place-search ul.candidates button').filter({ hasText: /^Avalon Mall/ }).first().click();
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await expect(page.locator('section.summary')).toContainText('ETA');

  await page.getByRole('button', { name: '▶ Start navigation' }).click();
  const nav = page.locator('section.nav-panel');
  await nav.getByRole('button', { name: 'Simulate drive' }).click();
  await expect(nav.locator('.nav-status')).toContainText('On route');

  await nav.getByRole('button', { name: 'Go off route' }).click();
  const log = nav.locator('ul.nav-log');
  await expect(log).toContainText('Taking a wrong turn (simulated)');
  await expect(log).toContainText(/Off route by \d+ m/);
  await expect(log).toContainText('Recalculating route from your current position');
  await expect(log).toContainText(/New route: .* \(simulated data\)/);
});

test('change the trip while navigating -> confirm -> new route is followed and saved as version 2', async ({ page, user }) => {
  const agent = page.locator('section.agent');
  await agent.getByRole('textbox').fill('Take me to the mall and stop for gas');
  await agent.getByRole('button', { name: 'Plan trip' }).click();
  await agent.locator('ul.candidates button').filter({ hasText: 'Avalon Mall' }).click();
  await agent.getByRole('button', { name: 'Confirm & save' }).click();
  await expect(agent.getByText('Saved to history.')).toBeVisible();

  await page.getByRole('button', { name: '▶ Start navigation' }).click();
  const nav = page.locator('section.nav-panel');
  await expect(nav).toBeVisible();

  // Mid-trip change: the active trip and the current position go to the planner; nothing changes before Confirm.
  await agent.getByRole('textbox').fill('Add a pharmacy after the gas station');
  await agent.getByRole('button', { name: /Plan trip|Update plan|Send/ }).click();
  await expect(agent.getByText('This changes the trip you are driving.')).toBeVisible();
  await expect(agent.locator('ol.plan-stops')).toContainText(/Kenmount Fuel[\s\S]*Pharmacy[\s\S]*Avalon Mall/);
  await agent.getByRole('button', { name: 'Confirm change' }).click();

  await expect(agent.getByText('Route updated — saved as version 2 of this trip.')).toBeVisible();
  await expect(nav.locator('ul.nav-log')).toContainText(/Route updated \(trip version 2\): .*Kenmount Fuel.*Pharmacy.*Avalon Mall/);
  await expect(nav).toContainText(/Next: Kenmount Fuel/);
});

test('personalization: save "Home" and a preference -> "take me home" uses them -> inspect and delete', async ({ page, user }) => {
  const agent = page.locator('section.agent');
  // Nothing saved yet: the planner does not guess where home is.
  await agent.getByRole('textbox').fill('Take me home');
  await agent.getByRole('button', { name: 'Plan trip' }).click();
  await expect(agent.getByText("I don't know where home is. What is the address?")).toBeVisible();

  // Save a usual destination (verified place) and a routing preference.
  await page.getByRole('button', { name: 'History & privacy' }).click();
  await page.getByRole('checkbox', { name: 'Avoid tolls' }).click(); // saved on the server, then shown
  await expect(page.getByRole('checkbox', { name: 'Avoid tolls' })).toBeChecked();
  await page.getByPlaceholder('Search a place to save, e.g. Village Shopping Centre').fill('Village Shopping Centre');
  await page.getByPlaceholder('Search a place to save, e.g. Village Shopping Centre').press('Enter');
  await page.locator('.usual').getByRole('button', { name: /Village Shopping Centre/ }).first().click();
  await page.getByRole('textbox', { name: 'Name for this place' }).fill('Home');
  await page.getByRole('button', { name: 'Save place' }).click();
  const saved = page.locator('.usual table tbody tr');
  await expect(saved).toHaveCount(1);
  await expect(saved.first()).toContainText('Village Shopping Centre');

  // A new trip uses both, and says so.
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await agent.getByRole('textbox').fill('Take me home');
  await agent.getByRole('button', { name: /Plan trip|Update plan|Send/ }).click();
  await expect(agent.locator('ol.plan-stops')).toContainText('Village Shopping Centre');
  await expect(agent.getByText('"Home" is one of your saved places: Village Shopping Centre.')).toBeVisible();
  await expect(agent.getByText('Avoid tolls (your saved preference)')).toBeVisible();

  // Manual planner: the saved place is a one-tap destination.
  await page.getByRole('group', { name: 'Saved places' }).or(page.locator('.chips')).getByRole('button', { name: 'Home' }).click();
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await expect(page.locator('.summary')).toContainText('Avoid tolls (not applied: simulated maps cannot avoid road types)');

  // Inspect and delete everything.
  await page.getByRole('button', { name: 'History & privacy' }).click();
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Delete all preferences and saved places' }).click();
  await expect(page.getByText('No saved places yet.')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Avoid tolls' })).not.toBeChecked();
});

test('change an unsaved manual route while navigating -> plans from where you are -> confirm switches the live route', async ({ page, user }) => {
  const agent = page.locator('section.agent');
  await page.getByPlaceholder('e.g. Avalon Mall').fill('Avalon Mall');
  await page.getByPlaceholder('e.g. Avalon Mall').press('Enter');
  await page.locator('.place-search ul.candidates button').filter({ hasText: /^Avalon Mall/ }).first().click();
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await page.getByRole('button', { name: '▶ Start navigation' }).click();   // not saved first
  const nav = page.locator('section.nav-panel');
  await expect(nav).toBeVisible();

  await agent.getByRole('textbox').fill('Add a pharmacy on the way');
  await agent.getByRole('button', { name: /Plan trip|Update plan|Send/ }).click();
  await expect(agent.getByText('This changes the trip you are driving.')).toBeVisible();
  await expect(agent.locator('ol.plan-stops')).toContainText(/Current location[\s\S]*Pharmacy[\s\S]*Avalon Mall/);
  await agent.getByRole('button', { name: 'Confirm change' }).click();

  await expect(agent.getByText('Route updated — you are now following the new route. Saved to history.')).toBeVisible();
  await expect(nav.locator('ul.nav-log')).toContainText(/Route updated .*Pharmacy.*Avalon Mall/);
  await expect(nav).toContainText(/Next: .*Pharmacy/);
});

test('"New trip" clears a saved manual trip and ends navigation', async ({ page, user }) => {
  const agent = page.locator('section.agent');
  await page.getByPlaceholder('e.g. Avalon Mall').fill('Avalon Mall');
  await page.getByPlaceholder('e.g. Avalon Mall').press('Enter');
  await page.locator('.place-search ul.candidates button').filter({ hasText: /^Avalon Mall/ }).first().click();
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await page.getByRole('button', { name: 'Confirm & save trip' }).click();
  await expect(page.locator('section.summary')).toContainText('Saved to history.');
  await page.getByRole('button', { name: '▶ Start navigation' }).click();
  await expect(page.locator('section.nav-panel')).toBeVisible();

  await agent.getByRole('button', { name: 'New trip' }).click();
  await expect(page.locator('section.nav-panel')).toHaveCount(0);
  await expect(page.locator('section.summary')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '▶ Start navigation' })).toHaveCount(0);
  await expect(page.getByPlaceholder('e.g. Avalon Mall')).toBeVisible();        // destination cleared
  await expect(page.locator('.chosen').first()).toContainText('Current location');
  await expect(agent.getByRole('button', { name: 'New trip' })).toHaveCount(0);  // nothing left to clear
});

test('a simulated closure can be removed; arriving ends navigation and "Done" starts a new trip', async ({ page, user }) => {
  test.setTimeout(150_000);
  await page.getByPlaceholder('e.g. Avalon Mall').fill('Avalon Mall');
  await page.getByPlaceholder('e.g. Avalon Mall').press('Enter');
  await page.locator('.place-search ul.candidates button').filter({ hasText: /^Avalon Mall/ }).first().click();
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await page.getByRole('button', { name: '▶ Start navigation' }).click();
  const nav = page.locator('section.nav-panel');
  await nav.getByRole('button', { name: 'Simulate drive' }).click();
  await expect(nav.locator('.nav-status')).toContainText('On route');

  await nav.getByRole('button', { name: 'Road closure ahead' }).click();
  await expect(nav.locator('.my-events')).toContainText('Road closure');
  await expect(nav.locator('.disruption')).toBeVisible({ timeout: 20_000 });
  await nav.getByRole('button', { name: 'Remove this simulated event' }).click();
  await expect(nav.locator('.disruption')).toHaveCount(0);
  await expect(nav.locator('.my-events')).toHaveCount(0);
  await expect(nav.locator('ul.nav-log')).toContainText('Removed road closure (simulated)');

  await expect(nav.getByText('✓ You have arrived')).toBeVisible({ timeout: 120_000 });
  await expect(nav.getByRole('button', { name: 'Simulate drive' })).toHaveCount(0);
  await nav.getByRole('button', { name: 'Done — plan a new trip' }).click();
  await expect(nav).toHaveCount(0);
  await expect(page.getByPlaceholder('e.g. Avalon Mall')).toBeVisible();
  await expect(page.getByRole('button', { name: '▶ Start navigation' })).toHaveCount(0);
});

test('while planning (not driving): ask the AI to change the manual plan -> type "confirm change" -> the changed plan is the one you navigate', async ({ page, user }) => {
  const agent = page.locator('section.agent');
  await page.getByPlaceholder('e.g. Avalon Mall').fill('Avalon Mall');
  await page.getByPlaceholder('e.g. Avalon Mall').press('Enter');
  await page.locator('.place-search ul.candidates button').filter({ hasText: /^Avalon Mall/ }).first().click();
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await expect(page.locator('section.summary')).toContainText('ETA');

  await agent.getByRole('textbox').fill('Add a pharmacy on the way');
  await agent.getByRole('button', { name: /Plan trip|Update plan|Send/ }).click();
  await expect(agent.getByText('This changes your current plan.')).toBeVisible();
  await expect(agent.locator('ol.plan-stops')).toContainText(/Current location[\s\S]*Pharmacy[\s\S]*Avalon Mall/);
  await expect(page.locator('section.summary')).toContainText('A change to this plan is proposed above');
  // Saying or typing the button's words applies the change too (found in user testing: the model replied
  // "your trip is set" but nothing changed).
  await agent.getByRole('textbox').fill('Okay, confirm change');
  await agent.getByRole('button', { name: /Plan trip|Update plan|Send/ }).click();
  await expect(agent.getByText('Plan updated — saved to history.')).toBeVisible();
  await expect(page.locator('section.summary')).toHaveCount(0);   // the manual plan was replaced by the changed one

  await page.getByRole('button', { name: '▶ Start navigation' }).click();
  const nav = page.locator('section.nav-panel');
  await expect(nav).toContainText(/Next: .*Pharmacy/);
});

test('a saved plan survives a tab switch, and a trip opened from History can be navigated', async ({ page, user }) => {
  await page.getByPlaceholder('e.g. Avalon Mall').fill('Avalon Mall');
  await page.getByPlaceholder('e.g. Avalon Mall').press('Enter');
  await page.locator('.place-search ul.candidates button').filter({ hasText: /^Avalon Mall/ }).first().click();
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await page.getByRole('button', { name: 'Confirm & save trip' }).click();
  await expect(page.locator('section.summary')).toContainText('Saved to history.');

  // Another page and back: the plan is still there and can be navigated.
  await page.getByRole('button', { name: 'Security' }).click();
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(page.locator('section.summary')).toContainText('Saved to history.');
  await expect(page.getByRole('button', { name: '▶ Start navigation' })).toBeVisible();

  // New trip clears it; History > Open brings the saved trip back, recalculated, ready to navigate.
  await page.locator('section.agent').getByRole('button', { name: 'New trip' }).click();
  await expect(page.getByRole('button', { name: '▶ Start navigation' })).toHaveCount(0);
  await page.getByRole('button', { name: 'History & privacy' }).click();
  await page.getByRole('button', { name: /Open the trip to Avalon Mall/ }).click();
  await expect(page.locator('section.summary')).toContainText('From your history');
  await expect(page.locator('.chosen').last()).toContainText('Avalon Mall');
  await page.getByRole('button', { name: '▶ Start navigation' }).click();
  await expect(page.locator('section.nav-panel')).toBeVisible();

  // Navigation keeps running while another tab is open.
  await page.getByRole('button', { name: 'History & privacy' }).click();
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(page.locator('section.nav-panel')).toBeVisible();
});

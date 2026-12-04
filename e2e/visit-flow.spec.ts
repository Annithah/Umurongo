// V3 visit flow through the real UI, the real API and the real database (no mocked network):
// reception desk check-in (visit 21) -> triage (assignRoom: Room 8) -> Room 8 calls -> lab
// (sample taken, results processing, results ready) -> back to Room 8 -> pharmacy -> visit complete.
// The patient's phone and the TV follow along live.
import { expect, test, type Browser, type Page } from '@playwright/test';
import { rw } from '@umurongo/shared';

const API = 'http://localhost:4100/api';

async function signIn(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto('/staff');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('demo1234');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  return page;
}

/** "My queue": calls next (starting and finishing whoever is ahead) until this visit number is current. */
async function callUntil(page: Page, visitNumber: string) {
  const current = page.getByTestId('current-number');
  for (let i = 0; i < 10; i++) {
    if ((await current.count()) && (await current.innerText()) === visitNumber) return;
    const start = page.getByRole('button', { name: 'Start', exact: true });
    if (await start.isVisible()) {
      await start.click();
      await expect(page.getByRole('button', { name: /Finish and call next/ })).toBeEnabled();
    }
    const before = (await current.count()) ? await current.innerText() : '';
    await page.getByRole('button', { name: /call next/i }).click();
    await expect(current).not.toHaveText(before);
  }
  await expect(current).toHaveText(visitNumber);
}

test.beforeEach(async ({ request }) => {
  const login = await request.post(`${API}/auth/login`, { data: { email: 'admin@dh.demo', password: 'demo1234' } });
  const { token } = await login.json();
  expect((await request.post(`${API}/dev/reset`, { headers: { Authorization: `Bearer ${token}` } })).ok()).toBe(true);
});

test('visit 21: desk check-in -> triage -> Room 8 -> lab -> results ready -> back to Room 8 -> pharmacy -> complete', async ({ browser }) => {
  // 1. Reception desk: how the patient came, insurance type, Ready Check ticks, issue the visit ticket.
  const reception = await signIn(browser, 'reception@dh.demo');
  await reception.getByLabel('Display name').fill('Aline');
  await reception.getByLabel('Phone (optional, for SMS)').fill('0788 123 456');
  await reception.getByRole('radio', { name: 'Mutuelle de Sante' }).click();
  await reception.getByRole('radiogroup', { name: 'ID shown' }).getByRole('radio', { name: 'Shown' }).click();
  await reception.getByRole('radiogroup', { name: 'Insurance card shown' }).getByRole('radio', { name: 'Shown' }).click();
  await expect(reception.getByRole('radio', { name: /Triage/ })).toHaveAttribute('aria-checked', 'true');
  await reception.getByRole('button', { name: /Issue visit ticket/ }).click();
  await expect(reception.getByTestId('visit-number')).toHaveText('21');
  await expect(reception.getByTestId('journey-code')).toHaveText(/^UMR-[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  const patientUrl = await reception.getByRole('link', { name: 'Open patient page' }).getAttribute('href');

  // The patient's phone and the TV.
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  await phone.goto(new URL(patientUrl!).pathname);
  await expect(phone.locator('#ticket-number')).toHaveText('21');
  await expect(phone.locator('body')).not.toContainText('0788');
  const tv = await (await browser.newContext({ viewport: { width: 1920, height: 1080 } })).newPage();
  await tv.goto('/tv/dh-demo');

  // 2. Triage: Teta (20) first. The nurse overrides the suggestion with a reason (audited).
  const nurse = await signIn(browser, 'triage@dh.demo');
  await expect(nurse.getByRole('heading', { name: 'Triage' })).toBeVisible();
  await nurse.getByRole('button', { name: /Call next/ }).click();
  await expect(nurse.getByTestId('current-number')).toHaveText('20');
  await nurse.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(nurse.getByTestId('room-suggestion')).toHaveText('Suggested: Room 8: doctor available, 0 waiting');
  await expect(nurse.getByRole('radiogroup', { name: 'Room' }).getByRole('radio', { name: /Room 3/ })).toBeDisabled(); // off duty
  await nurse.getByRole('radiogroup', { name: 'Room' }).getByRole('radio', { name: /Room 6/ }).click();
  await nurse.getByLabel(/Why Room 6 instead of the suggestion/).fill('Seen by Dr. Habimana last week');
  await nurse.getByRole('button', { name: 'Send to Room 6' }).click();
  await expect(nurse.getByTestId('assign-room')).toHaveCount(0);

  // Then visit 21: the suggestion (Room 8), sent as suggested.
  await nurse.getByRole('button', { name: /Call next/ }).click();
  await expect(nurse.getByTestId('current-number')).toHaveText('21');
  await nurse.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(nurse.getByTestId('room-suggestion')).toHaveText('Suggested: Room 8: doctor available, 0 waiting');
  await nurse.getByRole('button', { name: 'Send to Room 8' }).click();
  await expect(nurse.getByTestId('assign-room')).toHaveCount(0);
  // The phone shows the room live.
  await expect(phone.getByTestId('assigned-room')).toHaveText(rw.ticket.yourRoom('Icyumba 8'));

  // 3. Room 8: the elderly priority patient in the general line first, then visit 21.
  const doctor = await signIn(browser, 'didier@dh.demo');
  await expect(doctor.getByTestId('waiting-row').nth(1)).toContainText('21');
  await callUntil(doctor, '21');
  await expect(phone.getByRole('alertdialog').getByText(rw.ticket.goToRoom('Icyumba 8'))).toBeVisible();
  await expect(tv.getByTestId('now-calling')).toHaveText('21');
  await expect(tv.locator('body')).not.toContainText('Aline');
  await phone.getByRole('button', { name: rw.ticket.imGoing }).click();
  await doctor.getByRole('button', { name: 'Start', exact: true }).click();
  await doctor.getByRole('button', { name: /Next step/ }).click();
  await doctor.getByRole('dialog').getByRole('radio', { name: /Laboratory/ }).click();
  await doctor.getByRole('dialog').getByRole('button', { name: 'Send' }).click();
  await expect(doctor.getByTestId('current-number')).toHaveCount(0);

  // 4. Lab: sample taken -> results processing (status only) -> results ready.
  const lab = await signIn(browser, 'diane@dh.demo');
  await callUntil(lab, '21');
  await lab.getByRole('button', { name: 'Start', exact: true }).click();
  await lab.getByRole('button', { name: /Sample taken/ }).click();
  const processing = lab.getByTestId('processing-row').filter({ hasText: 'Aline' });
  await expect(processing).toBeVisible();
  await expect(phone.getByText(rw.ticket.status.RESULTS_PROCESSING)).toBeVisible();
  await processing.getByRole('button', { name: /Results ready/ }).click();
  await expect(processing).toHaveCount(0);

  // 5. Back to the SAME room, ahead of new patients; the doctor sees "Returning with results".
  await expect(phone.getByTestId('assigned-room')).toHaveText(rw.ticket.yourRoom('Icyumba 8'));
  await expect(phone.getByText(rw.ticket.returningText)).toBeVisible();
  const first = doctor.getByTestId('waiting-row').first();
  await expect(first).toContainText('21');
  await expect(first).toContainText('Returning with results');
  await doctor.getByRole('button', { name: /Call next/ }).click();
  await expect(doctor.getByTestId('current-number')).toHaveText('21');
  await doctor.getByRole('button', { name: 'Start', exact: true }).click();
  await doctor.getByRole('button', { name: /Next step/ }).click();
  await doctor.getByRole('dialog').getByRole('radio', { name: /Pharmacy/ }).click();
  await doctor.getByRole('dialog').getByRole('button', { name: 'Send' }).click();

  // 6. Pharmacy: service complete; nothing pending, so the visit is complete.
  const pharmacy = await signIn(browser, 'samuel@dh.demo');
  await callUntil(pharmacy, '21');
  await pharmacy.getByRole('button', { name: 'Start', exact: true }).click();
  await pharmacy.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(phone.getByText(rw.ticket.status.DONE)).toBeVisible();

  // The journey card at reception shows every department visited, with rooms and times.
  const code = (await reception.getByTestId('journey-code').innerText()).trim();
  await reception.getByRole('textbox', { name: 'Journey code' }).fill(code.toLowerCase().replace(/-/g, ' '));
  await reception.getByRole('button', { name: 'Find' }).click();
  const card = reception.getByTestId('journey-card');
  await expect(card).toContainText('Visit complete');
  await expect(card).toContainText('Room 8');
  await expect(card).toContainText('Laboratory');
  await expect(card).toContainText('Clinical summary: in e-Ubuzima');
});

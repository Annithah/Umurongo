// Phase 4: short break and coming back (end of the line), and missed calls (end of the line, then out).
import { expect, test, type APIRequestContext } from '@playwright/test';
import { rw } from '@umurongo/shared';
import { API, phonePage, resetDemo, shot, signIn, token } from './helpers';

test.beforeEach(({ request }) => resetDemo(request));

/** A self check-in with everything ready. Returns the secret link token. */
async function join(request: APIRequestContext, displayName: string): Promise<string> {
  const r = await request.post(`${API}/public/check-in/201`, {
    data: { arrivalPathway: 'DIRECT', insurance: 'MUTUELLE', displayName, phone: '', language: 'RW', have: ['ID_SHOWN', 'INSURANCE_CARD_SHOWN'] },
  });
  expect(r.ok()).toBe(true);
  return (await r.json()).visit.token;
}

test('pause: patient asks, staff confirm, call next skips; resume: back at the end of the line', async ({ browser, request }) => {
  const first = await join(request, 'Keza');
  await join(request, 'Manzi');
  const reception = await signIn(browser, 'reception@dh.demo');
  const phone = await phonePage(browser);
  await phone.goto(`/t/${first}`);

  await phone.getByRole('button', { name: rw.ticket.pause }).click();
  await expect(phone.getByText(rw.ticket.pauseRequested)).toBeVisible();
  const row = reception.getByTestId('checkin-row').filter({ hasText: 'Keza' });
  await expect(row).toContainText('Asks for a short break');
  await shot(reception, 4, '01-pause-requested');
  await row.getByRole('button', { name: 'Confirm break' }).click();
  await expect(phone.locator('[data-state="paused"]')).toBeVisible();
  await shot(phone, 4, '02-paused', true);

  // Keza (21) was first; "Call next" takes Manzi (22).
  await reception.getByTestId('reception-desk').getByRole('button', { name: 'Call next' }).click();
  await expect(reception.getByTestId('reception-current')).toContainText('22');

  await join(request, 'Ineza');
  await phone.getByRole('button', { name: rw.ticket.resume }).click();
  await expect(phone.getByText(rw.ticket.resumeRequested)).toBeVisible();
  await reception.getByTestId('pause-row').filter({ hasText: 'Keza' }).getByRole('button', { name: 'Back in line' }).click();
  await expect(reception.getByTestId('checkin-row').last()).toContainText('Keza');
  await expect(phone.getByTestId('live-line').locator('li').last()).toContainText(rw.ticket.you);
  await shot(phone, 4, '03-back-at-the-end', true);
});

test('missed calls: end of the line, then out of it; reception puts the patient back', async ({ browser, request }) => {
  const admin = { Authorization: `Bearer ${await token(request, 'admin@dh.demo')}` };
  // A one-minute answer time, so the test does not wait ten.
  const departments = await (await request.get(`${API}/admin/departments`, { headers: admin })).json();
  const { id, ...rec } = departments.find((d: { code: string }) => d.code === 'REC');
  expect((await request.put(`${API}/admin/departments/${id}`, { headers: admin, data: { ...rec, responseMinutes: 1, maxMisses: 2 } })).ok()).toBe(true);

  const link = await join(request, 'Keza');
  await join(request, 'Manzi');
  const reception = await signIn(browser, 'reception@dh.demo');
  const phone = await phonePage(browser);
  await phone.goto(`/t/${link}`);
  const callAndMiss = async (number: string) => {
    await reception.getByTestId('reception-desk').getByRole('button', { name: 'Call next' }).click();
    await expect(reception.getByTestId('reception-current')).toContainText(number);
    await reception.waitForTimeout(61_000); // the real answer time of this department
    expect((await request.post(`${API}/admin/jobs/missed-calls/run`, { headers: admin })).ok()).toBe(true);
    await expect(reception.getByTestId('reception-current')).toHaveCount(0);
  };

  await callAndMiss('21');
  await expect(reception.getByTestId('checkin-row').last()).toContainText('Keza');
  await expect(phone.getByText(rw.ticket.missedOnce)).toBeVisible();
  await shot(phone, 4, '04-missed-once', true);

  // Manzi is called and sent on, then Keza misses again: out of the line, the visit stays open.
  await reception.getByTestId('reception-desk').getByRole('button', { name: 'Call next' }).click();
  for (const name of ['ID shown', 'Insurance card shown']) await reception.getByRole('radiogroup', { name: `Desk check: ${name}` }).getByRole('radio', { name: 'Shown' }).click();
  await reception.getByRole('button', { name: /Send to Triage/ }).click();
  await expect(reception.getByTestId('reception-current')).toHaveCount(0);
  await callAndMiss('21');
  const missed = reception.getByTestId('missed-row').filter({ hasText: 'Keza' });
  await expect(missed).toBeVisible();
  await expect(phone.getByText(rw.ticket.missedText)).toBeVisible();
  await shot(reception, 4, '05-missed-out');
  await missed.getByRole('button', { name: 'Put back in line' }).click();
  await expect(reception.getByTestId('checkin-row').filter({ hasText: 'Keza' })).toBeVisible();
  await expect(phone.getByTestId('live-line')).toBeVisible();
});

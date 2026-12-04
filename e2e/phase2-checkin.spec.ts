// Phase 2: a patient checks in on their own phone from the QR poster, and follows the line live.
// Real web app, real API, real database.
import { expect, test } from '@playwright/test';
import { rw } from '@umurongo/shared';
import { phonePage, resetDemo, shot, signIn } from './helpers';

const c = rw.checkin;
test.beforeEach(({ request }) => resetDemo(request));

test('phone check-in -> visit number -> reception sees it -> reception calls -> the phone updates', async ({ browser }) => {
  const reception = await signIn(browser, 'reception@dh.demo');
  await expect(reception.getByTestId('reception-desk')).toBeVisible();

  const phone = await phonePage(browser);
  await phone.goto('/c/201');
  await expect(phone.getByRole('button', { name: c.start })).toBeVisible();
  await shot(phone, 2, '01-welcome');
  await phone.getByRole('button', { name: c.start }).click();
  await phone.getByRole('button', { name: c.direct }).click();
  await shot(phone, 2, '02-insurance');
  await phone.getByRole('button', { name: c.insurance.MUTUELLE }).click();
  await phone.locator('#name').fill('Keza');
  await phone.locator('#phone').fill('0788 222 333');
  await phone.getByRole('button', { name: c.next }).click();

  // The insurance card is missing: no visit number yet, help is offered.
  await phone.getByRole('radiogroup', { name: c.items.ID_SHOWN }).getByRole('radio', { name: c.have, exact: true }).click();
  await phone.getByRole('radiogroup', { name: c.items.INSURANCE_CARD_SHOWN }).getByRole('radio', { name: c.haveNot, exact: true }).click();
  await shot(phone, 2, '03-ready-check');
  await phone.getByRole('button', { name: c.next }).click();
  await expect(phone.getByTestId('missing-item')).toContainText(c.items.INSURANCE_CARD_SHOWN);
  await phone.getByRole('button', { name: c.askHelp }).click();
  await expect(phone.getByText(c.helpSent)).toBeVisible();
  await shot(phone, 2, '04-help-requested', true);

  // Reception sees the request live, with a badge, and lets the patient join with a reason.
  const blocked = reception.getByTestId('blocked-row').filter({ hasText: 'Keza' });
  await expect(blocked).toContainText('Asks for help');
  await expect(reception.getByTestId('alert-count')).toBeVisible();
  await shot(reception, 2, '05-reception-help');
  await blocked.getByRole('button', { name: 'Let them join' }).click();
  await reception.getByRole('dialog').getByRole('button', { name: 'Document will be brought later' }).click();
  await reception.getByRole('dialog').getByRole('button', { name: 'Let them join' }).click();

  // The phone moves on by itself: visit 21, then the live page.
  await expect(phone.getByTestId('visit-number')).toHaveText('21');
  await shot(phone, 2, '06-visit-number');
  await phone.getByRole('link', { name: c.follow }).click();
  await expect(phone.locator('#ticket-number')).toHaveText('21');
  await expect(phone.getByTestId('live-line').locator('[aria-current]')).toContainText(rw.ticket.you);
  await expect(phone.locator('body')).not.toContainText('0788');
  await shot(phone, 2, '07-live-line', true);

  // Reception calls: the phone rings without a refresh.
  await expect(reception.getByTestId('checkin-row').filter({ hasText: 'Keza' })).toContainText('QR');
  await reception.getByTestId('reception-desk').getByRole('button', { name: 'Call next' }).click();
  await expect(reception.getByTestId('reception-current')).toContainText('21');
  await expect(phone.getByRole('alertdialog')).toContainText('21');
  await shot(phone, 2, '08-called');
  await phone.getByRole('button', { name: rw.ticket.imGoing }).click();

  // Documents looked at, sent to triage: the phone shows triage.
  for (const name of ['ID shown', 'Insurance card shown']) await reception.getByRole('radiogroup', { name: `Desk check: ${name}` }).getByRole('radio', { name: 'Shown' }).click();
  await shot(reception, 2, '09-reception-current');
  await reception.getByRole('button', { name: /Send to Triage/ }).click();
  await expect(reception.getByTestId('reception-current')).toHaveCount(0);
  await expect(phone.getByTestId('live-line')).toBeVisible();
  await expect(phone.locator('#ticket-number')).toHaveText('21');
});

test('everything ready: a visit number straight away; an unknown facility number is refused', async ({ browser }) => {
  const phone = await phonePage(browser);
  await phone.goto('/c/999');
  await expect(phone.getByText(c.notFound)).toBeVisible();
  await phone.goto('/c/201');
  await phone.getByRole('button', { name: c.start }).click();
  await phone.getByRole('button', { name: c.direct }).click();
  await phone.getByRole('button', { name: c.insurance.NONE }).click();
  await phone.locator('#name').fill('Manzi');
  await phone.getByRole('button', { name: c.next }).click();
  for (const group of await phone.getByRole('radiogroup').all()) await group.getByRole('radio', { name: c.have, exact: true }).click();
  await phone.getByRole('button', { name: c.next }).click();
  await expect(phone.getByTestId('visit-number')).toHaveText('21');
});

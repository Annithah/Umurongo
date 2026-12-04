// Phase 3: check-in from a basic phone over USSD (simulated keypad, real API and database).
import { expect, test } from '@playwright/test';
import { rw } from '@umurongo/shared';
import { phonePage, resetDemo, shot, signIn } from './helpers';

test.beforeEach(({ request }) => resetDemo(request));

test('full USSD check-in on the keypad phone -> the patient is in the reception line', async ({ browser }) => {
  const reception = await signIn(browser, 'reception@dh.demo');
  const phone = await phonePage(browser);
  await phone.goto('/dev/ussd');
  await expect(phone.getByText(/Simulated USSD/)).toBeVisible();
  const screen = phone.getByTestId('ussd-screen');
  await screen.getByRole('button').click(); // fills in the code to dial
  await phone.getByRole('button', { name: 'Dial' }).click();
  await expect(screen).toContainText('1 Kwiyandikisha');
  await shot(phone, 3, '01-menu');

  const answer = async (keys: string, next: string) => {
    for (const k of keys) await phone.getByRole('button', { name: `Key ${k}`, exact: true }).click();
    await phone.getByRole('button', { name: 'Send' }).click();
    await expect(screen).toContainText(next);
  };
  await answer('1', rw.ussd.FACILITY);
  await answer('201', 'Waje ute?');
  await answer('1', 'Ubwishingizi bwawe');
  await answer('1', rw.ussd.NAME);
  await phone.getByLabel('Answer').fill('Mugabo');
  await phone.getByRole('button', { name: 'Send' }).click();
  await expect(screen).toContainText('1 Yego');
  await answer('1', 'Nimero yawe ni 21');
  await shot(phone, 3, '02-visit-number');

  // Reception sees the patient like any other, without a refresh.
  await expect(reception.getByTestId('checkin-row').filter({ hasText: 'Mugabo' })).toContainText('USSD');
  await shot(reception, 3, '03-reception');

  // "My place", from the same phone number.
  await phone.getByRole('button', { name: 'OK' }).click();
  await screen.getByRole('button').click();
  await phone.getByRole('button', { name: 'Dial' }).click();
  await expect(screen).toContainText('2 Umwanya wanjye');
  await answer('2', 'Nimero 21');
});

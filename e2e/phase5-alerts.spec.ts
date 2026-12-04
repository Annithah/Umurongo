// Phase 5: every handoff reaches the receiving role live; quick messages; alerts survive a reload.
import { expect, test } from '@playwright/test';
import { resetDemo, shot, signIn } from './helpers';

test.beforeEach(({ request }) => resetDemo(request));

test('a doctor sends a patient to the lab -> the lab sees the alert without a refresh', async ({ browser }) => {
  const lab = await signIn(browser, 'diane@dh.demo');
  const doctor = await signIn(browser, 'didier@dh.demo');
  await doctor.getByRole('button', { name: /call next/i }).click();
  const number = await doctor.getByTestId('current-number').innerText();
  await doctor.getByRole('button', { name: 'Start', exact: true }).click();
  await doctor.getByRole('button', { name: /Next step/ }).click();
  await doctor.getByRole('dialog').getByRole('radio', { name: /Laboratory/ }).click();
  await doctor.getByRole('dialog').getByRole('button', { name: 'Send' }).click();

  await expect(lab.getByTestId('alert-count')).toHaveText('1');
  await lab.getByRole('button', { name: /^Alerts/ }).click();
  const panel = lab.getByTestId('alerts-panel');
  await expect(panel).toContainText(`${number} was sent to Laboratory`);
  await shot(lab, 5, '01-lab-alert');

  // The lab answers the doctor with a quick message (fixed list).
  await panel.getByRole('button', { name: 'Quick message' }).click();
  const dialog = lab.getByRole('dialog', { name: 'Quick message' });
  await dialog.getByRole('radio', { name: /is on the way/ }).click();
  await dialog.getByLabel('Visit number').fill(number);
  await dialog.getByLabel('To').selectOption({ label: (await dialog.locator('option', { hasText: 'Room 8' }).innerText()).trim() });
  await shot(lab, 5, '02-quick-message');
  await dialog.getByRole('button', { name: 'Send message' }).click();
  await expect(doctor.getByTestId('alert-count')).toBeVisible();
  await doctor.getByRole('button', { name: /^Alerts/ }).click();
  await expect(doctor.getByTestId('alerts-panel')).toContainText(`Patient ${number} is on the way`);
  await shot(doctor, 5, '03-doctor-message');

  // Stored: still there after a reload, and "read" is remembered.
  await lab.reload();
  await expect(lab.getByTestId('alert-count')).toHaveText('1');
  await lab.getByRole('button', { name: /^Alerts/ }).click();
  await lab.getByRole('button', { name: 'Mark all read' }).click();
  await expect(lab.getByTestId('alert-count')).toHaveCount(0);
  await lab.reload();
  await expect(lab.getByRole('button', { name: 'Alerts: 0 unread' })).toBeVisible();
});

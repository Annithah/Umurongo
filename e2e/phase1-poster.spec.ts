// Phase 1: the poster's QR code and every patient link use PUBLIC_BASE_URL.
import { expect, test } from '@playwright/test';
import { rw } from '@umurongo/shared';
import { resetDemo, shot, signIn } from './helpers';

test.beforeEach(async ({ request }) => resetDemo(request));

test('each facility prints its own A4 poster: QR check-in link, USSD, Kinyarwanda steps', async ({ browser, baseURL }) => {
  for (const [email, name, code] of [
    ['admin@dh.demo', 'District Hospital Demo', '201'],
    ['admin@cs.demo', 'Centre de Sante Demo', '101'],
  ]) {
    const admin = await signIn(browser, email);
    await admin.getByRole('link', { name: 'Check-in poster' }).click();
    const poster = admin.getByTestId('poster');
    await expect(poster).toContainText(name);
    await expect(poster.getByRole('img', { name: `QR code: ${baseURL}/c/${code}` })).toBeVisible();
    await expect(poster).toContainText(rw.poster.ussd('*XXX#', code));
    for (const step of rw.poster.steps) await expect(poster).toContainText(step);
    await shot(admin, 1, `poster-${code}`, true);
    // One A4 page when printed.
    await admin.emulateMedia({ media: 'print' });
    const pdf = await admin.pdf({ preferCSSPageSize: true, printBackground: true, path: `screenshots/phase1/poster-${code}.pdf` });
    expect(pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g)).toHaveLength(1);
  }
});

// Accessibility pass on every screen: WCAG 2.1 A/AA rules (axe-core: contrast, labels, names,
// roles, landmarks) and the pilot's own rule that every control is at least 44 x 44 px.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const API = 'http://localhost:4100/api';

/** Serious and critical WCAG A/AA violations, one line each, for a readable failure. */
async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return result.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.length}x, e.g. ${v.nodes[0]?.target.join(' ')} (${v.nodes[0]?.failureSummary?.split('\n')[1]?.trim() ?? ''})`);
}

/** Visible buttons, links, inputs and selects smaller than 44 x 44 px (inline links in text excepted). */
async function smallTargets(page: Page) {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=radio], [role=tab]')) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === 'hidden') continue;
      if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') continue; // a link inside a sentence
      // A checkbox or radio wrapped in a label: the label is the target.
      const label = el.closest('label');
      const box = (el as HTMLInputElement).type === 'checkbox' || (el as HTMLInputElement).type === 'radio' ? (label?.getBoundingClientRect() ?? r) : r;
      if (Math.round(box.height) < 44 || Math.round(box.width) < 44) {
        out.push(`${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}" ${Math.round(box.width)}x${Math.round(box.height)}`);
      }
    }
    return out;
  });
}

async function check(page: Page, name: string) {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(500);
  const problems = [...(await axe(page)), ...(await smallTargets(page)).map((s) => `target-size: ${s}`)];
  expect(problems, `${name}:\n${problems.join('\n')}`).toEqual([]);
}

async function signIn(page: Page, email: string) {
  await page.goto('/staff');
  await check(page, 'sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('demo1234');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

test.beforeEach(async ({ request }) => {
  const { token } = await (await request.post(`${API}/auth/login`, { data: { email: 'admin@dh.demo', password: 'demo1234' } })).json();
  expect((await request.post(`${API}/dev/reset`, { headers: { Authorization: `Bearer ${token}` } })).status()).toBe(200);
});

test('patient page and TV', async ({ page, request }) => {
  const { token } = await (await request.post(`${API}/auth/login`, { data: { email: 'reception@dh.demo', password: 'demo1234' } })).json();
  const [ticket] = await (await request.get(`${API}/search?q=OPD-020`, { headers: { Authorization: `Bearer ${token}` } })).json();
  await page.setViewportSize({ width: 390, height: 844 }); // a phone
  await page.goto(`/t/${ticket.publicToken}`);
  await check(page, 'patient page (Kinyarwanda)');
  await page.getByRole('button', { name: /English/ }).click();
  await check(page, 'patient page (English)');

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/tv');
  await check(page, 'TV facility choice');
  await page.goto('/tv/dh-demo');
  await check(page, 'TV');
});

test('reception, queue board, team and SMS', async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'reception@dh.demo');
  for (const path of ['/staff/reception', '/staff/queue', '/staff/team', '/staff/sms']) {
    await page.goto(path);
    await check(page, path);
  }
});

test('my queue (doctor), on a tablet', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page, 'claudine@dh.demo');
  await page.goto('/staff/my-queue');
  await check(page, 'my queue');
});

test('admin screens', async ({ page }) => {
  test.setTimeout(480_000); // eight screens, each scanned by axe
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'admin@dh.demo');
  for (const path of ['/staff/analytics', '/staff/admin/departments', '/staff/admin/rooms', '/staff/admin/staff', '/staff/admin/sms-templates', '/staff/admin/settings', '/staff/admin/jobs', '/staff/admin/audit']) {
    await page.goto(path);
    await check(page, path);
  }
});

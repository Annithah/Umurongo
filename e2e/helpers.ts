// Shared by the end-to-end tests: real sign-in, real demo data reset, screenshots per phase.
import { mkdirSync } from 'node:fs';
import { expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';

export const API = 'http://localhost:4100/api';

/** Signs in on the real sign-in page. Each call is its own browser session. */
export async function signIn(browser: Browser, email: string, viewport = { width: 1440, height: 900 }): Promise<Page> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.goto('/staff');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('demo1234');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  return page;
}

/** A patient's phone: 390x844, touch, no session. */
export async function phonePage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  return context.newPage();
}

export async function token(request: APIRequestContext, email: string): Promise<string> {
  const login = await request.post(`${API}/auth/login`, { data: { email, password: 'demo1234' } });
  expect(login.ok()).toBe(true);
  return (await login.json()).token;
}

/** Fresh demo data in the test database. */
export async function resetDemo(request: APIRequestContext) {
  const reset = await request.post(`${API}/dev/reset`, { headers: { Authorization: `Bearer ${await token(request, 'admin@dh.demo')}` } });
  expect(reset.ok()).toBe(true);
}

/** Saves a screenshot to screenshots/phaseN/name.png. */
export async function shot(page: Page, phase: number, name: string, fullPage = false) {
  mkdirSync(`screenshots/phase${phase}`, { recursive: true });
  await page.screenshot({ path: `screenshots/phase${phase}/${name}.png`, fullPage });
}

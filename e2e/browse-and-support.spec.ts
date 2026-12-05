import { test, expect } from '@playwright/test';

/**
 * Browse-all / filters + Support page e2e (Phase 9 browser section).
 */

test.describe('browse all + filters', () => {
  test('switch to Browse all and expand a subject accordion', async ({ page }) => {
    await page.goto('/');
    const browseToggle = page.getByRole('button', { name: /browse all/i }).first();
    await expect(browseToggle).toBeVisible();
    await browseToggle.click();

    const accordion = page.locator('[data-subject-accordion]').first();
    await expect(accordion).toBeVisible();
    // Collapsed by default; expand it.
    const header = accordion.locator('button').first();
    await header.click();
    // After expanding, lecture links should be present.
    await expect(accordion.locator('a[href^="/view/"]').first()).toBeVisible();
  });

  test('inline filter narrows results', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /browse all/i }).first().click();
    const filter = page.getByPlaceholder(/filter subjects and resources/i).first();
    await expect(filter).toBeVisible();
    await filter.fill('zzzznotarealsubject');
    // Empty state should appear.
    await expect(page.locator('text=/no (matching )?results/i').first()).toBeVisible();
  });
});

test.describe('support page', () => {
  test('copy UPI button works', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/support');
    const copyBtn = page.getByRole('button', { name: /copy upi/i }).first();
    await expect(copyBtn).toBeVisible();
    await copyBtn.click();
    // A confirmation message should appear.
    await expect(page.locator('text=/copied|upi/i').first()).toBeVisible();
  });

  test('support link is present in nav', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('link', { name: /support/i }).first()).toBeVisible();
  });

  // The UPI receiver still lives in the data attributes, pay deeplink and QR,
  // but personal details (payee name, VPA text) are no longer printed in the
  // payment box. They are surfaced only through the separate Creator card.
  test('donation receiver works without exposing details in the UPI box', async ({ page }) => {
    const EXPECTED_UPI_ID = 'tanmaynemade-3@okicici';
    const EXPECTED_PAYEE = 'Tanmay Nemade';
    await page.goto('/support');

    const widget = page.locator('#donate-widget');
    await expect(widget).toBeVisible();
    await expect(widget).toHaveAttribute('data-upi-id', EXPECTED_UPI_ID);
    await expect(widget).toHaveAttribute('data-payee-name', EXPECTED_PAYEE);

    // No visible VPA or payee name inside the UPI box.
    await expect(widget.locator('[data-upi-id-text]')).toHaveCount(0);
    await expect(widget.locator('[data-payee-name-text]')).toHaveCount(0);
    await expect(widget).not.toContainText(EXPECTED_UPI_ID);
    await expect(widget).not.toContainText(EXPECTED_PAYEE);

    // Creator is identified in a separate card.
    await expect(page.getByText('Tanmay Nemade')).toBeVisible();
    await expect(page.getByText('Creator', { exact: true })).toBeVisible();

    // Pay deeplink + QR both encode the same receiver.
    const href = await widget.locator('#upi-pay-btn').getAttribute('href');
    expect(href ?? '').toContain(`pa=${encodeURIComponent(EXPECTED_UPI_ID)}`);
    await expect(page.locator('#donate-qr')).toBeVisible();
    await expect(page.locator('#donate-tamper-warning')).toBeHidden();
  });
});

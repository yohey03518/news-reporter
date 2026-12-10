import { chromium, devices, Browser, Page } from 'playwright';
import { config } from './config.js';
import { logInfo, logError, logScreenshot } from './logger.js';
import { sendAlertToFirstUser } from './lineClient.js';

export interface ScrapeResult {
  content: string;
  screenshotPath: string | null;
}

const AVATAR_SELECTOR = '.pp-avatar.pp-avatar-sm';
const PROMO_POPUP_SELECTOR = '#ppa-pz-popup-v2, [role="dialog"][aria-modal="true"]';
const LOGIN_TIMEOUT_MS = 15000;
const LOGOUT_TIMEOUT_MS = 15000;
const FACTOR_AUTH_PATH = '/member/factor_auth';
const STEP_DELAY_MS = 2000;
const ARTICLE_CARD_SELECTOR = '.article-card:not([data-card="last-reading"])';

export class FactorAuthRequiredError extends Error {}

async function dismissPromoPopups(page: Page): Promise<void> {
  for (const popup of await page.locator(PROMO_POPUP_SELECTOR).all()) {
    if (!(await popup.isVisible())) {
      continue;
    }

    logInfo('Promo popup detected, dismissing...');
    try {
      await popup.getByText('下次再說').click({ timeout: 5000 });
    } catch {
      logInfo('Popup dismiss button not found, removing popup from DOM.');
      await popup.evaluate(el => el.remove());
    }
  }
}

async function logout(page: Page): Promise<void> {
  const avatar = page.locator(AVATAR_SELECTOR);
  const logoutLink = page.locator('a', { hasText: '登出' });

  try {
    await dismissPromoPopups(page);
    await avatar.click({ timeout: 5000 });
    await page.waitForTimeout(STEP_DELAY_MS);
    await dismissPromoPopups(page);
    await logoutLink.first().click({ timeout: 5000 });
  } catch (clickError) {
    logError('Logout click blocked, retrying with dispatched click events:', clickError);
    await avatar.dispatchEvent('click');
    await page.waitForTimeout(STEP_DELAY_MS);
    await logoutLink.first().dispatchEvent('click', undefined, { timeout: 5000 });
  }

  await page.getByRole('button', { name: '登入/註冊' }).waitFor({ state: 'visible', timeout: LOGOUT_TIMEOUT_MS });
}

export async function scrapeArticle(): Promise<ScrapeResult> {
  const browser: Browser = await chromium.launch({
    headless: process.env.HEADLESS !== 'false'
  });
  const context = await browser.newContext();
  const page: Page = await context.newPage();

  const TYPING_DELAY_MS = 100;
  let isLoggedIn = false;

  try {
    logInfo('Navigating to PressPlay...');
    const response = await page.goto('https://www.pressplay.cc/');
    await page.waitForTimeout(STEP_DELAY_MS);

    if (response && response.status() === 429) {
      throw new Error('PressPlay returned HTTP 429 Too Many Requests (Rate limited)');
    }

    const isRateLimited = await page.evaluate(() => {
      const text = document.body?.innerText || '';
      return text.includes('429') && text.includes('操作太頻繁了');
    }).catch(() => false);

    if (isRateLimited) {
      throw new Error('PressPlay returned 429: 操作太頻繁了 (Rate limited)');
    }

    try {
      await page.locator('.popup-main > .pp-news-feed > .pp-news-feed-close-btn > .icon').click({ timeout: 5000 });
    } catch (e) {
      // Popup might not appear
    }
    await page.waitForTimeout(STEP_DELAY_MS);

    logInfo('Logging in...');
    await page.getByRole('button', { name: '登入/註冊' }).click();
    await page.waitForTimeout(STEP_DELAY_MS);

    await page.getByRole('textbox', { name: '電子信箱' }).pressSequentially(config.pressplay.loginName, { delay: TYPING_DELAY_MS });
    await page.waitForTimeout(STEP_DELAY_MS);

    await page.getByRole('textbox', { name: '密碼' }).pressSequentially(config.pressplay.password, { delay: TYPING_DELAY_MS });
    await page.waitForTimeout(STEP_DELAY_MS);

    await page.getByRole('button', { name: '登入', exact: true }).click();

    try {
      await page.locator(AVATAR_SELECTOR).waitFor({ state: 'visible', timeout: LOGIN_TIMEOUT_MS });
    } catch {
      if (page.url().includes(FACTOR_AUTH_PATH)) {
        await sendAlertToFirstUser(`[News Reporter] PressPlay 登入需要額外驗證 (${FACTOR_AUTH_PATH})，自動登入無法繼續，請手動處理。\n${page.url()}`);
        throw new FactorAuthRequiredError(`Login blocked by factor auth page (current URL: ${page.url()})`);
      }
      throw new Error(`Login failed: avatar not visible ${LOGIN_TIMEOUT_MS / 1000}s after submitting credentials (current URL: ${page.url()})`);
    }
    isLoggedIn = true;
    logInfo('Login verified.');
    await page.waitForTimeout(STEP_DELAY_MS);

    await page.goto('https://www.pressplay.cc/member/learning/projects/CF6DA5CB5BE8C843FE37526843D3E126/articles');
    await page.waitForTimeout(STEP_DELAY_MS);
    await dismissPromoPopups(page);

    const targetLink = page.locator(ARTICLE_CARD_SELECTOR).first().locator('.article-card-header');
    const linkDetails = await targetLink.evaluate((el: HTMLAnchorElement) => ({
      href: el.href,
      outerHTML: el.outerHTML,
      textContent: el.textContent
    }));
    logInfo('Clicking on element with details:', linkDetails);

    await dismissPromoPopups(page);
    await targetLink.click();
    await page.waitForTimeout(STEP_DELAY_MS);

    const articleUrl = page.url();
    logInfo(`Article URL captured: ${articleUrl}`);

    let screenshotPath: string | null = null;
    logInfo('Capturing mobile screenshot...');
    const storageState = await context.storageState();
    const mobileContext = await browser.newContext({
      ...devices['iPhone 12'],
      storageState: storageState,
    });
    const mobilePage = await mobileContext.newPage();

    logInfo(`Navigating mobile page to ${articleUrl}...`);
    await mobilePage.goto(articleUrl);

    const mobileArticleLocator = mobilePage.locator('.article-main-content');
    await mobileArticleLocator.waitFor({ state: 'visible' });
    await mobilePage.waitForTimeout(STEP_DELAY_MS);
    const articleContent = await mobileArticleLocator.innerText();

    screenshotPath = await logScreenshot(mobilePage, 'mobile-article');
    await mobileContext.close();

    return {
      content: articleContent,
      screenshotPath,
    };
  } catch (error) {
    logError('Error during scraping:', error);
    try {
      await logScreenshot(page, 'error-scrape');
    } catch (screenshotError) {
      logError('Failed to take error screenshot:', screenshotError);
    }
    throw error;
  } finally {
    if (isLoggedIn) {
      try {
        logInfo('Logging out...');
        await logout(page);
        logInfo('Logout verified.');
      } catch (logoutError) {
        logError('Failed to log out:', logoutError);
        await logScreenshot(page, 'error-logout');
        const reason = logoutError instanceof Error ? logoutError.message : String(logoutError);
        await sendAlertToFirstUser(`[News Reporter] PressPlay 登出失敗，帳號可能仍處於登入狀態，請手動檢查。\n${reason}`);
      }
    }
    await browser.close().catch(() => {});
  }
}

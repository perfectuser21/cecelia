import { test, expect, content } from '../manual-ui/fixture';

for (const path of ['/inbox', '/gtd/inbox']) {
  test(`${path}旧入口进入收件箱并可读历史记录`, async ({ page, origin }, info) => {
    await page.goto(`${origin}${path}`);
    await expect(page).toHaveURL(`${origin}/workbench/inbox`);
    await expect(page.getByText(content, { exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: '交办内容' })).toHaveCount(0);
    await expect(page.getByText('Raw Input', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /Atom Review/ }).click();
    await page.screenshot({ path: info.outputPath('inbox-history.png'), fullPage: true });
  });
}

import { expect, test, type Page } from '@playwright/test';
import { en } from './support/catalog';

/** #1187 U7.2: the Flow editor keeps unsaved changes when Back or the menu search would close it */
async function openDirtyEditor(page: Page) {
  await page.goto('/?view=flows&tenant=demo&shell=v3');
  await page.getByRole('link', { name: 'Main web chat' }).click();
  await expect(page).toHaveURL(/flow=/);
  // an undoable edit: remove one step
  const step = page.getByRole('button', { name: 'End: Closed', exact: true });
  await step.focus();
  await page.keyboard.press('Delete');
  await expect(step).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: en('flows:editor.save'), exact: true }),
  ).toBeEnabled();
}
const question = (page: Page) =>
  page.getByRole('dialog', { name: en('flows:editor.leaveTitle'), exact: true });

test('Back from an editor with unsaved changes asks first; Stay keeps the editor, Discard leaves', async ({
  page,
}) => {
  await openDirtyEditor(page);
  const editor = page.url();
  for (const back of [
    () => page.getByRole('button', { name: en('ui:shell.back'), exact: true }).click(),
    () => page.goBack(),
  ]) {
    await back();
    await expect(question(page)).toBeVisible();
    await expect(page).toHaveURL(editor);
    await page.getByRole('button', { name: en('flows:editor.stay'), exact: true }).click();
    await expect(question(page)).toHaveCount(0);
    await expect(page.locator('main.flow-editor')).toBeVisible();
  }
  await page.goBack();
  await page.getByRole('button', { name: en('flows:editor.leaveDiscard'), exact: true }).click();
  await expect(page).not.toHaveURL(/flow=/);
  await expect(page.getByRole('link', { name: 'Main web chat' })).toBeVisible();
  // nothing unsaved: Back opens the editor again without a question
  await page.goBack();
  await expect(page.locator('main.flow-editor')).toBeVisible();
});

test('the menu search asks before it replaces an editor with unsaved changes', async ({ page }) => {
  await openDirtyEditor(page);
  await page.keyboard.press('ControlOrMeta+k');
  await page
    .getByRole('combobox', { name: en('ui:menuSearch.title') })
    .fill(en('common:navigation.pages.flows.prompts'));
  await page.keyboard.press('Enter');
  await expect(question(page)).toBeVisible();
  await expect(page).toHaveURL(/flow=/);
  await page.getByRole('button', { name: en('flows:editor.leaveDiscard'), exact: true }).click();
  await expect(page).toHaveURL(/section=prompts/);
});

import assert from 'node:assert/strict';

// Exercise the same mouse path as users. Direct value injection misses a picker that never opens.
export async function selectSetting(trigger, value) {
  await trigger.click();
  const row = trigger.locator('xpath=ancestor::*[@data-preference]');
  const list = row.getByRole('listbox');
  await list.waitFor({ timeout: 3000 });
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  const option = list.locator(`[role=option][data-value="${value}"]`);
  const label = await option.innerText();
  await option.click({ timeout: 3000 });
  await list.waitFor({ state: 'hidden' });
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(await trigger.innerText(), label);
}

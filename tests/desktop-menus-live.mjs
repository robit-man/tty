export async function openDesktopMenu(pane, name) {
  const trigger = pane.getByRole('button', {name, exact:true});
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
  await pane.getByRole('group', {name, exact:true}).waitFor();
}

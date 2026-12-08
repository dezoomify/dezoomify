import { expect, test } from "../../../../test/browser/fixtures.mjs";

for (const colorScheme of ["light", "dark"]) {
  test(`only the hovered menu choice gets a background fill (${colorScheme})`, async ({
    page,
    baseURL,
    loadModule,
  }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.goto(`${baseURL}/__agent/test/browser/index.html`);
    await page.setContent(`
      <fieldset class="dz-menu" aria-label="Format">
        <button class="dz-menu-action" aria-pressed="true">Auto</button>
        <button class="dz-menu-action" aria-pressed="false">PNG</button>
      </fieldset>
    `);
    await loadModule(page, "/test/browser/source-view.ts");

    const selected = page.getByRole("button", { name: "Auto", pressed: true });
    const other = page.getByRole("button", { name: "PNG", pressed: false });
    const background = await other.evaluate((row) => getComputedStyle(row).backgroundColor);

    await expect(selected).toHaveCSS("background-color", background);
    await other.hover();
    await expect(other).not.toHaveCSS("background-color", background);
    await expect(selected).toHaveCSS("background-color", background);
  });
}

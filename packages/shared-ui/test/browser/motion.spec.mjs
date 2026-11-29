import { expect, test } from "../../../../test/browser/fixtures.mjs";

test("keyboard users can pause and resume without moving focus", async ({
  page,
  baseURL,
  loadModule,
}) => {
  await page.goto(`${baseURL}/__agent/test/browser/index.html`);
  await loadModule(page, "/test/browser/source-view.ts");
  await page.evaluate(() => {
    const { renderView, presentProgress } = window.sourceTest;
    const root = document.body.appendChild(document.createElement("main"));
    const progress = { phase: "acquisition", completed: 44, total: 352 };
    const render = (paused) =>
      renderView(root, presentProgress(progress, { paused }), {
        onPause: () => render(true),
        onResume: () => render(false),
      });
    render(false);
  });
  const pause = page.getByRole("button", { name: "Pause", exact: true });
  await pause.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(pause).toBeFocused();
});

for (const reducedMotion of ["no-preference", "reduce"]) {
  test(`changing screens preserves layout continuity (${reducedMotion})`, async ({
    page,
    baseURL,
    loadModule,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto(`${baseURL}/__agent/test/browser/index.html`);
    await page.setContent('<main class="dz-main"><div id="source-test"></div></main>');
    await loadModule(page, "/test/browser/source-view.ts");

    const samples = await page.evaluate(async () => {
      const { renderView, presentProgress, presentStatus, createDiagnosticRecorder } =
        window.sourceTest;
      const root = document.querySelector("#source-test");
      const ctx = {
        diagnosticReport: createDiagnosticRecorder({ id: "motion", now: () => 0 }).report(),
      };
      const callbacks = { onReset: () => {} };
      const render = (presentation) => renderView(root, presentation, callbacks, ctx);
      const progress = (completed) =>
        presentProgress({ phase: "acquisition", completed, total: 10 });
      function measure() {
        const box = root.getBoundingClientRect();
        return [
          box.height,
          root.querySelector(".dz-details summary").getBoundingClientRect().top - box.top,
        ];
      }
      const transitions = () =>
        root
          .getAnimations({ subtree: true })
          .filter((animation) => Number.isFinite(animation.effect.getComputedTiming().endTime));
      const settle = () => Promise.all(transitions().map((animation) => animation.finished));

      const cancelled = presentStatus("cancelled");
      render(cancelled);
      await settle();
      const start = measure();
      render(progress(1));
      await settle();
      const destination = measure();
      render(cancelled);
      await settle();

      render(progress(1));
      // Stop the browser clock halfway through each finite transition.
      for (const animation of transitions()) {
        animation.pause();
        animation.currentTime = animation.effect.getComputedTiming().duration / 2;
      }
      const middle = measure();
      render(progress(2));
      const tick = measure();
      render(cancelled);
      const reversal = measure();
      await settle();
      return { start, destination, middle, tick, reversal, end: measure() };
    });

    for (const index of [0, 1]) {
      const start = samples.start[index];
      const destination = samples.destination[index];
      expect(Math.abs(start - destination)).toBeGreaterThan(4);
      expect(samples.end[index]).toBeCloseTo(start, 0);
      expect(samples.tick[index]).toBeCloseTo(samples.middle[index], 0);
      if (reducedMotion === "reduce") {
        expect(samples.middle[index]).toBeCloseTo(destination, 0);
        expect(samples.reversal[index]).toBeCloseTo(start, 0);
      } else {
        expect(samples.middle[index]).toBeGreaterThan(Math.min(start, destination));
        expect(samples.middle[index]).toBeLessThan(Math.max(start, destination));
        expect(samples.reversal[index]).toBeCloseTo(samples.middle[index], 0);
      }
    }
  });
}

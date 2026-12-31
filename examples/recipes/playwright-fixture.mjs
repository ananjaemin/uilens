// A @playwright/test fixture that reads the page with uilens. Copy it next to your tests:
//   npm i -D @playwright/test @uilens/runtime
//
//   import { test, expect } from "./playwright-fixture.mjs";
//   test.use({ lensDir: "runs/my-lens" });
//   test("closes the dialog", async ({ page, lens }) => {
//     await page.goto("/board?modal=1");
//     await lens.click({ role: "modal_close" });
//     expect((await lens.see()).activeScreenStates).not.toContain("modal_dimmed");
//   });
//
// Keep DOM locators where they work. Use this for <canvas>, overlays and other pixels.
import { test as base, expect } from "@playwright/test";
import { UiLensEngine, selectTarget } from "@uilens/runtime";

export { expect };

export const test = base.extend({
  lensDir: ["runs/my-lens", { option: true, scope: "worker" }],

  // Loading takes longer than reading a frame, so each worker loads the lens once.
  engine: [async ({ lensDir }, use) => {
    const engine = await UiLensEngine.load(lensDir);
    await use(engine);
    await engine.close();
  }, { scope: "worker" }],

  lens: async ({ page, engine }, use, testInfo) => {
    let png, seen;

    /** Reads the page. Fails when the lens is unsure, so no assertion or click trusts a weak reading. */
    async function see(options) {
      seen = undefined;
      png = await page.screenshot({ scale: "css" }); // image pixels == click coordinates
      seen = await engine.observe(png, options);
      expect(!seen.needsFallback, `the lens is unsure: ${seen.fallbackReasons.join(", ")}`).toBe(true);
      return seen;
    }

    /** Clicks the only enabled element that matches, e.g. { role: "modal_close" }. */
    async function click(query) {
      const { element, reason } = selectTarget(await see(), query);
      expect(element, `no safe target: ${reason}`).not.toBeNull();
      expect(element.states, `${element.role} is disabled`).not.toContain("disabled");
      await page.mouse.click(...element.center);
    }

    await use({ see, click });

    // What the lens last looked at, which can differ from the page at the end of the test.
    if (testInfo.status !== testInfo.expectedStatus && png) {
      await testInfo.attach("uilens-screenshot", { body: png, contentType: "image/png" });
      if (seen) await testInfo.attach("uilens-observation", { body: JSON.stringify(seen, null, 2), contentType: "application/json" });
    }
  },
});

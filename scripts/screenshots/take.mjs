// Takes the screenshots in docs/images from the real interface, run in Chrome with invented data
// (data.ts) in place of the backend, so no MongoDB server is needed.
//
//   npm run screenshots                 every screenshot
//   npm run screenshots -- schema       only those named
//
// Needs Google Chrome installed (CHROME_PATH to use another Chromium-based browser).

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = join(ROOT, "docs", "images");

const item = (page, text) => page.getByRole("treeitem").filter({ hasText: text }).first();

// Opens freight_ops.shipments on the staging connection.
async function openShipments(page) {
  await item(page, "Saltmarsh Freight · staging").click();
  await item(page, "freight_ops").click();
  await item(page, "shipments").click();
  await page.getByRole("button", { name: "Type a filter" }).waitFor();
}

async function openTab(page, name) {
  await page.getByRole("tab", { name }).or(page.getByRole("button", { name, exact: true })).first().click();
}

const SHOTS = {
  documents: {
    theme: "dark",
    async steps(page) {
      await openShipments(page);
      await page.getByRole("button", { name: "Type a filter" }).click();
      await page.keyboard.type("status is customs_hold and weightKg over 10000");
      await page.keyboard.press("Enter");
      await page.getByText("customsHold:").first().click();
    },
  },
  aggregations: {
    theme: "light",
    async steps(page) {
      await openShipments(page);
      await openTab(page, "Aggregations");
      await page.getByRole("button", { name: "Saved" }).first().click();
      await page.getByText("Customs holds by office").first().click();
    },
  },
  schema: {
    theme: "dark",
    async steps(page) {
      await openShipments(page);
      await openTab(page, "Schema");
      await page.getByText("Missing in").first().waitFor();
    },
  },
};

const names = process.argv.slice(2);
for (const name of names) {
  if (!(name in SHOTS)) {
    console.error(`No screenshot named ${name}; there are: ${Object.keys(SHOTS).join(", ")}`);
    process.exit(1);
  }
}

const server = await createServer({
  root: ROOT,
  configFile: join(ROOT, "vite.config.ts"),
  logLevel: "warn",
  server: { host: "127.0.0.1", port: 1430, strictPort: false },
});
await server.listen();
const url = new URL("scripts/screenshots/index.html", server.resolvedUrls.local[0]).href;

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
mkdirSync(OUT, { recursive: true });

try {
  for (const name of names.length > 0 ? names : Object.keys(SHOTS)) {
    const { theme, steps } = SHOTS[name];
    // Same size, time zone and theme on every machine, so the images only change with the interface.
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      timezoneId: "Europe/London",
      locale: "en-GB",
    });
    page.on("console", (message) => {
      if (message.text().startsWith("[ipc]")) console.log(`  ${name}: ${message.text()}`);
    });
    page.on("pageerror", (error) => console.error(`  ${name}: ${error.message}`));
    await page.addInitScript(
      (settings) => Object.entries(settings).forEach(([key, value]) => localStorage.setItem(key, value)),
      { theme, sidebarWidth: "330" },
    );

    await page.goto(url);
    await item(page, "Saltmarsh Freight · staging").waitFor({ timeout: 60_000 });
    await steps(page);
    // Lets previews load and animations end, with the pointer (outside the page) and focus out of the way.
    await page.waitForTimeout(2000);
    await page.mouse.move(1400, 1180);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());

    const file = join(OUT, `${name}.png`);
    await page.screenshot({ path: file });
    console.log(`${name}: ${file}`);
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
}

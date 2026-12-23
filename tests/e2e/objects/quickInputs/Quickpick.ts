import type { Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";

/**
 * Object representing a VS Code {@link https://code.visualstudio.com/api/ux-guidelines/quick-picks quickpick}.
 */
export class Quickpick {
  constructor(public readonly page: Page) {}

  /** The main quickpick widget locator. */
  get locator(): Locator {
    return this.page.locator(".quick-input-widget");
  }

  /** The quickpick header container. */
  get header(): Locator {
    return this.locator.locator(".quick-input-header");
  }

  /**
   * Press Enter to confirm the current selection(s). This is mainly done with multi-select
   * quickpicks since clicking a single item in a regular quickpick will automatically confirm it.
   */
  async confirm(): Promise<void> {
    await this.locator.press("Enter");
  }

  /** Press Escape to cancel the input. */
  async cancel(): Promise<void> {
    await this.locator.press("Escape");
  }

  /** The quickpick input field where you can type to filter items. */
  get textInput(): Locator {
    return this.header.locator(
      ".quick-input-and-message .quick-input-filter .quick-input-box .monaco-findInput .monaco-inputbox .ibwrapper input.input",
    );
  }

  /** Get all quickpick items (rows). Use Playwright's filter methods to narrow down the selection. */
  get items(): Locator {
    return this.locator.locator(".monaco-list-row");
  }

  /**
   * Select a quickpick item by text, typing into the filter input to narrow the list first. With
   * `exact`, matches an item whose label is exactly `text` (not a substring) and asserts exactly
   * one matches before clicking, so a stale/prefix name can't silently select the wrong item.
   */
  async selectItemByText(text: string, options: { exact?: boolean } = {}): Promise<void> {
    await this.textInput.fill(text);
    // `hasText` is a substring match; `exact` instead requires a label that equals `text` so a
    // prefix/stale name (e.g. "env" against "env-2") resolves to 0 items and the guard below fires
    const filteredItems = options.exact
      ? this.items.filter({ has: this.page.getByText(text, { exact: true }) })
      : this.items.filter({ hasText: text });
    if (options.exact) {
      await expect(filteredItems).toHaveCount(1);
    }
    await filteredItems.first().click();
  }

  /**
   * Select the item labeled exactly `text` under the separator for `group` (e.g. a CCloud
   * environment name), for lists where the same label appears in more than one group. Asserts
   * exactly one match before clicking.
   */
  async selectItemInGroup(text: string, group: string): Promise<void> {
    // typing a filter hides every separator, so match against the unfiltered list
    let index: string | undefined;
    await expect
      .poll(
        async () => {
          const matches = await this.items.evaluateAll(findRowsInGroup, { text, group });
          index = matches[0];
          return matches.length;
        },
        { message: `one "${text}" item under the "${group}" separator` },
      )
      .toBe(1);
    // recheck the label so a list that changed since the poll fails instead of misclicking
    await this.items
      .and(this.page.locator(`[data-index="${index}"]`))
      .filter({ has: this.page.getByText(text, { exact: true }) })
      .click();
  }
}

/**
 * Runs in the page and returns the `data-index` of each row labeled `text` in `group`. A separator
 * ("<connection>: <group>", or just "<group>") is drawn only on its group's first row, so the last
 * one seen applies to the rows after it. Rows missing from the DOM (scrolled off) would break that,
 * so it returns nothing unless the rendered rows run from index 0 without gaps.
 */
function findRowsInGroup(
  rows: Element[],
  { text, group }: { text: string; group: string },
): string[] {
  const ordered = rows
    .map((row) => ({ row, index: Number(row.getAttribute("data-index")) }))
    .sort((a, b) => a.index - b.index);
  if (ordered.some(({ index }, position) => index !== position)) {
    return [];
  }
  const matches: string[] = [];
  let currentGroup = "";
  for (const { row, index } of ordered) {
    const separator = row.querySelector<HTMLElement>(".quick-input-list-separator");
    if (separator && separator.style.display !== "none" && separator.textContent) {
      currentGroup = separator.textContent.trim();
    }
    const label = row.querySelector(".label-name")?.textContent?.trim();
    const inGroup = currentGroup === group || currentGroup.endsWith(`: ${group}`);
    if (label === text && inGroup) {
      matches.push(String(index));
    }
  }
  return matches;
}

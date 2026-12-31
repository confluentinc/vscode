import type { Locator, Page } from "@playwright/test";

/** Object representing a VS Code text input box. */
export class InputBox {
  constructor(
    public readonly page: Page,
    /** Optional pattern to filter input boxes by their `title` text. */
    public readonly titlePattern?: string | RegExp,
    /** Other ways to identify an input box that has no `title`, or shares it with another one. */
    public readonly options: { placeholder?: string; prompt?: string } = {},
  ) {}

  /**
   * The main input box widget locator.
   *
   * VS Code shows every quickpick and input box in the same widget, so without a filter this also
   * matches whichever one was open before the expected input box.
   */
  get locator(): Locator {
    const { placeholder, prompt } = this.options;
    let locator = this.page.locator(".quick-input-widget");
    if (this.titlePattern) {
      locator = locator.filter({
        has: this.page.locator(".quick-input-title", { hasText: this.titlePattern }),
      });
    }
    if (placeholder) {
      locator = locator.filter({ has: this.page.getByPlaceholder(placeholder, { exact: true }) });
    }
    if (prompt) {
      locator = locator.filter({
        has: this.page.locator(".quick-input-message", { hasText: prompt }),
      });
    }
    return locator;
  }

  /** Get the input field within the input box. */
  get input(): Locator {
    return this.locator.locator("input");
  }

  /** Get validation message if present. */
  get validationMessage(): Locator {
    return this.locator.locator(".quick-input-message");
  }

  /** Press Enter to confirm the input. */
  async confirm(): Promise<void> {
    await this.locator.press("Enter");
  }

  /** Press Escape to cancel the input. */
  async cancel(): Promise<void> {
    await this.locator.press("Escape");
  }
}

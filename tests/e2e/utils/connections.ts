import type { ElectronApplication, Locator, Page, TestInfo } from "@playwright/test";
import { chromium, expect } from "@playwright/test";
import { stubMultipleDialogs } from "electron-playwright-helpers";
import { execFileSync } from "child_process";
import { readFile, unlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { URI_SCHEME } from "../constants";
import { Notification } from "../objects/notifications/Notification";
import { NotificationArea } from "../objects/notifications/NotificationArea";
import { InputBox } from "../objects/quickInputs/InputBox";
import { Quickpick } from "../objects/quickInputs/Quickpick";
import { ResourcesView } from "../objects/views/ResourcesView";
import { CCloudConnectionItem } from "../objects/views/viewItems/CCloudConnectionItem";
import { DirectConnectionItem } from "../objects/views/viewItems/DirectConnectionItem";
import { LocalConnectionItem } from "../objects/views/viewItems/LocalConnectionItem";
import type { DirectConnectionForm } from "../objects/webviews/DirectConnectionFormWebview";
import type { DirectConnectionOptions, LocalConnectionOptions } from "../types/connection";
import { executeVSCodeCommand } from "./commands";

export const CCLOUD_SIGNIN_URL_PATH = join(tmpdir(), "vscode-e2e-ccloud-signin-url.txt");
export const NOT_CONNECTED_TEXT = "(No connection)";

/**
 * The extension's default Docker socket (see `src/docker/configs.ts`). The `docker` CLI may use a
 * different one, based on its current context.
 */
const DOCKER_HOST =
  process.platform === "win32" ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock";

/**
 * Creates a CCloud connection by logging in to Confluent Cloud from the sidebar auth flow,
 * completing the OAuth flow in a browser, and handling the callback in the extension.
 *
 * @param page The Playwright {@link Page} instance
 * @param electronApp The Electron {@link ElectronApplication app} instance
 * @param username The username to authenticate with
 * @param password The password to authenticate with
 * @param testInfo {@link TestInfo} instance to attach screenshot for any failure during the browser-based auth flow
 */
export async function setupCCloudConnection(
  page: Page,
  electronApp: ElectronApplication,
  username: string,
  password: string,
  testInfo: TestInfo,
): Promise<CCloudConnectionItem> {
  // reset the CCloud sign-in file before the sign-in flow even starts so we don't use a stale URL
  try {
    await unlink(CCLOUD_SIGNIN_URL_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("Error deleting CCloud sign-in URL file:", error);
    }
  }

  const confirmButtonIndex = process.platform === "linux" ? 1 : 0;
  await stubMultipleDialogs(electronApp, [
    // Handles both auth dialogs:
    // 1. "Allow signing in with Confluent Cloud"
    // 2. "Permission to open the URL"
    {
      method: "showMessageBox",
      value: {
        response: confirmButtonIndex, // Simulates clicking "Allow"/"Open"
        checkboxChecked: false,
      },
    },
  ]);

  const resourcesView = new ResourcesView(page);
  const ccloudItem = new CCloudConnectionItem(page, resourcesView.confluentCloudItem);
  await expect(ccloudItem.locator).toContainText(NOT_CONNECTED_TEXT);
  await ccloudItem.clickSignIn();

  // the auth provider will write to this once it gets the CCloud sign-in URL from the sidecar
  let authUrl: string | null = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      authUrl = await readFile(CCLOUD_SIGNIN_URL_PATH, "utf-8");
      if (authUrl.trim()) {
        break;
      }
    } catch {
      // file doesn't exist yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!authUrl) {
    throw new Error(`Failed to load CCloud sign-in URL from ${CCLOUD_SIGNIN_URL_PATH}`);
  }

  // Handle the authentication flow through the browser in a separate context
  const browser = await chromium.launch(); // headless by default
  // NOTE: since we're using manual tracing for the main Electron app (see baseTest.ts), this
  // separate Chromium context won't be included in those traces, so we're capturing a screenshot
  // here to help diagnose any issues in the finally block below
  const context = await browser.newContext();
  const authPage = await context.newPage();
  try {
    // Navigate to the auth URL and wait for the page to be fully loaded
    await authPage.goto(authUrl, { waitUntil: "domcontentloaded" });
    // Additional wait to ensure page is interactive
    await authPage.waitForLoadState("domcontentloaded");
    // Wait for email input to be visible and ready
    await expect(authPage.locator("[name=email]")).toBeVisible();
    // Fill in credentials
    await authPage.locator("[name=email]").fill(username);
    await authPage.locator("[type=submit]").click();
    await authPage.locator("[name=password]").fill(password);
    await authPage.locator("[type=submit]").click();
    await expect(authPage.locator("text=Authentication Complete")).toBeVisible();
  } catch (error) {
    // capture a screenshot of the auth page, in whatever state it was in before the failed assertion
    const screenshotPath = join(tmpdir(), `ccloud-auth-failure-${Date.now()}.png`);
    await authPage.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    await testInfo
      .attach("ccloud-auth-failure.png", { path: screenshotPath, contentType: "image/png" })
      .catch(() => {});
  } finally {
    // Ensure browser resources are closed even if there's an error
    await authPage.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  // Unfortunately, the auth callback URI handling does not reliably work on all environments
  // we run these tests, so we have to work around it:
  // - when the E2E tests start via `gulp e2e`, we set the CONFLUENT_VSCODE_E2E_TESTING environment
  //  variable, which sets the CCLOUD_AUTH_CALLBACK_URI to an empty string, preventing the sidecar
  //  from using it (see https://github.com/confluentinc/ide-sidecar/blob/f302286ff0f7234581b07cef4ec978e33030617f/src/main/resources/templates/callback.html#L13-L16)
  // - since the URI is not automatically handled, we have to manually trigger the command
  //  that handles it and then provide the callback URI via an input box
  // NOTE: This is safe because handleAuthFlow() didn't throw any errors by this point, which means
  // we saw an "Authentication Complete" message in the browser, so the sidecar should have done its
  // own callback handling to update the CCloud connection to a fully authenticated state.
  await executeVSCodeCommand(page, "confluent.handleUri");
  const uriInputBox = new InputBox(page, undefined, {
    placeholder: `${URI_SCHEME}://confluentinc.vscode-confluent/path`,
  });
  await expect(uriInputBox.locator).toBeVisible();
  await uriInputBox.input.fill(
    `${URI_SCHEME}://confluentinc.vscode-confluent/authCallback?success=true`,
  );
  await uriInputBox.confirm();

  // Wait for the CCloud connection to load resources. If the sidecar's GraphQL query hits a 429
  // rate limit (common when multiple CI jobs share the same test org), the extension shows a
  // warning notification and returns no environments, so the tree item never expands. Detect this
  // early instead of waiting for the full test timeout.
  await expect(ccloudItem.locator).toBeVisible();

  // check for a 429 rate-limit warning before waiting for the connection status text to update
  let rateLimited = false;
  const notificationArea = new NotificationArea(page);
  const rateLimitWarning = notificationArea.warningNotifications.filter({
    hasText: /Exceeded rate limit/,
  });
  try {
    await expect(rateLimitWarning).not.toHaveCount(0, { timeout: 5_000 });
    // can't call testInfo.skip in here since it will be swallowed by the try/catch, so just flag it
    rateLimited = true;
  } catch {
    // no rate-limit warning seen after 5 seconds
  }
  if (rateLimited) {
    // use testInfo.skip so Playwright doesn't retry the test, which would just make things worse
    // by causing more 429s across retries
    testInfo.skip(true, "CCloud sign-in hit rate limiting (HTTP 429).");
  }

  await expect(ccloudItem.locator).not.toContainText(NOT_CONNECTED_TEXT);
  await expect(ccloudItem.locator).toHaveAttribute("aria-expanded", "true");
  return ccloudItem;
}

/** Creates a direct connection and expands it in the Resources view. */
export async function setupDirectConnection(
  page: Page,
  options: DirectConnectionOptions,
  expectError = false,
): Promise<DirectConnectionItem> {
  const resourcesView = new ResourcesView(page);

  const connectionForm: DirectConnectionForm = await resourcesView.addNewConnectionManually();

  const connectionName = options.name ?? "Playwright";
  await connectionForm.fillConnectionName(connectionName);

  if (options.formConnectionType) {
    await connectionForm.selectConnectionType(options.formConnectionType);
  }

  const { kafkaConfig, schemaRegistryConfig } = options;
  if (!(kafkaConfig || schemaRegistryConfig)) {
    throw new Error("No configs set - `kafkaConfig` or `schemaRegistryConfig` must be provided");
  }
  if (kafkaConfig) {
    await connectionForm.fillKafkaBootstrapServers(kafkaConfig.bootstrapServers);
    await connectionForm.selectKafkaAuthType(kafkaConfig.authType);
    await connectionForm.fillKafkaCredentials(kafkaConfig.credentials);
  }
  if (schemaRegistryConfig) {
    await connectionForm.fillSchemaRegistryUri(schemaRegistryConfig.uri);
    await connectionForm.selectSchemaRegistryAuthType(schemaRegistryConfig.authType);
    await connectionForm.fillSchemaRegistryCredentials(schemaRegistryConfig.credentials);
  }

  await connectionForm.testButton.click();
  const status = expectError ? connectionForm.errorMessage : connectionForm.successMessage;
  await expect(status).not.toHaveCount(0);
  await connectionForm.saveButton.click();

  // make sure we see the notification indicating the connection was created
  const notificationArea = new NotificationArea(page);
  const notifications: Locator = notificationArea.infoNotifications.filter({
    hasText: "New Connection Created",
  });
  await expect(notifications).toHaveCount(1);
  const notification = new Notification(page, notifications.first());
  await notification.dismiss();
  // don't wait for the "Waiting for <connection> to be usable..." progress notification since
  // it may disappear quickly

  // wait for the Resources view to refresh and show the new direct connection
  await expect(resourcesView.directConnections).not.toHaveCount(0);
  const connectionItem = new DirectConnectionItem(
    page,
    resourcesView.directConnections.filter({ hasText: connectionName }).first(),
  );
  await expect(connectionItem.label).toHaveText(connectionName);

  if (expectError) {
    // invalid configurations won't be expandable at all
    await expect(connectionItem.locator).not.toHaveAttribute("aria-expanded");
  } else {
    // direct connections are collapsed by default in the old Resources view, but expanded in the
    // new Resources view
    if ((await connectionItem.locator.getAttribute("aria-expanded")) === "false") {
      await connectionItem.locator.click();
    }
    await expect(connectionItem.locator).toHaveAttribute("aria-expanded", "true");
  }

  return connectionItem;
}

/** Starts local resources (Kafka, Schema Registry) through the Resources view. */
export async function setupLocalConnection(
  page: Page,
  options: LocalConnectionOptions,
): Promise<LocalConnectionItem> {
  const resourcesView = new ResourcesView(page);
  await expect(resourcesView.localItem).toBeVisible();

  const localItem = new LocalConnectionItem(page, resourcesView.localItem);
  // the local item looks the same when nothing is running as it does before the extension has found
  // the running containers, so ask Docker instead of checking the item
  if (isLocalKafkaContainerRunning()) {
    await expect(localItem.locator).toHaveAttribute("aria-expanded", "true");
    await expect(resourcesView.localKafkaClusters).not.toHaveCount(0);

    if (options.schemaRegistry) {
      try {
        // use a short check here to see if local SR is already running; the longer timeout is only
        // used when starting fresh within setupLocalSchemaRegistry()
        await expect(resourcesView.localSchemaRegistries).not.toHaveCount(0, { timeout: 3000 });
      } catch {
        // start the SR container if it isn't running
        return await setupLocalSchemaRegistry(page);
      }
    }
    return localItem;
  }

  // not running, start fresh
  let result: LocalConnectionItem = await setupLocalKafka(page);
  if (options.schemaRegistry) {
    result = await setupLocalSchemaRegistry(page);
  }
  return result;
}

/** Whether Docker is running a Kafka broker container that was created by the extension. */
function isLocalKafkaContainerRunning(): boolean {
  const names = execFileSync(
    "docker",
    [
      "--host",
      DOCKER_HOST,
      "ps",
      "--filter",
      "name=vscode-confluent-local-broker",
      "--format",
      "{{.Names}}",
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  return names.trim().length > 0;
}

export async function setupLocalKafka(page: Page) {
  const resourcesView = new ResourcesView(page);
  await expect(resourcesView.localItem).toBeVisible();

  const localItem = new LocalConnectionItem(page, resourcesView.localItem);
  await localItem.clickStartResources();

  // multi-select quickpick to select which resources to start
  const containerQuickpick = new Quickpick(page, "Local Resources to Start");
  await expect(containerQuickpick.locator).toBeVisible();
  // local Kafka should be checked by default - if not, we'll fail the expect below
  await containerQuickpick.confirm();

  // if we're creating containers instead of just starting them, we'll need to provide a number of
  // Kafka broker containers to start
  const notificationArea = new NotificationArea(page);
  const progressNotifications: Locator = notificationArea.progressNotifications.filter({
    hasText: "Preparing for broker container creation",
  });
  try {
    await expect(progressNotifications).toHaveCount(1, { timeout: 5000 });
    // wait up to 5s for the broker input to appear, then accept the default if present
    const brokerInput = new InputBox(page, "Start Confluent Local");
    await expect(brokerInput.locator).toBeVisible({ timeout: 5000 });
    await brokerInput.confirm(); // accept the default of 1 broker/container
  } catch {
    // broker input did not appear within 5s — continue without confirming
  }

  await expect(localItem.locator).toHaveAttribute("aria-expanded", "true");
  await expect(resourcesView.localKafkaClusters).not.toHaveCount(0);
  return localItem;
}

export async function setupLocalSchemaRegistry(page: Page) {
  const resourcesView = new ResourcesView(page);
  await expect(resourcesView.localItem).toBeVisible();

  const localItem = new LocalConnectionItem(page, resourcesView.localItem);
  await localItem.clickStartResources();

  // multi-select quickpick to select which resources to start
  const containerQuickpick = new Quickpick(page, "Local Resources to Start");
  await expect(containerQuickpick.locator).toBeVisible();
  await containerQuickpick.selectItemByText("Schema Registry");
  await containerQuickpick.confirm();

  await expect(localItem.locator).toHaveAttribute("aria-expanded", "true");
  // local SR requires local Kafka, so we should always see local Kafka appear
  await expect(resourcesView.localKafkaClusters).not.toHaveCount(0);
  await expect(resourcesView.localSchemaRegistries).not.toHaveCount(0, { timeout: 60_000 });
  return localItem;
}

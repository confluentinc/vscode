import * as vscode from "vscode";
import { registerCommandWithLogging } from ".";
import {
  getCatalogDatabaseFromMetadata,
  getSnapshotModeFromMetadata,
} from "../codelens/flinkSqlProvider";
import {
  FLINKSTATEMENT_URI_SCHEME,
  FlinkStatementDocumentProvider,
} from "../documentProviders/flinkStatement";
import { udfsChanged } from "../emitters";
import { extractResponseBody, isResponseError, logError } from "../errors";
import { FLINK_SQL_FILE_EXTENSIONS, FLINK_SQL_LANGUAGE_ID } from "../flinkSql/constants";
import type { IFlinkStatementSubmitParameters } from "../flinkSql/statementUtils";
import {
  determineFlinkStatementName,
  isFromFlinkWorkspace,
  submitFlinkStatement,
  waitForResultsFetchable,
  waitForStatementCompletion,
} from "../flinkSql/statementUtils";
import { CCloudResourceLoader } from "../loaders";
import { Logger } from "../logging";
import { CCloudFlinkComputePool } from "../models/flinkComputePool";
import { FlinkStatement, Phase } from "../models/flinkStatement";
import type { CCloudFlinkDbKafkaCluster } from "../models/kafkaCluster";
import { CCloudKafkaCluster } from "../models/kafkaCluster";
import { showErrorNotificationWithButtons } from "../notifications";
import { flinkComputePoolQuickPick } from "../quickpicks/flinkComputePools";
import { flinkDatabaseQuickpick } from "../quickpicks/kafkaClusters";
import { uriQuickpick } from "../quickpicks/uris";
import { hasCCloudAuthSession } from "../sidecar/connections/ccloud";
import { sidecarTimeoutMessage, timedOutWaitingFor } from "../sidecar/errors";
import { UriMetadataKeys } from "../storage/constants";
import { ResourceManager } from "../storage/resourceManager";
import type { UriMetadata } from "../storage/types";
import { UserEvent, logUsage } from "../telemetry/events";
import { getEditorOrFileContents } from "../utils/file";
import { RequestTimeoutError } from "../utils/timing";
import { FlinkStatementsViewProvider } from "../viewProviders/flinkStatements";
import { confirmActionOnStatement, openFlinkStatementResultsView } from "./utils/statements";

const logger = new Logger("commands.flinkStatements");

/** View the SQL statement portion of a FlinkStatement in a read-only document. */
export async function viewStatementSqlCommand(statement: FlinkStatement): Promise<void> {
  if (!statement) {
    logger.error("viewStatementSqlCommand", "statement is undefined");
    return;
  }

  if (!(statement instanceof FlinkStatement)) {
    logger.error("viewStatementSqlCommand", "statement is not an instance of FlinkStatement");
    return;
  }

  if (!statement.computePoolId) {
    logger.error("viewStatementSqlCommand", "statement has no computePoolId");
    return;
  }

  const uri = FlinkStatementDocumentProvider.getStatementDocumentUri(statement);

  const loader = CCloudResourceLoader.getInstance();
  const pool = await loader.getFlinkComputePool(statement.computePoolId);
  if (!pool) {
    logger.error(
      "viewStatementSqlCommand",
      `Could not find compute pool with ID ${statement.computePoolId}`,
    );
    return;
  }

  const metadata: UriMetadata = {
    [UriMetadataKeys.FLINK_COMPUTE_POOL_ID]: statement.computePoolId,
    // we don't have the catalog ID at this point
    [UriMetadataKeys.FLINK_CATALOG_NAME]: statement.catalog,
    // ...nor do we have the database ID
    [UriMetadataKeys.FLINK_DATABASE_NAME]: statement.database,
  };
  const { catalog, database } = await getCatalogDatabaseFromMetadata(metadata, pool);
  const updatedMetadata: UriMetadata = { ...metadata };
  if (catalog && database) {
    // update the URI metadata with the resolved catalog/database IDs and store it for the URI
    updatedMetadata[UriMetadataKeys.FLINK_CATALOG_ID] = catalog.id;
    updatedMetadata[UriMetadataKeys.FLINK_DATABASE_ID] = database.id;
  }
  const rm = ResourceManager.getInstance();
  await rm.setUriMetadata(uri, updatedMetadata);

  const doc = await vscode.workspace.openTextDocument(uri);
  vscode.languages.setTextDocumentLanguage(doc, FLINK_SQL_LANGUAGE_ID);
  await vscode.window.showTextDocument(doc, { preview: false });
}

/**
 * Submit a Flink statement to a Flink cluster.
 *
 * The flow of the command is as follows:
 *  1) (If no `uri` is passed): show a quickpick to **choose a Flink SQL document**,
 *     preferring the current foreground editor
 *  2) Create **statement name** (auto-generated from template pattern, but user can override)
 *  3) (If no `pool` is passed): show a quickpick to **choose a Flink compute pool** to send the statement
 *  4) (if no `database` is passed): show a quickpick to **choose a database** (Kafka cluster) to
 *     submit along with the **catalog name** (the environment, inferable from the chosen database).
 *  5) Submit!
 *  6) Show error notification for any submission errors.
 *  7) Refresh the statements view if the view is focused on the chosen compute pool.
 *  8) If the statement is viewable, wait for it to be in the RUNNING phase and show results.
 */
export async function submitFlinkStatementCommand(
  uri?: vscode.Uri,
  pool?: CCloudFlinkComputePool,
  database?: CCloudKafkaCluster,
): Promise<void> {
  const funcLogger = logger.withCallpoint("submitFlinkStatementCommand");

  // 1. Choose the document with the SQL to submit
  const uriSchemes = ["file", "untitled", FLINKSTATEMENT_URI_SCHEME];
  const languageIds = ["plaintext", FLINK_SQL_LANGUAGE_ID, "sql"];
  const fileFilters = {
    "FlinkSQL files": [...FLINK_SQL_FILE_EXTENSIONS, ".sql"],
  };
  const validUriProvided: boolean = uri instanceof vscode.Uri && uriSchemes.includes(uri.scheme);
  const statementBodyUri: vscode.Uri | undefined = validUriProvided
    ? uri
    : await uriQuickpick(uriSchemes, languageIds, fileFilters);
  if (!statementBodyUri) {
    funcLogger.debug("User canceled the URI quickpick");
    return;
  }

  const document = await getEditorOrFileContents(statementBodyUri);
  const statement = document.content;
  const uriMetadata = await ResourceManager.getInstance().getUriMetadata(statementBodyUri);
  const snapshotMode = getSnapshotModeFromMetadata(uriMetadata);

  // 2. Choose the statement name
  const statementName = await determineFlinkStatementName();

  // 3. Choose the Flink cluster to send to
  const computePool: CCloudFlinkComputePool | undefined =
    pool instanceof CCloudFlinkComputePool ? pool : await flinkComputePoolQuickPick();
  if (!computePool) {
    funcLogger.debug("User canceled the compute pool quickpick");
    return;
  }

  // 4. Choose the current / default database for the expression to be evaluated against.
  // (a kafka cluster in the same provider/region as the compute pool)
  let currentDatabaseKafkaCluster: CCloudFlinkDbKafkaCluster | undefined;

  if (
    !(
      database instanceof CCloudKafkaCluster &&
      database.isFlinkable() &&
      database.isSameEnvCloudRegion(computePool)
    )
  ) {
    // Provided param wasn't valid, so have to show the quickpick.
    currentDatabaseKafkaCluster = await flinkDatabaseQuickpick(computePool);
    if (!currentDatabaseKafkaCluster) {
      funcLogger.debug("User canceled the default database quickpick");
      return;
    }
  } else {
    // Good to go, caller provided a valid database for this compute pool.
    currentDatabaseKafkaCluster = database;
  }

  const currentDatabase = currentDatabaseKafkaCluster.name;

  // a timeout only leaves the outcome unknown while creating the statement, not while waiting on it
  let statementCreated = false;
  try {
    // 5. Gotta grab the organization ID to submit as.
    const ccloudLoader = CCloudResourceLoader.getInstance();
    const organization = await ccloudLoader.getOrganization();
    if (!organization) {
      // This should never happen, as the user can't pick a compute pool
      // if they're not connected to CCloud.
      funcLogger.error("Could not determine current CCloud organization");
      await showErrorNotificationWithButtons("Not connected to Confluent Cloud");
      return;
    }

    // 5. Prep to submit, submit.
    const submission: IFlinkStatementSubmitParameters = {
      statement,
      statementName,
      computePool,
      organizationId: organization.id,
      hidden: false, // Do not create a hidden statement, the user authored it.
      properties: currentDatabaseKafkaCluster.toFlinkSpecProperties(),
      snapshotMode,
    };

    const newStatement = await submitFlinkStatement(submission);
    statementCreated = true;

    if (newStatement.status.phase === Phase.FAILED) {
      // Immediate failure of the statement. User gave us something
      // bad, like perhaps a bad table / column name, etc..

      logUsage(UserEvent.FlinkStatementAction, {
        action: "submit_failure",
        compute_pool_id: computePool.id,
        failure_reason: newStatement.status.detail,
        from_flink_workspace: isFromFlinkWorkspace(uriMetadata),
        snapshot_mode: snapshotMode,
      });

      // limit the error message content so the notification isn't hidden automatically
      await showErrorNotificationWithButtons(
        `Error submitting statement: ${newStatement.status.detail?.slice(0, 500)}`,
      );
      return;
    }

    logUsage(UserEvent.FlinkStatementAction, {
      action: "submit_success",
      sql_kind: newStatement.sqlKind,
      compute_pool_id: computePool.id,
      from_flink_workspace: isFromFlinkWorkspace(uriMetadata),
      snapshot_mode: snapshotMode,
    });

    // Refresh the statements view onto the compute pool in question,
    // which will then show the new statement.

    // Focus the new statement in the view.
    const statementsView = FlinkStatementsViewProvider.getInstance();

    // Cause the view to refresh on the compute pool in question,
    // and then focus the new statement. Statement will probably be in 'Pending' state.
    await statementsView.setParentResource(computePool);
    // (Will wait for the refresh to complete.)
    await statementsView.focus(newStatement.id);

    // Wait for the statement to start running, then open the results view.
    // Show a progress indicator over the Flink Statements view while we wait.
    await statementsView.withProgress(`Submitting statement ${newStatement.name}`, async () => {
      await handleStatementSubmission(newStatement, currentDatabaseKafkaCluster);
    });

    // Refresh the statements view again to show the new state of the statement.
    // (This is a whole empty + reload of view data, so have to wait until it's done.
    //  before we can focus our new statement.)
    await statementsView.refresh();
    // Focus again, but don't need to wait for it.
    void statementsView.focus(newStatement.id);
  } catch (err) {
    const timeoutMessage = statementCreated ? undefined : await submitTimeoutMessage(err);
    if (timeoutMessage) {
      // creating a statement isn't idempotent, so a timeout leaves it unknown whether it exists;
      // timeouts are expected during network trouble, so they're logged but not sent to Sentry
      logError(err, `Submit Flink statement "${statementName}" to ${computePool.id} timed out`);
      logUsage(UserEvent.FlinkStatementAction, {
        action: "submit_timeout",
        compute_pool_id: computePool.id,
        from_flink_workspace: isFromFlinkWorkspace(uriMetadata),
        snapshot_mode: snapshotMode,
      });
      await showErrorNotificationWithButtons(
        `${timeoutMessage}. Statement "${statementName}" may still have been created, so check the Flink Statements view before submitting it again.`,
      );
    } else if (isResponseError(err) && err.response.status === 400) {
      // Usually a bad SQL statement.
      // The error string should be JSON, have 'errors' as an array of objs with 'details' human readable messages.
      const objFromResponse = await extractResponseBody(err);
      let errorMessages: string;
      if (objFromResponse && typeof objFromResponse === "object" && "errors" in objFromResponse) {
        const responseErrors: { errors: [{ detail: string }] } = objFromResponse;
        logger.error(JSON.stringify(responseErrors, null, 2));
        errorMessages = responseErrors.errors.map((e: { detail: string }) => e.detail).join("\n");
      } else {
        // will be the raw error string. Wacky we couldn't parse it. Flink backend change?
        errorMessages = objFromResponse;

        // Log in Sentry and logger (we invite the user to open logs / file issue in
        // showErrorNotificationWithButtons(), so good for them to see this in the logs.)
        logError(err, `Unparseable 400 response submitting statement: ${errorMessages}`, {
          extra: {
            errorMessages,
            statementLength: statement.length,
            computePoolId: computePool.id,
            currentDatabase,
            statementName,
          },
        });
      }
      await showErrorNotificationWithButtons(`Error submitting statement: ${errorMessages}`);
    } else {
      // wasn't a 400 ResponseError. So who knows? We don't expect this to happen.
      logError(err, "Submit Flink statement unexpected error", {
        extra: {
          statementLength: statement.length,
          computePoolId: computePool.id,
          currentDatabase,
          statementName,
        },
      });
      await showErrorNotificationWithButtons(`Error submitting statement: ${err}`);
    }
  }
}

/**
 * A readable message when submitting a statement timed out, either at the sidecar (its 504 names
 * the Flink host) or at our own client timeout, or `undefined` for any other failure.
 */
async function submitTimeoutMessage(err: unknown): Promise<string | undefined> {
  if (isResponseError(err)) {
    // an unreadable body still gets the fallback message for a 504
    const body = await extractResponseBody(err).catch(() => undefined);
    return sidecarTimeoutMessage(err.response.status, body, "Confluent Cloud");
  }
  if (err instanceof RequestTimeoutError) {
    return timedOutWaitingFor("Confluent Cloud");
  }
  return undefined;
}

/**
 * After a statement is submitted, wait for it to be running and then show results.
 *
 * If the statement is not in a state where results can be shown, this is a no-op.
 *
 * If the statement is a CREATE FUNCTION statement, fire the `udfsChanged` emitter
 * when the statement completes successfully.
 *
 * @param statement - The Flink statement that was just submitted.
 * @param database - The database (Kafka cluster) the statement was submitted against.
 */
export async function handleStatementSubmission(
  statement: FlinkStatement,
  database: CCloudFlinkDbKafkaCluster,
): Promise<void> {
  // always try to show results
  await waitForResultsFetchable(statement);
  await openFlinkStatementResultsView(statement);

  // if we're registering a UDF, inform any listeners (e.g. Flink Databases view)
  if (statement?.status.traits?.sql_kind === "CREATE_FUNCTION") {
    const completedStatement = await waitForStatementCompletion(statement);
    if (completedStatement.status.phase === Phase.COMPLETED) {
      udfsChanged.fire(database);
    }
  }
}

export async function deleteFlinkStatementCommand(statement: FlinkStatement): Promise<void> {
  if (!statement || !(statement instanceof FlinkStatement)) {
    logger.error("deleteFlinkStatementCommand", "statement is invalid");
    return;
  }

  // Stoppable statements should not have been offered the delete option.
  // But be defensive.
  if (statement.stoppable) {
    logger.error(
      "deleteFlinkStatementCommand",
      `statement ${statement.id} is not in a deletable state (${statement.status.phase})`,
    );
    await showErrorNotificationWithButtons(
      `Statement ${statement.name} is not in a deletable state (${statement.status.phase})`,
    );
    return;
  }

  if (!(await confirmActionOnStatement("delete", statement))) {
    logger.debug("User canceled deleting statement");
    return;
  }

  const ccloudLoader = CCloudResourceLoader.getInstance();

  try {
    await ccloudLoader.deleteFlinkStatement(statement);
  } catch (err) {
    logger.error("deleteFlinkStatementCommand", `Error deleting statement: ${err}`);
    await showErrorNotificationWithButtons(`Error deleting statement: ${err}`);
    return;
  }

  // Show a notification that the statement was deleted.
  void vscode.window.showInformationMessage(`Deleted statement ${statement.name}`);
}

export async function stopFlinkStatementCommand(statement: FlinkStatement): Promise<void> {
  // Should not happen, just be defensive.
  if (!statement || !(statement instanceof FlinkStatement)) {
    logger.error("stopFlinkStatementCommand", "statement is invalid");
    return;
  }

  // Should not happen either if context menu is properly gated.
  if (!statement.stoppable) {
    logger.error(
      "stopFlinkStatementCommand",
      `statement ${statement.id} is not in a stoppable state (${statement.status.phase})`,
    );
    await showErrorNotificationWithButtons(
      `Statement ${statement.name} is not in a stoppable state (${statement.status.phase})`,
    );
    return;
  }

  if (!(await confirmActionOnStatement("stop", statement))) {
    logger.debug("User canceled stopping statement");
    return;
  }

  const ccloudLoader = CCloudResourceLoader.getInstance();

  try {
    await ccloudLoader.stopFlinkStatement(statement);
  } catch (err) {
    logger.error("stopFlinkStatementCommand", `Error stopping statement: ${err}`);
    await showErrorNotificationWithButtons(`Error stopping statement: ${err}`);
    return;
  }

  // Show a notification that the statement was stopped.
  void vscode.window.showInformationMessage(`Stopped statement ${statement.name}`);
}

/** Open a new `flinksql` document and optionally set its compute pool ID metadata. */
export async function openNewSqlDocumentCommand(
  item?: CCloudFlinkComputePool | FlinkStatement,
): Promise<void> {
  let computePool: CCloudFlinkComputePool | undefined;
  if (item instanceof CCloudFlinkComputePool) {
    // user right-clicked a compute pool from the Resources view
    computePool = item;
  } else if (item instanceof FlinkStatement) {
    // statement was selected when user clicked the nav action in the Flink Statements view
    const loader = CCloudResourceLoader.getInstance();
    computePool = await loader.getFlinkComputePool(item.computePoolId!);
  } else if (hasCCloudAuthSession()) {
    // invoked from the Flink Statements view nav action (and nothing was selected) or from the
    // command palette
    const statementsProvider = FlinkStatementsViewProvider.getInstance();
    computePool = statementsProvider.computePool ?? (await flinkComputePoolQuickPick());
  }

  const document: vscode.TextDocument = await vscode.workspace.openTextDocument({
    language: FLINK_SQL_LANGUAGE_ID,
    content:
      "-- Add your Flink SQL below\n-- (see https://docs.confluent.io/cloud/current/flink/reference/sql-syntax.html#flink-sql-syntax)",
  });
  if (computePool) {
    // only set the pool ID metadata and leave catalog/database selection to the user or their
    // default settings
    await ResourceManager.getInstance().setUriMetadata(document.uri, {
      [UriMetadataKeys.FLINK_COMPUTE_POOL_ID]: computePool.id,
    });
  }
  await vscode.window.showTextDocument(document, {
    preview: false,
  });
}

export function registerFlinkStatementCommands(): vscode.Disposable[] {
  return [
    registerCommandWithLogging("confluent.statements.viewstatementsql", viewStatementSqlCommand),
    registerCommandWithLogging("confluent.statements.create", submitFlinkStatementCommand),
    // Different naming scheme due to legacy telemetry reasons.
    registerCommandWithLogging("confluent.flinkStatementResults", openFlinkStatementResultsView),
    registerCommandWithLogging("confluent.statements.delete", deleteFlinkStatementCommand),
    registerCommandWithLogging("confluent.statements.stop", stopFlinkStatementCommand),
    registerCommandWithLogging("confluent.statements.openNewDocument", openNewSqlDocumentCommand),
  ];
}

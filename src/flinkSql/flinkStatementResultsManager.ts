import type { Scope, Signal } from "inertial";
import * as vscode from "vscode";
import type {
  GetSqlv1StatementResult200Response,
  SqlV1ResultSchema,
  SqlV1StatementResultResults,
  StatementResultsSqlV1Api,
  StatementsSqlV1Api,
} from "../clients/flinkSql";
import { FetchError } from "../clients/flinkSql";
import { showJsonPreview } from "../documentProviders/message";
import {
  extractResponseBody,
  isResponseError,
  isResponseErrorWithStatus,
  isTransientResponseError,
  logError,
} from "../errors";
import { CCloudResourceLoader } from "../loaders/ccloudResourceLoader";
import { Logger } from "../logging";
import type { FlinkStatement } from "../models/flinkStatement";
import {
  FlinkSnapshotMode,
  flinkSnapshotModeDescription,
  flinkSnapshotModeLabel,
} from "../models/flinkStatement";
import { showErrorNotificationWithButtons } from "../notifications";
import type { SidecarHandle } from "../sidecar";
import { hasCCloudAuthSession } from "../sidecar/connections/ccloud";
import {
  CCloudReconnectTimeoutError,
  SidecarRequestTimeoutError,
  sidecarTimeoutMessage,
} from "../sidecar/errors";
import type { ViewMode } from "./flinkStatementResultColumns";
import type { StatementResultsRow } from "./flinkStatementResults";
import { parseResults } from "./flinkStatementResults";
import { extractPageToken } from "./utils";
import { retryWithBackoff } from "../utils/timing";
import { estimateJsonBytes } from "../utils/bytes";
import type { SqlV1StatementWarning } from "../clients/flinkSql";

const logger = new Logger("flink-statement-results");

/** Attempts allowed while the statement's results are still being prepared (HTTP 409). */
const MAX_CONFLICT_RETRIES = 60;
/** Constant delay between 409 attempts. */
const CONFLICT_BACKOFF_MS = 500;
/** Retries allowed per transient response, on top of the initial attempt. */
const MAX_TRANSIENT_RETRIES = 4;
/**
 * Ceiling on the transient backoff, and the longest `Retry-After` the viewer will wait out before
 * reporting the error instead.
 */
const TRANSIENT_BACKOFF_CAP_MS = 30_000;
/**
 * No transient retry starts after this long, so a fetch that keeps failing gives up in about a
 * minute. A sidecar proxy timeout uses up the budget on its own, so it isn't retried.
 */
export const TRANSIENT_RETRY_DEADLINE_MS = 60_000;

export type ResultCount = { total: number; filter: number | null };
export type StreamState = "running" | "completed";

/**
 * Statement facts the results viewer renders in its header and progress banner. Dates cross the
 * webview boundary as epoch millis so the webview can both format them and do timer arithmetic
 * without reparsing strings.
 */
export type StatementMeta = {
  name: string;
  status: string;
  /** When the statement was submitted. Start of the elapsed-time clock. */
  startTimeMillis: number | null;
  /** When the statement reached a terminal phase, if it has gotten there yet. */
  endTimeMillis: number | null;
  /**
   * Wall-clock duration from submission to terminal phase, including time spent PENDING — the
   * elapsed time the user actually waited. Null while the statement is still going.
   */
  totalDurationMillis: number | null;
  /**
   * CCloud's own execution time as an ISO 8601 duration, measured from PENDING -> RUNNING onward, so
   * it excludes queue time and reads shorter than {@link totalDurationMillis}.
   */
  executionDuration: string | null;
  /**
   * Estimated bytes of result rows this viewer has fetched. Not the size of the statement's full
   * result set, which CCloud does not report.
   */
  fetchedBytes: number;
  /**
   * Execution mode label — "Snapshot" or "Streaming" — worded the same as the Flink SQL document's
   * CodeLens toggle. Labeled here rather than in the webview so the wording lives in one place and
   * the webview doesn't have to import the vscode-coupled statement model.
   */
  modeLabel: string;
  /** One-line explanation of the execution mode, for the mode chip's hover text. */
  modeDescription: string;
  /** Whether this is a bounded snapshot query, which yields no rows until it finishes. */
  isSnapshotMode: boolean;
  isTerminal: boolean;
  detail: string | null;
  failed: boolean;
  stoppable: boolean;
  areResultsViewable: boolean;
  possiblyViewable: boolean;
  isForeground: boolean;
  warnings: SqlV1StatementWarning[];
};

export type MessageType =
  | "GetResults"
  | "GetResultsCount"
  | "GetSchema"
  | "GetStreamState"
  | "GetSearchQuery"
  | "GetSearchSource"
  | "GetStreamError"
  | "PreviewResult"
  | "PreviewAllResults"
  | "Search"
  | "SetVisibleColumns"
  | "GetStatementMeta"
  | "StopStatement"
  | "ViewStatementSource"
  | "SetViewMode"
  | "GetViewMode";

// Define the post function type based on the overloads
export type PostFunction = {
  (type: "GetStreamState", body: { timestamp?: number }): Promise<StreamState>;
  (type: "GetSearchQuery", body: { timestamp?: number }): Promise<string>;
  (type: "GetSearchSource", body: { timestamp?: number }): Promise<string | null>;
  (type: "GetStreamError", body: { timestamp?: number }): Promise<{ message: string } | null>;
  (
    type: "GetResults",
    body: { page: number; pageSize: number; timestamp?: number },
  ): Promise<{ results: any[] }>;
  (type: "GetResultsCount", body: { timestamp?: number }): Promise<ResultCount>;
  (type: "GetSchema", body: { timestamp?: number }): Promise<SqlV1ResultSchema>;
  (
    type: "PreviewResult",
    body: { result: Record<string, any>; timestamp?: number },
  ): Promise<{
    filename: string;
    result: any;
  }>;
  (
    type: "PreviewAllResults",
    body: { timestamp?: number },
  ): Promise<{
    filename: string;
    result: any;
  }>;
  (type: "Search", body: { search: string | null; timestamp?: number }): Promise<null>;
  (
    type: "SetVisibleColumns",
    body: { visibleColumns: string[] | null; timestamp?: number },
  ): Promise<null>;
  (type: "GetStatementMeta", body: { timestamp?: number }): Promise<StatementMeta>;
  (type: "StopStatement", body: { timestamp?: number }): Promise<null>;
  (type: "ViewStatementSource", body: { timestamp?: number }): Promise<null>;
  (type: "SetViewMode", body: { viewMode: ViewMode; timestamp?: number }): Promise<null>;
  (type: "GetViewMode", body: { timestamp?: number }): Promise<ViewMode>;
};

/**
 * Manages the state and data fetching for Flink statement results.
 * This class handles polling for results, state management, and data transformation,
 * but does not directly manage the webview panel display.
 *
 * @param os - Observable scope for managing reactive state and cleanup
 * @param statement - The Flink statement to fetch results for
 * @param service - API service for fetching statement results
 * @param schedule - Scheduler to use for issuing API calls
 * @param notifyUI - Callback to notify UI of state changes
 * @param resultLimit - Maximum number of results to fetch
 */
export class FlinkStatementResultsManager {
  /**
   * Signal containing a map of processed or changelog-compressed results,
   * where each key is a unique identifier for the row and the value is the row data.
   * The row data value is a {@link Map} of column names to their respective data value (represented as `any`).
   */
  private readonly _results: Signal<Map<string, Map<string, any>>>;
  /**
   * Signal containing the raw statement results as received from the API, before any processing or transformation.
   * This represents a changelog stream where each result represents a change to the data rather than just the current state.
   * This is used in changelog view mode to show the history of changes, while table view mode uses the processed {@link _results}.
   */
  private readonly _rawResults: Signal<StatementResultsRow[]>;
  private readonly _state: Signal<StreamState>;
  private readonly _moreResults: Signal<boolean>;
  private readonly _latestResult: Signal<GetSqlv1StatementResult200Response | null>;
  private readonly _latestError: Signal<{ message: string } | null>;
  private readonly _isResultsFull: Signal<boolean>;
  /**
   * Running total of the estimated bytes of result rows fetched so far. Client-side accounting:
   * CCloud exposes no server-side result-set size, so this describes what this viewer has pulled
   * down, not how large the statement's full result set is.
   */
  private readonly _fetchedBytes: Signal<number>;
  private _pollingInterval: NodeJS.Timeout | undefined;
  private readonly _getResultsAbortController: AbortController;
  /** Filter by substring text query. */
  private readonly _searchQuery: Signal<string | null>;
  private readonly _visibleColumns: Signal<string[] | null>;
  private readonly _filteredResults: Signal<any[]>;
  private _fetchCount = 0;
  private _statementRefreshInterval: NodeJS.Timeout | undefined;
  private _statementRefreshInFlight = false;
  private _statementRefreshFailing = false;
  private readonly _viewMode: Signal<ViewMode>;

  private readonly _flinkStatementResultsSqlApi: StatementResultsSqlV1Api;
  private readonly _flinkStatementsSqlApi: StatementsSqlV1Api;

  private _fetchResultsLocked = false;

  constructor(
    private os: Scope,
    private statement: FlinkStatement,
    private sidecar: SidecarHandle,
    private notifyUI: () => void,
    private resultLimit: number,
    private resultsPollingIntervalMs: number = 800,
    private statementRefreshIntervalMs: number = 2000,
    private readonly resourceLoader: CCloudResourceLoader = CCloudResourceLoader.getInstance(),
  ) {
    this._results = os.signal(new Map<string, any>());
    this._rawResults = os.signal<any[]>([]);
    this._state = os.signal<StreamState>("running");
    this._moreResults = os.signal(true);
    this._latestResult = os.signal<GetSqlv1StatementResult200Response | null>(null);
    this._latestError = os.signal<{ message: string } | null>(null);
    this._isResultsFull = os.signal(false);
    this._fetchedBytes = os.signal(0);
    this._searchQuery = os.signal<string | null>(null);
    this._visibleColumns = os.signal<string[] | null>(null);
    this._filteredResults = os.signal<any[]>([]);
    this._getResultsAbortController = new AbortController();

    this._flinkStatementResultsSqlApi = sidecar.getFlinkSqlStatementResultsApi(statement);
    this._flinkStatementsSqlApi = sidecar.getFlinkSqlStatementsApi(statement);

    this._viewMode = this.os.signal<ViewMode>("table");

    this.setupPolling();
  }

  private setupPolling() {
    this._pollingInterval = setInterval(
      this.fetchResults.bind(this),
      this.resultsPollingIntervalMs,
    );

    this._statementRefreshInterval = setInterval(
      this.refreshStatement.bind(this),
      this.statementRefreshIntervalMs,
    );

    // Watch for results full state
    this.os.watch(() => {
      if (this._isResultsFull()) {
        this._state("completed");
      }
    });
  }

  private async refreshStatement() {
    // every request made while signed out reruns the sign-out cleanup, so wait for a sign-in
    if (!hasCCloudAuthSession()) {
      return;
    }
    // a slow sidecar can take longer than the interval, and the refresh can't be cancelled
    if (this._statementRefreshInFlight) {
      return;
    }
    this._statementRefreshInFlight = true;
    let refreshedStatement: FlinkStatement | null;
    try {
      refreshedStatement = await this.resourceLoader.refreshFlinkStatement(this.statement);
    } catch (error) {
      // leave the interval running, since the next refresh may succeed, but log a run of
      // failures once instead of on every tick
      if (!this._statementRefreshFailing) {
        logError(
          error,
          `refreshing Flink statement "${this.statement.name}" for its results panel`,
        );
      }
      this._statementRefreshFailing = true;
      return;
    } finally {
      this._statementRefreshInFlight = false;
    }
    this._statementRefreshFailing = false;
    // a refresh still in flight when the panel closes lands after dispose(), so drop its result
    if (!this._statementRefreshInterval) {
      return;
    }

    if (refreshedStatement) {
      this.statement = refreshedStatement;
      this.notifyUI();
    }
    // a 404 comes back as null; neither a deleted statement nor a terminal one will change again
    if (!refreshedStatement || refreshedStatement.isTerminal) {
      this.clearStatementRefreshInterval();
    }
  }

  private clearStatementRefreshInterval() {
    if (this._statementRefreshInterval) {
      clearInterval(this._statementRefreshInterval);
      this._statementRefreshInterval = undefined;
    }
  }

  async fetchResults(): Promise<void> {
    if (this._fetchResultsLocked) {
      // setInterval fires off the callbacks even if the previous one is still running
      // (meaning we could still be awaiting a response from the GET results API)
      // If we don't guard against only one instance of this function running at a time,
      // we could end up with out of order application of changelogs.

      // This callback being fired with another concurrently executing instance
      // is expected and doesn't warrant a log.
      return;
    }
    this._fetchResultsLocked = true;
    try {
      if (
        this._state() !== "running" ||
        !this._moreResults() ||
        !this.statement.canRequestResults ||
        this._getResultsAbortController.signal.aborted
      ) {
        // Self-destruct
        clearInterval(this._pollingInterval);
        this._pollingInterval = undefined;
        return;
      }
      let reportable: { message: string } | null = null;
      let shouldComplete = false;
      this._fetchCount++;

      try {
        const priorResults = this._results();
        const priorRawResults = this._rawResults();
        const pageToken = extractPageToken(this._latestResult()?.metadata?.next);

        const response = await this.retry(
          async () => {
            return await this._flinkStatementResultsSqlApi.getSqlv1StatementResult(
              {
                environment_id: this.statement.environmentId,
                organization_id: this.statement.organizationId,
                name: this.statement.name,
                page_token: pageToken,
              },
              {
                signal: this._getResultsAbortController.signal,
              },
            );
          },
          "fetch statement results",
          true,
        );

        // the response body isn't cancelled by the abort, so a page can still arrive after Stop or
        // after the panel closes
        if (this._getResultsAbortController.signal.aborted) {
          logger.info("Ignoring statement results that arrived after the fetch was aborted");
          return;
        }

        const resultsData: SqlV1StatementResultResults = response.results ?? {};

        this.os.batch(() => {
          // Store raw changelog data in order
          this._rawResults([...priorRawResults, ...(resultsData?.data ?? [])]);

          // skip empty pages so idle polling doesn't accrue phantom bytes for the empty envelope
          if (resultsData?.data?.length) {
            this._fetchedBytes(this._fetchedBytes() + estimateJsonBytes(resultsData.data));
          }

          // Process results for table view
          parseResults({
            columns: this.statement.status?.traits?.schema?.columns ?? [],
            isAppendOnly: this.statement.status?.traits?.is_append_only ?? true,
            upsertColumns: this.statement.status?.traits?.upsert_columns,
            limit: this.resultLimit,
            map: priorResults,
            rows: resultsData.data,
          });
          this._filteredResults(this.filterResultsBySearch());
          // Check if we have more results to fetch
          if (extractPageToken(response?.metadata?.next) === undefined) {
            this._moreResults(false);
            this._state("completed");
          }
          this._latestError(null);
          this._latestResult(response);
          this.notifyUI();
        });
      } catch (error) {
        if (this.wasFetchAborted(error)) {
          logger.info("Statement results fetch was aborted");
          return;
        }

        if (isResponseError(error)) {
          // clone before reading, so logError() below can still read the body for Sentry; an
          // unreadable body still gets its status's message
          const payload = await extractResponseBody(error).catch(() => undefined);
          if (!payload?.aborted) {
            const status = error.response.status;
            shouldComplete = status >= 400;
            switch (status) {
              case 401: {
                reportable = { message: "Authentication required." };
                break;
              }
              case 403: {
                reportable = { message: "Insufficient permissions to read statement results." };
                break;
              }
              case 404: {
                reportable = { message: "Statement not found." };
                break;
              }
              case 429: {
                reportable = { message: "Too many requests. Try again later." };
                break;
              }
              case 504: {
                const timeoutMessage = sidecarTimeoutMessage(status, payload, "Confluent Cloud");
                reportable = { message: `${timeoutMessage}. Reopen the results to try again.` };
                logError(error, "flink statement results timed out");
                break;
              }
              default: {
                reportable = { message: "Something went wrong." };
                logError(error, "flink statement results", {
                  extra: { status: status.toString(), payload },
                });
                void showErrorNotificationWithButtons(
                  "Error response while fetching statement results.",
                );
                break;
              }
            }
            logger.error(
              `An error occurred during statement results fetching. Status ${error.response.status}`,
            );
          }
        } else if (error instanceof CCloudReconnectTimeoutError) {
          logError(error, "flink statement results gave up reconnecting");
          reportable = {
            message:
              "Timed out reconnecting to Confluent Cloud. Sign in again, then reopen the results.",
          };
          shouldComplete = true;
        } else if (error instanceof SidecarRequestTimeoutError) {
          logError(error, "flink statement results timed out");
          reportable = {
            message: "Timed out waiting for results. Reopen the results to try again.",
          };
          shouldComplete = true;
        } else if (error instanceof Error) {
          logger.error(error.message);
          reportable = { message: "An internal error occurred." };
          shouldComplete = true;
        }
      } finally {
        this.os.batch(() => {
          if (shouldComplete) {
            this._state("completed");
          }
          if (reportable != null) {
            this._latestError(reportable);
          }
          this.notifyUI();
        });
      }
    } finally {
      this._fetchResultsLocked = false;
    }
  }

  /**
   * Filters results based on the current search query and visible columns.
   * If visibleColumns is undefined, searches through all columns.
   * If visibleColumns is defined, only searches through the specified columns.
   *
   * @param results - Array of result rows to filter
   * @param visibleColumns - Optional array of column names to search through. If undefined, searches all columns.
   * @returns Filtered array of results that match the search query in the specified columns
   */
  private filterResultsBySearch(): any[] {
    const results = this.getResultsArray();
    const searchQuery = this._searchQuery();
    const visibleColumns = this._visibleColumns();

    if (searchQuery === null || searchQuery.length === 0) {
      return results;
    }

    const searchLower = searchQuery.toLowerCase();
    return results.filter((row) =>
      Object.entries(row)
        .filter(([key]) => visibleColumns === null || visibleColumns.includes(key))
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        .some(([_, value]) => value !== null && String(value).toLowerCase().includes(searchLower)),
    );
  }

  /**
   * Retries a 409 conflict up to {@linkcode MAX_CONFLICT_RETRIES} times with a constant backoff
   * delay of {@linkcode CONFLICT_BACKOFF_MS}. Nothing fancy.
   *
   * When {@linkcode retryTransient} is set, statuses that may clear on their own (429 and 5xx) also
   * get up to {@linkcode MAX_TRANSIENT_RETRIES} attempts through {@linkcode retryWithBackoff}, which
   * wraps the 409 loop and stops waiting when the results fetch is aborted. Only safe for idempotent
   * operations.
   */
  private async retry<T>(
    operation: () => Promise<T>,
    operationName: string,
    retryTransient: boolean = false,
  ): Promise<T> {
    // shared across transient retries, so neither budget resets the other
    let conflicts = 0;
    const withConflictRetries = async (): Promise<T> => {
      for (;;) {
        try {
          return await operation();
        } catch (err) {
          if (!isResponseErrorWithStatus(err, 409) || conflicts >= MAX_CONFLICT_RETRIES - 1) {
            throw err;
          }
          conflicts++;
          logger.debug(
            `Retrying ${operationName} after 409 conflict. Attempt ${conflicts}/${MAX_CONFLICT_RETRIES}. Waiting ${CONFLICT_BACKOFF_MS}ms`,
          );
          await new Promise((resolve) => setTimeout(resolve, CONFLICT_BACKOFF_MS));
        }
      }
    };

    if (!retryTransient) {
      return await withConflictRetries();
    }
    // only the results fetch retries transient errors, so only it watches the results abort signal;
    // `stopStatement()` aborts that signal before its own retries and must not be cut short
    return await retryWithBackoff(withConflictRetries, {
      operationName,
      capMs: TRANSIENT_BACKOFF_CAP_MS,
      maxRetries: MAX_TRANSIENT_RETRIES,
      shouldRetry: isTransientResponseError,
      signal: this._getResultsAbortController.signal,
      deadlineMs: TRANSIENT_RETRY_DEADLINE_MS,
    });
  }

  /**
   * Did this failure come from the fetch being abandoned rather than from the server? Aborting
   * mid-backoff rethrows whatever failure started the retry, so the signal has to be checked as
   * well, or closing the results pane would report that failure to the user.
   */
  private wasFetchAborted(error: unknown): boolean {
    return (
      this._getResultsAbortController.signal.aborted ||
      (error instanceof FetchError && error?.cause?.name === "AbortError")
    );
  }

  private async stopStatement(): Promise<void> {
    // Abort any in-flight GET results requests
    this._getResultsAbortController.abort();

    try {
      await this.retry(async () => {
        await this._stopStatement();
      }, "stop statement");
    } catch (err) {
      logError(err, "Failed to stop Flink statement", {
        extra: { functionName: "stopStatement" },
      });
      this._latestError({ message: "Failed to stop Flink statement" });
      this.notifyUI();
    }
  }

  /** Open up a read-only view over the statement's sources SQL. */
  private async viewStatementSource(): Promise<void> {
    await vscode.commands.executeCommand("confluent.statements.viewstatementsql", this.statement);
  }

  private async _stopStatement() {
    await this.resourceLoader.stopFlinkStatement(this.statement);
  }

  handleMessage(type: MessageType, body: any): any {
    switch (type) {
      case "GetResults": {
        const offset = body.page * body.pageSize;
        const limit = body.pageSize;
        return {
          results: this._filteredResults().slice(offset, offset + limit),
        };
      }
      case "GetResultsCount": {
        return {
          total: this._viewMode() === "table" ? this._results().size : this._rawResults().length,
          filter: this._filteredResults().length,
        };
      }
      case "Search": {
        this._searchQuery(body.search ?? "");
        this._filteredResults(this.filterResultsBySearch());
        this.notifyUI();
        return null;
      }
      case "SetVisibleColumns": {
        this._visibleColumns(body.visibleColumns ?? null);
        this._filteredResults(this.filterResultsBySearch());
        this.notifyUI();
        return null;
      }
      case "GetSchema": {
        if (!this.statement) {
          return { columns: [] };
        }
        return (
          this.statement.status?.traits?.schema ?? {
            columns: [],
          }
        );
      }
      case "PreviewAllResults":
      case "PreviewResult": {
        // plural if all results else singular
        const filename = `flink-statement-result${body?.result === undefined ? "s" : ""}-${new Date().getTime()}.json`;
        const content = body?.result ?? this._filteredResults();

        showJsonPreview(filename, content);

        // Return value used in tests
        return {
          filename,
          result: content,
        };
      }
      case "GetStreamState": {
        return this._state();
      }
      case "GetStreamError": {
        return this._latestError();
      }
      case "GetSearchQuery": {
        return this._searchQuery();
      }
      case "GetSearchSource": {
        const query = this._searchQuery();
        if (!query || query.length === 0) {
          return null;
        }
        // Escape special characters for safe use in regex operations for highlighting
        const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return escaped;
      }
      case "GetStatementMeta": {
        return this.statementMeta();
      }
      case "StopStatement": {
        return this.stopStatement();
      }
      case "ViewStatementSource": {
        return this.viewStatementSource();
      }
      case "SetViewMode": {
        this._viewMode(body.viewMode! as ViewMode);
        this._filteredResults(this.filterResultsBySearch());
        this.notifyUI();
        return null;
      }
      case "GetViewMode": {
        return this._viewMode();
      }
      default: {
        const _exhaustiveCheck: never = type;
        return _exhaustiveCheck;
      }
    }
  }

  /** Statement facts the results viewer renders, as of right now. */
  private statementMeta(): StatementMeta {
    const statement: FlinkStatement = this.statement;
    return {
      name: statement.name,
      status: statement.phase,
      startTimeMillis: statement.createdAt?.getTime() ?? null,
      endTimeMillis: statement.endTime?.getTime() ?? null,
      totalDurationMillis: statement.totalDurationMillis ?? null,
      executionDuration: statement.executionDuration ?? null,
      fetchedBytes: this._fetchedBytes(),
      modeLabel: flinkSnapshotModeLabel(statement.mode),
      modeDescription: flinkSnapshotModeDescription(statement.mode),
      isSnapshotMode: statement.mode === FlinkSnapshotMode.SNAPSHOT,
      isTerminal: statement.isTerminal,
      detail: statement.status?.detail ?? null,
      failed: statement.failed,
      stoppable: statement.stoppable,
      areResultsViewable: statement.canRequestResults,
      possiblyViewable: statement.possiblyViewable,
      isForeground: statement.isForeground,
      warnings: statement.warnings,
    };
  }

  private getResultsArray() {
    return this._viewMode() === "table"
      ? Array.from(this._results().values()).map((row: Map<string, any>) => Object.fromEntries(row))
      : Array.from(this._rawResults());
  }

  dispose() {
    if (this._pollingInterval) {
      clearInterval(this._pollingInterval);
      this._pollingInterval = undefined;
    }
    this.clearStatementRefreshInterval();
    // Abort any in-flight requests
    this._getResultsAbortController.abort();
  }
}

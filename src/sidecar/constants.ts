/** Constants needed in multiple modules for use within sidecar comms / management */

export const SIDECAR_PORT: number = 26636;

export const SIDECAR_BASE_URL: string =
  process.env.SIDECAR_BASE_URL || `http://127.0.0.1:${SIDECAR_PORT}`;

/** Header used to tell the sidecar which connection ID to use in the request, if applicable. */
export const SIDECAR_CONNECTION_ID_HEADER: string = "x-connection-id";

/** Header used to specify a given (Kafka, Schema Registry, etc) cluster ID, if applicable */
export const CLUSTER_ID_HEADER: string = "x-cluster-id";

/** Header used to specify the Confluent Cloud environment, if applicable */
export const CCLOUD_ENV_ID_HEADER: string = "x-ccloud-env-id";

/** Header used to specify which cloud provider */
export const CCLOUD_PROVIDER_HEADER: string = "x-ccloud-provider";

/** Header used to specify a ccloud-supported region within a provider */
export const CCLOUD_REGION_HEADER: string = "x-ccloud-region";

/** Enable the middleware that emits debug logs for every request to / response from the sidecar. */
export const ENABLE_REQUEST_RESPONSE_LOGGING: boolean =
  process.env.ENABLE_REQUEST_RESPONSE_LOGGING === "true";
/** Header name for the sidecar's PID in the response headers. */
export const SIDECAR_PROCESS_ID_HEADER = "x-sidecar-pid";

/** File name for the raw JSON version of the sidecar logs. */
export const SIDECAR_LOGFILE_NAME = "vscode-confluent-sidecar.log";

/** File name for the human-readable formatted version of the sidecar logs. */
export const SIDECAR_FORMATTED_LOGFILE_NAME = "vscode-confluent-sidecar-formatted.log";

export const MOMENTARY_PAUSE_MS = 500; // half a second.

/**
 * Per-attempt budget for a sidecar REST call to return its response headers, above the sidecar's
 * own ~20s upstream timeout. Reading the body afterwards isn't covered. Changing it moves
 * {@link SCHEMA_REGISTRY_PROXY_TIMEOUT_SECONDS}, which has a matching default in ide-sidecar.
 */
export const SIDECAR_REQUEST_TIMEOUT_MS = 30_000;
/**
 * {@link SIDECAR_REQUEST_TIMEOUT_MS} for Flink gateway requests (statements, their results, and
 * workspaces), which the sidecar gives longer upstream because creating a statement can take over
 * 20s. Changing it moves {@link FLINK_GATEWAY_PROXY_TIMEOUT_SECONDS}, which has a matching default
 * in ide-sidecar.
 */
export const FLINK_GATEWAY_TIMEOUT_MS = 70_000;
/**
 * For testing a direct connection, where the sidecar checks Kafka (up to 15s, plus up to 15s to
 * close that client) and then Schema Registry (up to 15s) before it answers.
 */
export const CONNECTION_TEST_TIMEOUT_MS = 90_000;
/**
 * For updating the CCloud connection, such as switching organizations. The sidecar refreshes its
 * CCloud tokens before it answers, which it may give up to 90s.
 */
export const CCLOUD_CONNECTION_UPDATE_TIMEOUT_MS = 100_000;
/** Above the sidecar's 60s CCloud consume hold, plus its follow-up schema fetches. */
export const CONSUME_TIMEOUT_MS = 120_000;
/** The sidecar may run two 40s-capped fetches in a row to answer one query, so up to 80s. */
export const GRAPHQL_TIMEOUT_MS = 90_000;
/**
 * How long a request waits for an expired CCloud session to reconnect before failing. Long enough
 * for one more sidecar token refresh: about 5-11s until the retry starts, its 90s deadline, then a
 * 5s status check, so about 106s.
 */
export const CCLOUD_RECONNECT_TIMEOUT_MS = 120_000;
/**
 * The sidecar's Schema Registry proxy deadline per request (Direct and Local connections). It's 10s
 * under {@link SIDECAR_REQUEST_TIMEOUT_MS}, so the sidecar's error naming Schema Registry arrives
 * before ours fires. It overrides ide-sidecar's
 * `ide-sidecar.cluster-proxy.schema-registry-timeout-seconds` default in `application.yml`, so when
 * this value changes, change that default too, and the reverse.
 */
export const SCHEMA_REGISTRY_PROXY_TIMEOUT_SECONDS = (SIDECAR_REQUEST_TIMEOUT_MS - 10_000) / 1000;
/**
 * The sidecar's deadline per proxied Flink gateway request, 10s under
 * {@link FLINK_GATEWAY_TIMEOUT_MS} so the sidecar's error naming the Flink host arrives first. It
 * overrides ide-sidecar's `ide-sidecar.webclient.ccloud-flink-timeout-seconds` default in
 * `application.yml`, so when this value changes, change that default too, and the reverse.
 */
export const FLINK_GATEWAY_PROXY_TIMEOUT_SECONDS = (FLINK_GATEWAY_TIMEOUT_MS - 10_000) / 1000;
/** The Scaffolding service's template listing (direct to Confluent Cloud, not via the sidecar). */
export const SCAFFOLDING_LIST_TIMEOUT_MS = 15_000;
/** Applying a template, which builds and returns the project as a ZIP. */
export const SCAFFOLDING_APPLY_TIMEOUT_MS = 60_000;

import { createHash } from "crypto";
import { type TadaDocumentNode } from "gql.tada";
import { print } from "graphql";

// OpenAPI generated static client classes

import {
  FlinkArtifactsArtifactV1Api,
  Configuration as FlinkArtifactsConfiguration,
  PresignedUrlsArtifactV1Api,
} from "../clients/flinkArtifacts";
import {
  Configuration as FlinkComputePoolsConfiguration,
  RegionsFcpmV2Api,
} from "../clients/flinkComputePool";
import {
  Configuration as FlinkSqlConfiguration,
  StatementResultsSqlV1Api,
  StatementsSqlV1Api,
} from "../clients/flinkSql";
import {
  ConfigsV3Api,
  Configuration as KafkaRestConfiguration,
  ConsumerGroupV3Api,
  PartitionV3Api,
  RecordsV3Api,
  TopicV3Api,
} from "../clients/kafkaRest";
import {
  BASE_PATH as SCAFFOLDING_SERVICE_BASE_PATH,
  Configuration as ScaffoldingServiceConfiguration,
  TemplatesScaffoldV1Api,
} from "../clients/scaffoldingService";
import {
  Configuration as SchemaRegistryRestConfiguration,
  SchemasV1Api,
  SubjectsV1Api,
} from "../clients/schemaRegistryRest";
import type { ConfigurationParameters, HTTPHeaders, Middleware } from "../clients/sidecar";
import {
  ConfluentCloudProduceRecordsResourceApi,
  ConnectionsResourceApi,
  KafkaConsumeResourceApi,
  MicroProfileHealthApi,
  PreferencesResourceApi,
  ResponseError,
  Configuration as SidecarRestConfiguration,
  VersionResourceApi,
} from "../clients/sidecar";

import {
  Configuration as FlinkWorkspacesConfiguration,
  WorkspacesWsV1Api,
} from "../clients/flinkWorkspaces";
import { CCLOUD_BASE_PATH, CCLOUD_CONNECTION_ID } from "../constants";
import { Logger } from "../logging";
import type { ConnectionId, IEnvProviderRegion } from "../models/resource";
import { showWarningNotificationWithButtons } from "../notifications";
import { isTimeoutReason, RequestTimeoutError, timeoutSignal } from "../utils/timing";
import type { Message, MessageType } from "../ws/messageTypes";
import {
  CCLOUD_ENV_ID_HEADER,
  CCLOUD_PROVIDER_HEADER,
  CCLOUD_REGION_HEADER,
  CLUSTER_ID_HEADER,
  ENABLE_REQUEST_RESPONSE_LOGGING,
  FLINK_GATEWAY_TIMEOUT_MS,
  GRAPHQL_TIMEOUT_MS,
  SIDECAR_BASE_URL,
  SIDECAR_CONNECTION_ID_HEADER,
  SIDECAR_PROCESS_ID_HEADER,
  SIDECAR_REQUEST_TIMEOUT_MS,
} from "./constants";
import {
  CCloudAuthStatusMiddleware,
  DebugRequestResponseMiddleware,
  ErrorResponseMiddleware,
  setDebugOutputChannel,
  TimeoutMiddleware,
} from "./middlewares";
import { WebsocketManager } from "./websocketManager";

const logger = new Logger("sidecarHandle");

/** Shape of objects returned from a GraphQL response's .json(). The data portion will vary per the request. */
export interface GraphQLResponse {
  data?: any;
  errors?: Array<{ message: string }>;
}

/**
 * A short-term handle to a running, handshaken sidecar process.
 * Should be used for a single code block and then discarded.
 */
export class SidecarHandle {
  authToken: string;
  myPid: string;
  myId: number;

  defaultHeaders: Record<string, string>;
  defaultClientConfigParams: ConfigurationParameters;

  constructor(
    public auth_secret: string,
    myPid: string,
    handleId: number,
  ) {
    this.authToken = auth_secret;
    this.myPid = myPid;
    // perhaps will be useful in future logging?
    this.myId = handleId;

    // used for client creation for individual service (class) methods, merged with any custom
    // config parameters provided by the caller
    this.defaultHeaders = {
      // Expect JSON response bodies unless otherwise overridden (e.g. TemplatesApi).
      Accept: "application/json",
      // Set the Authorization header to the current auth token.
      Authorization: `Bearer ${this.auth_secret}`,
    };

    this.defaultClientConfigParams = {
      basePath: SIDECAR_BASE_URL,
      headers: this.defaultHeaders,
      middleware: buildDefaultMiddleware(SIDECAR_REQUEST_TIMEOUT_MS),
    };
  }

  // Websocket sending methods

  /**
   * Send a message to / through sidecar over the websocket.
   * The websocket send is ultimately async underneath the hood.
   * @throws {WebsocketClosedError} if the websocket is not connected.
   */
  public wsSend<T extends MessageType>(message: Message<T>): void {
    if (message.headers.originator !== this.myPid) {
      throw new Error(
        `Expected message originator to be '${this.myPid}', got '${message.headers.originator}'`,
      );
    }

    WebsocketManager.getInstance().send(message);
  }

  // future method for sending message to all peer workspaces, when needed and we
  // have a known subset of message types enumerating those messages. Can skip
  // sending the message if the known workspace peer count == 0.
  // public wsBroadcastToPeers<T extends BroadcastMessageType>(message: Message<T>): void {
  // ...

  // === OPENAPI CLIENT METHODS ===

  // --- SIDECAR OPENAPI CLIENT METHODS ---

  /**
   * Creates and returns a (Sidecar REST OpenAPI spec) {@link ConnectionsResourceApi} client instance with a preconfigured
   * {@link SidecarRestConfiguration}.
   * @param timeoutMs How long each request may take, if not the default.
   */
  public getConnectionsResourceApi(
    timeoutMs: number = SIDECAR_REQUEST_TIMEOUT_MS,
  ): ConnectionsResourceApi {
    const config = new SidecarRestConfiguration({
      ...this.defaultClientConfigParams,
      middleware: buildDefaultMiddleware(timeoutMs),
    });
    return new ConnectionsResourceApi(config);
  }

  /**
   * Creates and returns a (Scaffolding Service OpenAPI spec) {@link TemplatesApi} client instance
   * with a preconfigured {@link ScaffoldingServiceConfiguration}, whose requests fail after
   * `timeoutMs`. Omit it only when the caller passes its own signal covering the whole request,
   * since that timeout stops once headers arrive and can't cover a slow body.
   */
  public getTemplatesApi(timeoutMs?: number): TemplatesScaffoldV1Api {
    const config = new ScaffoldingServiceConfiguration({
      basePath: SCAFFOLDING_SERVICE_BASE_PATH.replace("confluent.cloud", CCLOUD_BASE_PATH),
      headers: {
        // Intercept requests to set the Accept header to `application/*` to handle non-JSON responses
        // For example, the service returns a ZIP file for the `POST .../apply` endpoint
        Accept: "application/*",
      },
      middleware: timeoutMs ? [new TimeoutMiddleware(timeoutMs, "the Scaffolding service")] : [],
    });
    return new TemplatesScaffoldV1Api(config);
  }

  /**
   * Creates and returns a (Sidecar REST OpenAPI spec) {@link VersionResourceApi} client instance
   * with a preconfigured {@link SidecarRestConfiguration}.
   */
  public getVersionResourceApi(configParams?: ConfigurationParameters): VersionResourceApi {
    const config = new SidecarRestConfiguration({
      ...this.defaultClientConfigParams,
      ...configParams,
    });
    return new VersionResourceApi(config);
  }

  /**
   * Creates and returns a (Sidecar REST OpenAPI spec) {@link KafkaConsumeResourceApi} client instance
   * with a preconfigured {@link SidecarRestConfiguration}.
   */
  public getKafkaConsumeApi(connectionId: ConnectionId) {
    const configuration = new SidecarRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
      middleware: [
        {
          async onError(context) {
            if (
              context.error instanceof DOMException &&
              (context.error.name === "AbortError" || isTimeoutReason(context.error))
            ) {
              // a timeout, unlike a caller's abort, is shown to the user
              const flag = isTimeoutReason(context.error) ? "timedOut" : "aborted";
              return new Response(
                JSON.stringify({ message: context.error.message, [flag]: true }),
                {
                  status: 504,
                  headers: { "Content-Type": "application/json" },
                },
              );
            }
            if (context.error instanceof Error) {
              return new Response(JSON.stringify({ message: context.error.message }), {
                status: 500,
                headers: { "Content-Type": "application/json" },
              });
            }
          },
        },
      ],
    });
    return new KafkaConsumeResourceApi(configuration);
  }

  /**
   * Creates and returns a (Sidecar REST OpenAPI spec) {@link PreferencesResourceApi} client instance
   * with a preconfigured {@link SidecarRestConfiguration}.
   */
  public getPreferencesApi(): PreferencesResourceApi {
    const config = new SidecarRestConfiguration({
      ...this.defaultClientConfigParams,
    });
    return new PreferencesResourceApi(config);
  }

  /**
   * Creates and returns a (Sidecar REST OpenAPI spec) {@link MicroProfileHealthApi} client instance
   * with the provided {@link SidecarRestConfiguration}.
   */
  public getMicroProfileHealthApi(config: SidecarRestConfiguration): MicroProfileHealthApi {
    // Factored out of getSidecarPid() to allow for test mocking.
    return new MicroProfileHealthApi(config);
  }

  // --- KAFKA REST OPENAPI CLIENT METHODS ---

  /**
   * Creates and returns a (Kafka v3 REST OpenAPI spec) {@link TopicV3Api} client instance with a
   * preconfigured {@link KafkaRestConfiguration}.
   */
  public getTopicV3Api(clusterId: string, connectionId: ConnectionId): TopicV3Api {
    const config = new KafkaRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [CLUSTER_ID_HEADER]: clusterId,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
    });
    return new TopicV3Api(config);
  }

  /**
   * Creates and returns a (Kafka v3 REST OpenAPI spec) {@link ConsumerGroupV3Api} client instance
   * with a preconfigured {@link KafkaRestConfiguration}.
   */
  public getConsumerGroupV3Api(clusterId: string, connectionId: ConnectionId): ConsumerGroupV3Api {
    const config = new KafkaRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [CLUSTER_ID_HEADER]: clusterId,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
    });
    return new ConsumerGroupV3Api(config);
  }

  public getConfigsV3Api(clusterId: string, connectionId: ConnectionId): ConfigsV3Api {
    const config = new KafkaRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [CLUSTER_ID_HEADER]: clusterId,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
    });
    return new ConfigsV3Api(config);
  }

  /**
   * Creates and returns a (Kafka v3 REST OpenAPI spec) {@link PartitionV3Api} client instance with a
   * preconfigured {@link KafkaRestConfiguration}.
   */
  public getPartitionV3Api(clusterId: string, connectionId: ConnectionId): PartitionV3Api {
    const config = new KafkaRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [CLUSTER_ID_HEADER]: clusterId,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
    });
    return new PartitionV3Api(config);
  }

  /**
   * Creates and returns a (Kafka v3 REST OpenAPI spec) {@link RecordsV3Api} client instance with a
   * preconfigured {@link KafkaRestConfiguration}.
   */
  public getRecordsV3Api(clusterId: string, connectionId: ConnectionId): RecordsV3Api {
    const config = new KafkaRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [CLUSTER_ID_HEADER]: clusterId,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
    });
    return new RecordsV3Api(config);
  }

  /**
   * Creates and returns a (Sidecar REST OpenAPI spec) {@link ConfluentCloudProduceRecordsResourceApi} client instance
   * with a preconfigured {@link SidecarRestConfiguration}.
   *
   * NOTE: this is only used for producing to CCloud topics. For non-CCloud topics, use
   * {@link getRecordsV3Api}.
   */
  public getConfluentCloudProduceRecordsResourceApi(
    connectionId: ConnectionId,
  ): ConfluentCloudProduceRecordsResourceApi {
    const configuration = new SidecarRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
    });
    return new ConfluentCloudProduceRecordsResourceApi(configuration);
  }

  // --- SCHEMA REGISTRY REST OPENAPI CLIENT METHODS ---

  /**
   * Creates and returns a (Schema Registry REST OpenAPI spec) {@link SchemasV1Api} client instance
   * with a preconfigured {@link SchemaRegistryRestConfiguration}.
   */
  public getSchemasV1Api(clusterId: string, connectionId: ConnectionId): SchemasV1Api {
    const config = new SchemaRegistryRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [CLUSTER_ID_HEADER]: clusterId,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
    });
    return new SchemasV1Api(config);
  }

  /**
   * Creates and returns a (Schema Registry REST OpenAPI spec) {@link SubjectsV1Api} client instance
   * with a preconfigured {@link SchemaRegistryRestConfiguration}.
   */
  public getSubjectsV1Api(clusterId: string, connectionId: ConnectionId): SubjectsV1Api {
    const config = new SchemaRegistryRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [CLUSTER_ID_HEADER]: clusterId,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      },
    });
    return new SubjectsV1Api(config);
  }

  /** Create and return a (Flink Artifacts REST OpenAPI spec) {@link FlinkArtifactsArtifactV1Api} client instance */
  public getFlinkArtifactsApi(providerRegion: IEnvProviderRegion): FlinkArtifactsArtifactV1Api {
    const config = new FlinkArtifactsConfiguration({
      ...this.defaultClientConfigParams,
      headers: this.constructFlinkDataPlaneClientHeaders(providerRegion),
    });
    return new FlinkArtifactsArtifactV1Api(config);
  }

  /** Create and return a (Flink Workspaces REST OpenAPI spec) {@link WorkspacesWsV1Api} client instance */
  public getFlinkWorkspacesWsV1Api(providerRegion: IEnvProviderRegion): WorkspacesWsV1Api {
    const config = new FlinkWorkspacesConfiguration({
      ...this.defaultClientConfigParams,
      headers: this.constructFlinkDataPlaneClientHeaders(providerRegion),
      middleware: buildDefaultMiddleware(FLINK_GATEWAY_TIMEOUT_MS),
    });
    return new WorkspacesWsV1Api(config);
  }
  /** Create and returns a (Regions API OpenAPI spec) {@link RegionsFcpmV2Api} client instance */
  public getRegionsFcpmV2Api(): RegionsFcpmV2Api {
    const config = new FlinkComputePoolsConfiguration({
      ...this.defaultClientConfigParams,
      headers: {
        ...this.defaultClientConfigParams.headers,
        [SIDECAR_CONNECTION_ID_HEADER]: CCLOUD_CONNECTION_ID,
      },
    });
    return new RegionsFcpmV2Api(config);
  }

  /** Create and returns a (Flink Artifacts REST OpenAPI spec) {@link PresignedUrlsArtifactV1Api} client instance */
  public getFlinkPresignedUrlsApi(providerRegion: IEnvProviderRegion): PresignedUrlsArtifactV1Api {
    const config = new FlinkArtifactsConfiguration({
      ...this.defaultClientConfigParams,
      headers: this.constructFlinkDataPlaneClientHeaders(providerRegion),
    });
    return new PresignedUrlsArtifactV1Api(config);
  }

  /** Create and returns a (Flink SQL Statements REST OpenAPI spec) {@link StatementsSqlV1Api} client instance */
  public getFlinkSqlStatementsApi(providerRegion: IEnvProviderRegion): StatementsSqlV1Api {
    const config = new FlinkSqlConfiguration({
      ...this.defaultClientConfigParams,
      headers: this.constructFlinkDataPlaneClientHeaders(providerRegion),
      middleware: buildDefaultMiddleware(FLINK_GATEWAY_TIMEOUT_MS),
    });
    return new StatementsSqlV1Api(config);
  }

  public getFlinkSqlStatementResultsApi(
    providerRegion: IEnvProviderRegion,
  ): StatementResultsSqlV1Api {
    const config = new FlinkSqlConfiguration({
      ...this.defaultClientConfigParams,
      headers: this.constructFlinkDataPlaneClientHeaders(providerRegion),
      middleware: buildDefaultMiddleware(FLINK_GATEWAY_TIMEOUT_MS),
    });
    return new StatementResultsSqlV1Api(config);
  }

  /** Convert an IEnvProviderRegion to HTTPHeaders for Flink API sidecar client creation. */
  public constructFlinkDataPlaneClientHeaders(providerRegion: IEnvProviderRegion): HTTPHeaders {
    return {
      ...this.defaultClientConfigParams.headers,
      [CCLOUD_ENV_ID_HEADER]: providerRegion.environmentId,
      [CCLOUD_PROVIDER_HEADER]: providerRegion.provider,
      [CCLOUD_REGION_HEADER]: providerRegion.region,
      [SIDECAR_CONNECTION_ID_HEADER]: CCLOUD_CONNECTION_ID,
    };
  }

  // === END OF OPENAPI CLIENT METHODS ===

  // Cache of GraphQL query promises to avoid concurrent duplicate requests.
  private readonly graphQlQueryPromises: Map<string, Promise<GraphQLResponse>> = new Map();

  /**
   * Make a GraphQL request to the sidecar via fetch.
   *
   * NOTE: This uses the GraphQL schema in `src/graphql/sidecar.graphql` to generate the types for
   * the query and variables via the `gql.tada` package.
   *
   * If multiple requests are made with the same connectionId/query/variables concurrently, only the first
   * one will be sent to the sidecar, and subsequent concurrent requests will wait for the fetch to resolve.
   * All such concurrent requests will return the same result.
   *
   * Any Error raised by the fetch() call will be propagated to the caller.
   *
   * @param query The GraphQL query document, created via the `graphql` template tag from `gql.tada`.
   * @param connectionId The connection ID to set in the `x-connection-id` header.
   * @param showPartialErrors If true, if the response contains both `data` and `errors`, log the errors
   * and show a warning notification to the user, but still return the `data`. If false, will not show a
   * notification, but will still log the errors.
   * @param variables Optional variables for the GraphQL query. Omit or pass `undefined` if there are no variables.
   * @returns The `data` portion of the GraphQL response.
   * @throws {Error} if the fetch fails entirely, or returns only `error` payload w/o also `data`.
   */
  public async query<Result, Variables>(
    query: TadaDocumentNode<Result, Variables>,
    connectionId: ConnectionId,
    showPartialErrors: boolean,
    // Mark third parameter as optional if Variables is an empty object type
    // The signature looks odd, but it's the only way to make optional param by condition
    ...[variables]: Variables extends Record<any, never> ? [never?] : [Variables]
  ): Promise<Result> {
    let fetchAndExtractPromise: Promise<GraphQLResponse>;

    // Do we already have an in-flight promise for this connectionId/query/variables combination?
    const queryCacheKey = createHash("md5")
      .update(connectionId)
      .update(print(query))
      .update(JSON.stringify(variables || "no-vars"))
      .digest("hex");

    if (!this.graphQlQueryPromises.has(queryCacheKey)) {
      // Go ahead and create a new request promise and put into the pending promise cache.
      const headers = new Headers({
        ...this.defaultClientConfigParams.headers,
        [SIDECAR_CONNECTION_ID_HEADER]: connectionId,
      });

      /** Construct a single new promise to make the query, then parse the json response. */
      const fetchAndExtractResponsePayload = async (): Promise<GraphQLResponse> => {
        // made per request, not taken from a caller, since concurrent callers share this promise
        const { signal, clear } = timeoutSignal(GRAPHQL_TIMEOUT_MS);
        try {
          const response = await fetch(`${SIDECAR_BASE_URL}/gateway/v1/graphql`, {
            method: "POST",
            headers,
            body: JSON.stringify({ query: print(query), variables }),
            signal,
          });

          // Consume the response body to extract the JSON payload exactly once.
          return (await response.json()) as GraphQLResponse;
        } catch (e) {
          if (isTimeoutReason(signal.reason)) {
            throw new RequestTimeoutError("GraphQL request to the sidecar", GRAPHQL_TIMEOUT_MS, e);
          }
          throw e;
        } finally {
          clear();
        }
      };

      fetchAndExtractPromise = fetchAndExtractResponsePayload();

      this.graphQlQueryPromises.set(queryCacheKey, fetchAndExtractPromise);
    } else {
      // Refer to the cached in-flight promise instead of redundantly
      // asking sidecar to do the same work.
      logger.debug(`Using cached GraphQL request for a query for: ${connectionId}`);
      fetchAndExtractPromise = this.graphQlQueryPromises.get(queryCacheKey)!;
    }

    let payload: GraphQLResponse;

    // The fetch() call driven by the promise may raise an error, so be sure to clear
    // the promise from the cache regardless of whether it succeeds or fails.
    try {
      payload = await fetchAndExtractPromise;
    } finally {
      // Regardless of whether the request succeeded or failed, we remove the promise from the cache.

      // No longer in-flight, so remove the promise from cache. Any calls started subsequently will
      // create a new request promise.
      this.graphQlQueryPromises.delete(queryCacheKey);
    }

    if (!payload.data) {
      // No data at all, only a faceful of errors.
      let errorString: string;

      if (payload.errors) {
        // combine all errors into a single error message, if there are multiple
        const errorMessages: string[] = payload.errors.map((error) => error.message);
        errorString = `GraphQL query failed: ${errorMessages.join("; ")}`;
      } else {
        // we got some other unexpected response structure back, don't attempt to parse it
        errorString = `GraphQL returned unexpected response structure: ${JSON.stringify(payload)}`;
      }
      logger.error(errorString, {
        query: print(query),
        variables: variables,
        payload: JSON.stringify(payload),
      });
      throw new Error(errorString);
    } else if (payload.errors) {
      // If we got a response with data but also errors, log the errors and then also perhaps show the
      // user a warning.

      const errorMessages: string[] = payload.errors.map((error) => error.message);

      // show the first error and the error count to the user.
      const firstError = errorMessages[0];
      const errorCount = errorMessages.length;

      const message =
        errorCount > 1
          ? `GraphQL query returned data but also ${errorCount} errors: "${firstError}" (and ${errorCount - 1} more)`
          : `GraphQL query returned data but also an error: "${firstError}"`;

      logger.warn(message, {
        query: print(query),
        variables: variables,
        response: JSON.stringify(payload),
      });

      if (showPartialErrors) {
        // Show the warning message to the user if allowed (disallowed in local resources fetching
        // since we know we query both Kafka and Schema Registry connections, but schema registry
        // image may still be starting up.
        void showWarningNotificationWithButtons(message);
      }

      // fall through to return the data anyway, as the query "was at least partially successful".
    }

    return payload.data;
  }

  /** Return the PID of the sidecar process by provoking it to raise a 401 Unauthorized error.
   * with the PID in the response header.
   * */
  public async getSidecarPid(): Promise<number> {
    // coax the sidecar to yield its pid by sending a bad auth token request to the
    // healthcheck route.
    const config = new SidecarRestConfiguration({
      ...this.defaultClientConfigParams,
      headers: { Authorization: "Bearer bad-token" },
      // Need to prevent the default ErrorResponseMiddleware from catching the error we expect.
      middleware: [],
    });

    const health_api = this.getMicroProfileHealthApi(config);

    // hit the healthcheck route with a bad token to get the sidecar to reveal its pid
    // as a header when it raises 401 Unauthorized.
    try {
      await health_api.microprofileHealthLiveness();
      // If ths didn't raise, then the sidecar is in a very strange state, not enabled its
      // auth token filter!
      logger.error(
        "getSidecarPid(): Failed to get sidecar PID: healthcheck did not raise 401 Unauthorized",
      );
      throw new Error("Failed to get sidecar PID: healthcheck did not raise 401 Unauthorized");
    } catch (e) {
      if (e instanceof ResponseError && e.response.status === 401) {
        const pid_str = e.response.headers.get(SIDECAR_PROCESS_ID_HEADER);
        if (pid_str) {
          const pid = parseInt(pid_str);
          if (isNaN(pid) || pid <= 0) {
            logger.error(
              `getSidecarPid(): Failed to parse valid sidecar PID from response header: ${pid_str}`,
            );
            throw new Error(`Failed to parse sidecar PID from header: ${pid_str}`);
          }
          // Our expected return path.
          return pid!;
        }
      } else {
        logger.error("getSidecarPid(): Failed to get sidecar PID", e);
        throw e;
      }
    }

    logger.error("getSidecarPid(): Failed to get sidecar PID: unexpected error");
    throw new Error("Failed to get sidecar PID: unexpected error");
  }
}

/**
 * The middleware every default-config client runs, ending with a {@link TimeoutMiddleware} of
 * `timeoutMs`. The timeout goes last, so the CCloud reconnect wait doesn't spend its budget.
 */
function buildDefaultMiddleware(timeoutMs: number): Middleware[] {
  const middleware: Middleware[] = [
    new ErrorResponseMiddleware(),
    new CCloudAuthStatusMiddleware(),
    new TimeoutMiddleware(timeoutMs),
  ];
  if (ENABLE_REQUEST_RESPONSE_LOGGING) {
    // Add middleware to log request and response details; disabled by default
    setDebugOutputChannel();
    middleware.unshift(new DebugRequestResponseMiddleware());
  }
  return middleware;
}

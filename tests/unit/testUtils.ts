import * as vscode from "vscode";
import type { KafkaTopicOperation } from "../../src/authz/types";
import { ResponseError as DockerResponseError } from "../../src/clients/docker";
import { ResponseError as FlinkArtifactsResponseError } from "../../src/clients/flinkArtifacts";
import { ResponseError as FlinkComputePoolResponseError } from "../../src/clients/flinkComputePool";
import { ResponseError as FlinkSqlResponseError } from "../../src/clients/flinkSql";
import { ResponseError as KafkaResponseError } from "../../src/clients/kafkaRest";
import type { TopicData } from "../../src/clients/kafkaRest/models";
import { TopicDataFromJSON } from "../../src/clients/kafkaRest/models";
import { ResponseError as ScaffoldingServiceResponseError } from "../../src/clients/scaffoldingService";
import { ResponseError as SchemaRegistryResponseError } from "../../src/clients/schemaRegistryRest";
import { ResponseError as SidecarResponseError } from "../../src/clients/sidecar";
import { EXTENSION_ID } from "../../src/constants";
import { setExtensionContext } from "../../src/context/extension";
import type { AnyResponseError } from "../../src/errors";
import { Subject } from "../../src/models/schema";
import type { SchemaRegistry } from "../../src/models/schemaRegistry";

/**
 * Convenience function to get the extension.
 * @remarks This does not activate the extension, so the {@link vscode.ExtensionContext} will not be
 * available. Use {@link getAndActivateExtension} to activate the extension, or
 * {@link getTestExtensionContext} to get the context directly.
 * @param id The extension ID to get. Defaults to the Confluent extension.
 * @returns A {@link vscode.Extension} instance.
 */
export async function getExtension(id: string = EXTENSION_ID): Promise<vscode.Extension<any>> {
  const extension = vscode.extensions.getExtension(id);
  if (!extension) {
    throw new Error(`Extension with ID "${id}" not found`);
  }
  return extension;
}

/**
 * Convenience function to get and activate the extension.
 * @param id The extension ID to activate. Defaults to the Confluent extension.
 * @returns A {@link vscode.Extension} instance.
 */
export async function getAndActivateExtension(
  id: string = EXTENSION_ID,
): Promise<vscode.Extension<any>> {
  const extension = await getExtension(id);
  if (!extension.isActive) {
    console.info(`Activating extension: ${id}`);
    await extension.activate();
  } else {
    console.info(`Extension already activated: ${id}`);
  }
  return extension;
}

/**
 * Convenience function to get the extension context for testing.
 * @returns A {@link vscode.ExtensionContext} instance.
 */
export async function getTestExtensionContext(
  id: string = EXTENSION_ID,
): Promise<vscode.ExtensionContext> {
  const extension = await getAndActivateExtension(id);
  // this only works because we explicitly return the ExtensionContext in our activate() function
  const context = extension.exports;
  setExtensionContext(context);
  return context;
}

/** Create a Kafka TopicData instance, as if from a REST response. */
export function createTestTopicData(
  clusterId: string,
  topicName: string,
  authorizedOperations: KafkaTopicOperation[],
  replicationFactor: number = 1,
): TopicData {
  return TopicDataFromJSON({
    kind: "KafkaTopic",
    metadata: {
      self: "test",
    },
    cluster_id: clusterId,
    topic_name: topicName,
    is_internal: false,
    replication_factor: replicationFactor,
    partitions_count: 3,
    partitions: {
      related: "test",
    },
    partition_reassignments: {
      related: "test",
    },
    configs: {
      related: "test",
    },
    authorized_operations: authorizedOperations,
  });
}

/** Create test suite Subject objects for use in tests. */
export function createTestSubject(schemaRegistry: SchemaRegistry, name: string): Subject {
  return new Subject(
    name,
    schemaRegistry.connectionId,
    schemaRegistry.environmentId,
    schemaRegistry.id,
  );
}

export enum ResponseErrorSource {
  Docker = "docker",
  FlinkArtifacts = "flinkArtifacts",
  FlinkComputePool = "flinkComputePool",
  FlinkSql = "flinkSql",
  KafkaRest = "kafkaRest",
  ScaffoldingService = "scaffoldingService",
  SchemaRegistryRest = "schemaRegistryRest",
  Sidecar = "sidecar",
}

/**
 * Create a mock ResponseError for testing.
 * @param status - HTTP status code
 * @param statusText - HTTP status text
 * @param body - Response body
 * @param source - Which {@link ResponseErrorSource client source} ResponseError is returned, defaults to sidecar
 * @param headers - Response headers, for code that reads things like `Retry-After`
 * @returns A ResponseError instance
 */
export function createResponseError(
  status: number,
  statusText: string,
  body: string,
  source: ResponseErrorSource = ResponseErrorSource.Sidecar,
  headers: Record<string, string> = {},
): AnyResponseError {
  const response = {
    status,
    statusText,
    headers: new Headers(headers),
    clone: () => ({
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(JSON.parse(body)),
    }),
    text: () => Promise.resolve(body),
    json: () => Promise.resolve(JSON.parse(body)),
  } as Response;

  return wrapResponseError(response, source);
}

/**
 * Create a mock ResponseError backed by a real single-use {@link Response}, so a body consumed
 * without `.clone()` is observable. {@linkcode createResponseError}'s stand-in is re-readable
 * forever and can't catch that.
 */
export function createSingleUseResponseError(
  status: number,
  statusText: string,
  body: string,
  source: ResponseErrorSource = ResponseErrorSource.Sidecar,
): AnyResponseError {
  return wrapResponseError(new Response(body, { status, statusText }), source);
}

/** Create a ResponseError whose body stream fails when read, as when a connection drops mid-body. */
export function createUnreadableResponseError(
  status: number,
  statusText: string = "",
  source: ResponseErrorSource = ResponseErrorSource.Sidecar,
): AnyResponseError {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new TypeError("terminated"));
    },
  });
  return wrapResponseError(new Response(body, { status, statusText }), source);
}

/**
 * Wrap a response in the ResponseError subclass matching its client source, since callers relying
 * on `isResponseError()` need the subdir the error came from.
 */
function wrapResponseError(response: Response, source: ResponseErrorSource): AnyResponseError {
  switch (source) {
    case ResponseErrorSource.Docker:
      return new DockerResponseError(response);
    case ResponseErrorSource.FlinkArtifacts:
      return new FlinkArtifactsResponseError(response);
    case ResponseErrorSource.FlinkComputePool:
      return new FlinkComputePoolResponseError(response);
    case ResponseErrorSource.FlinkSql:
      return new FlinkSqlResponseError(response);
    case ResponseErrorSource.KafkaRest:
      return new KafkaResponseError(response);
    case ResponseErrorSource.ScaffoldingService:
      return new ScaffoldingServiceResponseError(response);
    case ResponseErrorSource.SchemaRegistryRest:
      return new SchemaRegistryResponseError(response);
    case ResponseErrorSource.Sidecar:
      return new SidecarResponseError(response);
    default:
      throw new Error(`Unknown ResponseError source: ${source}`);
  }
}

/** The body the sidecar sends when an upstream request it proxied timed out. */
export function proxyTimeoutBody(title: string) {
  return {
    status: "504",
    code: "proxy_error",
    title,
    id: "test-failure",
    errors: [{ code: "proxy_timeout", title, detail: title }],
  };
}

/** A `fetch` stand-in that never answers, rejecting with its signal's reason once that aborts. */
export function hungFetch(_url: string | URL | Request, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(signal.reason);
    }
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
}

/** A `fetch` stand-in whose headers arrive at once but whose body never finishes until aborted. */
export function stalledBodyFetch(contentType: string, status: number = 200) {
  return async (_url: string | URL | Request, init?: RequestInit): Promise<Response> =>
    new Response(
      new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
        },
      }),
      { status, headers: { "Content-Type": contentType } },
    );
}

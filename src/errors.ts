import type { ScopeContext } from "@sentry/core";
import { ResponseError as DockerResponseError } from "./clients/docker";
import { ResponseError as FlinkArtifactsResponseError } from "./clients/flinkArtifacts";
import { ResponseError as FlinkComputePoolResponseError } from "./clients/flinkComputePool";
import { ResponseError as FlinkSqlResponseError } from "./clients/flinkSql";
import { ResponseError as KafkaResponseError } from "./clients/kafkaRest";
import { ResponseError as MedusaResponseError } from "./clients/medusa";
import { ResponseError as ScaffoldingServiceResponseError } from "./clients/scaffoldingService";
import { ResponseError as SchemaRegistryResponseError } from "./clients/schemaRegistryRest";
import { ResponseError as SidecarResponseError } from "./clients/sidecar";
import { Logger } from "./logging";
import {
  CCloudReconnectTimeoutError,
  sidecarTimeoutMessage,
  timedOutWaitingFor,
} from "./sidecar/errors";
import { sentryCaptureException } from "./telemetry/sentryClient";
import { RequestTimeoutError } from "./utils/timing";

const logger = new Logger("errors");

/** Thrown when attempting to get the ExtensionContext before extension activation. */
export class ExtensionContextNotSetError extends Error {
  constructor(source: string, message: string = "ExtensionContext not set yet") {
    super(`${source}: ${message}`);
  }
}

/** Combined `ResponseError` type from our OpenAPI spec generated client code. */
export type AnyResponseError =
  | SidecarResponseError
  | KafkaResponseError
  | SchemaRegistryResponseError
  | FlinkArtifactsResponseError
  | FlinkComputePoolResponseError
  | FlinkSqlResponseError
  | MedusaResponseError
  | ScaffoldingServiceResponseError
  | DockerResponseError;

/** Was this an error raised when any of our OpenAPI clients tried to digest a response? */
export function isResponseError(error: unknown): error is AnyResponseError {
  return (
    error instanceof SidecarResponseError ||
    error instanceof KafkaResponseError ||
    error instanceof SchemaRegistryResponseError ||
    error instanceof FlinkArtifactsResponseError ||
    error instanceof FlinkComputePoolResponseError ||
    error instanceof FlinkSqlResponseError ||
    error instanceof MedusaResponseError ||
    error instanceof ScaffoldingServiceResponseError ||
    error instanceof DockerResponseError
  );
}

/** Was this a response error with the given http response code? */
export function isResponseErrorWithStatus(
  error: unknown,
  statusCode: number,
): error is AnyResponseError {
  return isResponseError(error) && error.response.status === statusCode;
}

/**
 * Was this a 404 from the sidecar itself because it has no such connection (e.g. after signing out
 * of CCloud), rather than one passed through for a missing resource?
 */
export async function isConnectionNotFoundError(error: unknown): Promise<boolean> {
  if (!isResponseErrorWithStatus(error, 404)) {
    return false;
  }
  try {
    const body = await extractResponseBody(error);
    return /^Connection id=.* not found$/.test(body?.title ?? "");
  } catch {
    // an unreadable body can't be identified, so treat it like any other 404
    return false;
  }
}

/** HTTP statuses where repeating the same request after a short delay may succeed. */
const TRANSIENT_RESPONSE_STATUSES = new Set([429, 500, 502, 503, 504]);

/** Was this a response error whose status suggests the request is worth retrying? */
export function isTransientResponseError(error: unknown): error is AnyResponseError {
  return isResponseError(error) && TRANSIENT_RESPONSE_STATUSES.has(error.response.status);
}

/**
 * If error is a response error, try to decode its response body
 * from JSON and return the resulting object.
 *
 * If the response body is not JSON, return the text instead.
 *
 * If the error is not a response error, raise an error.
 */
export async function extractResponseBody(error: AnyResponseError): Promise<any> {
  if (!isResponseError(error)) {
    throw new Error("extractResponseBody() called with non-ResponseError");
  }

  // Attempt to parse the response body as JSON, falling back to text if it fails
  try {
    return await error.response.clone().json();
  } catch {
    return await error.response.clone().text();
  }
}

/**
 * Check if an {@link Error} has a `cause` property of type `Error`, indicating it has at least
 * one nested error.
 *
 * NOTE: This is mainly seen with `FetchError`s from `src/clients/<service>/runtime.ts`.
 */
export function hasErrorCause(error: Error): error is Error & { cause: Error } {
  return "cause" in error && error.cause instanceof Error;
}

/** Extract the full error chain from a nested error. */
export function getNestedErrorChain(error: Error): Record<string, string | undefined>[] {
  const chain: Record<string, string | undefined>[] = [];
  let currentError: Error | undefined = error;
  let level = 0;
  while (currentError) {
    chain.push({
      [`errorType${level}`]: currentError.name,
      [`errorMessage${level}`]: currentError.message,
      [`errorStack${level}`]: currentError.stack,
    });
    // if the current error has a `cause` property, it has a nested error that we should include
    // so dig a level deeper
    currentError = hasErrorCause(currentError) ? currentError.cause : undefined;
    level++;
  }
  return chain;
}

/** Whether the error, or any error in its `cause` chain, is a request timeout or a 504. */
export function isOrWrapsTimeout(error: Error): boolean {
  let current: Error | undefined = error;
  while (current) {
    // a 504 means a gateway or proxy gave up waiting upstream, which is just as expected
    if (
      current instanceof RequestTimeoutError ||
      current instanceof CCloudReconnectTimeoutError ||
      isResponseErrorWithStatus(current, 504)
    ) {
      return true;
    }
    current = hasErrorCause(current) ? current.cause : undefined;
  }
  return false;
}

/**
 * A readable message when a request that was sent got no answer in time, either at the sidecar (its
 * 504 names the host) or at our own client timeout, or `undefined` for any other failure. After one
 * of these, a request that isn't idempotent may still have taken effect.
 * @param target What to name when the error doesn't say what timed out.
 */
export async function requestTimeoutMessage(
  error: unknown,
  target: string,
): Promise<string | undefined> {
  if (isResponseError(error)) {
    // an unreadable body still gets the fallback message for a 504
    const body = await extractResponseBody(error).catch(() => undefined);
    return sidecarTimeoutMessage(error.response.status, body, target);
  }
  if (error instanceof RequestTimeoutError) {
    return timedOutWaitingFor(target);
  }
  return undefined;
}

/** Error class wrapper with a custom name and message, used for Sentry tracking. */
export class CustomError extends Error {
  constructor(
    public readonly name: string,
    public readonly message: string,
    public readonly cause: Error,
  ) {
    super(message);
    this.name = name;
  }
}

/**
 * Log the provided error along with any additional information, and optionally send to Sentry.
 *
 * `ResponseError` variants will be handled to extract more information from the response itself.
 * Nested errors (with `cause` properties) will be handled to extract the error chain for
 * additional error context. A request or reconnect timeout or an HTTP 504, or an error caused by
 * one, is logged but never sent to Sentry.
 *
 * @param e Error to log
 * @param message Text to add in the logger.error() message and top-level Sentry error message
 * @param sentryContext Optional Sentry context to include with the error
 * */
export function logError(
  e: unknown,
  message: string,
  sentryContext: Partial<ScopeContext> = {},
): void {
  _logError(e, message, sentryContext).catch((err) => {
    logger.error(`Failed to log error: ${err}`, { originalError: String(e) });
  });
}

async function _logError(
  e: unknown,
  message: string,
  sentryContext: Partial<ScopeContext> = {},
): Promise<void> {
  if (!(e instanceof Error)) {
    logger.error(`non-Error passed: ${JSON.stringify(e)}`);
    return;
  }

  let logErrorMessage: string = "";

  /** Light wrapper around the original error, used to update the name/message for easier debugging
   * and event tracking in Sentry. */
  let wrappedError: Error;
  /** Used to add extra/additional data to the Sentry exception */
  let errorContext: Record<string, string | number | boolean | null | undefined> = {};
  /** Used to set the `contexts.response.status_code` for the Sentry exception */
  let responseStatusCode: number | undefined;

  if ((e as AnyResponseError).response) {
    // one of our ResponseError types, attempt to extract more information before logging
    const responseError = e as AnyResponseError;
    const resp: Response = responseError.response;
    let errorBody: string;
    try {
      errorBody = await resp.clone().text();
    } catch (readError) {
      // a body that can't be read shouldn't lose the rest of the report
      errorBody = `<unreadable body: ${readError}>`;
    }
    logErrorMessage = `Error response: ${message}`;
    errorContext = {
      responseStatus: resp.status,
      responseStatusText: resp.statusText,
      responseBody: errorBody.slice(0, 5000), // limit to 5000 characters
      responseErrorType: responseError.name,
    };
    responseStatusCode = resp.status;
    wrappedError = new CustomError(
      responseError.name,
      `Error ${resp.status} "${resp.statusText}" @ ${resp.url}: ${message}`,
      responseError,
    );
  } else {
    // non-ResponseError error
    logErrorMessage = `Error: ${message} --> ${e}`;
    errorContext = {
      errorType: e.name,
      errorMessage: e.message,
      errorStack: e.stack,
    };
    wrappedError = new CustomError(e.name, `${message}: ${e.message}`, e);
  }

  // also handle any nested errors from either the ResponseError or (more likely) other Errors
  if (hasErrorCause(e)) {
    const errorChain = getNestedErrorChain(e.cause);
    if (errorChain.length) {
      errorContext = {
        ...errorContext,
        errors: JSON.stringify(errorChain, null, 2),
      };
    }
  }

  logger.error(logErrorMessage, { ...errorContext, ...sentryContext });
  // timeouts are expected during network trouble, so they'd only add noise to Sentry
  if (Object.keys(sentryContext).length && !isOrWrapsTimeout(e)) {
    sentryCaptureException(wrappedError, {
      captureContext: {
        ...sentryContext,
        contexts: {
          ...(sentryContext.contexts ?? {}),
          response: { status_code: responseStatusCode },
        },
        extra: {
          ...(sentryContext.extra ?? {}),
          ...errorContext,
        },
      },
    });
  }
}

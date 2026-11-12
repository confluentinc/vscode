import * as assert from "assert";
import * as sinon from "sinon";
import {
  createResponseError,
  createSingleUseResponseError,
  createUnreadableResponseError,
  ResponseErrorSource,
} from "../tests/unit/testUtils";
import type { ResponseError } from "./clients/sidecar";
import {
  extractResponseBody,
  getNestedErrorChain,
  hasErrorCause,
  isConnectionNotFoundError,
  isResponseErrorWithStatus,
  isTransientResponseError,
  logError,
} from "./errors";
import { Logger } from "./logging";
import { SIDECAR_REQUEST_TIMEOUT_MS } from "./sidecar/constants";
import { CCloudReconnectTimeoutError } from "./sidecar/errors";
import * as sentryClient from "./telemetry/sentryClient";
import { RequestTimeoutError } from "./utils/timing";

describe("errors.ts logError()", () => {
  let sandbox: sinon.SinonSandbox;
  let loggerErrorSpy: sinon.SinonSpy;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // spy on the `logger.error` calls so we can check the arguments and also see them in test output
    loggerErrorSpy = sandbox.spy(Logger.prototype, "error");
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("should log regular Error instances", async () => {
    const errorMessage = "uh oh";
    const error = new Error(errorMessage);
    const logMessage = "test message";
    await logError(error, logMessage);

    sinon.assert.calledOnceWithExactly(loggerErrorSpy, `Error: ${logMessage} --> ${error}`, {
      errorType: error.name,
      errorMessage,
      errorStack: error.stack,
    });
  });

  it("should log ResponseErrors with status, statusText, and body", async () => {
    const status = 400;
    const statusText = "Bad Request";
    const body = "Bad Request";
    const error: ResponseError = createResponseError(status, statusText, body);
    const logMessage = "api call";
    await logError(error, logMessage);

    sinon.assert.calledOnceWithExactly(loggerErrorSpy, `Error response: ${logMessage}`, {
      responseStatus: status,
      responseStatusText: statusText,
      responseBody: body,
      responseErrorType: error.name,
    });
  });

  it("should still log and report a ResponseError whose body can't be read", async () => {
    const captureStub = sandbox.stub(sentryClient, "sentryCaptureException");
    const error = createUnreadableResponseError(500, "Internal Server Error");

    logError(error, "api call", { extra: { foo: "bar" } });
    // logError() doesn't return its promise, so let the failed body read settle
    await new Promise((resolve) => setTimeout(resolve, 10));

    sinon.assert.calledOnceWithMatch(loggerErrorSpy, "Error response: api call", {
      responseStatus: 500,
      responseBody: "<unreadable body: TypeError: terminated>",
    });
    sinon.assert.calledOnce(captureStub);
  });

  for (const nonError of [null, undefined, 42, "string", {}, []]) {
    it(`should handle non-Error objects (${typeof nonError}: ${nonError})`, async () => {
      const logPrefix = "test message";
      const extra = {};
      await logError(nonError, logPrefix, extra);

      sinon.assert.calledWithExactly(
        loggerErrorSpy,
        `non-Error passed: ${JSON.stringify(nonError)}`,
        // no 'extra' context
      );
    });
  }

  it("should include extra context in error logs", async () => {
    const error = new Error("test");
    const extra = { extra: { foo: "bar" } };
    const logMessage = "test message";
    await logError(error, logMessage, extra);

    sinon.assert.calledWithMatch(loggerErrorSpy, `Error: ${logMessage} --> ${error}`, {
      errorType: error.name,
      errorMessage: error.message,
      errorStack: error.stack,
      ...extra,
    });
  });

  it("should truncate long 'body' values for ResponseErrors", async () => {
    const status = 400;
    const statusText = "Bad Request";
    const longBody = "a".repeat(6000);
    const error = createResponseError(status, statusText, longBody);
    const logMessage = "test";
    await logError(error, logMessage);

    sinon.assert.calledOnceWithExactly(loggerErrorSpy, `Error response: ${logMessage}`, {
      responseStatus: status,
      responseStatusText: statusText,
      responseBody: "a".repeat(5000),
      responseErrorType: error.name,
    });
  });

  it("should send an error to Sentry when given Sentry context", async () => {
    const captureStub = sandbox.stub(sentryClient, "sentryCaptureException");

    await logError(new Error("uh oh"), "test message", { extra: { foo: "bar" } });

    sinon.assert.calledOnce(captureStub);
  });

  const timeout = new RequestTimeoutError("GET /test", SIDECAR_REQUEST_TIMEOUT_MS, undefined);
  const gatewayTimeout = createResponseError(
    504,
    "Gateway Timeout",
    "{}",
    ResponseErrorSource.SchemaRegistryRest,
  );
  for (const [label, error] of [
    ["a request timeout", timeout],
    ["an error caused by a request timeout", new Error("fetch failed", { cause: timeout })],
    ["a reconnect timeout", new CCloudReconnectTimeoutError("Timed out reconnecting")],
    ["a gateway timeout response", gatewayTimeout],
    [
      "an error caused by a gateway timeout response",
      new Error("Timed out waiting for Schema Registry", { cause: gatewayTimeout }),
    ],
  ] as const) {
    it(`should log ${label} locally but keep it out of Sentry`, async () => {
      const captureStub = sandbox.stub(sentryClient, "sentryCaptureException");

      await logError(error, "test message", { extra: { foo: "bar" } });

      sinon.assert.calledOnce(loggerErrorSpy);
      sinon.assert.notCalled(captureStub);
    });
  }

  const serverError = createResponseError(500, "Internal Server Error", "{}");
  for (const [label, error] of [
    ["a non-timeout response error", serverError],
    [
      "an error caused by a non-timeout response error",
      new Error("failed", { cause: serverError }),
    ],
  ] as const) {
    it(`should still send ${label} to Sentry`, async () => {
      const captureStub = sandbox.stub(sentryClient, "sentryCaptureException");

      await logError(error, "test message", { extra: { foo: "bar" } });

      sinon.assert.calledOnce(captureStub);
    });
  }
});

describe("errors.ts hasErrorCause()", () => {
  it("should return true if the error has a 'cause' property of type Error", () => {
    const error = new Error("test");
    error.cause = new Error("cause");
    assert.strictEqual(hasErrorCause(error), true);
  });

  it("should return false if the error does not have a 'cause' property", () => {
    const error = new Error("test");
    assert.strictEqual(hasErrorCause(error), false);
  });

  it("should return false if the error has a 'cause' property that is not an Error", () => {
    const error = new Error("test");
    error.cause = "cause";
    assert.strictEqual(hasErrorCause(error), false);
  });
});

describe("errors.ts getNestedErrorChain()", () => {
  it("should return an array of all nested errors starting from the first 'cause' property", () => {
    const error1 = new Error("error1");
    const error2 = new Error("error2");
    error1.cause = error2;
    const error3 = new Error("error3");
    error2.cause = error3;

    const errorChain = getNestedErrorChain(error1);

    assert.strictEqual(errorChain.length, 3);

    assert.deepStrictEqual(errorChain[0]["errorType0"], error1.name);
    assert.deepStrictEqual(errorChain[0]["errorMessage0"], error1.message);
    assert.deepStrictEqual(errorChain[0]["errorStack0"], error1.stack);
    assert.deepStrictEqual(errorChain[1]["errorType1"], error2.name);
    assert.deepStrictEqual(errorChain[1]["errorMessage1"], error2.message);
    assert.deepStrictEqual(errorChain[1]["errorStack1"], error2.stack);
    assert.deepStrictEqual(errorChain[2]["errorType2"], error3.name);
    assert.deepStrictEqual(errorChain[2]["errorMessage2"], error3.message);
    assert.deepStrictEqual(errorChain[2]["errorStack2"], error3.stack);
  });

  it("should not recurse if the error does not have a 'cause' property", () => {
    const error = new Error("test");
    const errorChain = getNestedErrorChain(error);

    assert.strictEqual(errorChain.length, 1);
    assert.deepStrictEqual(errorChain[0]["errorType0"], error.name);
    assert.deepStrictEqual(errorChain[0]["errorMessage0"], error.message);
    assert.deepStrictEqual(errorChain[0]["errorStack0"], error.stack);
  });
});

describe("errors.ts isResponseErrorWithStatus()", () => {
  it("should return false for not-a-response-error", () => {
    const error = new Error("test");
    assert.strictEqual(isResponseErrorWithStatus(error, 404), false);
  });

  it("should return false for a response error with a different status", () => {
    const error = createResponseError(500, "Internal Server Error", "test");
    assert.strictEqual(isResponseErrorWithStatus(error, 404), false);
  });

  it("should return true for a response error with the same status", () => {
    const error = createResponseError(404, "Not Found", "test");
    assert.strictEqual(isResponseErrorWithStatus(error, 404), true);
  });
});

describe("errors.ts isConnectionNotFoundError()", () => {
  const connectionNotFoundBody = JSON.stringify({ title: "Connection id=abc123 not found" });

  it("should return true for the sidecar's missing-connection 404", async () => {
    const error = createResponseError(404, "Not Found", connectionNotFoundBody);

    assert.strictEqual(await isConnectionNotFoundError(error), true);
  });

  const otherErrors: { description: string; error: unknown }[] = [
    {
      description: "a 404 with another title",
      error: createResponseError(404, "Not Found", JSON.stringify({ title: "Topic not found" })),
    },
    {
      description: "a 404 with a plain-text body",
      error: createResponseError(404, "Not Found", "Not Found"),
    },
    {
      description: "another status with the missing-connection title",
      error: createResponseError(500, "Server Error", connectionNotFoundBody),
    },
    { description: "an error without a response", error: new Error("uh oh") },
  ];
  for (const { description, error } of otherErrors) {
    it(`should return false for ${description}`, async () => {
      assert.strictEqual(await isConnectionNotFoundError(error), false);
    });
  }

  it("should leave the body readable for later handlers", async () => {
    const error = createSingleUseResponseError(404, "Not Found", connectionNotFoundBody);

    await isConnectionNotFoundError(error);

    assert.strictEqual(await error.response.text(), connectionNotFoundBody);
  });
});

describe("errors.ts isTransientResponseError()", () => {
  it("should return false for not-a-response-error", () => {
    const error = new Error("test");
    assert.strictEqual(isTransientResponseError(error), false);
  });

  for (const status of [429, 500, 502, 503, 504]) {
    it(`should return true for a ${status} response error`, () => {
      const error = createResponseError(status, "Transient", "test");
      assert.strictEqual(isTransientResponseError(error), true);
    });
  }

  for (const status of [400, 401, 403, 404, 409]) {
    it(`should return false for a ${status} response error`, () => {
      const error = createResponseError(status, "Client Error", "test");
      assert.strictEqual(isTransientResponseError(error), false);
    });
  }
});

describe("errors.ts extractResponseBody()", () => {
  it("should return the response body as JSON if it is valid JSON", async () => {
    const embeddedObject = { message: "test" };
    const error = createResponseError(400, "Bad Request", JSON.stringify(embeddedObject));
    const body = await extractResponseBody(error);
    assert.deepStrictEqual(embeddedObject, body);
  });

  it("should return the response body as string if it is not valid JSON", async () => {
    const textResponse = "test random not-json {";
    const error = createResponseError(400, "Bad Request", textResponse);
    const body = await extractResponseBody(error);
    assert.strictEqual(body, textResponse);
  });

  it("should throw if the error is not a ResponseError", async () => {
    const error = new Error("test");
    await assert.rejects(
      async () => {
        await extractResponseBody(error as any);
      },
      {
        name: "Error",
        message: "extractResponseBody() called with non-ResponseError",
      },
    );
  });
});

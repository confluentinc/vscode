import * as assert from "assert";
import * as sinon from "sinon";
import {
  TEST_CCLOUD_CONNECTION,
  TEST_DIRECT_CONNECTION,
  TEST_LOCAL_CONNECTION,
} from "../../../tests/unit/testResources/connection";
import type { Connection } from "../../clients/sidecar";
import {
  ConnectionFromJSON,
  ConnectionSpecToJSON,
  ConnectionsResourceApi,
  ResponseError,
} from "../../clients/sidecar";

import {
  tryToCreateConnection,
  tryToDeleteConnection,
  tryToGetConnection,
  tryToUpdateConnection,
} from ".";
import type { SidecarHandle } from "..";
import { getSidecarStub } from "../../../tests/stubs/sidecar";
import { CCLOUD_CONNECTION_UPDATE_TIMEOUT_MS, CONNECTION_TEST_TIMEOUT_MS } from "../constants";
import { SidecarRequestTimeoutError } from "../errors";

describe("sidecar/connections/index.ts", () => {
  let sandbox: sinon.SinonSandbox;
  let stubbedSidecar: sinon.SinonStubbedInstance<SidecarHandle>;
  let stubConnectionsResourceApi: sinon.SinonStubbedInstance<ConnectionsResourceApi>;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // create the stubs for the sidecar + service client
    stubbedSidecar = getSidecarStub(sandbox);
    stubConnectionsResourceApi = sandbox.createStubInstance(ConnectionsResourceApi);
    stubbedSidecar.getConnectionsResourceApi.returns(stubConnectionsResourceApi);
  });

  afterEach(() => {
    sandbox.restore();
  });

  for (const testConnection of [
    TEST_LOCAL_CONNECTION,
    TEST_CCLOUD_CONNECTION,
    TEST_DIRECT_CONNECTION,
  ]) {
    it(`${testConnection.spec.type}: tryToGetConnection() should return null if no connection exists / we get a 404 response`, async () => {
      stubConnectionsResourceApi.gatewayV1ConnectionsIdGet.rejects({ response: { status: 404 } });

      const connection = await tryToGetConnection(testConnection.id);

      assert.strictEqual(connection, null);
    });

    it(`${testConnection.spec.type}: tryToGetConnection() should throw a timeout instead of reporting no connection`, async () => {
      const timeout = new SidecarRequestTimeoutError("Request to the sidecar", 30_000, undefined);
      stubConnectionsResourceApi.gatewayV1ConnectionsIdGet.rejects(timeout);

      await assert.rejects(tryToGetConnection(testConnection.id), timeout);
    });

    it(`${testConnection.spec.type}: tryToGetConnection() should return a connection if it exists`, async () => {
      stubConnectionsResourceApi.gatewayV1ConnectionsIdGet.resolves(testConnection);

      const connection = await tryToGetConnection(testConnection.id);

      assert.strictEqual(connection, testConnection);
    });

    it(`${testConnection.spec.type}: tryToCreateConnection() should create and return a new connection`, async () => {
      stubConnectionsResourceApi.gatewayV1ConnectionsPost.resolves(testConnection);

      const connection = await tryToCreateConnection(testConnection.spec);

      assert.strictEqual(connection, testConnection);
    });

    it(`${testConnection.spec.type}: tryToUpdateConnection() should update and return a connection`, async () => {
      const updatedConnection: Connection = ConnectionFromJSON({
        ...testConnection,
        spec: { ...testConnection.spec, name: "updated-name" },
      });
      stubConnectionsResourceApi.gatewayV1ConnectionsIdPatch.resolves(updatedConnection);

      const connection = await tryToUpdateConnection(updatedConnection.spec);

      // should've converted from the Connection type to the JSON type
      const callArgs = stubConnectionsResourceApi.gatewayV1ConnectionsIdPatch.getCall(0).args;
      assert.deepStrictEqual(callArgs[0], {
        id: updatedConnection.id,
        body: ConnectionSpecToJSON(updatedConnection.spec),
      });
      assert.deepStrictEqual(connection, updatedConnection);
    });

    it(`${testConnection.spec.type}: tryToDeleteConnection() should not re-throw 404 response errors`, async () => {
      const error = new ResponseError(new Response(null, { status: 404 }));
      stubConnectionsResourceApi.gatewayV1ConnectionsIdDeleteRaw.rejects(error);

      const promise = tryToDeleteConnection(testConnection.id);

      await assert.doesNotReject(promise);
    });
  }

  for (const [connection, expectedTimeoutMs] of [
    [TEST_CCLOUD_CONNECTION, CCLOUD_CONNECTION_UPDATE_TIMEOUT_MS],
    [TEST_LOCAL_CONNECTION, undefined],
    [TEST_DIRECT_CONNECTION, undefined],
  ] as const) {
    it(`${connection.spec.type}: tryToUpdateConnection() should use the ${expectedTimeoutMs ? "longer CCloud update" : "default"} timeout`, async () => {
      stubConnectionsResourceApi.gatewayV1ConnectionsIdPatch.resolves(connection);

      await tryToUpdateConnection(connection.spec);

      sinon.assert.calledOnceWithExactly(
        stubbedSidecar.getConnectionsResourceApi,
        expectedTimeoutMs,
      );
    });
  }

  it("tryToCreateConnection() should give a dry run the longer connection test timeout", async () => {
    stubConnectionsResourceApi.gatewayV1ConnectionsPost.resolves(TEST_DIRECT_CONNECTION);

    await tryToCreateConnection(TEST_DIRECT_CONNECTION.spec, true);

    sinon.assert.calledOnceWithExactly(
      stubbedSidecar.getConnectionsResourceApi,
      CONNECTION_TEST_TIMEOUT_MS,
    );
  });
});

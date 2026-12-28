import assert from "assert";
import * as sinon from "sinon";

import {
  TEST_DIRECT_ENVIRONMENT,
  TEST_DIRECT_ENVIRONMENT_ID,
  TEST_DIRECT_KAFKA_CLUSTER,
  TEST_DIRECT_SCHEMA_REGISTRY,
} from "../../tests/unit/testResources";
import { TEST_DIRECT_CONNECTION_ID } from "../../tests/unit/testResources/connection";
import * as directGraphQl from "../graphql/direct";
import { DirectEnvironment } from "../models/environment";
import type { EnvironmentId } from "../models/resource";
import { COARSE_LOAD_RETRY_COOLDOWN_MS } from "./cachingResourceLoader";
import { DirectResourceLoader } from "./directResourceLoader";

describe("DirectResourceLoader", () => {
  let myEnvironment: DirectEnvironment;

  let sandbox: sinon.SinonSandbox;
  let loader: DirectResourceLoader;
  let getDirectResourcesStub: sinon.SinonStub;

  beforeEach(async () => {
    loader = new DirectResourceLoader(TEST_DIRECT_CONNECTION_ID);

    sandbox = sinon.createSandbox();

    // Use the test fixture with Kafka cluster and Schema Registry configured
    myEnvironment = new DirectEnvironment({
      ...TEST_DIRECT_ENVIRONMENT,
      kafkaClusters: [TEST_DIRECT_KAFKA_CLUSTER],
      kafkaConfigured: true,
      schemaRegistry: TEST_DIRECT_SCHEMA_REGISTRY,
      schemaRegistryConfigured: false,
    });

    // stub getDirectResources() to return our test environment.
    getDirectResourcesStub = sandbox
      .stub(directGraphQl, "getDirectResources")
      .resolves(myEnvironment);

    // Ensure workspace storage cached data for this connection id is cleared before each test.
    await loader.reset();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("getEnvironments()", () => {
    it("Deep fetches once and caches the result", async () => {
      const environments = await loader.getEnvironments();
      sinon.assert.calledOnce(getDirectResourcesStub);
      assert.deepStrictEqual(environments, [myEnvironment], "first fetch");

      // Call again, should not call the stub again.
      const cachedEnvironments = await loader.getEnvironments();
      sinon.assert.calledOnce(getDirectResourcesStub);
      assert.deepStrictEqual(cachedEnvironments, [myEnvironment], "secton fetch");

      // Call with forceDeepRefresh, should call the stub again.
      const refreshedEnvironments = await loader.getEnvironments(true);
      sinon.assert.calledTwice(getDirectResourcesStub);
      assert.deepStrictEqual(refreshedEnvironments, [myEnvironment], "third fetch");
    });

    describe("when getDirectResources returns undefined", () => {
      let clock: sinon.SinonFakeTimers;

      beforeEach(() => {
        clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
        getDirectResourcesStub.resolves(undefined);
      });

      it("should not cache, and should retry after the cooldown", async () => {
        const environments = await loader.getEnvironments();
        sinon.assert.calledOnce(getDirectResourcesStub);
        assert.deepStrictEqual(environments, []);

        // Call again after the cooldown, should call the stub again since nothing was cached
        clock.tick(COARSE_LOAD_RETRY_COOLDOWN_MS + 1);
        const secondCallEnvironments = await loader.getEnvironments();
        sinon.assert.calledTwice(getDirectResourcesStub);
        assert.deepStrictEqual(secondCallEnvironments, []);

        // Now fix the stub to return a valid environment
        getDirectResourcesStub.resolves(myEnvironment);
        clock.tick(COARSE_LOAD_RETRY_COOLDOWN_MS + 1);
        const thirdCallEnvironments = await loader.getEnvironments();
        sinon.assert.calledThrice(getDirectResourcesStub);
        assert.deepStrictEqual(thirdCallEnvironments, [myEnvironment]);

        // Fourth call should use cache now
        const fourthCallEnvironments = await loader.getEnvironments();
        sinon.assert.calledThrice(getDirectResourcesStub); // Should still be 3 calls
        assert.deepStrictEqual(fourthCallEnvironments, [myEnvironment]);
      });

      it("should not refetch during the cooldown", async () => {
        await loader.getEnvironments();
        clock.tick(COARSE_LOAD_RETRY_COOLDOWN_MS - 1);

        const environments = await loader.getEnvironments();

        sinon.assert.calledOnce(getDirectResourcesStub);
        assert.deepStrictEqual(environments, []);
      });

      it("should refetch on a deep refresh during the cooldown", async () => {
        await loader.getEnvironments();
        getDirectResourcesStub.resolves(myEnvironment);

        const environments = await loader.getEnvironments(true);

        sinon.assert.calledTwice(getDirectResourcesStub);
        assert.deepStrictEqual(environments, [myEnvironment]);
      });

      it("should not refetch after a deep refresh whose load returned undefined", async () => {
        await loader.getEnvironments(true);

        const schemaRegistries = await loader.getSchemaRegistries();

        sinon.assert.calledOnce(getDirectResourcesStub);
        assert.deepStrictEqual(schemaRegistries, []);
      });

      it("should not start the cooldown from a load that a reset superseded", async () => {
        let finishStaleLoad: (value: undefined) => void = () => {};
        getDirectResourcesStub.onFirstCall().returns(
          new Promise<undefined>((resolve) => {
            finishStaleLoad = resolve;
          }),
        );
        const staleLoad = loader.getEnvironments();
        await loader.reset();
        finishStaleLoad(undefined);
        await staleLoad;
        getDirectResourcesStub.resolves(myEnvironment);

        const environments = await loader.getEnvironments();

        sinon.assert.calledTwice(getDirectResourcesStub);
        assert.deepStrictEqual(environments, [myEnvironment]);
      });

      it("should wait for the current load when a superseded load finishes first", async () => {
        let finishStaleLoad: (value: undefined) => void = () => {};
        let finishCurrentLoad: (value: DirectEnvironment) => void = () => {};
        getDirectResourcesStub.onFirstCall().returns(
          new Promise<undefined>((resolve) => {
            finishStaleLoad = resolve;
          }),
        );
        let markCurrentLoadStarted: () => void = () => {};
        const currentLoadStarted = new Promise<void>((resolve) => {
          markCurrentLoadStarted = resolve;
        });
        getDirectResourcesStub.onSecondCall().callsFake(() => {
          markCurrentLoadStarted();
          return new Promise<DirectEnvironment>((resolve) => {
            finishCurrentLoad = resolve;
          });
        });
        const staleLoad = loader.getEnvironments();
        const currentLoad = loader.getEnvironments(true);
        await currentLoadStarted;
        finishStaleLoad(undefined);
        await staleLoad;

        const waitingCall = loader.getEnvironments();
        finishCurrentLoad(myEnvironment);
        const environments = await waitingCall;
        await currentLoad;

        sinon.assert.calledTwice(getDirectResourcesStub);
        assert.deepStrictEqual(environments, [myEnvironment]);
      });

      it("should treat a clock that moved backward as the cooldown having ended", async () => {
        await loader.getEnvironments();
        clock.setSystemTime(Date.now() - 60 * 60 * 1000);
        getDirectResourcesStub.resolves(myEnvironment);

        const environments = await loader.getEnvironments();

        sinon.assert.calledTwice(getDirectResourcesStub);
        assert.deepStrictEqual(environments, [myEnvironment]);
      });
    });
  });

  describe("reset()", () => {
    it("Clears the cached environments", async () => {
      await loader.getEnvironments(); // Load and cache first.
      sinon.assert.calledOnce(getDirectResourcesStub);
      await loader.reset(); // Clear the cache.
      await loader.getEnvironments(); // Should call the stub again.
      sinon.assert.calledTwice(getDirectResourcesStub); // Should have called the stub again.
    });
  });

  describe("getKafkaClustersForEnvironmentId()", () => {
    it("Returns Kafka clusters for the specified environment ID", async () => {
      const kafkaClusters = await loader.getKafkaClustersForEnvironmentId(
        TEST_DIRECT_ENVIRONMENT_ID,
      );
      assert.deepStrictEqual(kafkaClusters, myEnvironment.kafkaClusters);
    });

    it("Returns empty array for unknown environment ID", async () => {
      const empty = await loader.getKafkaClustersForEnvironmentId(
        "unknown-environment-id" as EnvironmentId,
      );
      assert.deepStrictEqual([], empty);
    });
  });

  describe("getSchemaRegistries()", () => {
    it("Returns the expected schema registry", async () => {
      const schemaRegistries = await loader.getSchemaRegistries();
      assert.deepStrictEqual(schemaRegistries, [myEnvironment.schemaRegistry]);
    });

    it("Returns an empty array if no schema registries are configured", async () => {
      // Modify the environment to not have a schema registry.
      myEnvironment.schemaRegistry = undefined;
      const schemaRegistries = await loader.getSchemaRegistries();
      assert.deepStrictEqual(schemaRegistries, []);
    });
  });

  describe("getSchemaRegistryForEnvironmentId()", () => {
    it("should fetch the environments once when getDirectResources returns undefined", async () => {
      getDirectResourcesStub.resolves(undefined);

      const schemaRegistry = await loader.getSchemaRegistryForEnvironmentId(myEnvironment.id);

      sinon.assert.calledOnce(getDirectResourcesStub);
      assert.strictEqual(schemaRegistry, undefined);
    });

    it("Returns the schema registry for the specified environment ID", async () => {
      const schemaRegistry = await loader.getSchemaRegistryForEnvironmentId(
        TEST_DIRECT_ENVIRONMENT_ID,
      );
      assert.deepStrictEqual(schemaRegistry, myEnvironment.schemaRegistry);
    });

    it("Returns undefined for an environment without a schema registry", async () => {
      const schemaRegistry = await loader.getSchemaRegistryForEnvironmentId(
        "another-environment-id" as EnvironmentId,
      );
      assert.strictEqual(schemaRegistry, undefined);
    });
  });
});

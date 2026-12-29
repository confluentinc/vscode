import assert from "assert";
import * as sinon from "sinon";
import { getSidecarStub } from "../../../tests/stubs/sidecar";
import {
  TEST_CCLOUD_FLINK_DB_KAFKA_CLUSTER,
  TEST_CCLOUD_KAFKA_CLUSTER,
  TEST_LOCAL_KAFKA_CLUSTER,
  TEST_LOCAL_SCHEMA_REGISTRY,
} from "../../../tests/unit/testResources";
import { TEST_CCLOUD_FLINK_COMPUTE_POOL } from "../../../tests/unit/testResources/flinkComputePool";
import { TEST_CCLOUD_ORGANIZATION_ID } from "../../../tests/unit/testResources/organization";
import {
  createResponseError,
  createTestTopicData,
  createUnreadableResponseError,
  proxyTimeoutBody,
} from "../../../tests/unit/testUtils";
import { ConsumerGroupV3Api, TopicV3Api } from "../../clients/kafkaRest";
import type {
  ConsumerData,
  ConsumerDataList,
  ConsumerGroupData,
  ConsumerGroupDataList,
  Relationship,
  TopicData,
} from "../../clients/kafkaRest/models";
import type {
  GetSchemaByVersionRequest,
  Schema as ResponseSchema,
} from "../../clients/schemaRegistryRest";
import { SubjectsV1Api } from "../../clients/schemaRegistryRest";
import type { IFlinkStatementSubmitParameters } from "../../flinkSql/statementUtils";
import { ConsumerGroupState } from "../../models/consumerGroup";
import type { Schema } from "../../models/schema";
import { SchemaType, Subject } from "../../models/schema";
import type * as sidecar from "../../sidecar";
import { SIDECAR_REQUEST_TIMEOUT_MS } from "../../sidecar/constants";
import { SidecarRequestTimeoutError } from "../../sidecar/errors";
import * as privateNetworking from "../../utils/privateNetworking";
import * as loaderUtils from "./loaderUtils";

// as from fetchTopics() result.
export const topicsResponseData: TopicData[] = [
  createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic1", ["READ", "WRITE"]),
  createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic2", ["READ", "WRITE"]),
  createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic3", ["READ", "WRITE"]),
  createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic4", ["READ", "WRITE"]),
];
// required for ConsumerGroupData/ConsumerGroupDataList but will be unused in the associated tests
const testMetadata = { self: "", resource_name: null };
const testRelationship: Relationship = { related: "" };

describe("loaderUtils.ts", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("correlateTopicsWithSchemaSubjects()", () => {
    it("should correlate topics with schema subjects as strings", () => {
      // topic 1-3 will be correlated with schema subjects, topic 4 will not.
      // (Include empty string subject to further exercise issue #2149.)
      const subjectStrings: string[] = ["topic1-value", "topic2-key", "topic3-Foo", ""];
      const subjects: Subject[] = subjectStrings.map(
        (name) =>
          new Subject(
            name,
            TEST_LOCAL_SCHEMA_REGISTRY.connectionId,
            TEST_LOCAL_SCHEMA_REGISTRY.environmentId,
            TEST_LOCAL_SCHEMA_REGISTRY.id,
          ),
      );

      const results = loaderUtils.correlateTopicsWithSchemaSubjects(
        TEST_LOCAL_KAFKA_CLUSTER,
        topicsResponseData,
        subjects,
      );

      assert.ok(results[0].hasSchema);
      assert.ok(results[1].hasSchema);
      assert.ok(results[2].hasSchema);
      assert.ok(!results[3].hasSchema);

      // None should be flinkable, as this is not a CCloud cluster.
      results.forEach((t) => assert.ok(!t.isFlinkable));
    });

    it("should assign isFlinkable based on whether or not the cluster is a Flinkable CCloud cluster", () => {
      // no subjects, just looking to see if isFlinkable is set correctly.
      const subjects: Subject[] = [];

      const ccloudFlinkableResults = loaderUtils.correlateTopicsWithSchemaSubjects(
        TEST_CCLOUD_FLINK_DB_KAFKA_CLUSTER,
        topicsResponseData,
        subjects,
      );
      ccloudFlinkableResults.forEach((t) =>
        assert.ok(t.isFlinkable, "CCloud Flinkable cluster should have flinkable topics"),
      );

      assert.ok(
        TEST_CCLOUD_KAFKA_CLUSTER.isFlinkable() === false,
        "Expected TEST_CCLOUD_KAFKA_CLUSTER to not be Flinkable",
      );
      const ccloudNonFlinkableResults = loaderUtils.correlateTopicsWithSchemaSubjects(
        TEST_CCLOUD_KAFKA_CLUSTER, // Not Flinkable
        topicsResponseData,
        subjects,
      );
      ccloudNonFlinkableResults.forEach((t) =>
        assert.ok(!t.isFlinkable, "CCloud non-Flinkable cluster should not have flinkable topics"),
      );

      const localResults = loaderUtils.correlateTopicsWithSchemaSubjects(
        TEST_LOCAL_KAFKA_CLUSTER,
        topicsResponseData,
        subjects,
      );
      localResults.forEach((t) =>
        assert.ok(!t.isFlinkable, "Local cluster should not have flinkable topics"),
      );
    });
  });

  describe("fetchSubjects() and fetchSchemasForSubject() tests", () => {
    // Common suite and setup for loaderUtils functions that interact with SubjectsV1Api.
    let stubbedSubjectsV1Api: sinon.SinonStubbedInstance<SubjectsV1Api>;

    beforeEach(() => {
      const stubbedSidecar: sinon.SinonStubbedInstance<sidecar.SidecarHandle> =
        getSidecarStub(sandbox);
      stubbedSubjectsV1Api = sandbox.createStubInstance(SubjectsV1Api);
      stubbedSidecar.getSubjectsV1Api.returns(stubbedSubjectsV1Api);
    });

    it("fetchSubjects() should return subjects sorted", async () => {
      const subjectsRaw = ["Subject2", "subject3", "subject1"];
      stubbedSubjectsV1Api.list.resolves(subjectsRaw);

      const subjects = await loaderUtils.fetchSubjects(TEST_LOCAL_SCHEMA_REGISTRY);
      const subjectStrings = subjects.map((s) => s.name);

      // be sure to test against a wholly separate array, 'cause .sort() is in-place.
      // Will do a locale search which is case independent
      assert.deepStrictEqual(subjectStrings, ["subject1", "Subject2", "subject3"]);
    });

    it("fetchSubjects() should work with empty string subjects", async () => {
      stubbedSubjectsV1Api.list.resolves(["subject1", "", "subject2"]);
      const subjects = await loaderUtils.fetchSubjects(TEST_LOCAL_SCHEMA_REGISTRY);
      const subjectStrings = subjects.map((s) => s.name);
      // Should include the empty string subject.
      assert.deepStrictEqual(subjectStrings, ["", "subject1", "subject2"]);
    });

    it("fetchSchemasForSubject() should fetch versions of schemas for a given subject", async () => {
      const subject: string = "topic1-value";

      // When fetchSchemasForSubject() starts out and determines the versions of the subject, will
      // learn that there are 3 versions. And as if version 1 was soft deleted.
      const versions = [2, 3, 4];
      stubbedSubjectsV1Api.listVersions.resolves(versions);

      // Then will ultimately drive the getSchemaByVersion() API client call for each version.
      async function fakeGetSchemaByVersion(
        request: GetSchemaByVersionRequest,
      ): Promise<ResponseSchema> {
        return {
          id: Number.parseInt(request.version) + 10000,
          subject: request.subject,
          version: parseInt(request.version),
          schema: "insert schema document here",
          schemaType: "AVRO",
        };
      }
      stubbedSubjectsV1Api.getSchemaByVersion.callsFake(fakeGetSchemaByVersion);

      // Make the function call. Should drive the above stubs using executeInWorkerPool()
      // and demultiplex its results properly.
      const schemas: Schema[] = await loaderUtils.fetchSchemasForSubject(
        TEST_LOCAL_SCHEMA_REGISTRY,
        subject,
      );

      assert.equal(schemas.length, versions.length);

      // Should be in the right order (descending by version)...
      assert.deepEqual(
        schemas.map((schema) => schema.version),
        versions.sort((a, b) => b - a),
      );

      // And each schema should have the right properties as from fakeGetSchemaByVersion().
      for (const schema of schemas) {
        assert.equal(schema.subject, subject);
        assert.equal(schema.type, SchemaType.Avro);
        assert.equal(schema.id, schema.version + 10000);
      }
    });

    it("fetchSchemasForSubject() throws if any single version fetch fails", async () => {
      const subject: string = "topic1-value";

      // When fetchSchemasForSubject() starts out and determines the versions of the subject, will
      // learn that there are 3 versions. And as if version 1 was soft deleted.
      const versions = [2, 3, 4];
      stubbedSubjectsV1Api.listVersions.resolves(versions);

      // Then will ultimately drive the getSchemaByVersion() API client call for each version.
      async function fakeGetSchemaByVersion(
        request: GetSchemaByVersionRequest,
      ): Promise<ResponseSchema> {
        if (request.version === "3") {
          throw new Error("Failed to fetch schema");
        }
        return {
          id: Number.parseInt(request.version) + 10000,
          subject: request.subject,
          version: parseInt(request.version),
          schema: "insert schema document here",
          schemaType: "AVRO",
        };
      }
      stubbedSubjectsV1Api.getSchemaByVersion.callsFake(fakeGetSchemaByVersion);

      // Make the function call. Should drive the above stubs using executeInWorkerPool()
      // and demultiplex its results properly, which in this case means noticing the
      // error and re-throwing it.
      await assert.rejects(
        loaderUtils.fetchSchemasForSubject(TEST_LOCAL_SCHEMA_REGISTRY, subject),
        new Error("Failed to fetch schema"),
      );
    });
  });

  describe("fetchTopics()", () => {
    let mockSidecar: sinon.SinonStubbedInstance<sidecar.SidecarHandle>;
    let mockClient: sinon.SinonStubbedInstance<TopicV3Api>;

    beforeEach(() => {
      mockSidecar = getSidecarStub(sandbox);
      mockClient = sandbox.createStubInstance(TopicV3Api);
      mockSidecar.getTopicV3Api.returns(mockClient);
    });

    it("fetchTopics should return sorted topics", async () => {
      // Not sorted route result.
      const topicsResponseData: TopicData[] = [
        createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic3", ["READ", "WRITE"]),
        createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic4", ["READ", "WRITE"]),
        createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic1", ["READ", "WRITE"]),
        createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic2", ["READ", "WRITE"]),
      ];

      mockClient.listKafkaTopics.resolves({
        kind: "kind",
        metadata: {} as any,
        data: topicsResponseData,
      });

      const topics = await loaderUtils.fetchTopics(TEST_LOCAL_KAFKA_CLUSTER);

      // Check that the topics are sorted by name.
      const topicNames = topics.map((t) => t.topic_name);
      assert.deepStrictEqual(topicNames, ["topic1", "topic2", "topic3", "topic4"]);
    });

    it("fetchTopics should exclude virtual topics with 0 replication factor", async () => {
      const topicsResponseData: TopicData[] = [
        createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic1", ["READ", "WRITE"], 1),
        createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic2", ["READ", "WRITE"], 0), // virtual topic
        createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic3", ["READ", "WRITE"], 3),
        createTestTopicData(TEST_LOCAL_KAFKA_CLUSTER.id, "topic4", ["READ", "WRITE"], 0), // virtual topic
      ];

      mockClient.listKafkaTopics.resolves({
        kind: "kind",
        metadata: {} as any,
        data: topicsResponseData,
      });

      const topics = await loaderUtils.fetchTopics(TEST_LOCAL_KAFKA_CLUSTER);

      // Check that the topics with replication_factor 0 are excluded.
      const topicNames = topics.map((t) => t.topic_name);
      assert.deepStrictEqual(topicNames, ["topic1", "topic3"]);
    });

    describe("fetchTopics error handling", () => {
      let containsPrivateNetworkPatternStub: sinon.SinonStub;
      let showPrivateNetworkingHelpNotificationStub: sinon.SinonStub;

      beforeEach(() => {
        containsPrivateNetworkPatternStub = sandbox.stub(
          privateNetworking,
          "containsPrivateNetworkPattern",
        );

        showPrivateNetworkingHelpNotificationStub = sandbox.stub(
          privateNetworking,
          "showPrivateNetworkingHelpNotification",
        );

        const errorResponse = createResponseError(500, "error message", "{}");
        mockClient.listKafkaTopics.rejects(errorResponse);
      });

      it("fetchTopics should show private networking help notification when notices private networking symptom", async () => {
        containsPrivateNetworkPatternStub.returns(true);

        const results = await loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER);
        assert.deepStrictEqual(results, []);

        sinon.assert.calledOnce(showPrivateNetworkingHelpNotificationStub);
      });

      it("fetchTopics should throw TopicFetchError when not private networking symptom ResponseError", async () => {
        containsPrivateNetworkPatternStub.returns(false);

        await assert.rejects(
          loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER),
          loaderUtils.TopicFetchError,
        );

        sinon.assert.notCalled(showPrivateNetworkingHelpNotificationStub);
      });

      it("fetchTopics should say which host timed out for a sidecar proxy timeout", async () => {
        const title = "pkc-123.confluent.cloud didn't respond within 20s";
        mockClient.listKafkaTopics.rejects(
          createResponseError(504, "Gateway Timeout", JSON.stringify(proxyTimeoutBody(title))),
        );

        await assert.rejects(
          loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER),
          (err) => err instanceof loaderUtils.TopicFetchError && err.message === title,
        );
      });

      it("fetchTopics should name the Kafka cluster for a sidecar 504 whose body can't be read", async () => {
        const unreadable = createUnreadableResponseError(504);
        mockClient.listKafkaTopics.rejects(unreadable);

        await assert.rejects(
          loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER),
          (err) =>
            err instanceof loaderUtils.TopicFetchError &&
            err.message === "Timed out waiting for the Kafka cluster" &&
            err.cause === unreadable,
        );
      });

      it("fetchTopics should give the HTTP status for any other error whose body can't be read", async () => {
        const unreadable = createUnreadableResponseError(503);
        mockClient.listKafkaTopics.rejects(unreadable);

        await assert.rejects(
          loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER),
          (err) =>
            err instanceof loaderUtils.TopicFetchError &&
            err.message === "HTTP 503" &&
            err.cause === unreadable,
        );
      });

      it("fetchTopics should give the HTTP status for any other error with an empty body", async () => {
        const emptyBody = createResponseError(503, "Service Unavailable", "");
        mockClient.listKafkaTopics.rejects(emptyBody);

        await assert.rejects(
          loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER),
          (err) =>
            err instanceof loaderUtils.TopicFetchError &&
            err.message === "HTTP 503" &&
            err.cause === emptyBody,
        );
      });

      it("fetchTopics should keep the body in the message for any other error that has one", async () => {
        const body = { error_code: 40301, message: "Not authorized" };
        mockClient.listKafkaTopics.rejects(
          createResponseError(403, "Forbidden", JSON.stringify(body)),
        );

        await assert.rejects(
          loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER),
          (err) =>
            err instanceof loaderUtils.TopicFetchError && err.message === JSON.stringify(body),
        );
      });

      it("fetchTopics should name the Kafka cluster, not the sidecar URL, for a client-side timeout", async () => {
        const timeout = new SidecarRequestTimeoutError(
          "Request to the sidecar (GET http://127.0.0.1:26636/kafka/v3/clusters/c/topics)",
          SIDECAR_REQUEST_TIMEOUT_MS,
          new Error("timeout"),
        );
        mockClient.listKafkaTopics.rejects(timeout);

        await assert.rejects(
          loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER),
          (err) =>
            err instanceof loaderUtils.TopicFetchError &&
            err.message === "Timed out waiting for the Kafka cluster" &&
            err.cause === timeout,
        );
      });

      it("fetchTopics should throw TopicFetchError with the original message when not a ResponseError", async () => {
        mockClient.listKafkaTopics.rejects(new Error("Some other error"));

        await assert.rejects(
          loaderUtils.fetchTopics(TEST_CCLOUD_KAFKA_CLUSTER),
          (err) => err instanceof loaderUtils.TopicFetchError && err.message === "Some other error",
        );

        sinon.assert.notCalled(showPrivateNetworkingHelpNotificationStub);
      });
    });
  });

  describe("fetchConsumerGroups()", () => {
    let stubbedSidecar: sinon.SinonStubbedInstance<sidecar.SidecarHandle>;
    let stubbedClient: sinon.SinonStubbedInstance<ConsumerGroupV3Api>;

    beforeEach(() => {
      stubbedSidecar = getSidecarStub(sandbox);
      stubbedClient = sandbox.createStubInstance(ConsumerGroupV3Api);
      stubbedSidecar.getConsumerGroupV3Api.returns(stubbedClient);
    });

    it("should return a ConsumerGroupData array from listKafkaConsumerGroups", async () => {
      const testGroups: ConsumerGroupData[] = [
        {
          kind: "KafkaConsumerGroup",
          cluster_id: TEST_LOCAL_KAFKA_CLUSTER.id,
          consumer_group_id: "group-1",
          is_simple: false,
          partition_assignor: "range",
          state: "Stable",
          metadata: testMetadata,
          coordinator: testRelationship,
          lag_summary: testRelationship,
        },
        {
          kind: "KafkaConsumerGroup",
          cluster_id: TEST_LOCAL_KAFKA_CLUSTER.id,
          consumer_group_id: "group-2",
          is_simple: false,
          partition_assignor: "range",
          state: "Empty",
          metadata: testMetadata,
          coordinator: testRelationship,
          lag_summary: testRelationship,
        },
      ];
      const testResponse: ConsumerGroupDataList = {
        kind: "KafkaConsumerGroupList",
        data: testGroups,
        metadata: testMetadata,
      };
      stubbedClient.listKafkaConsumerGroups.resolves(testResponse);

      const result = await loaderUtils.fetchConsumerGroups(TEST_LOCAL_KAFKA_CLUSTER);

      assert.strictEqual(result.length, 2);
      assert.deepStrictEqual(result[0], testGroups[0]);
      assert.deepStrictEqual(result[1], testGroups[1]);
      sinon.assert.calledOnceWithExactly(stubbedClient.listKafkaConsumerGroups, {
        cluster_id: TEST_LOCAL_KAFKA_CLUSTER.id,
      });
    });

    it("should return an empty array when no consumer groups exist", async () => {
      stubbedClient.listKafkaConsumerGroups.resolves({
        kind: "KafkaConsumerGroupList",
        data: [],
        metadata: testMetadata,
      });

      const result = await loaderUtils.fetchConsumerGroups(TEST_LOCAL_KAFKA_CLUSTER);

      assert.strictEqual(result.length, 0);
    });

    it("should propagate API errors from listKafkaConsumerGroups", async () => {
      stubbedClient.listKafkaConsumerGroups.rejects(new Error("Connection refused"));

      await assert.rejects(loaderUtils.fetchConsumerGroups(TEST_LOCAL_KAFKA_CLUSTER), {
        message: "Connection refused",
      });
    });

    it("should say which host timed out for a sidecar proxy timeout", async () => {
      const title = "pkc-123.confluent.cloud didn't respond within 20s";
      const proxyTimeout = createResponseError(
        504,
        "Gateway Timeout",
        JSON.stringify(proxyTimeoutBody(title)),
      );
      stubbedClient.listKafkaConsumerGroups.rejects(proxyTimeout);

      await assert.rejects(
        loaderUtils.fetchConsumerGroups(TEST_CCLOUD_KAFKA_CLUSTER),
        (err) => err instanceof Error && err.message === title && err.cause === proxyTimeout,
      );
    });

    it("should name the Kafka cluster, not the sidecar URL, for a client-side timeout", async () => {
      const timeout = new SidecarRequestTimeoutError(
        "Request to the sidecar (GET http://127.0.0.1:26636/kafka/v3/clusters/c/consumer-groups)",
        SIDECAR_REQUEST_TIMEOUT_MS,
        new Error("timeout"),
      );
      stubbedClient.listKafkaConsumerGroups.rejects(timeout);

      await assert.rejects(
        loaderUtils.fetchConsumerGroups(TEST_CCLOUD_KAFKA_CLUSTER),
        (err) =>
          err instanceof Error &&
          err.message === "Timed out waiting for the Kafka cluster" &&
          err.cause === timeout,
      );
    });

    it("should pass on a response error that isn't a timeout unchanged", async () => {
      const serverError = createResponseError(500, "Internal Server Error", "{}");
      stubbedClient.listKafkaConsumerGroups.rejects(serverError);

      await assert.rejects(
        loaderUtils.fetchConsumerGroups(TEST_CCLOUD_KAFKA_CLUSTER),
        (err) => err === serverError,
      );
    });

    it("should pass on a response error whose body can't be read unchanged", async () => {
      const unreadable = createUnreadableResponseError(500);
      stubbedClient.listKafkaConsumerGroups.rejects(unreadable);

      await assert.rejects(
        loaderUtils.fetchConsumerGroups(TEST_CCLOUD_KAFKA_CLUSTER),
        (err) => err === unreadable,
      );
    });

    it("should name the Kafka cluster for a sidecar 504 whose body can't be read", async () => {
      const unreadable = createUnreadableResponseError(504);
      stubbedClient.listKafkaConsumerGroups.rejects(unreadable);

      await assert.rejects(
        loaderUtils.fetchConsumerGroups(TEST_CCLOUD_KAFKA_CLUSTER),
        (err) =>
          err instanceof Error &&
          err.message === "Timed out waiting for the Kafka cluster" &&
          err.cause === unreadable,
      );
    });
  });

  describe("fetchConsumerGroupMembers()", () => {
    let stubbedSidecar: sinon.SinonStubbedInstance<sidecar.SidecarHandle>;
    let stubbedClient: sinon.SinonStubbedInstance<ConsumerGroupV3Api>;

    const testGroupId = "test-group";

    beforeEach(() => {
      stubbedSidecar = getSidecarStub(sandbox);
      stubbedClient = sandbox.createStubInstance(ConsumerGroupV3Api);
      stubbedSidecar.getConsumerGroupV3Api.returns(stubbedClient);
    });

    it("should return a ConsumerData array from listKafkaConsumers", async () => {
      const testConsumers: ConsumerData[] = [
        {
          kind: "KafkaConsumer",
          cluster_id: TEST_LOCAL_KAFKA_CLUSTER.id,
          consumer_group_id: testGroupId,
          consumer_id: "consumer-1",
          client_id: "client-1",
          instance_id: "instance-1",
          metadata: testMetadata,
          assignments: testRelationship,
        },
        {
          kind: "KafkaConsumer",
          cluster_id: TEST_LOCAL_KAFKA_CLUSTER.id,
          consumer_group_id: testGroupId,
          consumer_id: "consumer-2",
          client_id: "client-2",
          instance_id: "instance-2",
          metadata: testMetadata,
          assignments: testRelationship,
        },
      ];
      const testResponse: ConsumerDataList = {
        kind: "KafkaConsumerList",
        data: testConsumers,
        metadata: testMetadata,
      };
      stubbedClient.listKafkaConsumers.resolves(testResponse);

      const result = await loaderUtils.fetchConsumerGroupMembers(
        TEST_LOCAL_KAFKA_CLUSTER,
        testGroupId,
      );

      assert.strictEqual(result.length, 2);
      assert.deepStrictEqual(result[0], testConsumers[0]);
      assert.deepStrictEqual(result[1], testConsumers[1]);
      sinon.assert.calledOnceWithExactly(stubbedClient.listKafkaConsumers, {
        cluster_id: TEST_LOCAL_KAFKA_CLUSTER.id,
        consumer_group_id: testGroupId,
      });
    });

    it("should return an empty array when a consumer group has no (active) consumers/members", async () => {
      stubbedClient.listKafkaConsumers.resolves({
        kind: "KafkaConsumerList",
        metadata: testMetadata,
        data: [],
      });

      const result = await loaderUtils.fetchConsumerGroupMembers(
        TEST_LOCAL_KAFKA_CLUSTER,
        testGroupId,
      );

      assert.strictEqual(result.length, 0);
      sinon.assert.calledOnceWithExactly(stubbedClient.listKafkaConsumers, {
        cluster_id: TEST_LOCAL_KAFKA_CLUSTER.id,
        consumer_group_id: testGroupId,
      });
    });

    it("should propagate API errors from listKafkaConsumers", async () => {
      stubbedClient.listKafkaConsumers.rejects(new Error("Connection refused"));

      await assert.rejects(
        loaderUtils.fetchConsumerGroupMembers(TEST_LOCAL_KAFKA_CLUSTER, testGroupId),
        { message: "Connection refused" },
      );
    });
  });

  describe("toConsumerGroupState()", () => {
    it("should return the matching enum value for each valid state", () => {
      for (const state of Object.values(ConsumerGroupState)) {
        assert.strictEqual(loaderUtils.toConsumerGroupState(state), state);
      }
    });

    it("should match case-insensitively", () => {
      assert.strictEqual(loaderUtils.toConsumerGroupState("stable"), ConsumerGroupState.Stable);
      assert.strictEqual(loaderUtils.toConsumerGroupState("Stable"), ConsumerGroupState.Stable);
      assert.strictEqual(loaderUtils.toConsumerGroupState("dead"), ConsumerGroupState.Dead);
    });

    const unknownInputs: [string, string | undefined][] = [
      ["an unrecognized state string", "SOME_NEW_STATE"],
      ["undefined", undefined],
      ["an empty string", ""],
    ];

    for (const [label, input] of unknownInputs) {
      it(`should return Unknown for ${label}`, () => {
        assert.strictEqual(loaderUtils.toConsumerGroupState(input), ConsumerGroupState.Unknown);
      });
    }
  });

  describe("parseCoordinatorId()", () => {
    it("should parse broker ID from a full Kafka REST URL", () => {
      const url = "http://localhost:26636/kafka/v3/clusters/lkc-abc123/brokers/2";
      assert.strictEqual(loaderUtils.parseCoordinatorId(url), 2);
    });

    it("should parse broker ID from a CCloud-style URL", () => {
      const url =
        "https://pkc-abc123.us-east-1.aws.confluent.cloud/kafka/v3/clusters/lkc-5vmjd8/brokers/0";
      assert.strictEqual(loaderUtils.parseCoordinatorId(url), 0);
    });

    it("should parse a plain numeric string", () => {
      assert.strictEqual(loaderUtils.parseCoordinatorId("7"), 7);
    });

    it("should return null for undefined", () => {
      assert.strictEqual(loaderUtils.parseCoordinatorId(undefined), null);
    });

    it("should return null for empty string", () => {
      assert.strictEqual(loaderUtils.parseCoordinatorId(""), null);
    });

    it("should return null when the last segment is non-numeric", () => {
      assert.strictEqual(
        loaderUtils.parseCoordinatorId(
          "http://localhost/kafka/v3/clusters/lkc-abc123/brokers/notanumber",
        ),
        null,
      );
    });
  });

  describe("generateFlinkStatementKey()", () => {
    const mainStatementParams: IFlinkStatementSubmitParameters = {
      statement: "SHOW USER FUNCTIONS",
      statementName: "name",
      organizationId: TEST_CCLOUD_ORGANIZATION_ID,
      computePool: TEST_CCLOUD_FLINK_COMPUTE_POOL,
      hidden: true, // Hidden statement, user didn't author it.
      properties: TEST_CCLOUD_FLINK_DB_KAFKA_CLUSTER.toFlinkSpecProperties(),
    };

    it("should generate the same key for identical parameters", () => {
      const key1 = loaderUtils.generateFlinkStatementKey(mainStatementParams);
      const key2 = loaderUtils.generateFlinkStatementKey(mainStatementParams);
      assert.strictEqual(key1, key2);
    });

    it("should generate same key independent of statement name", () => {
      const differentNameParams: IFlinkStatementSubmitParameters = {
        ...mainStatementParams,
        statementName: "some-other-name",
      };
      const key1 = loaderUtils.generateFlinkStatementKey(mainStatementParams);
      const key2 = loaderUtils.generateFlinkStatementKey(differentNameParams);
      assert.strictEqual(key1, key2);
    });

    it("should generate different keys when compute pool id differs", () => {
      const differentComputePoolParams: IFlinkStatementSubmitParameters = {
        ...mainStatementParams,
        computePool: {
          ...mainStatementParams.computePool,
          id: "some-other-id",
        } as typeof mainStatementParams.computePool,
      };
      const key1 = loaderUtils.generateFlinkStatementKey(mainStatementParams);
      const key2 = loaderUtils.generateFlinkStatementKey(differentComputePoolParams);
      assert.notStrictEqual(key1, key2);
    });

    it("should generate different keys when current database differs", () => {
      const differentDatabaseParams: IFlinkStatementSubmitParameters = {
        ...mainStatementParams,
        properties: {
          ...mainStatementParams.properties,
          currentDatabase: "some-other-database",
        } as typeof mainStatementParams.properties,
      };
      const key1 = loaderUtils.generateFlinkStatementKey(mainStatementParams);
      const key2 = loaderUtils.generateFlinkStatementKey(differentDatabaseParams);
      assert.notStrictEqual(key1, key2);
    });

    it("should generate different keys when current catalog differs", () => {
      const differentCatalogParams: IFlinkStatementSubmitParameters = {
        ...mainStatementParams,
        properties: {
          ...mainStatementParams.properties,
          currentCatalog: "some-other-catalog",
        } as typeof mainStatementParams.properties,
      };
      const key1 = loaderUtils.generateFlinkStatementKey(mainStatementParams);
      const key2 = loaderUtils.generateFlinkStatementKey(differentCatalogParams);
      assert.notStrictEqual(key1, key2);
    });

    it("should generate different keys when statement text differs", () => {
      const differentStatementTextParams: IFlinkStatementSubmitParameters = {
        ...mainStatementParams,
        statement: "SHOW FUNCTIONS", // Slightly different statement text.
      };
      const key1 = loaderUtils.generateFlinkStatementKey(mainStatementParams);
      const key2 = loaderUtils.generateFlinkStatementKey(differentStatementTextParams);
      assert.notStrictEqual(key1, key2);
    });
  });
});

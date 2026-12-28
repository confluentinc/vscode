import * as assert from "assert";
import * as sinon from "sinon";
import type { InputBoxValidationMessage } from "vscode";
import { InputBoxValidationSeverity, languages, Uri, window } from "vscode";

import {
  getStubbedCCloudResourceLoader,
  getStubbedDirectResourceLoader,
  getStubbedLocalResourceLoader,
} from "../../../../tests/stubs/resourceLoaders";
import { getSidecarStub } from "../../../../tests/stubs/sidecar";
import {
  createUnreadableResponseError,
  proxyTimeoutBody,
  ResponseErrorSource,
} from "../../../../tests/unit/testUtils";
import {
  TEST_CCLOUD_KAFKA_TOPIC,
  TEST_CCLOUD_SCHEMA,
  TEST_CCLOUD_SCHEMA_REGISTRY,
  TEST_CCLOUD_SUBJECT,
  TEST_CCLOUD_SUBJECT_WITH_SCHEMAS,
  TEST_DIRECT_KAFKA_TOPIC,
  TEST_DIRECT_SCHEMA,
  TEST_DIRECT_SCHEMA_REGISTRY,
  TEST_DIRECT_SUBJECT,
  TEST_DIRECT_SUBJECT_WITH_SCHEMAS,
  TEST_LOCAL_KAFKA_TOPIC,
  TEST_LOCAL_SCHEMA,
  TEST_LOCAL_SCHEMA_REGISTRY,
  TEST_LOCAL_SUBJECT,
  TEST_LOCAL_SUBJECT_WITH_SCHEMAS,
} from "../../../../tests/unit/testResources";
import type { Configuration, RegisterRequest } from "../../../clients/schemaRegistryRest";
import { ResponseError, SchemasV1Api, SubjectsV1Api } from "../../../clients/schemaRegistryRest";
import { ConnectionType } from "../../../clients/sidecar";
import { schemaSubjectChanged, schemaVersionsChanged } from "../../../emitters";
import type { CCloudResourceLoader, ResourceLoader } from "../../../loaders";
import { Schema, SchemaType, Subject } from "../../../models/schema";
import type {
  CCloudSchemaRegistry,
  DirectSchemaRegistry,
  LocalSchemaRegistry,
} from "../../../models/schemaRegistry";
import { KafkaTopic } from "../../../models/topic";
import * as notifications from "../../../notifications";
import * as quickPicksSchemas from "../../../quickpicks/schemas";
import type { SidecarHandle } from "../../../sidecar";
import { SIDECAR_REQUEST_TIMEOUT_MS } from "../../../sidecar/constants";
import { SidecarRequestTimeoutError } from "../../../sidecar/errors";
import * as sentryClient from "../../../telemetry/sentryClient";
import { getSchemasViewProvider } from "../../../viewProviders/schemas";
import {
  chooseSubject,
  determineDraftSchemaUri,
  determineLatestSchema,
  determineSchemaType,
  documentHasErrors,
  extractDetail,
  getHighestRegisteredVersion,
  getLatestSchemasForTopic,
  getNewlyRegisteredVersion,
  parseConflictMessage,
  registerSchema,
  schemaFromString,
  schemaRegistrationMessage,
  updateRegistryCacheAndFindNewSchema,
  uploadSchema,
  validateNewSubject,
} from "./upload";

describe("commands/utils/schemaManagement/upload.ts", function () {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("determineLatestSchema()", () => {
    let stubbedLoader: sinon.SinonStubbedInstance<CCloudResourceLoader>;

    beforeEach(() => {
      stubbedLoader = getStubbedCCloudResourceLoader(sandbox);
    });

    it("should return first Schema from a Subject carrying Schemas", async () => {
      const result = await determineLatestSchema(TEST_CCLOUD_SUBJECT_WITH_SCHEMAS);

      assert.strictEqual(result, TEST_CCLOUD_SUBJECT_WITH_SCHEMAS.schemas![0]);
    });

    it("should fetch and return latest Schema when given Subject", async () => {
      const expectedSchema = TEST_CCLOUD_SCHEMA;
      const subject = TEST_CCLOUD_SUBJECT;

      stubbedLoader.getSchemasForSubject.resolves([expectedSchema]);

      const result = await determineLatestSchema(subject);

      assert.strictEqual(result, expectedSchema);
    });
  });

  describe("determineDraftSchemaUri()", function () {
    it("should generate a draft URI with untitled scheme and encoded schema data", async function () {
      const schema = TEST_CCLOUD_SCHEMA;

      // Use a simple implementation that doesn't require complex mocking
      const result = await determineDraftSchemaUri(schema);

      assert.strictEqual(result.scheme, "untitled");
      assert.ok(result.query);

      // Decode and verify the schema data is in the query
      const decodedData = JSON.parse(decodeURIComponent(result.query));
      assert.strictEqual(decodedData.id, schema.id);
      assert.strictEqual(decodedData.subject, schema.subject);
    });
  });

  for (const connectionType of Object.values(ConnectionType)) {
    describe(`getLatestSchemasForTopic() for a ${connectionType} Schema Registry`, function () {
      let stubbedLoader: sinon.SinonStubbedInstance<ResourceLoader>;

      let testTopic: KafkaTopic;
      let testSchemaRegistry: CCloudSchemaRegistry | LocalSchemaRegistry | DirectSchemaRegistry;
      let testSubject: Subject;

      beforeEach(function () {
        switch (connectionType) {
          case ConnectionType.Ccloud:
            stubbedLoader = getStubbedCCloudResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSubject = TEST_CCLOUD_SUBJECT_WITH_SCHEMAS;
            testTopic = new KafkaTopic({
              ...TEST_CCLOUD_KAFKA_TOPIC,
              name: "test-topic",
              children: [testSubject],
            });
            testSchemaRegistry = TEST_CCLOUD_SCHEMA_REGISTRY;
            break;
          case ConnectionType.Local:
            stubbedLoader = getStubbedLocalResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSubject = TEST_LOCAL_SUBJECT_WITH_SCHEMAS;
            testTopic = new KafkaTopic({
              ...TEST_LOCAL_KAFKA_TOPIC,
              name: "test-topic",
              children: [testSubject],
            });
            testSchemaRegistry = TEST_LOCAL_SCHEMA_REGISTRY;
            break;
          case ConnectionType.Direct:
            stubbedLoader = getStubbedDirectResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSubject = TEST_DIRECT_SUBJECT_WITH_SCHEMAS;
            testTopic = new KafkaTopic({
              ...TEST_DIRECT_KAFKA_TOPIC,
              name: "test-topic",
              children: [testSubject],
            });
            testSchemaRegistry = TEST_DIRECT_SCHEMA_REGISTRY;
            break;
          default:
            throw new Error(`Unsupported connection type: ${connectionType}`);
        }
      });

      it("throws an error for topics without schemas", async function () {
        await assert.rejects(
          async () => {
            await getLatestSchemasForTopic(new KafkaTopic({ ...testTopic, children: [] }));
          },
          (error) =>
            error instanceof Error &&
            error.message.includes(
              `Asked to get schemas for topic "${testTopic.name}" believed to not have schema`,
            ),
        );
      });

      it("throws an error for topics without subject groups", async function () {
        stubbedLoader.getTopicSubjectGroups.resolves([]);
        await assert.rejects(
          async () => {
            await getLatestSchemasForTopic(testTopic);
          },
          (error) => {
            return (
              error instanceof Error &&
              error.message.includes(`Topic "${testTopic.name}" has no related schemas in registry`)
            );
          },
        );
      });

      it("should return the highest versioned schemas for topic with key and value topics", async function () {
        stubbedLoader.getSchemaRegistryForEnvironmentId.resolves(testSchemaRegistry);
        const oldestTestSchema: Schema = testSubject.schemas![-1];
        const testSubjects = [
          testSubject,
          new Subject(
            testSubject.name,
            testSubject.connectionId,
            testSubject.environmentId,
            testSubject.schemaRegistryId,
            [
              Schema.create({
                ...oldestTestSchema,
                id: "new-3",
                version: 3,
                isHighestVersion: true,
              }),
              Schema.create({ ...oldestTestSchema, id: "new-2", version: 2 }),
            ],
          ),
        ];
        stubbedLoader.getTopicSubjectGroups.resolves(testSubjects);

        const fetchedLatestSchemas: Schema[] = await getLatestSchemasForTopic(testTopic);
        // one latest-version for each subject
        assert.strictEqual(fetchedLatestSchemas.length, 2);

        fetchedLatestSchemas.forEach((schema, index) => {
          assert.strictEqual(schema.version, testSubjects[index].schemas![0].version);
        });
      });
    });
  }

  for (const connectionType of Object.values(ConnectionType)) {
    describe(`uploadSchema() to a ${connectionType} Schema Registry`, function () {
      let stubbedSidecar: sinon.SinonStubbedInstance<SidecarHandle>;
      let stubbedSubjectsV1Api: sinon.SinonStubbedInstance<SubjectsV1Api>;
      let stubbedSchemasV1Api: sinon.SinonStubbedInstance<SchemasV1Api>;
      let stubbedLoader: sinon.SinonStubbedInstance<ResourceLoader>;
      let showInfoStub: sinon.SinonStub;
      let revealSchemaStub: sinon.SinonStub;

      let testSchemaRegistry: CCloudSchemaRegistry | LocalSchemaRegistry | DirectSchemaRegistry;
      let testSchema: Schema;

      beforeEach(function () {
        stubbedSidecar = getSidecarStub(sandbox);
        stubbedSubjectsV1Api = sandbox.createStubInstance(SubjectsV1Api);
        // this is just to handle passing existing headers from SidecarHandle.getSubjectsV1Api()
        // when we manually set Content-Type: application/json
        stubbedSubjectsV1Api["configuration"] = { headers: {} } as unknown as Configuration;
        stubbedSchemasV1Api = sandbox.createStubInstance(SchemasV1Api);
        stubbedSidecar.getSubjectsV1Api.returns(stubbedSubjectsV1Api);
        stubbedSidecar.getSchemasV1Api.returns(stubbedSchemasV1Api);

        switch (connectionType) {
          case ConnectionType.Ccloud:
            stubbedLoader = getStubbedCCloudResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSchemaRegistry = TEST_CCLOUD_SCHEMA_REGISTRY;
            testSchema = TEST_CCLOUD_SCHEMA;
            break;
          case ConnectionType.Local:
            stubbedLoader = getStubbedLocalResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSchemaRegistry = TEST_LOCAL_SCHEMA_REGISTRY;
            testSchema = TEST_LOCAL_SCHEMA;
            break;
          case ConnectionType.Direct:
            stubbedLoader = getStubbedDirectResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSchemaRegistry = TEST_DIRECT_SCHEMA_REGISTRY;
            testSchema = TEST_DIRECT_SCHEMA;
            break;
          default:
            throw new Error(`Unsupported connection type: ${connectionType}`);
        }

        showInfoStub = sandbox.stub(window, "showInformationMessage").resolves();
        revealSchemaStub = sandbox.stub(getSchemasViewProvider(), "revealSchema").resolves();
      });

      it("should upload a schema and show an info notification", async function () {
        // no existing versions, so we should create a new subject with schema version 1
        stubbedSubjectsV1Api.listVersions.resolves([]);
        // post-register, we should get the new schema version
        stubbedSubjectsV1Api.register.resolves({ id: parseInt(testSchema.id, 10) });
        stubbedSchemasV1Api.getVersions.resolves([{ subject: testSchema.subject, version: 1 }]);
        stubbedLoader.getSchemasForSubject.resolves([testSchema]);

        await uploadSchema(testSchemaRegistry, testSchema.subject, testSchema.type, "{}");

        // getHighestRegisteredVersion() tests will cover this more
        sinon.assert.calledOnce(stubbedSubjectsV1Api.listVersions);
        // registerSchema() tests will cover this more
        sinon.assert.calledOnce(stubbedSubjectsV1Api.register);
        // getNewlyRegisteredVersion() tests will cover this more
        sinon.assert.calledOnce(stubbedSchemasV1Api.getVersions);
        // updateRegistryCacheAndFindNewSchema() tests will cover this more
        sinon.assert.calledOnce(stubbedLoader.getSchemasForSubject);

        sinon.assert.calledOnce(showInfoStub);
        sinon.assert.notCalled(revealSchemaStub);
      });

      it("should upload a schema and show an info notification with existing subject (at least one schema version)", async function () {
        // existing subject with one version, so we should create a new schema version 2
        stubbedSubjectsV1Api.listVersions.resolves([1]);
        // post-register, we should get the new schema version
        stubbedSubjectsV1Api.register.resolves({ id: 2 });
        stubbedSchemasV1Api.getVersions.resolves([{ subject: testSchema.subject, version: 2 }]);
        const expectedNewSchema = Schema.create({
          ...testSchema,
          id: "2",
          version: 2,
          isHighestVersion: true,
        });
        stubbedLoader.getSchemasForSubject.resolves([testSchema, expectedNewSchema]);

        await uploadSchema(testSchemaRegistry, testSchema.subject, testSchema.type, "{}");

        // getHighestRegisteredVersion() tests will cover this more
        sinon.assert.calledOnce(stubbedSubjectsV1Api.listVersions);
        // registerSchema() tests will cover this more
        sinon.assert.calledOnce(stubbedSubjectsV1Api.register);
        // getNewlyRegisteredVersion() tests will cover this more
        sinon.assert.calledOnce(stubbedSchemasV1Api.getVersions);
        // updateRegistryCacheAndFindNewSchema() tests will cover this more
        sinon.assert.calledOnce(stubbedLoader.getSchemasForSubject);

        sinon.assert.calledOnce(showInfoStub);
        sinon.assert.notCalled(revealSchemaStub);
      });

      it("should focus the newly-uploaded schema when the user clicks 'View in Schema Registry'", async function () {
        // no existing versions, so we should create a new subject with schema version 1
        stubbedSubjectsV1Api.listVersions.resolves([]);
        // post-register, we should get the new schema version
        stubbedSubjectsV1Api.register.resolves({ id: parseInt(testSchema.id, 10) });
        stubbedSchemasV1Api.getVersions.resolves([{ subject: testSchema.subject, version: 1 }]);
        stubbedLoader.getSchemasForSubject.resolves([testSchema]);
        // simulate the user clicking "View in Schema Registry"
        showInfoStub.resolves("View in Schema Registry");

        await uploadSchema(testSchemaRegistry, testSchema.subject, testSchema.type, "{}");

        sinon.assert.calledOnce(showInfoStub);
        sinon.assert.calledOnce(revealSchemaStub);
      });
    });
  }

  describe("documentHasErrors()", function () {
    let getDiagnosticsStub: sinon.SinonStub;

    beforeEach(function () {
      getDiagnosticsStub = sandbox.stub(languages, "getDiagnostics");
    });

    it("should return true when document has error diagnostics", async function () {
      const uri = Uri.file("/path/to/schema.avsc");
      const errorDiagnostic = {
        severity: 0, // DiagnosticSeverity.Error
        message: "Syntax error",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      };
      getDiagnosticsStub.withArgs(uri).returns([errorDiagnostic]);

      const result = await documentHasErrors(uri);

      assert.strictEqual(result, true);
    });

    it("should return false when document has no error diagnostics", async function () {
      const uri = Uri.file("/path/to/schema.avsc");
      const warningDiagnostic = {
        severity: 1, // DiagnosticSeverity.Warning
        message: "Warning message",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      };
      getDiagnosticsStub.withArgs(uri).returns([warningDiagnostic]);

      const result = await documentHasErrors(uri);

      assert.strictEqual(result, false);
    });

    it("should return false when document has no diagnostics", async function () {
      const uri = Uri.file("/path/to/schema.avsc");
      getDiagnosticsStub.withArgs(uri).returns([]);

      const result = await documentHasErrors(uri);

      assert.strictEqual(result, false);
    });
  });

  describe("chooseSubject()", () => {
    let schemaSubjectQuickPickStub: sinon.SinonStub;
    let showInputBoxStub: sinon.SinonStub;

    // doesn't matter which SR; we just need one for chooseSubject() to pass to schemaSubjectQuickPick()
    const registry = TEST_LOCAL_SCHEMA_REGISTRY;

    beforeEach(() => {
      schemaSubjectQuickPickStub = sandbox.stub(quickPicksSchemas, "schemaSubjectQuickPick");
      showInputBoxStub = sandbox.stub(window, "showInputBox");
    });

    it("should return the selected subject when an existing subject is chosen", async () => {
      const existingSubject = "test-subject-value";
      schemaSubjectQuickPickStub.resolves(existingSubject);

      const result: string | undefined = await chooseSubject(registry);

      assert.strictEqual(result, existingSubject);
      sinon.assert.calledOnce(schemaSubjectQuickPickStub);
      sinon.assert.notCalled(showInputBoxStub);
    });

    it("should prompt for a new subject name when creating a new subject", async () => {
      // user selects "Create new subject"
      schemaSubjectQuickPickStub.resolves("");
      // user enters a new subject name
      const newSubject = "new-subject-value";
      showInputBoxStub.resolves(newSubject);

      const result: string | undefined = await chooseSubject(registry);

      assert.strictEqual(result, newSubject);
      sinon.assert.calledOnce(schemaSubjectQuickPickStub);
      sinon.assert.calledOnce(showInputBoxStub);
    });

    it("should return undefined when the subject quickpick is canceled", async () => {
      schemaSubjectQuickPickStub.resolves(undefined); // User cancels selection

      const result: string | undefined = await chooseSubject(registry);

      assert.strictEqual(result, undefined);
      sinon.assert.calledOnce(schemaSubjectQuickPickStub);
      sinon.assert.notCalled(showInputBoxStub);
    });

    it("should return undefined when new-subject input is canceled", async () => {
      // user selects "Create new subject"
      schemaSubjectQuickPickStub.resolves("");
      // ...but cancels the input box
      showInputBoxStub.resolves(undefined);

      const result: string | undefined = await chooseSubject(registry);

      assert.strictEqual(result, undefined);
      sinon.assert.calledOnce(schemaSubjectQuickPickStub);
      sinon.assert.calledOnce(showInputBoxStub);
    });
  });

  describe("validateNewSubject()", () => {
    it("should return undefined for a subject name ending with '-key'", () => {
      const result: InputBoxValidationMessage | undefined = validateNewSubject("test-topic-key");
      assert.strictEqual(result, undefined);
    });

    it("should return undefined for a subject name ending with '-value'", () => {
      const result: InputBoxValidationMessage | undefined = validateNewSubject("test-topic-value");
      assert.strictEqual(result, undefined);
    });

    it("should return a warning for subject names not ending with '-key' or '-value'", () => {
      const result: InputBoxValidationMessage | undefined = validateNewSubject("test-topic");

      assert.ok(result);
      assert.strictEqual(result?.severity, InputBoxValidationSeverity.Warning);
      assert.ok(result?.message.includes("will not match the [TopicNameStrategy]"));
    });
  });

  describe("parseConflictMessage()", () => {
    for (const [instance, schemaType, message, expectedResult] of [
      [
        "Avro with embedded single quotes",
        SchemaType.Avro,
        "blah blah details: \"blah description:'yo 'mama' is a test', additionalInfo: \"blah\"",
        "yo 'mama' is a test",
      ],
      [
        "Avro without embedded single quotes",
        SchemaType.Avro,
        'blah blah details: "blah description:\'this is a test\', additionalInfo: "blah"',
        "this is a test",
      ],
      [
        "Protobuf",
        SchemaType.Protobuf,
        'blah blah details: "blah {description:"this is a test"}, ...',
        "this is a test",
      ],
      [
        "JSON with ending single quote",
        SchemaType.Json,
        'blah blah details: "blah {description:"this is a test\'}, ...',
        "this is a test",
      ],
      [
        "JSON with ending double quote",
        SchemaType.Json,
        'blah blah details: "blah {description:"this is a test"}, ...',
        "this is a test",
      ],
      [
        "Unexpected format, should return all after details",
        SchemaType.Avro,
        "blah blah details: stuff goes here",
        "stuff goes here",
      ],
    ]) {
      it(`should successfully extract detail from case ${instance}`, () => {
        const detail = parseConflictMessage(schemaType as SchemaType, message);
        assert.strictEqual(detail, expectedResult);
      });
    }
  });

  describe("extractDetail()", () => {
    for (const [instance, message, expectedResult] of [
      ["one details", 'blah blah details: "this is a test"', '"this is a test"'],
      ["no details", "blah blah", "blah blah"],
      ["multiple details", 'details: "one", details: "two"', '"two"'],
    ]) {
      it(`should successfully extract detail from case ${instance}`, () => {
        const detail = extractDetail(message);
        assert.strictEqual(detail, expectedResult);
      });
    }
  });

  describe("schemaRegistrationMessage()", function () {
    it("new subject registration message is correct", () => {
      const subject = "MyTopic-value";
      const message = schemaRegistrationMessage(subject, undefined, 1);
      assert.equal(message, `Schema registered to new subject "${subject}"`);
    });

    it("existing subject registration message is correct", () => {
      const subject = "MyTopic-value";
      const oldVersion = 1;
      const newVersion = 2;
      const message = schemaRegistrationMessage(subject, oldVersion, newVersion);
      assert.strictEqual(
        message,
        `New version ${newVersion} registered to existing subject "${subject}"`,
      );
    });

    it("normalized to existing version message is correct when normalized to most recent version", () => {
      const subject = "MyTopic-value";
      const version = 1;
      const message = schemaRegistrationMessage(subject, version, version);
      assert.strictEqual(
        message,
        `Normalized to existing version ${version} for subject "${subject}"`,
      );
    });

    it("normalized to existing version message is correct when normalized to older version", () => {
      const subject = "MyTopic-value";
      const thisVersion = 1;
      const maxVersion = 2;
      const message = schemaRegistrationMessage(subject, maxVersion, thisVersion);
      assert.strictEqual(
        message,
        `Normalized to existing version ${thisVersion} for subject "${subject}"`,
      );
    });
  });

  describe("determineSchemaType()", function () {
    let schemaTypeQuickPickStub: sinon.SinonStub;

    beforeEach(function () {
      schemaTypeQuickPickStub = sandbox
        .stub(quickPicksSchemas, "schemaTypeQuickPick")
        .resolves(undefined);
    });

    it("should successfully determine schema type from file URI", async () => {
      // for pair of (file extension, expected schema type) from array of string pairs ...
      for (const [fileExtension, expectedSchemaType] of [
        ["avsc", SchemaType.Avro],
        ["proto", SchemaType.Protobuf],
      ]) {
        const fileUri = Uri.file(`some-file.${fileExtension}`);
        const schemaType = await determineSchemaType(fileUri);

        assert.strictEqual(
          schemaType,
          expectedSchemaType,
          `Expected ${expectedSchemaType} given ${fileExtension}, got ${schemaType} instead`,
        );
        sinon.assert.notCalled(schemaTypeQuickPickStub);
      }
    });

    it("should show the schema type quickpick when unable to determine the schema type from the provided Uri and language ID", async () => {
      const fileUri = Uri.file("some-file.txt");
      await determineSchemaType(fileUri, "plaintext");

      sinon.assert.calledOnce(schemaTypeQuickPickStub);
    });

    it("should show the schema type quickpick when the provided Uri has a JSON file extension and language ID", async () => {
      // first, simulate the user cancelling the quickpick
      schemaTypeQuickPickStub.resolves(undefined);
      const fileUri = Uri.file("some-file.json");
      const result = await determineSchemaType(fileUri, "json");

      sinon.assert.calledOnce(schemaTypeQuickPickStub);
      assert.strictEqual(result, undefined);

      // next, simulate the user selecting the JSON option
      schemaTypeQuickPickStub.resolves("JSON");
      const nextResult = await determineSchemaType(fileUri, "json");

      sinon.assert.calledTwice(schemaTypeQuickPickStub);
      assert.strictEqual(nextResult, SchemaType.Json);
    });

    it("should successfully determine schema type from a valid provided language ID when failing to determine from file/editor Uri", async () => {
      for (const [languageId, expectedSchemaType] of [
        ["avroavsc", SchemaType.Avro],
        ["proto", SchemaType.Protobuf],
        ["proto3", SchemaType.Protobuf],
      ]) {
        const fileUri = Uri.file("some-file.txt");
        const schemaType = await determineSchemaType(fileUri, languageId);

        assert.strictEqual(
          schemaType,
          expectedSchemaType,
          `Expected ${expectedSchemaType} given ${languageId}, got ${schemaType} instead`,
        );
        sinon.assert.notCalled(schemaTypeQuickPickStub);
      }
    });

    it("should successfully determine schema type from language ID when file URI has an ambiguous file extension", async () => {
      for (const [languageId, expectedSchemaType] of [
        ["avroavsc", "AVRO"],
        ["proto", "PROTOBUF"],
      ]) {
        // unhelpful file extension
        const fileUri = Uri.file(`some-file.txt`);
        const schemaType = await determineSchemaType(fileUri, languageId);

        assert.strictEqual(
          schemaType,
          expectedSchemaType,
          `Expected ${expectedSchemaType} given .txt and ${languageId}, got ${schemaType} instead`,
        );
        sinon.assert.notCalled(schemaTypeQuickPickStub);
      }
    });

    it("should return undefined when a schema type can't be determined from the Uri, no language ID is passed, and the user cancels the quickpick", async () => {
      // simulate the user cancelling the quickpick
      schemaTypeQuickPickStub.resolves(undefined);
      const fileUri = Uri.file("some-file.txt");

      const result = await determineSchemaType(fileUri);

      assert.strictEqual(result, undefined);
    });
  });

  describe("getHighestRegisteredVersion()", function () {
    let mockSchemaSubjectsApi: any;

    beforeEach(function () {
      mockSchemaSubjectsApi = {
        listVersions: sandbox.stub(),
      };
    });

    it("should return the highest version number when subject has versions", async function () {
      const versions = [1, 2, 3, 5, 4];
      mockSchemaSubjectsApi.listVersions.resolves(versions);

      const result = await getHighestRegisteredVersion(mockSchemaSubjectsApi, "test-subject");

      assert.strictEqual(result, 5);
      sinon.assert.calledOnceWithExactly(mockSchemaSubjectsApi.listVersions, {
        subject: "test-subject",
      });
    });

    it("should return undefined when subject has no versions", async function () {
      mockSchemaSubjectsApi.listVersions.resolves({ data: [] });

      const result = await getHighestRegisteredVersion(mockSchemaSubjectsApi, "test-subject");

      assert.strictEqual(result, undefined);
    });

    it("should return undefined when subject doesn't exist (404 error)", async function () {
      const error = new ResponseError(new Response("Subject not found", { status: 404 }));
      mockSchemaSubjectsApi.listVersions.rejects(error);

      const result = await getHighestRegisteredVersion(
        mockSchemaSubjectsApi,
        "nonexistent-subject",
      );

      assert.strictEqual(result, undefined);
    });

    it("should re-throw non-404 errors", async function () {
      const error = new ResponseError(new Response("Server error", { status: 500 }));
      (error as any).status = 500;
      mockSchemaSubjectsApi.listVersions.rejects(error);

      await assert.rejects(
        async () => await getHighestRegisteredVersion(mockSchemaSubjectsApi, "test-subject"),
        (error) => error instanceof ResponseError && error.response.status === 500,
      );
    });

    it("should fail on a timeout, naming Schema Registry, instead of treating the subject as new", async function () {
      const timeout = new SidecarRequestTimeoutError(
        "GET /subjects",
        SIDECAR_REQUEST_TIMEOUT_MS,
        undefined,
      );
      mockSchemaSubjectsApi.listVersions.rejects(timeout);

      await assert.rejects(
        getHighestRegisteredVersion(mockSchemaSubjectsApi, "test-subject"),
        (error) =>
          error instanceof Error &&
          error.message === "Timed out waiting for Schema Registry" &&
          error.cause === timeout,
      );
    });

    it("should keep a sidecar 504 as the cause when its body can't be read", async function () {
      const unreadable = createUnreadableResponseError(
        504,
        "",
        ResponseErrorSource.SchemaRegistryRest,
      );
      mockSchemaSubjectsApi.listVersions.rejects(unreadable);

      await assert.rejects(
        getHighestRegisteredVersion(mockSchemaSubjectsApi, "test-subject"),
        (error) =>
          error instanceof Error &&
          error.message === "Timed out waiting for Schema Registry" &&
          error.cause === unreadable,
      );
    });

    it("should fail on a sidecar 504, naming the host that didn't respond", async function () {
      const title = "Schema Registry didn't respond within 20s";
      const proxyTimeout = new ResponseError(
        new Response(JSON.stringify(proxyTimeoutBody(title)), { status: 504 }),
      );
      mockSchemaSubjectsApi.listVersions.rejects(proxyTimeout);

      await assert.rejects(
        getHighestRegisteredVersion(mockSchemaSubjectsApi, "test-subject"),
        (error) =>
          error instanceof Error && error.message === title && error.cause === proxyTimeout,
      );
    });
  });

  describe("registerSchema()", function () {
    let stubbedSubjectsV1Api: sinon.SinonStubbedInstance<SubjectsV1Api>;
    let showErrorStub: sinon.SinonStub;

    const extraHeaders = { foo: "bar" };

    beforeEach(function () {
      stubbedSubjectsV1Api = sandbox.createStubInstance(SubjectsV1Api);
      // this is just to handle passing existing headers from SidecarHandle.getSubjectsV1Api()
      // when we manually set Content-Type: application/json
      stubbedSubjectsV1Api["configuration"] = {
        headers: { ...extraHeaders },
      } as unknown as Configuration;

      showErrorStub = sandbox.stub(window, "showErrorMessage").resolves();
    });

    it("should register a new schema and return the schema ID", async function () {
      stubbedSubjectsV1Api.register.resolves({ id: 1 });
      const subject = "test-subject";
      const schemaType = SchemaType.Avro;
      const schemaContents = "{}";
      const normalize = true;

      const expectedRegisterRequest: RegisterRequest = {
        subject: subject,
        RegisterSchemaRequest: {
          schemaType: schemaType,
          schema: schemaContents,
        },
        normalize,
      };
      const expectedInitOverride = {
        headers: { ...extraHeaders, "Content-Type": "application/json" },
      };

      const result = await registerSchema(
        stubbedSubjectsV1Api,
        subject,
        schemaType,
        schemaContents,
        normalize,
      );

      assert.strictEqual(result, 1);
      sinon.assert.calledOnceWithExactly(
        stubbedSubjectsV1Api.register,
        expectedRegisterRequest,
        expectedInitOverride,
      );
      sinon.assert.notCalled(showErrorStub);
    });

    it("should show an error notification for ResponseErrors", async function () {
      const errorMessage = "uh oh";
      const errorStatus = 400;
      const error = new ResponseError(
        new Response(`{"message": "${errorMessage}"}`, { status: errorStatus }),
      );
      stubbedSubjectsV1Api.register.rejects(error);

      await assert.rejects(
        async () => {
          await registerSchema(stubbedSubjectsV1Api, "test-subject", SchemaType.Avro, "{}", true);
        },
        (err) => err instanceof ResponseError && err.response.status === errorStatus,
      );

      sinon.assert.calledOnce(stubbedSubjectsV1Api.register);
      sinon.assert.calledOnceWithMatch(
        showErrorStub,
        `Error ${errorStatus} uploading schema: ${errorMessage}`,
      );
    });

    it("should say the upload timed out for a sidecar proxy timeout", async function () {
      const title = "Schema Registry didn't respond within 20s";
      stubbedSubjectsV1Api.register.rejects(
        new ResponseError(new Response(JSON.stringify(proxyTimeoutBody(title)), { status: 504 })),
      );

      await assert.rejects(
        registerSchema(stubbedSubjectsV1Api, "test-subject", SchemaType.Avro, "{}", true),
        ResponseError,
      );

      sinon.assert.calledOnceWithExactly(showErrorStub, `Error uploading schema: ${title}`);
    });

    const unreadableBodyCases: [number, string][] = [
      [504, "Error uploading schema: Timed out waiting for Schema Registry"],
      [409, "Error 409 uploading schema: status text"],
      [422, "Error 422 uploading schema: status text"],
    ];
    for (const [status, expectedMessage] of unreadableBodyCases) {
      it(`should still explain a ${status} whose body can't be read`, async function () {
        const unreadable = createUnreadableResponseError(
          status,
          "status text",
          ResponseErrorSource.SchemaRegistryRest,
        );
        stubbedSubjectsV1Api.register.rejects(unreadable);

        await assert.rejects(
          registerSchema(stubbedSubjectsV1Api, "test-subject", SchemaType.Avro, "{}", true),
          (err) => err === unreadable,
        );

        sinon.assert.calledOnceWithExactly(showErrorStub, expectedMessage);
      });
    }

    it("should name Schema Registry, not the sidecar URL, for a client-side timeout", async function () {
      stubbedSubjectsV1Api.register.rejects(
        new SidecarRequestTimeoutError(
          "Request to the sidecar (POST http://127.0.0.1:26636/subjects/s/versions)",
          SIDECAR_REQUEST_TIMEOUT_MS,
          new Error("timeout"),
        ),
      );

      await assert.rejects(
        registerSchema(stubbedSubjectsV1Api, "test-subject", SchemaType.Avro, "{}", true),
        SidecarRequestTimeoutError,
      );

      sinon.assert.calledOnceWithExactly(
        showErrorStub,
        "Error uploading schema: Timed out waiting for Schema Registry",
      );
    });

    it("should fall back to the HTTP status text for a non-JSON error body", async function () {
      stubbedSubjectsV1Api.register.rejects(
        new ResponseError(
          new Response("<html>Bad Gateway</html>", { status: 502, statusText: "Bad Gateway" }),
        ),
      );

      await assert.rejects(
        registerSchema(stubbedSubjectsV1Api, "test-subject", SchemaType.Avro, "{}", true),
        ResponseError,
      );

      sinon.assert.calledOnceWithExactly(showErrorStub, "Error 502 uploading schema: Bad Gateway");
    });

    it("should show an error notification for non-ResponseErrors", async function () {
      const errorMessage = "unexpected error";
      const error = new Error(errorMessage);
      stubbedSubjectsV1Api.register.rejects(error);

      await assert.rejects(
        async () => {
          await registerSchema(stubbedSubjectsV1Api, "test-subject", SchemaType.Avro, "{}", true);
        },
        (err) => err instanceof Error && err.message === errorMessage,
      );

      sinon.assert.calledOnce(stubbedSubjectsV1Api.register);
      sinon.assert.calledOnceWithMatch(showErrorStub, `Error uploading schema: ${error}`);
    });

    const errorResponseCases: [number, string, RegExp][] = [
      [409, '{"message": "test"}', /Conflict with prior schema version/],
      // no message to parse, so just give the status
      [409, "<html>Conflict</html>", /Error 409 uploading schema: unexpected response/],
      [415, '{"message": "test"}', /Unsupported Media Type/],
      [422, '{"message": "test", "error_code": 42201}', /Invalid schema/],
      // uncommon 422 case where error_code isn't present, just pass it through
      [422, '{"message": "uh oh"}', /Error 422 uploading schema/],
    ];
    for (const [statusCode, errorBody, expectedMessage] of errorResponseCases) {
      it(`should show a specific error notification for common ResponseErrors (status=${statusCode}, expected=${expectedMessage})`, async function () {
        const error = new ResponseError(new Response(errorBody, { status: statusCode }));
        stubbedSubjectsV1Api.register.rejects(error);

        await assert.rejects(
          async () => {
            await registerSchema(stubbedSubjectsV1Api, "test-subject", SchemaType.Avro, "{}", true);
          },
          (err) => err instanceof ResponseError && err.response.status === statusCode,
        );

        sinon.assert.calledOnce(stubbedSubjectsV1Api.register);
        sinon.assert.calledOnceWithMatch(showErrorStub, expectedMessage);
      });
    }
  });

  describe("getNewlyRegisteredVersion()", function () {
    let stubbedSchemasV1Api: sinon.SinonStubbedInstance<SchemasV1Api>;

    const testSubjectName = "test-subject";
    const testSchemaId = 123;
    const testSchemaVersion = 7;
    const subjectVersionPairs = [
      { subject: "other-subject", version: 1 },
      { subject: testSubjectName, version: testSchemaVersion },
    ];

    beforeEach(function () {
      // no need to stub the sidecar method here since getNewlyRegisteredVersion gets passed
      // an already-created stubbed instance of SchemasV1Api
      stubbedSchemasV1Api = sandbox.createStubInstance(SchemasV1Api);
    });

    it("should return the correct version for the subject when found", async function () {
      stubbedSchemasV1Api.getVersions.resolves(subjectVersionPairs);

      const result = await getNewlyRegisteredVersion(
        stubbedSchemasV1Api,
        testSubjectName,
        testSchemaId,
      );

      assert.strictEqual(result, testSchemaVersion);
      sinon.assert.calledOnceWithExactly(stubbedSchemasV1Api.getVersions, {
        id: testSchemaId,
        subject: testSubjectName,
      });
    });

    it("should retry up to 5 times for 404 error responses, then succeed when available", async function () {
      const errorResponse = new ResponseError(new Response("Not found", { status: 404 }));
      // first two attempts: error 404, then success
      stubbedSchemasV1Api.getVersions
        .onCall(0)
        .rejects(errorResponse)
        .onCall(1)
        .rejects(errorResponse)
        .onCall(2)
        .resolves(subjectVersionPairs);

      const result = await getNewlyRegisteredVersion(
        stubbedSchemasV1Api,
        testSubjectName,
        testSchemaId,
      );

      assert.strictEqual(result, testSchemaVersion);
      sinon.assert.callCount(stubbedSchemasV1Api.getVersions, 3);
    });

    it("should back off between 404 retries, starting at 100ms", async function () {
      const clock = sandbox.useFakeTimers();
      // pin jitter to the bottom of each window
      sandbox.stub(Math, "random").returns(0);
      const errorResponse = new ResponseError(new Response("Not found", { status: 404 }));
      stubbedSchemasV1Api.getVersions
        .onCall(0)
        .rejects(errorResponse)
        .onCall(1)
        .rejects(errorResponse)
        .onCall(2)
        .resolves(subjectVersionPairs);

      const promise = getNewlyRegisteredVersion(stubbedSchemasV1Api, testSubjectName, testSchemaId);
      // first wait is READ_BACK_BASE_BACKOFF_MS (100ms)
      await clock.tickAsync(100);
      sinon.assert.calledTwice(stubbedSchemasV1Api.getVersions);
      // second wait is 100 * 1.6 = 160ms, so stop 1ms short of it
      await clock.tickAsync(159);
      sinon.assert.calledTwice(stubbedSchemasV1Api.getVersions);
      await clock.tickAsync(1);

      assert.strictEqual(await promise, testSchemaVersion);
      sinon.assert.calledThrice(stubbedSchemasV1Api.getVersions);
    });

    it("should give up after 4 retries of 404", async function () {
      const clock = sandbox.useFakeTimers();
      stubbedSchemasV1Api.getVersions.rejects(
        new ResponseError(new Response("Not found", { status: 404 })),
      );

      const promise = getNewlyRegisteredVersion(stubbedSchemasV1Api, testSubjectName, testSchemaId);
      const rejected = assert.rejects(
        promise,
        (error) =>
          error instanceof Error &&
          error.message ===
            `Could not find subject "${testSubjectName}" in the list of bindings for schema id ${testSchemaId}`,
      );
      // past the worst case of four jittered waits (120 + 192 + 307 + 492 = 1111ms)
      await clock.tickAsync(5000);

      await rejected;
      // 1 initial attempt + MAX_READ_BACK_RETRIES
      sinon.assert.callCount(stubbedSchemasV1Api.getVersions, 5);
    });

    it("should throw an error if subject is not found after retries", async function () {
      stubbedSchemasV1Api.getVersions.resolves([{ subject: "other-subject", version: 1 }]);

      await assert.rejects(
        async () =>
          await getNewlyRegisteredVersion(stubbedSchemasV1Api, testSubjectName, testSchemaId),
        (error) =>
          error instanceof Error &&
          error.message ===
            `Could not find subject "${testSubjectName}" in the list of bindings for schema id ${testSchemaId}`,
      );
    });

    it("should rethrow a non-404 failure with its cause instead of reporting the subject missing", async function () {
      const serverError = new ResponseError(new Response("Server error", { status: 500 }));
      stubbedSchemasV1Api.getVersions.rejects(serverError);

      await assert.rejects(
        async () =>
          await getNewlyRegisteredVersion(stubbedSchemasV1Api, testSubjectName, testSchemaId),
        (error) =>
          error instanceof Error &&
          error.message ===
            `Could not read back the version of schema id ${testSchemaId} for subject "${testSubjectName}"` &&
          error.cause === serverError,
      );
    });

    it("should not send a failed read-back to Sentry", async function () {
      const captureStub = sandbox.stub(sentryClient, "sentryCaptureException");
      stubbedSchemasV1Api.getVersions.rejects(
        new ResponseError(new Response("Server error", { status: 500 })),
      );

      await assert.rejects(
        getNewlyRegisteredVersion(stubbedSchemasV1Api, testSubjectName, testSchemaId),
      );
      // logError() reads the response body before it would capture anything
      await new Promise((resolve) => setTimeout(resolve, 10));

      sinon.assert.notCalled(captureStub);
    });

    for (const { description, arrange } of [
      {
        description: "the subject isn't among the schema's bindings",
        arrange: () => stubbedSchemasV1Api.getVersions.resolves([]),
      },
      {
        description: "the read-back fails",
        arrange: () =>
          stubbedSchemasV1Api.getVersions.rejects(
            new ResponseError(new Response("Server error", { status: 500 })),
          ),
      },
    ]) {
      it(`should tell the user the schema was registered when ${description}`, async function () {
        const showErrorStub = sandbox.stub(notifications, "showErrorNotificationWithButtons");
        arrange();

        await assert.rejects(
          getNewlyRegisteredVersion(stubbedSchemasV1Api, testSubjectName, testSchemaId),
        );

        sinon.assert.calledOnceWithExactly(
          showErrorStub,
          `The schema was registered to subject "${testSubjectName}", but its new version couldn't be read back.`,
        );
      });
    }
  });

  for (const connectionType of Object.values(ConnectionType)) {
    describe(`updateRegistryCacheAndFindNewSchema() for a ${connectionType} loader`, function () {
      let stubbedLoader: sinon.SinonStubbedInstance<ResourceLoader>;
      let schemaSubjectChangedStub: sinon.SinonStub;
      let schemaVersionsChangedStub: sinon.SinonStub;

      let testSchemaRegistry: CCloudSchemaRegistry | LocalSchemaRegistry | DirectSchemaRegistry;
      let testSchema: Schema;
      let testSubject: Subject;

      beforeEach(function () {
        switch (connectionType) {
          case ConnectionType.Ccloud:
            stubbedLoader = getStubbedCCloudResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSchemaRegistry = TEST_CCLOUD_SCHEMA_REGISTRY;
            testSchema = TEST_CCLOUD_SCHEMA;
            testSubject = TEST_CCLOUD_SUBJECT;
            break;
          case ConnectionType.Local:
            stubbedLoader = getStubbedLocalResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSchemaRegistry = TEST_LOCAL_SCHEMA_REGISTRY;
            testSchema = TEST_LOCAL_SCHEMA;
            testSubject = TEST_LOCAL_SUBJECT;
            break;
          case ConnectionType.Direct:
            stubbedLoader = getStubbedDirectResourceLoader(
              sandbox,
            ) as unknown as sinon.SinonStubbedInstance<ResourceLoader>;
            testSchemaRegistry = TEST_DIRECT_SCHEMA_REGISTRY;
            testSchema = TEST_DIRECT_SCHEMA;
            testSubject = TEST_DIRECT_SUBJECT;
            break;
          default:
            throw new Error(`Unsupported connection type: ${connectionType}`);
        }

        schemaSubjectChangedStub = sandbox.stub(schemaSubjectChanged, "fire");
        schemaVersionsChangedStub = sandbox.stub(schemaVersionsChanged, "fire");
      });

      it("should throw an error if the loader can't find the schema by id", async function () {
        const testSchemaId = 1;
        stubbedLoader.getSchemasForSubject.resolves([]);

        await assert.rejects(
          async () => {
            await updateRegistryCacheAndFindNewSchema(
              testSchemaRegistry,
              testSchemaId,
              testSubject.name,
            );
          },
          (error) =>
            error instanceof Error &&
            error.message ===
              `Could not find schema with id ${testSchemaId} in registry ${testSchemaRegistry.id}`,
        );

        sinon.assert.notCalled(schemaSubjectChangedStub);
        sinon.assert.notCalled(schemaVersionsChangedStub);
      });

      it("should fire schemaSubjectChanged when a new subject is created", async function () {
        testSubject.schemas = [testSchema];
        stubbedLoader.getSchemasForSubject.resolves([testSchema]);

        const result = await updateRegistryCacheAndFindNewSchema(
          testSchemaRegistry,
          parseInt(testSchema.id, 10),
          testSubject.name,
        );

        assert.strictEqual(result, testSchema);
        sinon.assert.calledOnce(stubbedLoader.clearCache);
        sinon.assert.calledOnceWithExactly(stubbedLoader.clearCache, testSchemaRegistry);
        sinon.assert.calledOnce(schemaSubjectChangedStub);
        sinon.assert.calledOnceWithMatch(schemaSubjectChangedStub, {
          change: "added",
          subject: sinon.match((subject: Subject) => {
            return subject.name === testSubject.name && subject.schemas?.length === 1;
          }),
        });
        sinon.assert.notCalled(schemaVersionsChangedStub);
      });

      it("should fire schemaVersionsChanged when a new schema version is added to an existing subject", async function () {
        const testNewerSchema = Schema.create({
          ...testSchema,
          id: "2",
          version: 2,
          isHighestVersion: true,
        });
        testSubject.schemas = [testNewerSchema, testSchema];
        stubbedLoader.getSchemasForSubject.resolves([testNewerSchema, testSchema]);

        const result = await updateRegistryCacheAndFindNewSchema(
          testSchemaRegistry,
          parseInt(testNewerSchema.id, 10),
          testSubject.name,
        );

        assert.strictEqual(result, testNewerSchema);
        sinon.assert.notCalled(stubbedLoader.clearCache);
        sinon.assert.notCalled(schemaSubjectChangedStub);
        sinon.assert.calledOnce(schemaVersionsChangedStub);
        sinon.assert.calledOnceWithMatch(schemaVersionsChangedStub, {
          change: "added",
          subject: sinon.match((subject: Subject) => {
            return subject.name === testSubject.name && subject.schemas?.length === 2;
          }),
        });
      });
    });
  }

  describe("schemaFromString()", () => {
    it("should return a schema object with the correct values", () => {
      const schemaString = JSON.stringify(TEST_CCLOUD_SCHEMA);
      const schema = schemaFromString(schemaString);
      assert.deepStrictEqual(schema, TEST_CCLOUD_SCHEMA);
    });

    it("should return undefined when the schema string is invalid json", () => {
      const badSchemaString = "invalid schema string";
      const schema = schemaFromString(badSchemaString);
      assert.strictEqual(schema, undefined);
    });

    it("should return undefined when the schema string is json but does not describe a schema", () => {
      const badSchemaString = '{"foo": "bar"}';
      const schema = schemaFromString(badSchemaString);
      assert.strictEqual(schema, undefined);
    });
  });
});

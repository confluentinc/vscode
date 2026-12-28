import * as assert from "assert";
import * as sinon from "sinon";
import type { Uri } from "vscode";
import { window } from "vscode";
import { StubbedWorkspaceConfiguration } from "../../tests/stubs/workspaceConfiguration";
import * as dockerConfigs from "../docker/configs";
import { LocalResourceKind } from "../docker/constants";
import { LocalResourceWorkflow } from "../docker/workflows/base";
import { ConfluentLocalWorkflow } from "../docker/workflows/confluent-local";
import { ConfluentPlatformSchemaRegistryWorkflow } from "../docker/workflows/cp-schema-registry";
import { MedusaWorkflow } from "../docker/workflows/medusa";
import { LOCAL_DOCKER_SOCKET_PATH } from "../extensionSettings/constants";
import * as notifications from "../notifications";
import * as quickpicks from "../quickpicks/localResources";
import { SIDECAR_REQUEST_TIMEOUT_MS } from "../sidecar/constants";
import { SidecarRequestTimeoutError } from "../sidecar/errors";
import * as sentryClient from "../telemetry/sentryClient";
import { addDockerPath, orderWorkflows, runWorkflowWithProgress } from "./docker";

describe("commands/docker.ts runWorkflowWithProgress()", () => {
  let sandbox: sinon.SinonSandbox;

  let showErrorNotificationStub: sinon.SinonStub;

  // Docker+workflow stubs
  let isDockerAvailableStub: sinon.SinonStub;
  let localResourcesQuickPickStub: sinon.SinonStub;

  let getKafkaWorkflowStub: sinon.SinonStub;
  let getSchemaRegistryWorkflowStub: sinon.SinonStub;
  let getMedusaWorkflowStub: sinon.SinonStub;

  let stubKafkaWorkflow: sinon.SinonStubbedInstance<ConfluentLocalWorkflow>;
  let stubSchemaRegistryWorkflow: sinon.SinonStubbedInstance<ConfluentPlatformSchemaRegistryWorkflow>;
  let stubMedusaWorkflow: sinon.SinonStubbedInstance<MedusaWorkflow>;

  beforeEach(() => {
    sandbox = sinon.createSandbox();

    showErrorNotificationStub = sandbox
      .stub(notifications, "showErrorNotificationWithButtons")
      .resolves();

    // default to Docker being available for majority of tests
    isDockerAvailableStub = sandbox.stub(dockerConfigs, "isDockerAvailable").resolves(true);

    // set default quickpick selection as just the Kafka resource for majority of tests
    localResourcesQuickPickStub = sandbox
      .stub(quickpicks, "localResourcesQuickPick")
      .resolves([LocalResourceKind.Kafka]);

    stubKafkaWorkflow = sandbox.createStubInstance(ConfluentLocalWorkflow);
    getKafkaWorkflowStub = sandbox
      .stub(LocalResourceWorkflow, "getKafkaWorkflow")
      .returns(stubKafkaWorkflow);

    stubSchemaRegistryWorkflow = sandbox.createStubInstance(
      ConfluentPlatformSchemaRegistryWorkflow,
    );
    getSchemaRegistryWorkflowStub = sandbox
      .stub(LocalResourceWorkflow, "getSchemaRegistryWorkflow")
      .returns(stubSchemaRegistryWorkflow);

    stubMedusaWorkflow = sandbox.createStubInstance(MedusaWorkflow);
    getMedusaWorkflowStub = sandbox
      .stub(LocalResourceWorkflow, "getMedusaWorkflow")
      .returns(stubMedusaWorkflow);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("should exit early if Docker is not available", async () => {
    isDockerAvailableStub.resolves(false);

    await runWorkflowWithProgress();

    sinon.assert.notCalled(localResourcesQuickPickStub);
    sinon.assert.notCalled(getKafkaWorkflowStub);
    sinon.assert.notCalled(getSchemaRegistryWorkflowStub);
    sinon.assert.notCalled(getMedusaWorkflowStub);
  });

  it("should skip running a workflow for unsupported Kafka images", async () => {
    getKafkaWorkflowStub.throws(new Error("Unsupported image blah blah"));

    await runWorkflowWithProgress();

    // `docker/workflows/index.test.ts` tests the error notification for this case
    sinon.assert.notCalled(stubKafkaWorkflow.start);
    sinon.assert.notCalled(stubKafkaWorkflow.stop);
  });

  it("should skip running a workflow for unsupported Schema Registry images", async () => {
    getSchemaRegistryWorkflowStub.throws(new Error("Unsupported image blah blah"));

    await runWorkflowWithProgress();

    // `docker/workflows/index.test.ts` tests the error notification for this case
    sinon.assert.notCalled(stubSchemaRegistryWorkflow.start);
    sinon.assert.notCalled(stubSchemaRegistryWorkflow.stop);
  });

  it("should skip running a workflow for unsupported Medusa images", async () => {
    localResourcesQuickPickStub.resolves([LocalResourceKind.Medusa]);
    getMedusaWorkflowStub.throws(new Error("Unsupported Medusa image blah blah"));

    await runWorkflowWithProgress();

    // `docker/workflows/index.test.ts` tests the error notification for this case
    sinon.assert.notCalled(stubMedusaWorkflow.start);
    sinon.assert.notCalled(stubMedusaWorkflow.stop);
  });

  it("should show an workflow's error notification for uncaught errors in the workflow .start()", async () => {
    stubKafkaWorkflow.start.rejects(new Error("uh oh"));

    await runWorkflowWithProgress();

    sinon.assert.calledOnce(stubKafkaWorkflow.start);
    sinon.assert.notCalled(stubKafkaWorkflow.stop);
    sinon.assert.calledOnce(showErrorNotificationStub);
  });

  it("should show an workflow's error notification for uncaught errors in the workflow .stop()", async () => {
    stubKafkaWorkflow.stop.rejects(new Error("uh oh"));

    await runWorkflowWithProgress(false);

    sinon.assert.notCalled(stubKafkaWorkflow.start);
    sinon.assert.calledOnce(stubKafkaWorkflow.stop);
    sinon.assert.calledOnce(showErrorNotificationStub);
  });

  // once multi-select quickpick is added, update these in follow-on branch.
  it("should name the sidecar, not its URL, and skip Sentry when a workflow times out", async () => {
    const captureStub = sandbox.stub(sentryClient, "sentryCaptureException");
    stubKafkaWorkflow.start.rejects(
      new SidecarRequestTimeoutError(
        "Request to the sidecar (GET http://127.0.0.1:26636/gateway/v1/connections/local)",
        SIDECAR_REQUEST_TIMEOUT_MS,
        new Error("timeout"),
      ),
    );

    await runWorkflowWithProgress();

    sinon.assert.calledOnce(showErrorNotificationStub);
    assert.match(
      showErrorNotificationStub.firstCall.args[0],
      /^Error starting .*: Timed out waiting for the sidecar$/,
    );
    sinon.assert.notCalled(captureStub);
  });

  it("should still send other workflow errors to Sentry", async () => {
    const captureStub = sandbox.stub(sentryClient, "sentryCaptureException");
    const error = new Error("uh oh");
    stubKafkaWorkflow.start.rejects(error);

    await runWorkflowWithProgress();

    sinon.assert.calledOnceWithMatch(captureStub, error);
  });

  it("should call the Kafka workflow's .start() method when start=true", async () => {
    await runWorkflowWithProgress();

    sinon.assert.calledOnce(stubKafkaWorkflow.start);
    sinon.assert.notCalled(stubKafkaWorkflow.stop);
  });

  it("should call the Kafka workflow's .stop() method when start=false", async () => {
    await runWorkflowWithProgress(false);

    sinon.assert.notCalled(stubKafkaWorkflow.start);
    sinon.assert.calledOnce(stubKafkaWorkflow.stop);
  });

  it("should call multiple workflows' .start() methods when multiple resources are selected", async () => {
    localResourcesQuickPickStub.resolves([
      LocalResourceKind.Kafka,
      LocalResourceKind.SchemaRegistry,
      LocalResourceKind.Medusa,
    ]);

    await runWorkflowWithProgress();

    sinon.assert.calledOnce(stubKafkaWorkflow.start);
    sinon.assert.calledOnce(stubSchemaRegistryWorkflow.start);
    sinon.assert.calledOnce(stubMedusaWorkflow.start);
  });

  it("should call multiple workflows' .stop() methods when multiple resources are selected and start=false", async () => {
    localResourcesQuickPickStub.resolves([
      LocalResourceKind.Kafka,
      LocalResourceKind.SchemaRegistry,
      LocalResourceKind.Medusa,
    ]);

    await runWorkflowWithProgress(false);

    sinon.assert.calledOnce(stubKafkaWorkflow.stop);
    sinon.assert.calledOnce(stubSchemaRegistryWorkflow.stop);
    sinon.assert.calledOnce(stubMedusaWorkflow.stop);
  });
});

describe("commands/docker.ts orderWorkflows()", () => {
  let sandbox: sinon.SinonSandbox;

  let stubKafkaWorkflow: sinon.SinonStubbedInstance<ConfluentLocalWorkflow>;
  let stubSchemaRegistryWorkflow: sinon.SinonStubbedInstance<ConfluentPlatformSchemaRegistryWorkflow>;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // we could just call the singletons since we aren't dealing with any methods, but better to
    // be on the safe side and let sinon handle the cleanup/restoration
    stubKafkaWorkflow = sandbox.createStubInstance(ConfluentLocalWorkflow);
    stubSchemaRegistryWorkflow = sandbox.createStubInstance(
      ConfluentPlatformSchemaRegistryWorkflow,
    );
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("should return the workflows with Kafka first when start=true and Kafka is included", () => {
    const workflows = [stubSchemaRegistryWorkflow, stubKafkaWorkflow];
    const orderedWorkflows = orderWorkflows(workflows, true);

    assert.strictEqual(orderedWorkflows[0].resourceKind, stubKafkaWorkflow.resourceKind);
    assert.strictEqual(orderedWorkflows[1].resourceKind, stubSchemaRegistryWorkflow.resourceKind);
  });

  it("should return the workflows with Kafka last when start=false and Kafka is included", () => {
    const workflows = [stubKafkaWorkflow, stubSchemaRegistryWorkflow];
    const orderedWorkflows = orderWorkflows(workflows, false);

    assert.strictEqual(orderedWorkflows[0].resourceKind, stubSchemaRegistryWorkflow.resourceKind);
    assert.strictEqual(orderedWorkflows[1].resourceKind, stubKafkaWorkflow.resourceKind);
  });

  it("should not sort workflows if there is only one workflow provided", () => {
    const workflows = [stubKafkaWorkflow];
    const orderedWorkflows = orderWorkflows(workflows, true);

    assert.equal(orderedWorkflows.length, 1);
    assert.strictEqual(orderedWorkflows[0].resourceKind, stubKafkaWorkflow.resourceKind);
  });

  it("should not sort workflows if Kafka is not included", () => {
    const workflows = [stubSchemaRegistryWorkflow];
    const orderedWorkflows = orderWorkflows(workflows, true);

    assert.equal(orderedWorkflows.length, 1);
    assert.strictEqual(orderedWorkflows[0].resourceKind, stubSchemaRegistryWorkflow.resourceKind);
  });
});

describe("commands/docker.ts addDockerPath()", () => {
  let sandbox: sinon.SinonSandbox;
  let showOpenDialogStub: sinon.SinonStub;
  let stubbedConfigs: StubbedWorkspaceConfiguration;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    showOpenDialogStub = sandbox.stub(window, "showOpenDialog");
    stubbedConfigs = new StubbedWorkspaceConfiguration(sandbox);
  });

  afterEach(() => {
    sandbox.restore();
  });

  for (const filename of ["docker.sock", "docker_engine"]) {
    it(`should show open dialog and update config if file with a proper extension (${filename}) is selected`, async () => {
      const URI = { fsPath: `path/to/${filename}` } as Uri;
      showOpenDialogStub.resolves([URI]);

      await addDockerPath();

      sinon.assert.calledOnce(showOpenDialogStub);
      sinon.assert.calledOnce(stubbedConfigs.update);
      sinon.assert.calledOnceWithExactly(
        stubbedConfigs.update,
        LOCAL_DOCKER_SOCKET_PATH.id,
        URI.fsPath,
        true,
      );
    });
  }

  it("should not update config if no file is selected", async () => {
    showOpenDialogStub.resolves(undefined);

    await addDockerPath();

    sinon.assert.calledOnce(showOpenDialogStub);
    sinon.assert.notCalled(stubbedConfigs.update);
  });

  it("should not update config if invalid file is selected", async () => {
    const uri = { fsPath: "path/to/file.txt" } as Uri;
    showOpenDialogStub.resolves([uri]);

    await addDockerPath();

    sinon.assert.calledOnce(showOpenDialogStub);
    sinon.assert.notCalled(stubbedConfigs.update);
  });
});

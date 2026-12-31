import { chromium } from "@playwright/test";
import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import type { StubbedSecretStorage } from "../../tests/stubs/extensionStorage";
import {
  getStubbedResourceManager,
  getStubbedSecretStorage,
} from "../../tests/stubs/extensionStorage";
import { TEST_CCLOUD_AUTH_SESSION } from "../../tests/unit/testResources/ccloudAuth";
import {
  TEST_AUTHENTICATED_CCLOUD_CONNECTION,
  TEST_CCLOUD_CONNECTION,
} from "../../tests/unit/testResources/connection";
import type { Connection } from "../clients/sidecar";
import { ConnectedState, ConnectionFromJSON } from "../clients/sidecar";
import { CCLOUD_AUTH_CALLBACK_URI, CCLOUD_BASE_PATH, CCLOUD_CONNECTION_ID } from "../constants";
import { ccloudAuthCallback, ccloudAuthSessionInvalidated, ccloudConnected } from "../emitters";
import * as errors from "../errors";
import * as notifications from "../notifications";
import { getSidecar } from "../sidecar";
import * as ccloud from "../sidecar/connections/ccloud";
import * as watcher from "../sidecar/connections/watcher";
import { SidecarRequestTimeoutError } from "../sidecar/errors";
import * as sidecarLogging from "../sidecar/logging";
import { SecretStorageKeys } from "../storage/constants";
import type { ResourceManager } from "../storage/resourceManager";
import { clearWorkspaceState } from "../storage/utils";
import { ConfluentCloudAuthProvider } from "./ccloudProvider";
import { CCLOUD_SIGN_IN_BUTTON_LABEL } from "./constants";
import { CCloudConnectionError } from "./errors";
import type { AuthCallbackEvent } from "./types";

describe("authn/ccloudProvider.ts", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("ConfluentCloudAuthProvider", () => {
    let authProvider: ConfluentCloudAuthProvider;
    let stubbedResourceManager: sinon.SinonStubbedInstance<ResourceManager>;

    // used by createSession, getSessions, and/or deleteSession tests
    let getCCloudConnectionStub: sinon.SinonStub;
    let createAndLogConnectionErrorStub: sinon.SinonStub;
    let clearCurrentCCloudResourcesStub: sinon.SinonStub;
    let ccloudConnectedFireStub: sinon.SinonStub;

    beforeEach(() => {
      stubbedResourceManager = getStubbedResourceManager(sandbox);
      // tests need to define whether or not a connection exists
      getCCloudConnectionStub = sandbox.stub(ccloud, "getCCloudConnection").resolves(null);

      clearCurrentCCloudResourcesStub = sandbox
        .stub(ccloud, "clearCurrentCCloudResources")
        .resolves();

      authProvider = ConfluentCloudAuthProvider.getInstance();
      createAndLogConnectionErrorStub = sandbox
        .stub(authProvider, "createAndLogConnectionError")
        .resolves();

      // ensure any firing of this event doesn't affect other parts of the codebase unrelated to the
      // auth provider tests
      ccloudConnectedFireStub = sandbox.stub(ccloudConnected, "fire").resolves();
    });

    afterEach(() => {
      authProvider.dispose();
      // reset the singleton instance between tests
      ConfluentCloudAuthProvider["instance"] = null;
    });

    describe("createSession()", () => {
      let createCCloudConnectionStub: sinon.SinonStub;
      let browserAuthFlowStub: sinon.SinonStub;
      let deleteCCloudConnectionStub: sinon.SinonStub;
      let waitForConnectionToBeStableStub: sinon.SinonStub;
      let showErrorMessageStub: sinon.SinonStub;
      let showInfoNotificationWithButtonsStub: sinon.SinonStub;

      beforeEach(() => {
        createCCloudConnectionStub = sandbox.stub(ccloud, "createCCloudConnection").resolves();

        // don't handle the progress notification, openExternal, etc in this test suite
        browserAuthFlowStub = sandbox.stub(authProvider, "browserAuthFlow").resolves();
        deleteCCloudConnectionStub = sandbox.stub(ccloud, "deleteCCloudConnection").resolves();

        // assume the connection is immediately usable for most tests
        waitForConnectionToBeStableStub = sandbox
          .stub(watcher, "waitForConnectionToBeStable")
          .resolves(TEST_AUTHENTICATED_CCLOUD_CONNECTION);

        showErrorMessageStub = sandbox.stub(vscode.window, "showErrorMessage").resolves();
        showInfoNotificationWithButtonsStub = sandbox
          .stub(notifications, "showInfoNotificationWithButtons")
          .resolves();
      });

      it("should create a new CCloud connection when one doesn't exist", async () => {
        // first call doesn't return a Connection, second call returns the connection from createCCloudConnection()
        getCCloudConnectionStub.onFirstCall().resolves(null);
        createCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);
        getCCloudConnectionStub.onSecondCall().resolves(TEST_CCLOUD_CONNECTION);
        // authentication completes successfully
        browserAuthFlowStub.resolves({ success: true, resetPassword: false });

        await authProvider.createSession();

        sinon.assert.calledOnce(createCCloudConnectionStub);
        sinon.assert.calledOnce(browserAuthFlowStub);
      });

      it("should reject without creating a connection when the connection lookup times out", async () => {
        const timeout = new SidecarRequestTimeoutError("Request to the sidecar", 30_000, undefined);
        getCCloudConnectionStub.rejects(timeout);

        await assert.rejects(authProvider.createSession(), timeout);

        sinon.assert.notCalled(createCCloudConnectionStub);
        sinon.assert.notCalled(browserAuthFlowStub);
      });

      it("should reuse an existing CCloud connection", async () => {
        getCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);
        // authentication completes successfully
        browserAuthFlowStub.resolves({ success: true, resetPassword: false });

        await authProvider.createSession();

        sinon.assert.notCalled(createCCloudConnectionStub);
        sinon.assert.calledOnce(browserAuthFlowStub);
      });

      it("should update the connected state secret on successful authentication", async () => {
        getCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);
        // authentication completes successfully
        browserAuthFlowStub.resolves({ success: true, resetPassword: false });

        await authProvider.createSession();

        sinon.assert.calledWith(
          stubbedResourceManager.setCCloudState,
          TEST_AUTHENTICATED_CCLOUD_CONNECTION.status.ccloud!.state,
        );
      });

      it("should throw a CCloudConnectionError if no sign-in URI is available", async () => {
        const missingSignInUriConnection = ConnectionFromJSON({
          ...TEST_CCLOUD_CONNECTION,
          metadata: { ...TEST_CCLOUD_CONNECTION.metadata, sign_in_uri: undefined },
        } satisfies Connection);
        getCCloudConnectionStub.resolves(missingSignInUriConnection);
        const noSignInUriError = new CCloudConnectionError(
          "Failed to create new connection. Please try again.",
        );
        createAndLogConnectionErrorStub.resolves(noSignInUriError);

        await assert.rejects(authProvider.createSession(), noSignInUriError);

        sinon.assert.notCalled(createCCloudConnectionStub);
        sinon.assert.calledOnceWithExactly(
          createAndLogConnectionErrorStub,
          noSignInUriError.message,
          missingSignInUriConnection,
        );
        sinon.assert.notCalled(browserAuthFlowStub);
      });

      it("should handle user cancellation", async () => {
        getCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);
        // user cancels the operation
        browserAuthFlowStub.resolves(undefined);
        // not returned from signInError() for this scenario
        const cancellationError = new CCloudConnectionError(
          "User cancelled the authentication flow.",
        );

        await assert.rejects(authProvider.createSession(), cancellationError);

        sinon.assert.notCalled(deleteCCloudConnectionStub);
        sinon.assert.notCalled(showInfoNotificationWithButtonsStub);
        sinon.assert.notCalled(showErrorMessageStub);
      });

      it("should handle password resets", async () => {
        getCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);
        // password reset occurred
        browserAuthFlowStub.resolves({ success: false, resetPassword: true });
        // not returned from signInError() for this scenario
        const passwordResetError = new CCloudConnectionError("User reset their password.");

        await assert.rejects(authProvider.createSession(), passwordResetError);

        sinon.assert.calledWith(
          showInfoNotificationWithButtonsStub,
          "Your password has been reset. Please sign in again to Confluent Cloud.",
          { [CCLOUD_SIGN_IN_BUTTON_LABEL]: sinon.match.func },
        );
      });

      it("should handle authentication failure (success=false)", async () => {
        getCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);
        // authentication fails
        browserAuthFlowStub.resolves({ success: false, resetPassword: false });
        const authFailedMsg = "Confluent Cloud authentication failed. See browser for details.";
        // this does not throw, only returns the error to be thrown by createSession()
        const signInError = new CCloudConnectionError(authFailedMsg);
        createAndLogConnectionErrorStub.resolves(signInError);

        await assert.rejects(authProvider.createSession(), signInError);

        sinon.assert.calledWith(showErrorMessageStub, authFailedMsg);
        sinon.assert.calledOnceWithExactly(createAndLogConnectionErrorStub, authFailedMsg);
      });

      it("should throw a CCloudConnectionError if no connection is returned from waitForConnectionToBeStable()", async () => {
        getCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);
        waitForConnectionToBeStableStub.resolves(null);
        // authentication completes successfully
        browserAuthFlowStub.resolves({ success: true, resetPassword: false });
        const noConnectionError = new CCloudConnectionError(
          "CCloud connection failed to become usable after authentication.",
        );
        createAndLogConnectionErrorStub.resolves(noConnectionError);

        await assert.rejects(authProvider.createSession(), noConnectionError);

        sinon.assert.notCalled(createCCloudConnectionStub);
        sinon.assert.calledOnceWithExactly(
          createAndLogConnectionErrorStub,
          noConnectionError.message,
        );
        sinon.assert.calledOnce(browserAuthFlowStub);
      });

      it("should throw a CCloudConnectionError if no status.ccloud is available after authentication", async () => {
        const missingStatusConnection = ConnectionFromJSON({
          ...TEST_AUTHENTICATED_CCLOUD_CONNECTION,
          status: {
            ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status,
            ccloud: undefined,
          },
        } satisfies Connection);
        getCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);
        waitForConnectionToBeStableStub.resolves(missingStatusConnection);
        // authentication completes successfully
        browserAuthFlowStub.resolves({ success: true, resetPassword: false });
        const noStatusError = new CCloudConnectionError(
          "Authenticated connection has no status information.",
        );
        createAndLogConnectionErrorStub.resolves(noStatusError);

        await assert.rejects(authProvider.createSession(), noStatusError);

        sinon.assert.notCalled(createCCloudConnectionStub);
        sinon.assert.calledOnceWithExactly(
          createAndLogConnectionErrorStub,
          noStatusError.message,
          missingStatusConnection,
        );
        sinon.assert.calledOnce(browserAuthFlowStub);
      });

      it("should throw a CCloudConnectionError when no UserInfo is available after authentication", async () => {
        const missingUserInfoConnection = ConnectionFromJSON({
          ...TEST_AUTHENTICATED_CCLOUD_CONNECTION,
          status: {
            ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status,
            ccloud: {
              ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status.ccloud!,
              user: undefined,
            },
          },
        } satisfies Connection);
        getCCloudConnectionStub.resolves(missingUserInfoConnection);
        waitForConnectionToBeStableStub.resolves(missingUserInfoConnection);
        // authentication completes successfully
        browserAuthFlowStub.resolves({ success: true, resetPassword: false });
        const noUserInfoError = new CCloudConnectionError(
          "Authenticated connection has no CCloud user.",
        );
        createAndLogConnectionErrorStub.resolves(noUserInfoError);

        await assert.rejects(authProvider.createSession(), noUserInfoError);

        sinon.assert.notCalled(createCCloudConnectionStub);
        sinon.assert.calledOnceWithExactly(
          createAndLogConnectionErrorStub,
          noUserInfoError.message,
          missingUserInfoConnection,
        );
        sinon.assert.calledOnce(browserAuthFlowStub);
      });

      it("should show an info notification and fire ccloudConnected after successful sign-in", async () => {
        // plain info notification, not showInfoNotificationWithButtons
        const showInfoMessageStub = sandbox.stub(vscode.window, "showInformationMessage");
        getCCloudConnectionStub.resolves(TEST_AUTHENTICATED_CCLOUD_CONNECTION);
        // authentication completes successfully
        browserAuthFlowStub.resolves({ success: true, resetPassword: false });

        await authProvider.createSession();

        sinon.assert.calledWith(
          showInfoMessageStub,
          `Successfully signed in to Confluent Cloud as ${TEST_AUTHENTICATED_CCLOUD_CONNECTION.status.ccloud?.user?.username}`,
        );
        sinon.assert.calledOnce(ccloudConnectedFireStub);
      });
    });

    describe("getSessions()", () => {
      let handleSessionRemovedStub: sinon.SinonStub;
      let convertToAuthSessionStub: sinon.SinonStub;

      beforeEach(() => {
        handleSessionRemovedStub = sandbox.stub().resolves();
        authProvider["handleSessionRemoved"] = handleSessionRemovedStub;

        // return a valid auth session by default
        convertToAuthSessionStub = sandbox
          .stub(authProvider, "convertToAuthSession")
          .returns(TEST_CCLOUD_AUTH_SESSION);
      });

      it(`should treat connections with a ${ConnectedState.None}/${ConnectedState.Failed} state as nonexistent`, async () => {
        getCCloudConnectionStub.resolves(TEST_CCLOUD_CONNECTION);

        const sessions = await authProvider.getSessions();

        assert.deepStrictEqual(sessions, []);
      });

      it("should return an empty array when no connection exists", async () => {
        getCCloudConnectionStub.resolves(null);

        const sessions = await authProvider.getSessions();

        assert.deepStrictEqual(sessions, []);
      });

      it("should return an AuthenticationSession when a valid connection exists", async () => {
        getCCloudConnectionStub.resolves(TEST_AUTHENTICATED_CCLOUD_CONNECTION);

        const sessions = await authProvider.getSessions();

        assert.strictEqual(sessions.length, 1);
        assert.deepStrictEqual(sessions[0], TEST_CCLOUD_AUTH_SESSION);
      });

      for (const { cachedSession, description } of [
        { cachedSession: TEST_CCLOUD_AUTH_SESSION, description: "return the cached session" },
        { cachedSession: null, description: "return no session" },
      ]) {
        it(`should ${description} and leave the sign-in state alone when the connection lookup times out`, async () => {
          const stubbedSecretStorage: StubbedSecretStorage = getStubbedSecretStorage(sandbox);
          stubbedSecretStorage.get.resolves("true");
          const updateContextValueStub = sandbox.stub().resolves();
          authProvider["updateContextValue"] = updateContextValueStub;
          authProvider["_session"] = cachedSession;
          getCCloudConnectionStub.rejects(
            new SidecarRequestTimeoutError("Request to the sidecar", 30_000, undefined),
          );

          const sessions = await authProvider.getSessions();

          assert.deepStrictEqual(sessions, cachedSession ? [cachedSession] : []);
          sinon.assert.notCalled(stubbedSecretStorage.delete);
          sinon.assert.notCalled(handleSessionRemovedStub);
          sinon.assert.notCalled(updateContextValueStub);
          sinon.assert.notCalled(ccloudConnectedFireStub);
        });
      }

      for (const { authCompleted, description } of [
        { authCompleted: undefined, description: "another window signed out" },
        { authCompleted: "false", description: "another window signed out and failed to sign in" },
      ]) {
        it(`should drop the session and announce the disconnect when the connection lookup times out after ${description}`, async () => {
          const stubbedSecretStorage: StubbedSecretStorage = getStubbedSecretStorage(sandbox);
          stubbedSecretStorage.get
            .withArgs(SecretStorageKeys.AUTH_COMPLETED)
            .resolves(authCompleted);
          authProvider["_session"] = TEST_CCLOUD_AUTH_SESSION;
          getCCloudConnectionStub.rejects(
            new SidecarRequestTimeoutError("Request to the sidecar", 30_000, undefined),
          );

          const sessions = await authProvider.getSessions();

          assert.deepStrictEqual(sessions, []);
          sinon.assert.calledOnceWithExactly(ccloudConnectedFireStub, false);
          sinon.assert.calledOnceWithExactly(handleSessionRemovedStub);
          sinon.assert.notCalled(stubbedSecretStorage.delete);
        });
      }

      it("should handle missing 'user' info when trying to convert an authenticated Connection to a VS Code AuthenticationSession", async () => {
        const badConnection = ConnectionFromJSON({
          ...TEST_AUTHENTICATED_CCLOUD_CONNECTION,
          status: {
            ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status,
            ccloud: {
              ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status.ccloud!,
              user: undefined,
            },
          },
        } satisfies Connection);
        getCCloudConnectionStub.resolves(badConnection);
        const conversionError = new Error("Connection has no CCloud user.");
        convertToAuthSessionStub.throws(conversionError);

        const sessions = await authProvider.getSessions();

        assert.deepStrictEqual(sessions, []);
        sinon.assert.calledOnceWithExactly(handleSessionRemovedStub, true);
        sinon.assert.calledOnceWithExactly(
          createAndLogConnectionErrorStub,
          `Failed to convert existing CCloud connection to auth session: ${conversionError}`,
          badConnection,
        );
      });

      it("should handle missing user ID/username when trying to convert an authenticated Connection to a VS Code AuthenticationSession", async () => {
        const badConnection = ConnectionFromJSON({
          ...TEST_AUTHENTICATED_CCLOUD_CONNECTION,
          status: {
            ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status,
            ccloud: {
              ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status.ccloud!,
              user: {
                id: undefined,
                username: undefined,
              },
            },
          },
        } satisfies Connection);
        getCCloudConnectionStub.resolves(badConnection);
        const conversionError = new Error("Connection has CCloud user with no id or username.");
        convertToAuthSessionStub.throws(conversionError);

        const sessions = await authProvider.getSessions();

        assert.deepStrictEqual(sessions, []);
        sinon.assert.calledOnceWithExactly(handleSessionRemovedStub, true);
        sinon.assert.calledOnceWithExactly(
          createAndLogConnectionErrorStub,
          `Failed to convert existing CCloud connection to auth session: ${conversionError}`,
          badConnection,
        );
      });
    });

    describe("removeSession()", () => {
      let deleteCCloudConnectionStub: sinon.SinonStub;

      beforeEach(() => {
        deleteCCloudConnectionStub = sandbox.stub(ccloud, "deleteCCloudConnection").resolves();
      });

      it("should delete an existing connection and the connected state secret", async () => {
        const handleSessionRemovedStub = sandbox.stub().resolves();
        authProvider["handleSessionRemoved"] = handleSessionRemovedStub;
        getCCloudConnectionStub.resolves(TEST_AUTHENTICATED_CCLOUD_CONNECTION);
        const stubbedSecretStorage: StubbedSecretStorage = getStubbedSecretStorage(sandbox);

        await authProvider.removeSession("sessionId");

        sinon.assert.calledOnce(deleteCCloudConnectionStub);
        sinon.assert.calledOnceWithExactly(
          stubbedSecretStorage.delete,
          SecretStorageKeys.CCLOUD_STATE,
        );
        sinon.assert.calledOnceWithExactly(handleSessionRemovedStub, true);
      });

      it("should reject and stay signed in when the connection lookup times out", async () => {
        const handleSessionRemovedStub = sandbox.stub().resolves();
        authProvider["handleSessionRemoved"] = handleSessionRemovedStub;
        const timeout = new SidecarRequestTimeoutError("Request to the sidecar", 30_000, undefined);
        getCCloudConnectionStub.rejects(timeout);
        authProvider["_session"] = TEST_CCLOUD_AUTH_SESSION;

        await assert.rejects(authProvider.removeSession("sessionId"), timeout);

        sinon.assert.notCalled(deleteCCloudConnectionStub);
        sinon.assert.notCalled(handleSessionRemovedStub);
      });

      it("should only update the provider's internal state when no connection exists", async () => {
        const handleSessionRemovedStub = sandbox.stub().resolves();
        authProvider["handleSessionRemoved"] = handleSessionRemovedStub;
        getCCloudConnectionStub.resolves(null);

        authProvider["_session"] = null;
        await authProvider.removeSession("sessionId");

        sinon.assert.notCalled(deleteCCloudConnectionStub);
        sinon.assert.notCalled(handleSessionRemovedStub);
      });

      it("should only update the provider's internal state when no connection exists but the provider is still tracking a session internally", async () => {
        const handleSessionRemovedStub = sandbox.stub().resolves();
        authProvider["handleSessionRemoved"] = handleSessionRemovedStub;
        getCCloudConnectionStub.resolves(null);

        authProvider["_session"] = TEST_CCLOUD_AUTH_SESSION;
        await authProvider.removeSession("sessionId");

        sinon.assert.notCalled(deleteCCloudConnectionStub);
        sinon.assert.calledOnceWithExactly(handleSessionRemovedStub, true);
      });
    });

    describe("handleSessionCreated()", () => {
      let stubOnDidChangeSessions: sinon.SinonStubbedInstance<
        vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>
      >;

      beforeEach(() => {
        stubOnDidChangeSessions = sandbox.createStubInstance(vscode.EventEmitter);
        authProvider["_onDidChangeSessions"] = stubOnDidChangeSessions;
      });

      it("should update the provider's internal state, fire the _onDidChangeSessions event.", async () => {
        const stubbedSecretStorage: StubbedSecretStorage = getStubbedSecretStorage(sandbox);

        await authProvider["handleSessionCreated"](TEST_CCLOUD_AUTH_SESSION, true);

        assert.strictEqual(authProvider["_session"], TEST_CCLOUD_AUTH_SESSION);
        sinon.assert.calledWith(
          stubbedSecretStorage.store,
          SecretStorageKeys.AUTH_SESSION_EXISTS,
          "true",
        );
        sinon.assert.called(stubOnDidChangeSessions.fire);
        sinon.assert.calledWith(stubOnDidChangeSessions.fire, {
          added: [TEST_CCLOUD_AUTH_SESSION],
          removed: [],
          changed: [],
        });
      });
    });

    describe("handleSessionRemoved()", () => {
      let stubOnDidChangeSessions: sinon.SinonStubbedInstance<
        vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>
      >;

      beforeEach(() => {
        stubOnDidChangeSessions = sandbox.createStubInstance(vscode.EventEmitter);
        authProvider["_onDidChangeSessions"] = stubOnDidChangeSessions;
      });

      it("should update the provider's internal state, fire the _onDidChangeSessions event.", async () => {
        const stubbedSecretStorage: StubbedSecretStorage = getStubbedSecretStorage(sandbox);

        authProvider["_session"] = TEST_CCLOUD_AUTH_SESSION;
        await authProvider["handleSessionRemoved"](true);

        assert.strictEqual(authProvider["_session"], null);
        sinon.assert.calledOnce(clearCurrentCCloudResourcesStub);
        sinon.assert.calledWith(stubbedSecretStorage.delete, SecretStorageKeys.AUTH_SESSION_EXISTS);
        sinon.assert.calledWith(stubbedSecretStorage.delete, SecretStorageKeys.AUTH_COMPLETED);
        sinon.assert.calledWith(stubbedSecretStorage.delete, SecretStorageKeys.AUTH_PASSWORD_RESET);
        sinon.assert.called(stubOnDidChangeSessions.fire);
        sinon.assert.calledWith(stubOnDidChangeSessions.fire, {
          added: [],
          removed: [TEST_CCLOUD_AUTH_SESSION],
          changed: [],
        });
      });
    });

    describe("handleSessionSecretChange()", () => {
      let handleSessionCreatedStub: sinon.SinonStub;
      let handleSessionRemovedStub: sinon.SinonStub;

      beforeEach(() => {
        handleSessionCreatedStub = sandbox.stub().resolves();
        authProvider["handleSessionCreated"] = handleSessionCreatedStub;
        handleSessionRemovedStub = sandbox.stub().resolves();
        authProvider["handleSessionRemoved"] = handleSessionRemovedStub;
      });

      it("should call handleSessionCreated() when a session is available", async () => {
        sandbox.stub(vscode.authentication, "getSession").resolves(TEST_CCLOUD_AUTH_SESSION);

        await authProvider["handleSessionSecretChange"]();

        sinon.assert.calledOnceWithExactly(handleSessionCreatedStub, TEST_CCLOUD_AUTH_SESSION);
        sinon.assert.notCalled(handleSessionRemovedStub);
      });

      it("should call handleSessionRemoved() when no session is available", async () => {
        sandbox.stub(vscode.authentication, "getSession").resolves(undefined);

        authProvider["_session"] = TEST_CCLOUD_AUTH_SESSION;
        await authProvider["handleSessionSecretChange"]();

        sinon.assert.notCalled(handleSessionCreatedStub);
        sinon.assert.calledOnce(handleSessionRemovedStub);
      });
    });

    describe("waitForUriHandling()", () => {
      for (const success of [true, false] as const) {
        it(`should return '${success}' when the URI query contains 'success=${success}'`, async () => {
          const promise: Promise<AuthCallbackEvent> = authProvider.waitForUriHandling();
          const uri = vscode.Uri.parse(CCLOUD_AUTH_CALLBACK_URI).with({
            query: `success=${success}`,
          });
          ccloudAuthCallback.fire(uri);
          authProvider["_onAuthFlowCompletedSuccessfully"].fire({ success, resetPassword: false });
          const result: AuthCallbackEvent = await promise;

          assert.strictEqual(result.success, success);
        });
      }
    });

    describe("handleCCloudAuthCallback()", () => {
      let deleteCCloudConnectionStub: sinon.SinonStub;
      let showInfoNotificationWithButtonsStub: sinon.SinonStub;
      let ccloudAuthSessionInvalidatedFireStub: sinon.SinonStub;

      beforeEach(() => {
        deleteCCloudConnectionStub = sandbox.stub(ccloud, "deleteCCloudConnection").resolves();
        showInfoNotificationWithButtonsStub = sandbox
          .stub(notifications, "showInfoNotificationWithButtons")
          .resolves();
        ccloudAuthSessionInvalidatedFireStub = sandbox.stub(ccloudAuthSessionInvalidated, "fire");
      });

      for (const success of [true, false] as const) {
        it(`should not invalidate the current CCloud auth session for non-reset-password URI callbacks (success=${success})`, async () => {
          const stubbedSecretStorage: StubbedSecretStorage = getStubbedSecretStorage(sandbox);

          const uri = vscode.Uri.parse(CCLOUD_AUTH_CALLBACK_URI).with({
            query: `success=${success}`,
          });
          await authProvider.handleCCloudAuthCallback(uri);

          sinon.assert.calledWith(stubbedResourceManager.setAuthFlowCompleted, {
            success,
            resetPassword: false,
          });
          sinon.assert.notCalled(deleteCCloudConnectionStub);
          sinon.assert.notCalled(stubbedSecretStorage.delete);
          sinon.assert.notCalled(showInfoNotificationWithButtonsStub);
          sinon.assert.notCalled(ccloudAuthSessionInvalidatedFireStub);
        });
      }

      it("should invalidate the current CCloud auth session for reset-password URI callbacks", async () => {
        const stubbedSecretStorage: StubbedSecretStorage = getStubbedSecretStorage(sandbox);

        const uri = vscode.Uri.parse(CCLOUD_AUTH_CALLBACK_URI).with({
          query: "success=false&reset_password=true",
        });
        await authProvider.handleCCloudAuthCallback(uri);

        sinon.assert.calledWith(stubbedResourceManager.setAuthFlowCompleted, {
          success: false,
          resetPassword: true,
        });
        sinon.assert.calledOnce(deleteCCloudConnectionStub);
        sinon.assert.calledWith(stubbedSecretStorage.delete, SecretStorageKeys.CCLOUD_STATE);
        sinon.assert.calledOnce(ccloudAuthSessionInvalidatedFireStub);
        sinon.assert.calledOnceWithExactly(
          showInfoNotificationWithButtonsStub,
          "Your password has been reset. Please sign in again to Confluent Cloud.",
          { [CCLOUD_SIGN_IN_BUTTON_LABEL]: sinon.match.func },
        );
      });
    });

    describe("createAndLogConnectionError()", () => {
      let gatherSidecarOutputsStub: sinon.SinonStub;
      let logErrorStub: sinon.SinonStub;

      const fakeErrorMsg = "uh oh, something went wrong";

      beforeEach(() => {
        // revert to the original method for these tests
        createAndLogConnectionErrorStub.restore();

        gatherSidecarOutputsStub = sandbox.stub(sidecarLogging, "gatherSidecarOutputs").resolves({
          logLines: [],
          parsedLogLines: [],
          stderrLines: [],
        });
        logErrorStub = sandbox.stub(errors, "logError").resolves();
      });

      it("should return a CCloudConnectionError", async () => {
        const signInError: CCloudConnectionError =
          await authProvider.createAndLogConnectionError(fakeErrorMsg);

        assert.ok(signInError instanceof CCloudConnectionError);
        assert.strictEqual(signInError.message, fakeErrorMsg);
      });

      it("should call logError() with the provided message and recent sidecar logs", async () => {
        const sidecarLogs = ["log line 1", "log line 2"];
        gatherSidecarOutputsStub.resolves({
          logLines: sidecarLogs,
          parsedLogLines: [],
          stderrLines: [],
        });

        await authProvider.createAndLogConnectionError(fakeErrorMsg);

        sinon.assert.calledOnce(gatherSidecarOutputsStub);
        sinon.assert.calledOnce(logErrorStub);
        sinon.assert.calledOnceWithExactly(
          logErrorStub,
          sinon.match(
            (error: Error) =>
              error.name === "CCloudConnectionError" && error.message === fakeErrorMsg,
          ),
          fakeErrorMsg,
          { extra: { sidecarLogs, connection: undefined } },
        );
      });
    });

    describe("convertToAuthSession()", () => {
      it("should throw if the Connection is missing .user", () => {
        // has status.ccloud, but no status.ccloud.user
        const connection = TEST_CCLOUD_CONNECTION;

        assert.throws(
          () => authProvider.convertToAuthSession(connection),
          Error("Connection has no CCloud user."),
        );
      });

      for (const missingField of ["id", "username"]) {
        it(`should throw if the Connection's UserInfo is missing '${missingField}'`, () => {
          const connection = ConnectionFromJSON({
            ...TEST_AUTHENTICATED_CCLOUD_CONNECTION,
            status: {
              ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status,
              ccloud: {
                ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status.ccloud!,
                user: {
                  ...TEST_AUTHENTICATED_CCLOUD_CONNECTION.status.ccloud!.user!,
                  [missingField]: undefined,
                },
              },
            },
          } satisfies Connection);

          assert.throws(
            () => authProvider.convertToAuthSession(connection),
            Error("Connection has CCloud user with no id or username."),
          );
        });
      }

      it("should convert a Connection to an AuthenticationSession", () => {
        // has valid status.ccloud.user data
        const connection = TEST_AUTHENTICATED_CCLOUD_CONNECTION;

        const session: vscode.AuthenticationSession = authProvider.convertToAuthSession(connection);

        assert.deepStrictEqual(session, TEST_CCLOUD_AUTH_SESSION);
      });
    });
  });
});

describe("CCloud auth flow", () => {
  beforeEach(async () => {
    await clearWorkspaceState();
    // make sure we don't have a lingering CCloud connection from other tests
    await ccloud.deleteCCloudConnection();
  });

  afterEach(async () => {
    // force sign-out so we don't have a lingering CCloud connection for other tests
    await ccloud.deleteCCloudConnection();
  });

  it(`should successfully authenticate via CCloud with the sign_in_uri (${CCLOUD_BASE_PATH})`, async function () {
    const testUsername = getTestUserName();
    const testPassword = getTestPassword();
    if (!(testUsername && testPassword)) {
      // These env vars needed within testAuthFlow() for any of this to work.
      console.log("Skipping test: E2E_USERNAME* and/or E2E_PASSWORD* not set in .env file");
      this.skip();
    }

    // NOTE: can't be used with an arrow-function because it needs to be able to access `this`
    this.slow(10000); // mark this test as slow if it takes longer than 10s
    this.retries(2); // retry this test up to 2 times if it fails

    const newConnection: Connection = await ccloud.createCCloudConnection();
    await testAuthFlow(newConnection.metadata.sign_in_uri!, testUsername!, testPassword!);

    // make sure the newly-created connection is available via the sidecar
    const client = (await getSidecar()).getConnectionsResourceApi();
    const connection = await client.gatewayV1ConnectionsIdGet({ id: CCLOUD_CONNECTION_ID });
    assert.ok(
      connection,
      "No connections found; make sure to manually log in with the test username/password, because the 'Authorize App: Confluent VS Code Extension is requesting access to your Confluent account' (https://login.confluent.io/u/consent?...) page may be blocking the auth flow for this test. If that doesn't work, try running the test with `{ headless: false }` (in testAuthFlow()) to see what's happening.",
    );
    assert.ok(connection);
    assert.notEqual(connection.status.ccloud?.state, ConnectedState.None);
    assert.equal(connection.status.ccloud?.user?.username, testUsername);
  });
});

function getTestUserName(): string | undefined {
  return CCLOUD_BASE_PATH.includes("stag")
    ? process.env.E2E_USERNAME_STAG
    : process.env.E2E_USERNAME;
}

function getTestPassword(): string | undefined {
  return CCLOUD_BASE_PATH.includes("stag")
    ? process.env.E2E_PASSWORD_STAG
    : process.env.E2E_PASSWORD;
}

async function testAuthFlow(signInUri: string, testUsername: string, testPassword: string) {
  const browser = await chromium.launch(); // set { headless: false } here for local debugging
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(signInUri);

  await page.locator("[name=email]").fill(testUsername);
  await page.locator("[type=submit]").click();
  await page.locator("[name=password]").fill(testPassword);
  await page.locator("[type=submit]").click();
  await page.waitForURL(/127\.0\.0\.1/, { waitUntil: "networkidle" });
  await page.close();
}

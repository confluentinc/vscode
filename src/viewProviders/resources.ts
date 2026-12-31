import type { ConfigurationChangeEvent, Disposable, TreeDataProvider } from "vscode";
import {
  MarkdownString,
  ThemeColor,
  ThemeIcon,
  TreeItem,
  TreeItemCollapsibleState,
  Uri,
  workspace,
} from "vscode";
import type { ConnectionStatus, ConnectionType } from "../clients/sidecar";
import { CCLOUD_CONNECTION_ID, LOCAL_CONNECTION_ID } from "../constants";
import { ContextValues, getContextValue, setContextValue } from "../context/values";
import {
  ccloudConnected,
  connectionDisconnected,
  connectionStable,
  directConnectionsChanged,
  dockerServiceAvailable,
  localKafkaConnected,
  localMedusaConnected,
  localSchemaRegistryConnected,
  resourceSearchSet,
} from "../emitters";
import { logError } from "../errors";
import { ENABLE_MEDUSA_CONTAINER } from "../extensionSettings/constants";
import { IconNames } from "../icons";
import type { DirectResourceLoader } from "../loaders";
import { CCloudResourceLoader, LocalResourceLoader, ResourceLoader } from "../loaders";
import { Logger } from "../logging";
import type { DirectEnvironment, LocalEnvironment } from "../models/environment";
import {
  CCloudEnvironment,
  createEnvironmentTooltip,
  Environment,
  EnvironmentTreeItem,
} from "../models/environment";
import { CCloudFlinkComputePool, FlinkComputePoolTreeItem } from "../models/flinkComputePool";
import type {
  CCloudKafkaCluster,
  DirectKafkaCluster,
  LocalKafkaCluster,
} from "../models/kafkaCluster";
import { KafkaCluster, KafkaClusterTreeItem } from "../models/kafkaCluster";
import type { IdItem } from "../models/main";
import { LocalMedusa, MedusaTreeItem } from "../models/medusa";
import type { CCloudOrganization } from "../models/organization";
import type {
  ConnectionId,
  IResourceBase,
  ISearchable,
  IUpdatableResource,
} from "../models/resource";
import { connectionIdToType } from "../models/resource";
import type {
  CCloudSchemaRegistry,
  DirectSchemaRegistry,
  LocalSchemaRegistry,
} from "../models/schemaRegistry";
import { SchemaRegistry, SchemaRegistryTreeItem } from "../models/schemaRegistry";
import { showErrorNotificationWithButtons } from "../notifications";
import { hasCCloudAuthSession } from "../sidecar/connections/ccloud";
import { updateLocalConnection } from "../sidecar/connections/local";
import { ConnectionStateWatcher } from "../sidecar/connections/watcher";
import { BaseViewProvider } from "./baseModels/base";
import { updateCollapsibleStateFromSearch } from "./utils/collapsing";
import { itemMatchesSearch, SEARCH_DECORATION_URI_SCHEME } from "./utils/search";

type ConcreteEnvironment = CCloudEnvironment | LocalEnvironment | DirectEnvironment;
type ConcreteKafkaCluster = CCloudKafkaCluster | LocalKafkaCluster | DirectKafkaCluster;
type ConcreteSchemaRegistry = CCloudSchemaRegistry | LocalSchemaRegistry | DirectSchemaRegistry;

type ConnectionRowChildren =
  | ConcreteEnvironment
  | ConcreteKafkaCluster
  | ConcreteSchemaRegistry
  | LocalMedusa
  | CCloudFlinkComputePool;

export abstract class ConnectionRow<ET extends ConcreteEnvironment, LT extends ResourceLoader>
  implements IResourceBase, IdItem, ISearchable
{
  logger: Logger;
  readonly environments: ET[];

  /**
   * Is this row usable yet (and properties like `name` and so forth can be referenced?
   *
   * CCloud and Local connection rows will always be, but DirectConnectionRows won't be until they complete
   * their first loading
   **/
  abstract usable: boolean;

  constructor(
    public readonly loader: LT,
    public baseContextValue: string,
  ) {
    this.environments = [];
    this.logger = new Logger(`viewProviders.resources.ConnectionRow.${this.connectionId}`);
  }

  /**
   * Refresh this connection row, which will fetch the latest environments and resources
   * for this connection.
   *
   * @param deepRefresh Passed to the loader's `getEnvironments` method to indicate whether
   *                    to perform a deep refresh (e.g. re-fetch all resources) or a shallow refresh
   *                    (e.g. use cached resources).
   */
  async refresh(deepRefresh = true): Promise<void> {
    this.logger.debug("Refreshing", { deepRefresh });

    const refreshedEnvironments: ET[] = await this.getEnvironments(deepRefresh);

    this.logger.debug("Loaded updated environments", {
      environments: refreshedEnvironments.length,
    });

    this.storeEnvironments(refreshedEnvironments);

    this.logger.debug("Refreshed cache of environments", {
      environments: this.environments.length,
    });
  }

  /** Update {@linkcode environments} with the result of a refresh. */
  protected storeEnvironments(refreshedEnvironments: ET[]): void {
    // In-place merge of updated environments to the existing environments array, keeping
    // object
    mergeUpdates(this.environments, refreshedEnvironments);
  }

  /** Drive getting the environment(s) from the ResourceLoader. */
  async getEnvironments(deepRefresh: boolean = false): Promise<ET[]> {
    this.logger.debug("Getting environments", { deepRefresh });
    return (await this.loader.getEnvironments(deepRefresh)) as ET[];
  }

  abstract get name(): string;

  abstract get tooltip(): string | MarkdownString;

  get connectionId(): ConnectionId {
    return this.loader.connectionId;
  }

  abstract get status(): string;
  abstract get iconPath(): ThemeIcon;

  get id(): ConnectionId {
    return this.connectionId;
  }

  get connectionType(): ConnectionType {
    return connectionIdToType(this.connectionId);
  }

  abstract get connected(): boolean;

  /**
   * Return the immediate children of this connection row:
   *  * Kafka cluster and / or schema registry if is a single env row,
   *  * environment(s) if is the logged-in ccloud row
   *
   * (Interface ISearchable needs access to children spelled as an attribute.)
   **/
  abstract get children(): ConnectionRowChildren[];

  /**
   * ID of this row's TreeItem. It must change based on the connection state, so that the tree view
   * will honor auto-expanded state when we have children. Ugh.
   */
  get treeItemId(): string {
    return this.connected ? `${this.connectionId}-connected` : this.connectionId;
  }

  /** Convert this ConnectionRow into a TreeItem. */
  getTreeItem(): TreeItem {
    const item = new TreeItem(this.name);

    item.collapsibleState = this.connected
      ? TreeItemCollapsibleState.Expanded
      : TreeItemCollapsibleState.None;

    const connectedTrailer = this.connected ? "-connected" : "";
    item.contextValue = this.baseContextValue + connectedTrailer;
    item.id = this.treeItemId;

    item.iconPath = this.iconPath;
    item.description = this.status;
    item.tooltip = this.tooltip;

    // mainly to help E2E tests distinguish direct connections from other tree items
    item.accessibilityInformation = {
      label: `${this.connectionType}: connection "${this.name}"`,
    };

    return item;
  }

  /**
   * Return this single node's search fodder for ISearchable. Children's search texts
   * are discovered through the `children` property.
   */
  searchableText(): string {
    return this.name;
  }
}

export abstract class SingleEnvironmentConnectionRow<
  ET extends ConcreteEnvironment,
  KCT extends LocalKafkaCluster | DirectKafkaCluster,
  SRT extends LocalSchemaRegistry | DirectSchemaRegistry,
  LT extends ResourceLoader = LocalResourceLoader | DirectResourceLoader,
> extends ConnectionRow<ET, LT> {
  /** Get my single environment (if loaded), otherwise undefined. */
  get environment(): ET | undefined {
    if (this.environments.length === 0) {
      return undefined;
    }
    return this.environments[0];
  }

  get kafkaCluster(): KCT | undefined {
    if (this.environments.length === 0) {
      return undefined;
    }
    return this.environments[0].kafkaClusters?.[0] as KCT | undefined;
  }

  get schemaRegistry(): SRT | undefined {
    if (this.environments.length === 0) {
      return undefined;
    }
    return this.environments[0].schemaRegistry as SRT | undefined;
  }

  override get connected(): boolean {
    // connected if we have at least one environment AND that env
    // has either Kafka cluster or a Schema Registry visible.
    return (
      this.environments.length > 0 &&
      (this.kafkaCluster !== undefined || this.schemaRegistry !== undefined)
    );
  }

  get children(): ConnectionRowChildren[] {
    if (this.environments.length === 0) {
      return [];
    }

    const environment = this.environments[0];

    const children: (KCT | SRT)[] = [];

    if (environment.kafkaClusters.length > 0) {
      children.push(...(environment.kafkaClusters as KCT[]));
    }
    if (environment.schemaRegistry) {
      children.push(environment.schemaRegistry as SRT);
    }

    return children;
  }
}

// Now the concrete connection row classes.

export class CCloudConnectionRow extends ConnectionRow<CCloudEnvironment, CCloudResourceLoader> {
  usable = true;
  ccloudOrganization?: CCloudOrganization;
  constructor() {
    super(CCloudResourceLoader.getInstance(), "resources-ccloud-container");
  }

  get name(): string {
    return "Confluent Cloud";
  }

  get iconPath(): ThemeIcon {
    return new ThemeIcon(IconNames.CONFLUENT_LOGO);
  }

  get connected(): boolean {
    return this.environments.length > 0;
  }

  get status(): string {
    // the organization can fail to load even when the environments don't
    return this.connected ? this.ccloudOrganization?.name ?? "" : "(No connection)";
  }

  get tooltip(): string {
    return "Confluent Cloud";
  }

  get children(): CCloudEnvironment[] {
    return this.environments;
  }

  /**
   * Refresh the ccloud connection row. Handles the organization aspect
   * here, defers to super().refresh() to handle environments.
   */
  override async refresh(deepRefresh: boolean): Promise<void> {
    if (hasCCloudAuthSession()) {
      try {
        // Load organization and the environments concurrently.
        const results = await Promise.all([
          this.loader.getOrganization(),
          super.refresh(deepRefresh), // handles getting the environments.
        ]);
        this.ccloudOrganization = results[0] as CCloudOrganization;
      } catch (e) {
        const msg = `Failed to load Confluent Cloud information for the "${this.ccloudOrganization?.name}" organization.`;
        logError(e, "loading CCloud environments or organization", {
          extra: { functionName: "loadCCloudResources" },
        });
        void showErrorNotificationWithButtons(msg);

        this.environments.length = 0;
        this.ccloudOrganization = undefined;
      }
    } else {
      this.logger.debug(
        "No CCloud auth session, skipping organization refresh; setting values to undefined.",
      );
      this.ccloudOrganization = undefined;
      this.environments.length = 0; // Clear environments if no auth session.
    }
  }
}

export class DirectConnectionRow extends SingleEnvironmentConnectionRow<
  DirectEnvironment,
  DirectKafkaCluster,
  DirectSchemaRegistry,
  DirectResourceLoader
> {
  constructor(loader: DirectResourceLoader) {
    super(loader, "resources-direct-container");
  }

  override async getEnvironments(deepRefresh: boolean = false): Promise<DirectEnvironment[]> {
    const environments = await this.loader.getEnvironments(deepRefresh);

    if (environments.length > 0) {
      // Augment with information from websocket events, if available.
      // Taken from old resources view updateEnvironmentFromConnectionStatus().
      const watcher = ConnectionStateWatcher.getInstance();
      const latestStatus: ConnectionStatus | undefined = watcher.getLatestConnectionEvent(
        this.connectionId,
      )?.connection.status;
      if (latestStatus) {
        const env = environments[0];
        env.kafkaConnectionFailed = latestStatus.kafka_cluster?.errors?.sign_in?.message;
        env.schemaRegistryConnectionFailed = latestStatus.schema_registry?.errors?.sign_in?.message;
      }
    }

    return environments;
  }

  /**
   * Keep the last known environment when none was loaded, since dropping it would hide the row along
   * with its refresh action. Rows for deleted connections are removed separately.
   */
  protected override storeEnvironments(refreshedEnvironments: DirectEnvironment[]): void {
    if (refreshedEnvironments.length > 0) {
      super.storeEnvironments(refreshedEnvironments);
    }
  }

  /**
   * Indicates when the GraphQL query for the environment has completed.
   *
   * Before that completes, properties like `name`, `iconPath`, and `tooltip`
   * cannot be referenced, and the row should not be shown in the tree view.
   * */
  get usable(): boolean {
    return Boolean(this.environment);
  }

  get iconPath(): ThemeIcon {
    if (this.environment) {
      // Are we connected to all of the components we expect?
      const { missingKafka, missingSR } = this.environment.checkForMissingResources();
      if (missingKafka || missingSR) {
        return new ThemeIcon("warning", new ThemeColor("problemsErrorIcon.foreground"));
      }
      return new ThemeIcon(this.environment.iconName);
    } else {
      throw new Error("DirectConnectionRow: Environment not yet loaded; cannot get icon path.");
    }
  }

  get name(): string {
    if (this.environment) {
      return this.environment.name;
    } else {
      throw new Error("DirectConnectionRow: Environment not yet loaded; cannot get name.");
    }
  }

  get status(): string {
    return "";
  }

  get tooltip(): MarkdownString {
    if (this.environment) {
      return createEnvironmentTooltip(this.environment);
    } else {
      throw new Error("DirectConnectionRow: Environment not yet loaded; cannot get tooltip.");
    }
  }
}

export class LocalConnectionRow extends SingleEnvironmentConnectionRow<
  LocalEnvironment,
  LocalKafkaCluster,
  LocalSchemaRegistry,
  LocalResourceLoader
> {
  // Local connection row is always immediately usable.
  usable = true;

  constructor() {
    super(LocalResourceLoader.getInstance(), "local-container");
  }

  get name(): string {
    return "Local";
  }

  get iconPath(): ThemeIcon {
    return new ThemeIcon(IconNames.LOCAL_RESOURCE_GROUP);
  }

  get tooltip(): MarkdownString {
    const isDockerAvailable = getContextValue(ContextValues.dockerServiceAvailable) === true;
    if (isDockerAvailable) {
      return new MarkdownString("Local Kafka clusters discoverable at port `8082` are shown here.");
    } else {
      return new MarkdownString(
        "Docker is not available. Start (or install) Docker to control local Kafka clusters and Schema Registry here.",
      );
    }
  }

  get medusa(): LocalMedusa | undefined {
    if (this.environments.length === 0) {
      return undefined;
    }
    return this.environments[0].medusa;
  }

  override get connected(): boolean {
    // connected if we have at least one environment AND that env
    // has either Kafka cluster, Schema Registry, or Medusa visible.
    return super.connected || this.medusa !== undefined;
  }

  override get children(): ConnectionRowChildren[] {
    const children: ConnectionRowChildren[] = super.children;
    if (this.medusa) {
      children.push(this.medusa);
    }
    return children;
  }

  override async refresh(deepRefresh: boolean): Promise<void> {
    this.logger.debug("Refreshing LocalConnectionRow", { deepRefresh });

    await updateLocalConnection();

    await super.refresh(deepRefresh);
  }

  get status(): string {
    const isDockerAvailable =
      getContextValue<boolean>(ContextValues.dockerServiceAvailable) === true;

    if (isDockerAvailable) {
      return this.kafkaCluster ? this.kafkaCluster.uri! : "(Kafka not running)";
    } else {
      return "(Docker Unavailable)";
    }
  }
}

type ResourceViewProviderData =
  | ConnectionRow<ConcreteEnvironment, ResourceLoader>
  | ConcreteEnvironment
  | ConcreteKafkaCluster
  | ConcreteSchemaRegistry
  | LocalMedusa
  | CCloudFlinkComputePool;

export type AnyConnectionRow = ConnectionRow<ConcreteEnvironment, ResourceLoader>;

export class ResourceViewProvider
  extends BaseViewProvider<ResourceViewProviderData>
  implements TreeDataProvider<ResourceViewProviderData>
{
  readonly kind = "resources";
  readonly viewId = "confluent-resources";
  readonly loggerName = "viewProviders.resources";
  readonly searchChangedEmitter = resourceSearchSet;
  readonly searchContextValue = ContextValues.resourceSearchApplied;

  private readonly connections: Map<ConnectionId, AnyConnectionRow> = new Map();

  /** Connection IDs of the toplevel rows last returned to VS Code, in display order. */
  private displayedConnectionIds: ConnectionId[] = [];

  /** {@link TreeItem} IDs last returned to VS Code for each toplevel row. */
  private readonly displayedTreeItemIds: Map<ConnectionId, string> = new Map();

  public async refreshConnection(connectionId: ConnectionId, deepRefresh = true): Promise<void> {
    await this.withProgress("Refreshing connection ...", async () => {
      this.logger.debug("Refreshing connection", { connectionId });

      const connectionRow = this.connections.get(connectionId);
      if (!connectionRow) {
        this.logger.warn("No connection row found for connectionId", { connectionId });
        return;
      }

      // Always do a deep refresh of this connection.
      await connectionRow.refresh(deepRefresh);

      this.logger.debug("Connection row for refreshed, signaling row repaint.", { connectionId });
      const isDisplayed = this.displayedConnectionIds.includes(connectionId);
      const displayedId = this.displayedTreeItemIds.get(connectionId);
      if (
        // only a toplevel repaint can add or remove a row
        connectionRow.usable !== isDisplayed ||
        // VS Code can skip a toplevel row whose ID changed if other rows are repainted with it
        (isDisplayed && displayedId && displayedId !== connectionRow.treeItemId)
      ) {
        this.repaint();
      } else {
        this.repaint(connectionRow);
      }
    });
  }

  protected setCustomEventListeners(): Disposable[] {
    return [
      ccloudConnected.event(this.ccloudConnectedEventHandler.bind(this)),
      localKafkaConnected.event(this.localConnectedEventHandler.bind(this)),
      localSchemaRegistryConnected.event(this.localConnectedEventHandler.bind(this)),
      localMedusaConnected.event(this.localConnectedEventHandler.bind(this)),
      workspace.onDidChangeConfiguration(this.changedSettingsEventHandler.bind(this)),
      dockerServiceAvailable.event(this.localConnectedEventHandler.bind(this)),
      directConnectionsChanged.event(this.reconcileDirectConnections.bind(this)),
      connectionStable.event(this.refreshConnection.bind(this)),
      connectionDisconnected.event(this.refreshConnection.bind(this)),
    ];
  }

  /**
   * Refresh the ccloud connection row when the ccloudConnected event is fired.
   */
  async ccloudConnectedEventHandler(): Promise<void> {
    // Refresh the CCloud connection row when the ccloudConnected event is fired,
    // regardless of if edging to connected or disconnected state.
    await this.refreshConnection(CCLOUD_CONNECTION_ID, true);
  }

  /**
   * Refresh the local connection row when either local Kafka or local Schema Registry
   * connection state changes.
   */
  async localConnectedEventHandler(): Promise<void> {
    // Refresh the local connection row when local Kafka, local Schema Registry,
    // or entire Docker subsystem connection state changes.
    // connection state changes.
    await this.refreshConnection(LOCAL_CONNECTION_ID, true);
  }

  /**
   * Handle changed settings that may impact the resources view.
   */
  async changedSettingsEventHandler(event: ConfigurationChangeEvent): Promise<void> {
    // If the user changed the Medusa integration setting, refresh local connection row.
    if (event.affectsConfiguration(ENABLE_MEDUSA_CONTAINER.id)) {
      this.logger.debug(
        "Enable Medusa Container setting changed, refreshing local connection row.",
      );

      await this.refreshConnection(LOCAL_CONNECTION_ID, true);
    }

    // TODO handle LOCAL_DOCKER_SOCKET_PATH changes, etc.
  }

  /**
   * Reconcile the direct connections within this.connections with authoritative
   * list from ResourceLoader.directLoaders().
   * This will either insert or remove DirectConnectionRow instances
   * from this.connections map, and then repaint the view (or only the updated rows, if the toplevel
   * rows and their order are unchanged) to reflect the changes.
   */
  private async reconcileDirectConnections(): Promise<void> {
    await this.withProgress("Synchronizing direct connections ...", async () => {
      this.logger.debug("Synchronizing direct connections");

      // The new list of direct loaders.
      const directLoaders = ResourceLoader.directLoaders();

      // collect current direct connections from this.connections map
      const existingDirectConnections = Array.from(this.connections.values()).filter(
        (row) => row instanceof DirectConnectionRow,
      );

      this.logger.debug("Existing direct connections found", {
        directLoaders: directLoaders.length,
        existingDirectConnections: existingDirectConnections.length,
      });

      // We nay collect more than one async operation to perform while within
      // the withProgress() call, so we can show a single throbber while
      // we perform all of the operations.
      const loadAndStorePromises: Promise<void>[] = [];

      // Find if any new direct connections have been added. Will need to make
      // new DirectConnectionRow instances for them, add into map, ... .
      const newDirectLoaders = directLoaders.filter(
        (loader) =>
          !existingDirectConnections.some((row) => row.connectionId === loader.connectionId),
      );

      this.logger.debug("New direct loaders found", {
        newDirectLoaders: newDirectLoaders.length,
      });

      if (newDirectLoaders.length > 0) {
        // For each new direct loader, create a new DirectConnectionRow and queue up to
        // load its coarse resources and store it.
        for (const loader of newDirectLoaders) {
          const connectionRow = new DirectConnectionRow(loader);
          loadAndStorePromises.push(this.loadAndStoreConnection(connectionRow));
        }
      }

      // Now check for any direct connections that have been removed.
      const removedDirectLoaders = existingDirectConnections.filter(
        (row) => !directLoaders.some((loader) => loader.connectionId === row.connectionId),
      );

      this.logger.debug("Removed direct loaders found", {
        removedDirectLoaders: removedDirectLoaders.length,
      });
      if (removedDirectLoaders.length > 0) {
        // For each removed direct loader, remove the connection row from the map.
        for (const row of removedDirectLoaders) {
          this.logger.debug("Removing direct connection row", {
            connectionId: row.connectionId,
          });
          this.connections.delete(row.connectionId);
          this.displayedTreeItemIds.delete(row.connectionId);
        }
      }

      // Existing direct connections that still have loaders may have been updated
      // (e.g., renamed). Refresh them to pick up any data changes from the sidecar.
      // By the time directConnectionsChanged fires after an update, the connection is
      // guaranteed to be stable, so a deep refresh will get correct data. This corrects
      // stale in-memory state left by concurrent refreshes during the DISCONNECT->RECONNECT
      // cycle that the sidecar uses for updates. (See #2682.)
      const existingUnchangedRows = existingDirectConnections.filter(
        (row) => !removedDirectLoaders.includes(row),
      );
      if (existingUnchangedRows.length > 0) {
        this.logger.debug("Refreshing existing direct connection rows", {
          count: existingUnchangedRows.length,
        });
        for (const row of existingUnchangedRows) {
          loadAndStorePromises.push(
            row.refresh(true).catch((e) => {
              logError(e, "refreshing direct connection during reconciliation", {
                extra: { connectionId: row.connectionId },
              });
            }),
          );
        }
      }

      if (loadAndStorePromises.length > 0) {
        this.logger.debug("Waiting for direct connection load/store promises to complete");
        await Promise.all(loadAndStorePromises);
      }

      // Finally, repaint to reflect the changes. A toplevel repaint makes VS Code forget every row
      // until it asks for them again, and any action clicked in that gap gets `undefined` instead of
      // its row, so only do that if the toplevel rows need to change.
      if (
        newDirectLoaders.length > 0 ||
        removedDirectLoaders.length > 0 ||
        this.toplevelRowsChanged()
      ) {
        this.logger.debug("Repainting view after reconciling direct connections");
        this.repaint();
      } else {
        this.logger.debug("Repainting updated rows after reconciling direct connections");
        this.repaint(existingUnchangedRows);
      }
    });
  }

  /** Whether the toplevel rows, their order, or their tree item IDs may differ from the view's. */
  private toplevelRowsChanged(): boolean {
    if (this.itemSearchString) {
      // updated rows may start or stop matching the search
      return true;
    }
    const rows = this.getToplevelChildren();
    return (
      rows.length !== this.displayedConnectionIds.length ||
      rows.some(
        (row, index) =>
          row.connectionId !== this.displayedConnectionIds[index] ||
          // VS Code can skip a toplevel row whose ID changed if other rows are repainted with it
          row.treeItemId !== this.displayedTreeItemIds.get(row.connectionId),
      )
    );
  }

  /**
   * Repaint one or more nodes in the treeview. Pass nothing if wanting a toplevel repaint.
   * Also reevaluates some global context values based on the data
   * we have across all of our ConnectionRow instances after the repaint.
   */
  repaint(
    objects: ResourceViewProviderData | ResourceViewProviderData[] | undefined = undefined,
  ): void {
    for (const object of Array.isArray(objects) ? objects : [objects]) {
      this._onDidChangeTreeData.fire(object);
    }

    // And since some view data has changed, reevaluate context values
    // that depend on the whole set of environments we have.
    void this.updateEnvironmentContextValues();
  }

  /**
   * Update the context values for the current environments' resource availability. This is used
   * to change the empty state of our primary resource views and toggle actions in the UI.
   */
  async updateEnvironmentContextValues() {
    // Collect all direct environments (if any), and the local environment.
    const directEnvs: DirectEnvironment[] = [];
    let localEnv: LocalEnvironment | undefined;
    for (const connectionRow of this.connections.values()) {
      if (connectionRow instanceof DirectConnectionRow) {
        directEnvs.push(...connectionRow.environments);
      } else if (connectionRow instanceof LocalConnectionRow) {
        localEnv = connectionRow.environment;
      }
    }

    // And update context values based on what we found.
    await Promise.all([
      setContextValue(
        ContextValues.directKafkaClusterAvailable,
        directEnvs.some((env) => env.kafkaClusters.length > 0),
      ),
      setContextValue(
        ContextValues.directSchemaRegistryAvailable,
        directEnvs.some((env) => !!env.schemaRegistry),
      ),
      setContextValue(
        ContextValues.localKafkaClusterAvailable,
        Array.isArray(localEnv?.kafkaClusters) && localEnv.kafkaClusters.length !== 0,
      ),
      setContextValue(ContextValues.localSchemaRegistryAvailable, !!localEnv?.schemaRegistry),
      setContextValue(ContextValues.localMedusaAvailable, !!localEnv?.medusa),
    ]);
  }

  /**
   * Lazy initialize the connections map with the known connections.
   * This is called when the view is first opened or when there are no connections yet.
   */
  private async lazyInitializeConnections(): Promise<void> {
    this.logger.debug("Lazy initializing connections");

    // Store all of the connections. Will also kick off the initial loading of environments
    // for each connection.
    for (const connectionRow of [new CCloudConnectionRow(), new LocalConnectionRow()]) {
      void this.loadAndStoreConnection(connectionRow);
    }

    // Queue up storing of the initial population of direct connections,
    // after each completes refreshing (so we can know what icon type and name to use)
    const directLoaders = ResourceLoader.directLoaders();
    directLoaders.forEach((loader) => {
      void this.loadAndStoreConnection(new DirectConnectionRow(loader));
    });
  }

  getChildren(element: ResourceViewProviderData | undefined): ResourceViewProviderData[] {
    let children: ResourceViewProviderData[] = [];

    this.logger.debug("Getting children", {
      element: element ? element.constructor.name : "undefined",
    });

    if (!element) {
      if (this.connections.size === 0) {
        // kicks off async initialization task. When done,
        // it will signal to repaint the view.
        void this.lazyInitializeConnections();

        // but we have no children at this time. Let remain empty.
      } else {
        // otherwise we have some connection rows, and they are the requested children.
        const connectionRows = this.getToplevelChildren();
        this.displayedConnectionIds = connectionRows.map((row) => row.connectionId);
        children = connectionRows;
      }
    } else if (element instanceof ConnectionRow) {
      // Defer to the ConnectionRow implementation to determine direct children.

      // LocalConnectionRow and DirectConnectionRow handle 'eliding' their
      // environments and return Kafka clusters and schema registries directly.
      // Only CCloudConnectionRow returns (ccloud) environments.
      children = element.children;
    } else if (element instanceof CCloudEnvironment) {
      children = element.children as ConnectionRowChildren[];
    } else if (
      element instanceof KafkaCluster ||
      element instanceof SchemaRegistry ||
      element instanceof CCloudFlinkComputePool
    ) {
      // No children for these elements in the resources view.
      this.logger.debug("No children for KafkaCluster, SchemaRegistry, or FlinkComputePool");
    } else {
      this.logger.error("Unhandled element type in getChildren()", {
        elementType: (element as any).constructor.name,
      });
      throw new Error(`getChildren(): Unhandled element ${(element as any).constructor.name}`);
    }

    return this.filterChildren(element, children);
  }

  getTreeItem(element: ResourceViewProviderData): TreeItem {
    let treeItem: TreeItem;
    if (element instanceof ConnectionRow) {
      treeItem = element.getTreeItem();
      this.displayedTreeItemIds.set(element.connectionId, element.treeItemId);
    } else if (element instanceof Environment) {
      treeItem = new EnvironmentTreeItem(element);
    } else if (element instanceof KafkaCluster) {
      treeItem = new KafkaClusterTreeItem(element);
    } else if (element instanceof SchemaRegistry) {
      treeItem = new SchemaRegistryTreeItem(element);
    } else if (element instanceof LocalMedusa) {
      treeItem = new MedusaTreeItem(element);
    } else if (element instanceof CCloudFlinkComputePool) {
      treeItem = new FlinkComputePoolTreeItem(element);
    } else {
      throw new Error(`Unhandled element: ${(element as any).constructor.name}`);
    }

    if (this.itemSearchString !== null) {
      if (itemMatchesSearch(element, this.itemSearchString)) {
        // special URI scheme to decorate the tree item with a dot to the right of the label,
        // and color the label, description, and decoration so it stands out in the tree view
        treeItem.resourceUri = Uri.parse(`${SEARCH_DECORATION_URI_SCHEME}:/${element.id}`);
      }
      updateCollapsibleStateFromSearch(element, treeItem, this.itemSearchString);
    }

    return treeItem;
  }

  async loadAndStoreConnection(
    /** The row to insert */
    connectionRow: AnyConnectionRow,
  ): Promise<void> {
    // We can eagerly insert the row *before* the initial refresh if it is
    // already usable (i.e. CCloud or Local connection rows).
    // If it is a DirectConnectionRow, we must wait until after the initial refresh
    // completes, because only then will we know the name, icon, and so forth.
    // (And if we try to make a TreeItem before that, an error will be raised.)
    const insertBeforeRefresh = connectionRow.usable;
    if (insertBeforeRefresh) {
      this.logger.debug("Storing connection row before initial refresh", {
        connectionId: connectionRow.connectionId,
      });
      this.storeConnection(connectionRow);
    }

    // Kick off the initial fetching for this connection.
    await connectionRow
      .refresh(false)
      .then(() => {
        // Now that the initial refresh has completed, if we didn't already
        // insert the connection row, do so now.
        this.logger.debug("New connection row back from initial refresh", {
          connectionId: connectionRow.connectionId,
        });

        if (!insertBeforeRefresh) {
          // Codepath for direct connections, where we don't know the name, icon, etc.
          // until after the initial refresh (and if we tried to make a TreeItem
          // before the refresh, an error would be raised).
          this.logger.debug("Storing connection row now that initial refresh has completed", {
            connectionId: connectionRow.connectionId,
          });
          this.storeConnection(connectionRow);
        }

        // Indicate to the view that we have a new happy toplevel child
        // that should be shown.
        this.repaint();
      })
      .catch((e) => {
        const msg = `Failed to load resources for connection "${connectionRow.name}".`;
        logError(e, "loading resources for connection", {
          extra: {
            functionName: "loadAndStoreConnection",
            connectionId: connectionRow.connectionId,
          },
        });
        void showErrorNotificationWithButtons(msg);
      });
  }

  private storeConnection(connectionRow: AnyConnectionRow): void {
    this.connections.set(connectionRow.connectionId, connectionRow);
  }

  private getToplevelChildren(): AnyConnectionRow[] {
    const allConnections = Array.from(this.connections.values());
    const usableConnections = allConnections.filter((row) => row.usable);

    // Triple guard against making TreeItems for connections that aren't
    // yet usable (i.e. DirectConnectionRows that haven't yet completed
    // their initial refresh, whose name, iconPath, and tooltip cannot
    // be referenced yet).
    if (usableConnections.length !== allConnections.length) {
      const unusableConnectionIds = allConnections
        .filter((row) => !row.usable)
        .map((row) => row.connectionId);
      this.logger.debug("Some connection rows not yet usable, omitting from toplevel children", {
        unusableConnectionIds,
      });
    }

    this.sortConnections(usableConnections);

    return usableConnections;
  }

  private sortConnections(connections: AnyConnectionRow[]): void {
    connections.sort((a, b) => {
      // 1. CCloudConnectionRow should come first
      if (a instanceof CCloudConnectionRow) {
        return -1;
      }
      if (b instanceof CCloudConnectionRow) {
        return 1;
      }

      // 2. LocalConnectionRow should come second
      if (a instanceof LocalConnectionRow) {
        return -1;
      }
      if (b instanceof LocalConnectionRow) {
        return 1;
      }

      // 3. Otherwise, DirectConnectionRow instances should be ordered by name
      return a.name.localeCompare(b.name);
    });
  }
}

/**
 * Update existing resource array in place with freshly fetched updated resources.
 * Updates the existing array in place, and updates resources within it in-place using
 * the `update` method of the `IUpdatableResource` interface.
 */
export function mergeUpdates(
  existing: IUpdatableResource[],
  updatedResources: IUpdatableResource[],
): void {
  // First, delete any resources in the existing array that are not present in the updated resources.
  const updatedIds = new Set(updatedResources.map((r) => r.id));
  for (let i = existing.length - 1; i >= 0; i--) {
    if (!updatedIds.has(existing[i].id)) {
      existing.splice(i, 1); // Remove the resource from the existing array.
    }
  }

  // Make map of existing resource id to index in existing array.
  const existingMap = new Map<string, number>();
  for (let i = 0; i < existing.length; i++) {
    existingMap.set(existing[i].id, i);
  }

  // Iterate over updated resources and update existing resources in place.
  for (const updatedResource of updatedResources) {
    const existingIndex = existingMap.get(updatedResource.id);
    if (existingIndex !== undefined) {
      // Update existing resource in place.
      existing[existingIndex].update(updatedResource);
    } else {
      // Add new resource to the end of the array.
      existing.push(updatedResource);
    }
  }
}

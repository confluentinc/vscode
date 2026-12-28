import { getSidecar } from "..";
import type { Connection, ConnectionSpec, ConnectionsResourceApi } from "../../clients/sidecar";
import { ConnectionSpecToJSON, ConnectionType, ResponseError } from "../../clients/sidecar";
import { isOrWrapsTimeout, logError } from "../../errors";
import { Logger } from "../../logging";
import type { ConnectionId } from "../../models/resource";
import { CCLOUD_CONNECTION_UPDATE_TIMEOUT_MS, CONNECTION_TEST_TIMEOUT_MS } from "../constants";
import { ConnectionStateWatcher } from "./watcher";

const logger = new Logger("sidecar.connections");

/** Create a new {@link Connection} with the given {@link ConnectionSpec}. */
export async function tryToCreateConnection(
  spec: ConnectionSpec,
  dryRun: boolean = false,
): Promise<Connection> {
  let connection: Connection;
  const client: ConnectionsResourceApi = (await getSidecar()).getConnectionsResourceApi(
    dryRun ? CONNECTION_TEST_TIMEOUT_MS : undefined,
  );
  try {
    connection = await client.gatewayV1ConnectionsPost({
      dry_run: dryRun,
      ConnectionSpec: spec,
    });
    logger.debug(`${dryRun ? "tested" : "created"} new connection:`, {
      type: spec.type,
      id: connection.id,
    });
    return connection;
  } catch (error) {
    logError(error, `${dryRun ? "testing" : "creating"} new connection:`, {
      extra: { connectionId: spec.id! },
    });
    throw error;
  }
}

/**
 * Get the existing {@link Connection}, or `null` if the sidecar doesn't return one.
 * @throws if the lookup times out, since that says nothing about whether the connection exists.
 */
export async function tryToGetConnection(id: string): Promise<Connection | null> {
  let connection: Connection | null = null;
  const sidecarHandle = await getSidecar();
  const client: ConnectionsResourceApi = sidecarHandle.getConnectionsResourceApi();
  try {
    connection = await client.gatewayV1ConnectionsIdGet({ id: id });
  } catch (error) {
    if (error instanceof ResponseError && error.response.status === 404) {
      logger.debug("No connection found", { connectionId: id });
    } else {
      // only log the non-404 errors, since we expect a 404 if the connection doesn't exist
      logError(error, "fetching connection", { extra: { connectionId: id } });
      if (error instanceof Error && isOrWrapsTimeout(error)) {
        throw error;
      }
    }
  }
  return connection;
}

/** Update the existing {@link Connection} with the given {@link ConnectionSpec}. */
export async function tryToUpdateConnection(spec: ConnectionSpec): Promise<Connection> {
  // Forget any prior known cached connection state for this connection ID
  // so that any subsequent call to waitForConnectionToBeStable() will be based on post-update state.
  ConnectionStateWatcher.getInstance().purgeCachedConnectionState(spec.id! as ConnectionId);

  let connection: Connection;
  const client: ConnectionsResourceApi = (await getSidecar()).getConnectionsResourceApi(
    spec.type === ConnectionType.Ccloud ? CCLOUD_CONNECTION_UPDATE_TIMEOUT_MS : undefined,
  );
  try {
    connection = await client.gatewayV1ConnectionsIdPatch({
      id: spec.id!,
      body: ConnectionSpecToJSON(spec),
    });
    logger.debug("updated connection:", { id: connection.id });
    return connection;
  } catch (error) {
    logError(error, "updating connection", { extra: { connectionId: spec.id! } });
    throw error;
  }
}

/** Delete the existing {@link Connection} with the given ID. */
export async function tryToDeleteConnection(id: string): Promise<void> {
  const client: ConnectionsResourceApi = (await getSidecar()).getConnectionsResourceApi();
  try {
    await client.gatewayV1ConnectionsIdDelete({ id: id });
    logger.debug("deleted connection:", { id });
  } catch (error) {
    if (error instanceof ResponseError && error.response.status === 404) {
      logger.debug("no connection found to delete:", { id });
      return;
    }
    logError(error, "deleting connection", { extra: { connectionId: id } });
    throw error;
  }
}

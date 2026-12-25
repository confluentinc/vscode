# Change Log

All notable changes to this extension will be documented in this file.

## Unreleased

### Fixed

- The extension no longer installs process-wide error-reporting hooks in VS Code's shared extension
  host. Previously, activating another extension such as GitHub Copilot Chat after this one could
  freeze the extension host at full CPU, leaving all extensions unresponsive. Caught errors in other
  extensions are also no longer slowed down.
- Flink statement results no longer stop loading when Confluent Cloud returns a temporary error
  right after a statement is submitted. The Results Viewer now retries before giving up, waiting as
  long as Confluent Cloud asks when it sends a rate-limit delay, instead of showing "Failed to load
  results."
- When Docker is running but its socket can't be accessed (on Linux, typically because the user
  isn't in the `docker` group), the "Docker is not available" notification now explains the
  permissions problem and links to Docker's post-install guide, instead of unhelpfully telling the
  user to install Docker. It also flags an absent or empty `~/.docker/config.json` (which a fresh
  install often leaves needing at least `{}`) as a further thing to fix.
  ([#1722](https://github.com/confluentinc/vscode/issues/1722))

### Added

- Support for submitting Flink statements in
  "[snapshot](https://docs.confluent.io/cloud/current/flink/concepts/snapshot-queries.html)" mode.
  New codelens control for toggling streaming vs snapshot submission.
- Flink statement results now show which mode the statement was submitted in, plus timing details:
  an elapsed clock while the statement runs, and its end time and total duration once it finishes.
  Streaming statements, which can spend meaningful time queued, additionally report Confluent
  Cloud's execution time. While waiting for the first rows, the viewer names the phase the statement
  is in, and notes that snapshot queries return no rows until they complete.
  ([#1851](https://github.com/confluentinc/vscode/issues/1851),
  [#1852](https://github.com/confluentinc/vscode/issues/1852),
  [#2674](https://github.com/confluentinc/vscode/issues/2674))
- Flink statement tooltips now include the submission mode, and, for statements that have finished,
  when they ended and how long they took.
  ([#2673](https://github.com/confluentinc/vscode/issues/2673))
- New
  [`confluent.flink.defaultSubmissionMode`](vscode://settings/confluent.flink.defaultSubmissionMode)
  setting controls which mode Flink statements are submitted in by default. It ships set to
  `streaming`, matching the existing behavior; the per-document 'Mode:' codelens still overrides it.
  ([#3429](https://github.com/confluentinc/vscode/issues/3429))

## 2.3.1

### Fixed

- Increased the maximum length of Kafka cluster usernames in direct connections to support longer
  identifiers. ([#3306](https://github.com/confluentinc/vscode/issues/3306))

## 2.3.0

### Added

- Consumer groups and their members are now visible in the Topics view under a collapsible "Consumer
  Groups" container
- Direct connections form now supports OAuth authentication for WarpStream connections.
- 'Copy Name' context action enabled for Flink tables, views, their column members, and nested ROW
  fields.
- 'Copy Nested Path' context action for nested Flink ROW fields to copy table-relative field paths.
- 'Query With Flink SQL' context action for Flink tables or views, opens up a simple FlinkSQL
  document.

### Changed

- Columns of compound Flink types (`ROW`s, `MAP`s, `ARRAY`s or `MULTISET`s thereof) are now
  expandable in the Flink Database view list of Tables and Views.
- Flink Statements viewer supports new warnings structure with a new interface for viewing warnings,
  info, and errors from running Flink statements.

## 2.2.2

### Changed

- Added telemetry for Flink statements triggered via workspace URI

## 2.2.0

### Added

- A new
  [`confluent.resources.syncOnKafkaClusterSelection`](vscode://settings/confluent.resources.syncOnKafkaClusterSelection)
  setting to control whether selecting a Kafka cluster in the Resources view will automatically sync
  the Schemas and/or the Flink Database view(s). The current options are:
  - `none` (default, previous behavior): do not sync either view and let users control which
    resources populate the Schemas and Flink Database views
  - `schemas`: sync the Schemas view with the Schema Registry matching the selected Kafka cluster's
    environment (if any)
  - `flinkDatabase`: sync the Flink Database view if the selected (CCloud) Kafka cluster has any
    associated Flink compute pools
  - `all`: sync both views as described above
- Support for consuming messages with schema ID headers

### Changed

- Renamed the Flink Database view's 'Table/View Relations' row to 'Tables and Views'
- The '+' button on 'Tables and Views' now opens a FlinkSQL statement for the user to create either
  a table or a view using SQL.
- Simplified the tooltip for Flink views to omit information only appropriate for Kafka topic-based
  Flink tables.
- Flink views are shown with a different icon than Flink tables.
- The descriptions of the Topics, Schemas, Flink Statements, and Flink Database views now show the
  name of the focused resource (Kafka cluster, Flink compute pool) first, followed by the cloud
  provider/region (if using a CCloud resource), followed by the environment name.

## 2.1.0

### Added

- The Flink Artifacts/UDFs view has been upgraded to a "Flink Database" view, and now displays
  additional Flink resources including tables & views, connections, and AI tools, models, & agents
- "Join Confluent Community Slack" link in the Help Center view to connect with the Confluent
  community on Slack.
- Support for custom TLS configuration for Confluent Cloud Schema Registries in the direct
  connection form
- Now showing cloud provider/region information in top-level CCloud resources' descriptions instead
  of IDs

### Changed

- Updated the "Support" view name to be "Help Center"
- The Flink Database view is no longer behind a preview setting, and now shows top-level collapsible
  groups for (table/view) relations, artifacts, UDFs, and AI resources that can be re-fetched
  independently, removing the need to switch "view modes".
- Several small UX improvements to the Flink Statement Results viewer, including search results
  highlighting & VS Code Theme compatible elements.

### Removed

- The "Switch to \_\_\_" context menu actions in the Flink Database view have been removed since all
  resources are now shown together in groups.
- Remove Content-Type from default request headers when making http requests to the Sidecar

### Fixed

- Updated the link URL for managing Schema Registry API keys in Confluent Cloud

## 2.0.3

### Fixed

- Bump required minimum Docker engine version to 25.0 (API version 1.44) to fix Local connections on
  latest Docker Desktop releases ([#3091](https://github.com/confluentinc/vscode/issues/3091))

## 2.0.2

### Fixed

- Fixed OAuth-based authentication with schema registries in Direct connections
  ([#2647](https://github.com/confluentinc/vscode/issues/2647))

## 2.0.1

### Fixed

- Fixed producing records with `null` values as keys/values to topics from CCloud connections
  ([#3065](https://github.com/confluentinc/vscode/issues/3065))

## 2.0.0

### Added

- New "Delete Flink Statement" context menu command in the Flink Statements view, only offerred for
  statements not currently executing.
- New "Stop Statement Execution" context menu command in the Flink Statements view, only offerred
  for currently executing statements.
- New setting
  [`confluent.flink.statementResults.defaultLocation`](vscode://settings/confluent.flink.statementResults.defaultLocation)
  to control where Flink statement results are shown after being submitted:
  - "editor" (default): opens results in new editor tabs, allowing multiple result sets to be open
    simultaneously
  - "panel": opens results in the panel area, allowing only one result set to be visible at a time,
    but less intrusive than opening a new editor tab
- "Open New Flink SQL Document" command to open a new untitled Flink SQL document for writing Flink
  SQL statements locally, available through the command palette, the Resources view context menu on
  Flink compute pools, and in the Flink Statements view.

### Changed

- The Flink Artifacts / Flink UDFs view is now searchable.
- Creating templated projects from resources which have related schema registries (Kafka topics or
  Kafka clusters) will now have the related schema registry URL automatically provided.
- The Local row in the Resources view now better describes the user's Docker Engine availability in
  its description and tooltip, and the "Start Local Resources" action will not be offered if the
  extension cannot ping the local Docker Engine.
- Submitted Flink statements now allow you to choose your own statement name prefix (or to leave
  generic). Set your prefix using preference:
  [`confluent.flink.statementPrefix`](vscode://settings/confluent.flink.statementPrefix).
- The `confluent.flink.artifacts` preview setting is now enabled by default for all users.

### Fixed

- Issue with sometimes reporting the wrong number of "matching elements" when searching some views.
- Issue with not offering 'Query with Flink SQL' on topics whose possible Flink compute pool is in a
  separate environment (they should be matched by cloud/region and not also CCloud environment).
- The Flink artifact upload command is no longer shown for non-CCloud Kafka clusters.
  ([#2925](https://github.com/confluentinc/vscode/issues/2925))
- Virtual topics will no longer be shown in the Topics view.
  ([#2940](https://github.com/confluentinc/vscode/issues/2940))

## 1.7.0

### Added

- New preview setting [`confluent.flink.artifacts`](vscode://settings/confluent.flink.artifacts) to
  opt-in to Confluent Cloud Flink
  [artifacts](https://docs.confluent.io/cloud/current/flink/concepts/user-defined-functions.html#artifacts)
  and
  [user-defined functions](https://docs.confluent.io/cloud/current/flink/concepts/user-defined-functions.html)
  (UDFs) functionality.
  - New view for browsing uploaded Flink artifacts and registered UDFs in Confluent Cloud Kafka
    clusters. Future updates will add support for viewing Flink tables, views, columns, and models.
  - Convenient user flows for uploading Java jar files into a Confluent Cloud environment/region for
    use as Flink artifacts, then also registering UDFs from those artifacts. More work in this area
    will be coming!
- Date/time picker for message viewer when consuming from a specific point in time
  ([#212](https://github.com/confluentinc/vscode/issues/212))

### Changed

- Removed the configuration option controlling which resources view provider implementation to use.
  The new, individual-connection-refreshable implementation is the only one.
- Flink language server setting
  [`confluent.flink.languageServer`](vscode://settings/confluent.flink.languageServer) has been
  renamed for clarity. Users may need to verify or update their Flink Language Server setting.

### Fixed

- Fixed automatically refreshing the Topics view when creating or deleting subjects in the
  corresponding schema registry (re-correlating the new set of schemas to topics).
  ([#2556](https://github.com/confluentinc/vscode/issues/2556))
- Fixed encoding of Avro union values in message viewer
  ([ide-sidecar#417](https://github.com/confluentinc/ide-sidecar/issues/417))

## 1.6.2

### Fixed

- Fix schema registry operations in the face of schemas within custom contexts
  ([#2644](https://github.com/confluentinc/vscode/issues/2644))

## 1.6.1

### Fixed

- Fix connecting to WarpStream agents by Kubernetes port-forwarding by prefixing magic `client.id`
  suffix with a comma. ([#2506](https://github.com/confluentinc/vscode/issues/2506))

## 1.6.0

### Added

- Support for
  [Private Networking with Confluent Cloud for Apache Flink.](https://docs.confluent.io/cloud/current/flink/concepts/flink-private-networking.html)
- New optional implementation of the Resources view, offering much better performance and
  per-connection refresh capability. Users can toggle this functionality through the
  `confluent.preview.useNewResourcesViewProvider` setting, which is set to `true` by default.
- New "Set Private Network Endpoint(s)" command for configuring private network endpoints for a
  specific CCloud environment.
- Support for dark mode in the local Confluent Cloud OAuth callback page.
- Support
  [connecting to WarpStream agents via Kubernetes port-forwarding.](https://docs.warpstream.com/warpstream/byoc/port-forwarding-k8s)

### Changed

- Telemetry updates to only send less common sidecar startup errors to Sentry.
- Validate authentication types in Direct connection form.
- Bump minimum required macOS version from 13 to 14.
- Automatically set appropriate compute pool, catalog, and database when using "Query with Flink",
  or opening an existing Flink job.

## 1.5.3

(Minor telemetry update for internal support purposes, no user-facing changes.)

## 1.5.2

### Added

- Include Flink SQL language server logs in the support .zip to make language server diagnostics and
  logs available for troubleshooting.

### Fixed

- Improved Flink SQL language client stability and diagnostics handling
- Updated ide-sidecar version to v0.227.1 to support viewing Kafka topic messages using `zstd`
  compression through direct connections.
  ([#2322](https://github.com/confluentinc/vscode/issues/2322))

## 1.5.1

### Changed

- Updated ide-sidecar version to v0.227.0 to support CCloud Flink Language Server connection
  hardening.

## 1.5.0

### Added

- Language client support (diagnostics, auto-completion) for Flink SQL documents is now enabled by
  default under the `confluent.flink.enableConfluentCloudLanguageServer` setting.
- On Confluent Cloud topics, context menu now offers the option to "Query with Flink SQL"
- Any sidecar error logs will now include exception data in the "Confluent (Sidecar)" output
  channel, as well as the file saved from the "Save Sidecar Logs" or "Save Support File (.zip)"
  commands.
- "Copy Subject" context menu action for schema subjects in the Topics and Schemas views, allowing
  users to easily copy the subject name to the clipboard.

### Changed

- Updated ide-sidecar version to v0.224.0 to include support for `snappy`-compressed topic messages
  and additional hardening of the CCloud authentication flow
- Simplified subject and/or schema version hard deletion flow to include a warning dialog instead of
  requiring the word `hard` to be typed.
- "New Connection Created" notifications are now non-modal and include an "Edit" button for quick
  access to connection configuration
- Saving the sidecar logs will now prompt the user to save either the raw (JSON) logs or the
  formatted logs (same format as the "Confluent (Sidecar)" output channel).
- Saving the support .zip will now also include the formatted sidecar logs, in addition to the raw
  logs.
- Dropped the minimum required version of VS Code from
  [`1.97.0`](https://code.visualstudio.com/updates/v1_97) to
  [`1.96.2`](https://code.visualstudio.com/updates/v1_96) to support VS Code forks.

## Fixed

- Fixed an issue that prevented schema files from being listed in the quickpick when uploading a
  schema to a Schema Registry.([#2175](https://github.com/confluentinc/vscode/issues/2175))
- Fixed an issue where CCloud authenticated sessions wouldn't show the correct notification when the
  session expires. ([#1098](https://github.com/confluentinc/vscode/issues/1098))

## 1.4.3

### Fixed

- Sidecar version update to harden the Confluent Cloud authentication flow.

## 1.4.2

### Fixed

- Prevent the existence of an empty-string subject from breaking operations
  ([#2149](https://github.com/confluentinc/vscode/issues/2149)).

## 1.4.1

### Changed

- Removed CCloud email from LaunchDarkly client identify calls

### Fixed

- Removed unneeded Flink language client cleanup call

## 1.4.0

### Added

- Added functionality to the Results Viewer to allow users to toggle between table and changelog
  view modes:
  - **Table view** shows the current state of the data by collapsing the changelog stream - records
    are updated in place rather than showing the full history of changes
  - **Changelog view** shows the raw results from the Flink API, where each record includes an
    opcode indicating how it should be interpreted in the context of the overall result:
    - `+I`: Insert operation (new row added)
    - `-U`: UpdateBefore operation (previous version of updated row)
    - `+U`: UpdateAfter operation (new version of updated row)
    - `-D`: Delete operation (row removed)
- More helpful notification in the event of private network connectivity issues when attempting to
  list Kafka topics.
- One-time notifications on new extension installation (or update) to inform users about the new
  functionality. (These notifications can be disabled via the
  `confluent.showNewVersionNotifications` setting.)

### Changed

- The `confluent.preview.enableFlink` setting was removed and its functionality is now enabled by
  default, allowing users to access Flink features without needing to manually opt in. It is still
  considered to be incomplete and in preview, and the statements view is declared as such.
- Less frequent/higher timeout connection checking done by sidecar, aiming to make direct connection
  use over less-than-pristeen network connections more reliable.

### Fixed

- Fixed an issue where the "File Issue" button would not work if the extension failed to activate
  properly. [#1823](https://github.com/confluentinc/vscode/issues/1823)
- Improved sidecar startup diagnostics and presentation to the user in various cases.
- Sidecar will now start to check newly created connections immediately upon creation or
  modification. Previously erroneously waited until the next periodic check occurred.
- Sidecar now properly handles SSL certificates encoded in PEM files.
- Fixed a race condition where some "direct" connections would incorrectly show as "not connected"
  after being created/updated and would require a manual refresh to show the correct state.
  [[#1988](https://github.com/confluentinc/vscode/issues/1988)]

## 1.3.0

### Added

- Initial support for the Flink SQL document language, including:
  - Syntax highlighting
  - `.flink.sql` file extension support
  - Ability to submit documents as Flink statements to a Flink compute pool\*
  - Built-in rendering of statement results\*
  - Configurable settings for using default compute pool and database IDs
  - Codelenses for:
    - signing in to CCloud
    - submitting statements
    - setting a compute pool for a specific statement document
    - setting a catalog and database for a specific statement document
- Additional project generation features:
  - Support for Schema Registry configurations in multiple project template forms
  - Right-click context menu item to generate a project from a Flink compute pool in the Resources
    view\*
- New setting for providing a Kerberos config file path for direct connections
- Initial Copilot chat participant support\*\*:
  - New `@Confluent` chat participant for Copilot chat
  - Basic sidebar contextual information for connections, environments, clusters, and getting
    started with new projects

### Fixed

- Fixed an issue preventing users from connecting directly to a Schema Registry instance with
  self-signed certificates without hostname verification

\*_These updates require the `confluent.preview.enableFlink` setting to be enabled._

\*\*_Copilot chat participant and related tools require the
`confluent.experimental.enableChatParticipant` setting to be enabled._

## 1.2.1

### Fixed

- If the route call fails while fetching Schema Registry subject names while populating the topics
  view, show a warning but continue on with no schema associations for the topics.
- Sidecar version update to include a fix for listing subjects.
- Selecting resources from a quickpick should no longer throw a "No current organization found"
  error when the user is not logged into Confluent Cloud.
- Selecting the 'Generate Project from Resource' context item on a single direct connection topic
  should no longer display an error

## 1.2.0

### Added

- Clicking / selecting a Flink statement will open its SQL statement in a read-only document.
- Flink statement view now offers a 'reload' action to force a refresh of the statements from the
  displayed environment or compute cluster context.
- New actions in the context (right-click) menu for Kafka Clusters & Topics to generate a new
  project. The project generation form will still be opened, and known form fields will be filled in
  automatically for the clicked resource.
- "View in Confluent Cloud" item added to ccloud-based subjects (previously only available on
  individual schemas).
- Error notifications if CCloud TLS/SSL settings fail to sync with the sidecar process.

### Changed

- When deleting a subject containing a single schema, use the simpler confirmation flow for deleting
  a single schema.
- Bumped the minimum required version of VS Code from
  [`1.87.0`](https://code.visualstudio.com/updates/v1_87) to
  [`1.97.0`](https://code.visualstudio.com/updates/v1_97) to help development efforts and integrate
  with newer VS Code APIs.

## 1.1.2

### Fixed

- The LaunchDarkly client will now use the Node SDK instead of the Electron SDK for remote
  environments, which previously prevented the extension from activating properly.

## 1.1.1

### Fixed

- Consult the list of _workspace_ open files when submitting schema documents, not the list of
  _window_ open editors, #1429. The user may have chosen an untitled document from a window distinct
  from the one they have the extension open in.
- Work around if `os.tmpdir()` ends up not being writeable by trying other probable locations. A
  writeable temp directory is needed for the sidecar logs.

## 1.1.0

### Added

- Initial LaunchDarkly integration for feature flag support
- New "Delete Schema Version" context menu action for schemas to drive either soft or hard deletions
  of single schema versions. If the final schema within a subject is deleted, the subject will no
  longer exist.
- New "Delete All Schemas in Subject" context menu action for subjects to drive either soft or hard
  deletions of all schema versions within a subject. The subject will no longer exist.
- Unsaved file contents can now be used for schema upload or message producing actions without the
  need to save the file first.
- Preview setting to enable/disable Flink resources' and associated actions' visibility, including:
  - CCloud Flink compute pools in the Resources view
- Experimental setting to enable/disable the Confluent chat participant for Copilot chat
- Support for diffing schema definitions and Kafka topic message documents from the editor title or
  right-click context areas
- New status bar item to show the current CCloud status from https://status.confluent.cloud/

### Fixed

- Improved resolving newly created direct connection connectivity state.
- Expanded maximum length of direct connection usernames and API keys, from 64 to 96 characters.
  Should improve WarpStream compatibility.

## 1.0.2

### Fixed

- Fixed an issue where the extension would fail to sync CCloud authentication related user settings
  to the sidecar process when updating the extension.

## 1.0.1

### Fixed

- Fixed an issue where the Topics and Schemas views would refresh too often, causing unintended
  behavior when calling various topic/schema actions.

## 1.0.0

### Added

- On the connections form, add WarpStream to the list of supported platforms and add a text box for
  users to specify Other platform used.
- Support for the following authentication types were added for Kafka Cluster connections
  - SASL/OAUTHBEARER
  - SASL/GSSAPI

### Changed

- Any "direct" connections with a failing configuration will now show a red "warning" icon (⚠️)
  instead of the red "error" icon.
- Schema registry subjects are now cached, reducing round trips to a schema registry. Use the
  'reload' button in the Schemas view to force refresh.
- Users who reset their password during the CCloud authentication flow will now be prompted to
  re-authenticate.
- "View Messages" and "Send Message(s)" icons have been updated for better visibility and
  accessibility.
- Errors encountered while producing messages to a topic have been improved:
  - Schema validation errors will now highlight problematic message content in the Problems panel
    for easier troubleshooting.
  - Non-validation errors are aggregated and summarized in the error notification.

### Fixed

- Clicking "View Message(s)" after producing to a topic will no longer attempt to stringify
  non-primitive values in the message payload.

## 0.26.1

### Added

- Additional logging and telemetry for any issues with the sidecar process starting up to help
  diagnose issues with the extension.

## 0.26.0

### Added

- Users can configure advanced SSL settings in the connections form, enabling mTLS or custom
  keystore and truststore settings
- Ability to export and import connection details as JSON files, for easier connection creation and
  sharing
- SASL/SCRAM authentication type is now supported for Kafka Cluster connections that are added via
  the connections form
- Previewed message contents from Message Viewer now include additional metadata about the key
  and/or value schema that may have been used for deserialization.

### Fixed

- Logging out of CCloud resets the Topics and/or Schema Registry views if and only if they were
  focused on CCloud-based broker or schema registry.
- Stopping a local Schema Registry container with a custom image tag will now use the correct tag
  instead of "latest".
- Extension log file rotation is now implemented, with a cleanup process to remove older log files
  that haven't been modified in 3+ days.

### Changed

- No longer calls the semi-documented Schema Registry route `GET /schemas`. Subject and schema
  fetching done through `GET /subjects`, `GET /subjects/<subject>/versions`, and
  `GET /subjects/{subject}/versions/{version}` routes. Should now be compatible with WarpStream
  schema registry.
- Updated icons for opening Message Viewer and producing messages to a topic.
- Producing messages to a topic now offers options to include schema information through a series of
  quickpicks based on user settings.
- The `confluent.preview.enableProduceMessages` setting has been removed, making message-produce
  functionality on Kafka topics available by default.

## 0.25.0

### Added

- Progress indicator when producing large batches of messages to Kafka topics to improve visibility
  of long-running operations.
- Search functionality (via `ctrl+f`/`cmd+f` or by clicking on the magnifying glass) when one of the
  main views is in focus:
  - Resources view: search by any label or description of visible environments, Kafka clusters, and
    Schema Registries
  - Topics view: search by topic name or schema subject (if applicable)
  - Schemas view: search by schema subject

### Changed

- Matching topics to schemas now based on the result of the `GET /subjects` route results. First
  step of migrating away from use of the `GET /schemas` schema registry route, not implemented by
  all schema registries.
- Quickpick for schema registry subject names (i.e. when uploading a new schema) now based off of
  `GET /subjects` route results.
- Message Viewer's "Open consumed messages as JSON" feature now opens messages in a read-only
  document, which can be used to produce messages to other topics.
- Improved logging in the "Confluent (Sidecar)" output channel by implementing the
  `LogOutputChannel` API. When using VS Code 1.97 or higher, these logs can now be combined with the
  "Confluent" output channel for unified log viewing.
- Updated the URL templates for viewing schemas and schema registries in CCloud (now under
  "stream-governance/schema-registry/data-contracts")

### Fixed

- Give the sidecar more time to start up, log more sidecar startup errors into sentry.
- Now message viewer is able to consume messages whose key or value schemas use an AVRO schema which
  specifies a non-record structure as the toplevel entity, such as an AVRO long, string, or enum.
- Copying Kafka cluster bootstrap server(s) to clipboard now omits any `<protocol>://` prefixes.

## 0.24.4

### Fixed

- Updated workspace state storage to use stringified data after a breaking change in VS Code 1.97
  that prevents storing `Map` objects directly.

## 0.24.3

### Fixed

- Sidecar update to address an issue where requests to a Confluent Cloud Schema Registry with SSL
  were failing.

## 0.24.2

### Added

- Additional logging and error-handling for issues preventing the Topics view from loading topics
  from a Kafka cluster and/or associated schemas from a Schema Registry.

## 0.24.1

(Fixed issue with CI process. No user-facing changes.)

## 0.24.0

### Added

- Producing (schemaless) messages to a Kafka topic has been expanded to support:
  - loading message content from an unsaved editor or Message Viewer preview tab
  - providing basic JSON validation for message content
  - passing `partition_id` and `timestamp` as optional fields in the message payload
  - multiple message production to a topic in a single action
- "Sign Out" action in the Resources view for the current Confluent Cloud connection.
- Error notifications and additional tooltip information are now shown for direct connections to
  Kafka and Schema Registry if either (or both) of the connections are not usable.
- Client-side validation for project scaffolding forms.
- Basic initial support for non-`vscode` URI callbacks during the Confluent Cloud sign-in flow.

### Changed

- CCloud and direct connection status changes are now handled via websocket events pushed from the
  sidecar instead of relying on HTTP polling. (Local connection status changes continue to be
  handled through Docker system events.)
- Generating projects from templates now uses the Confluent Cloud scaffolding service, which
  requires an internet connection.
- Empty states in the Topics and Schemas views now provide links to create direct connections to
  Kafka and/or Schema Registry.

### Fixed

- Extension/sidecar logs and the support zip can now be saved as expected on Windows.
- CCloud auth sessions will now show the pre-expiration warning and post-expiration error
  notifications as expected.

## 0.23.3

### Fixed

- Topics and Schemas views' empty states should now correctly indicate when a Kafka cluster or
  Schema Registry is available through a direct connection.
- Clicking "Add New Connection" from the Resources view will now always open the connection form
  correctly, regardless of the current state of the Resources view.
- When setting up a new "Confluent Cloud"-type direct connection, the API key/secret fields under
  the Kafka cluster config are no longer required to be filled out if only connecting to a Schema
  Registry instance.

## 0.23.2

(The specified sidecar version did not have an associated Windows executable to build the VSIX with.
Again, no user-facing changes.)

## 0.23.1

(Fixed issue with Windows builds in CI process. No user-facing changes.)

## 0.23.0

### Added

- Produce message button and commmand enabling schemaless production of JSON messages
- "Direct" connections in the Resources view will provide more information when unable to connect to
  Kafka and/or Schema Registry
- Storage migration for any previously-created "direct" connections to include `ssl` defaults based
  on whether or not they were set to "Confluent Cloud" connections.

### Changed

- Schema upload actions are now available in the Schemas view, as well as any Schema Registry shown
  in the Resources view. Schemas can also now be uploaded from an editor without needing to save to
  a file first.
- Clicking a schema item in the Topics/Schemas view will now open the schema definition in a
  read-only document without needing to click on the "View Schema" action.
- Connecting directly to Kafka and/or Schema Registry is now available from the navigation area of
  the Resources view, and the connections will now appear at the top level of the Resources view,
  with icons to indicate the type of connection chosen in the form.
- Double-clicking on an event/message row in the topic message viewer will now open a read-only
  (preview) document with the message content.
- Functionality to connect directly to Kafka and/or Schema Registry is now available by default, and
  the associated "preview" setting has been removed.

### Fixed

- Waiting for "direct" connections (to Kafka and/or Schema Registry) to be usable will no longer
  block loading other items or interacting with the Resources view.
- Handle errors when setting up the sidecar logs tailing output channel. Clean up the log tailing
  when disposing of the sidecar manager.

## 0.22.1

- Additional information is now provided when attempting to start/stop local resources and the
  extension cannot communcate with the Docker engine API if the new `http.fetchAdditionalSupport`
  setting is enabled.

## 0.22.0

### Added

- Ability to update basic topic configuration fields via webform
- Local Resources: the Docker image tag used to start a Schema Registry container is now
  configurable via the extension settings.
- Can now "evolve" the highest versioned schema within a subject group viewed within the schema
  registry view. Use the '+' icon next to either the subject group entry or the highest versioned
  schema row within the group to download the schema into a new editor. Add or remove columns, etc.,
  then use the existing 'cloud upload' icon in the editor's top bar to start the process to submit
  it back to the schema registry.
- "Preview" settings to opt into upcoming functionality as it's being developed:
  - Connecting directly to Kafka clusters and/or Schema Registries.
  - Producing messages to a Kafka topic.
- "Create new schema" invitation button from the empty state of a schema registry.

### Fixed

- Correct schema upload success message when the uploaded schema was normalized to a preexisting
  version which wasn't the most recent existing version for the subject,
  [issue #642](https://github.com/confluentinc/vscode/issues/642).
- Fix possible race conditions in workspace state cache management when needing to read and mutate
  existing workspace state keys, [issue #534](https://github.com/confluentinc/vscode/issues/534).
- Improve auto-refreshing the schema view controller when uploading a schema to the viewed registry,
  [issue #640](https://github.com/confluentinc/vscode/issues/640).
- Toggling the collapsible states of the top-level items in the Resources view and refreshing the
  view will no longer reset those collapsible states.
  [issue #681](https://github.com/confluentinc/vscode/issues/681)

## 0.21.2

### Fixed

- Reauthenticating with CCloud and immediately clicking on items/actions in the sidebar will no
  longer appear to (temporarily) invalidate the CCloud session.

## 0.21.1

### Added

- Documentation in the README for uploading new/updated schemas to local and Confluent Cloud Schema
  Registry instances.

### Changed

- (Updated telemetry configs, no user-facing changes.)

## 0.21.0

### Added

- Create new schemas + subjects or new versions of existing schemas. Editor buffer titlebar "cloud
  upload" icon button drives the process given a file with extension ".avsc" (Avro Schema), ".proto"
  (Protobuf), or ".json" (JSON schema),
  [issue #388](https://github.com/confluentinc/vscode/issues/388).
- "Start Local Resources" / "Stop Local Resources" functionality to start and stop Confluent's Kafka
  and Schema Registry containers via Docker engine API integration, available as actions on the
  "Local" item in the Resources view, as well as the command palette.
- Ability to create shareable, reusable links to Message Viewer for outside of VS Code or picking up
  where you left off.

### Fixed

- Updating the extension while it is active should no longer require reloading VS Code to avoid
  "already registered"-related errors from appearing (on extension reactivation). (Note: this will
  not be visible when updating from <0.20.x to this release, but will be visible in future updates.)
  [#476](https://github.com/confluentinc/vscode/issues/476)
  [#520](https://github.com/confluentinc/vscode/issues/520)
- When a CCloud connection expires, the extension will now properly clear the views in the sidebar,
  and the associated error notification's "Log in to Confluent Cloud" button will now work as
  expected. [#565](https://github.com/confluentinc/vscode/issues/565)

## 0.20.2

(Reduced telemetry configs, no user-facing changes.)

## 0.20.1

### Fixed

- An error notification is now shown if the wrong extension version is installed based on the
  platform and/or architecture. [issue #317](https://github.com/confluentinc/vscode/issues/317)
- The consume mode dropdown and timestamp values in the Message Viewer will no longer reset when
  switching between Message Viewer tabs.

## 0.20.0

### Added

- "Open Settings" command to quickly access the Confluent for VS Code extension settings.
- "Copy URI" context menu item for CCloud Schema Registry items and local Kafka clusters in the
  Resources view. [issue #445](https://github.com/confluentinc/vscode/issues/445)
- New JavaScript Producer and Python Producer project templates for generating Kafka applications.

### Changed

- Topic -> Schema correlation now recognizes schemas using `TopicRecordNameStrategy` in addition to
  `TopicNameStrategy`, [issue #298](https://github.com/confluentinc/vscode/issues/298).
- The "Local" item in the Resources view now persists regardless of whether or not a local Kafka
  cluster is discoverable, in preparation for future enhancements to local resource management.
  [issue #441](https://github.com/confluentinc/vscode/issues/441)

### Fixed

- Temporary disruptions to CCloud auth sessions will now show a notification to the user while the
  extension sidecar attempts to resolve the issue (instead of invalidating the session immediately
  and forcing the user to sign in again).
  [issue #307](https://github.com/confluentinc/vscode/issues/307)

## 0.19.x

(Skipped due to internal bug in the release process.)

## 0.18.3

### Fixed

- Includes a fix for when the sidecar becomes unresponsive due to periodic Confluent Cloud status
  checks that weren't timing out properly.

## 0.18.2

### Changed

- Updated the sidecar version to better support SSL configurations for Windows users.

## 0.18.1

- "Show Sidecar Output Channel" command for direct access to the sidecar logs via the Output panel.
- Additional logging and error handling during Confluent Cloud resource loading after successful
  authentication.

## 0.18.0

### Added

- New context menu item "View Latest Schema Version(s)" to quickly open the highest versioned value
  and / or key schemas for a CCloud topic, based on TopicNameStrategy,
  [issue #261](https://github.com/confluentinc/vscode/issues/261).
- New context menu item "Show Latest Changes" attached to schema registry schema subject groups
  having more than one version of the schema. Opens up a diff view between the current and prior
  versions, [issue #354](https://github.com/confluentinc/vscode/issues/354).
- A new Docker event listener will automatically refresh the Resources view when a `confluent-local`
  (Kafka broker) container starts or stops.
  [issue #260](https://github.com/confluentinc/vscode/issues/260)

### Changed

- Do not error log when the sidecar 404s either the local or ccloud connection. This is expected to
  happen, [issue #358](https://github.com/confluentinc/vscode/issues/358).

## 0.17.1

- Hardened handling of empty bins in the histogram of the message viewer

## 0.17.0

### Added

- New context menu item "Copy Organization ID" for the logged-in "Confluent Cloud" resource,
  [issue #213](https://github.com/confluentinc/vscode/issues/213).
- Users can now provide custom SSL certificates in the extension settings (Confluent -> SSL -> Pem
  Paths) for authenticating with Confluent Cloud. This is useful for users whose machines are behind
  a corporate firewall or a VPC configuration that requires custom SSL certificates. Please note
  that automatic use of certificates from Trust Store to alleviate the need for custom SSL
  certificates is scheduled for a
  [future release](https://github.com/confluentinc/ide-sidecar/issues/69).
- Added a new extension setting for disabling SSL server certificate verification on any HTTPS
  requests made by the extension. WARNING: Using this setting is not recommended as it may allow a
  Man-in-the-Middle attack. It should only be used to diagnose SSL problems or to temporarily work
  around a known certificate issue.

### Changed

- Use cached information to populate the Resources view Confluent Cloud single environment children,
  [issue #254](https://github.com/confluentinc/vscode/issues/254).
- Integrate and synchronize use of cached schemas information between Topics and Schemas views,
  [issue #214](https://github.com/confluentinc/vscode/issues/214).

### Fixed

- Hardened improper sidecar process id handling edge case when currently running sidecar is the
  wrong version and is also configured to be in internal development mode,
  [issue #216](https://github.com/confluentinc/vscode/issues/216).
- Unified the loading of common CCloud resources backing the Resources and Topics panels, improving
  performance and consistency, [issue #147](https://github.com/confluentinc/vscode/issues/147).
- Remove toggle from empty CCloud clusters in Resources view,
  [issue #208](https://github.com/confluentinc/vscode/issues/208).

## 0.16.3

### Fixed

- [Windows] Schema definitions and diff views will now appear as expected in the editor area.

## 0.16.2

### Fixed

- Updated sidecar version to include a fix for the Flink Table API (Java) project template

## 0.16.1

### Fixed

- Opening a new window/workspace after connecting to CCloud will now show the correct states in the
  Topics & Schemas views instead of the "Connect to Confluent Cloud" button

## 0.16.0

### Added

- Add Windows x64 support
- Message Viewer can be opened directly through the command palette.

### Changed

- Implemented caching when loading topics into the Topics view for the first time to improve
  performance. Manually refreshing the view or creating/deleting a topic will re-fetch topics and
  not rely on the cache.

## 0.15.3

### Fixed

- Updated sidecar version to include a fix for the Flink Table API (Java) project template

## 0.15.2

### Fixed

- "ExtensionContext not set yet" error during extension activation
- "View in Confluent Cloud" action appears on CCloud topics in the Topics view as expected

## 0.15.1

### Added

- Status labels and icons in the main Message Viewer area to indicate any error scenarios (e.g.
  connection issues, rate limiting, etc.)

### Changed

- Errors listing topics in the Topics view after selecting a Kafka cluster will now be more
  informative
- Repo-level README and Marketplace README have been consolidated into a single README
- Minor updates to the `package.json` description/keywords

## 0.15.0

### Added

- Hold `Shift` key while selecting time range on histogram to make the range snap to histogram bins

### Changed

- Tooltips over items in the Resources, Topics, and Schemas views have been overhauled for a cleaner
  look and more informative content

### Fixed

- Detect and warn the user if the wrong os/architecture sidecar is installed (as from manual
  download of wrong vsix file).
- If the user's Confluent Cloud connection expires, the sidebar (Resources, Topics, and Schemas
  views) will clear out as expected.
- We are now checking authorized operations for Confluent Cloud resources and providing more
  informative notifications:
  - Error notifications if the user is not authorized to delete a topic, or create topics for a
    Kafka cluster
  - Warning notification if the user can't access schemas when opening Message Viewer from a topic
    (which can be disabled via the `confluent.cloud.messageViewer.showSchemaWarningNotifications`
    setting)
- Project Generation form will remember values entered if user hides tab and comes back
- Fetch authz on existing topics in a cluster up front, offer the consume or delete operations
  conditionally based on those permitted operations.

## 0.14.1

### Fixed

- Switching Confluent Cloud organizations now properly resets the Topics and Schemas views' focused
  clusters (Kafka and Schema Registry, respectively).
- Selecting different Schema Registry clusters to update the Schemas view now correctly shows
  associated actions and empty state text/buttons.

## 0.14.0

### Added

- Dedicated authentication provider to allow users to connect to Confluent Cloud the same way they
  may connect to other extensions' authentication providers in VS Code through the "Accounts" menu.
- Logs are now visible in the "Confluent" output channel and show the time, log level, logger name,
  and log contents. This can be accessed by opening the bottom panel and selecting the "Confluent"
  output channel, or by running the `Confluent: Show Output Channel` command.
- Right-click actions on Confluent/Kafka resources to easily copy their IDs, names (if applicable),
  and URLs (if applicable) to the clipboard.
- Text search fields in Message Viewer that works along with partition filter providing intersection
  of filtered results. This first iteration of text search is case sensitive and substring-only
  (i.e. no "exact" value matching).
- Button to open currently consumed messages as a JSON file.

### Changed

- Multi-workspace operation improved. Having three or more workspaces with the extension activated
  may encounter 429 responses from CCloud via sidecar, which will be mitigated in the near future.
- If we notice are running inside of WSL, then hint sidecar to bind to 0.0.0.0 instead of 127.0.0.1
  so as to make it possible for Windows-side browsers to complete the OAuth flow. It is expected
  that the port will still be protected by the Windows firewall.
- The Resources view's "Confluent Cloud" item now shows the current organization name in the
  subtitle, and no longer shows the "Change Connection" item (as this is now handled by the
  authentication provider).

### Removed

- The status bar listing connection status to Confluent Cloud and `confluent-local` Kafka. (CCloud
  connection is now managed by the authentication provider.)

## 0.13.0

### Added

- Links to the CCloud pages for environments, clusters, topics, and schema registries.

### Changed

- Use an adaptive strategy for polling connection state from the sidecar. Should reduce CCloud rate
  limiting issues.

## 0.12.0

### Added

- "Delete Topic" functionality, available by right-clicking on a top-level (topic) item in the
  Topics view
- "Confluent Cloud" item in the Resources view for quick access to logging in, changing connections,
  and changing Confluent Cloud organizations (also newly-added)

### Changed

- UX improvements to the project generation forms, including better labels & help text
- Items in the sidebar (Resources/Topics/Schemas views) now have more consistent icon colors

## 0.11.0

Early access release of the extension.

### Added

- Browser-based authentication with Confluent Cloud (CCloud)
- Listing CCloud environments, Kafka clusters, and Schema Registry clusters in the Resources view
- Viewing `confluent-local` Kafka cluster(s) in the Resources view
- Ability to click on a Kafka cluster (CCloud or Local) in the Resources view to list topics in the
  Topics view
  - Message viewer for consuming messages from a topic
- Ability to click on a Schema Registry cluster in the Resources view to list schemas in the Schemas
  view
  - Read-only schema definition viewer
- Feedback and issue form links from the Support view
- Project file generation for scaffolding new Kafka applications

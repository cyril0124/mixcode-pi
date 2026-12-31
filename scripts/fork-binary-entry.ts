// Standalone binary entry point.
// Must set PI_PACKAGE_DIR BEFORE any other module initializes, because
// pi-coding-agent's config module reads package.json and built-in resources
// eagerly at import/render time.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

if (process.versions?.bun && Object.keys(process.env).length === 0) {
  try {
    const data = fs.readFileSync("/proc/self/environ", "utf-8");
    for (const entry of data.split("\0")) {
      const idx = entry.indexOf("=");
      if (idx > 0) {
        process.env[entry.slice(0, idx)] = entry.slice(idx + 1);
      }
    }
  } catch {}
}

import askUserConfig from "../pi-packages/mpi-ask-user-question/config.ts" with { type: "text" };
import askUserConfigOverlay from "../pi-packages/mpi-ask-user-question/config-overlay.ts" with {
  type: "text",
};
import askUserDialog from "../pi-packages/mpi-ask-user-question/dialog.ts" with { type: "text" };
import askUserIndex from "../pi-packages/mpi-ask-user-question/index.ts" with { type: "text" };
import askUserSchemaJson from "../pi-packages/mpi-ask-user-question/mpi-ask-user-question.schema.json" with {
  type: "text",
};
import askUserPackageJson from "../pi-packages/mpi-ask-user-question/package.json" with {
  type: "text",
};
import askUserReadmeMd from "../pi-packages/mpi-ask-user-question/README.md" with { type: "text" };
import askUserReadmeZhMd from "../pi-packages/mpi-ask-user-question/README.zh.md" with {
  type: "text",
};
import askUserSkillMd from "../pi-packages/mpi-ask-user-question/skills/mpi-ask-user-question/SKILL.md" with {
  type: "text",
};
import askUserState from "../pi-packages/mpi-ask-user-question/state.ts" with { type: "text" };
import askUserTranscript from "../pi-packages/mpi-ask-user-question/transcript.ts" with {
  type: "text",
};
import askUserTypes from "../pi-packages/mpi-ask-user-question/types.ts" with { type: "text" };
import bgCompactConfig from "../pi-packages/mpi-bg-compact/config.ts" with { type: "text" };
import bgCompactSkill from "../pi-packages/mpi-bg-compact/skills/mpi-bg-compact/SKILL.md" with { type: "text" };
import bgCompactDetails from "../pi-packages/mpi-bg-compact/details.ts" with { type: "text" };
import bgCompactIndex from "../pi-packages/mpi-bg-compact/index.ts" with { type: "text" };
import bgCompactPackageJson from "../pi-packages/mpi-bg-compact/package.json" with { type: "text" };
import bgCompactSummary from "../pi-packages/mpi-bg-compact/summary.ts" with { type: "text" };
import autoRenameConfig from "../pi-packages/mpi-auto-rename/config.ts" with { type: "text" };
import autoRenameConfigOverlay from "../pi-packages/mpi-auto-rename/config-overlay.ts" with {
  type: "text",
};
import autoRenameIndex from "../pi-packages/mpi-auto-rename/index.ts" with { type: "text" };
import autoRenameSchemaJson from "../pi-packages/mpi-auto-rename/mpi-auto-rename.schema.json" with {
  type: "text",
};
import autoRenamePackageJson from "../pi-packages/mpi-auto-rename/package.json" with {
  type: "text",
};
import bashLogs from "../pi-packages/mpi-bash/bash-logs.ts" with { type: "text" };
import bashExec from "../pi-packages/mpi-bash/exec.ts" with { type: "text" };
import bashHeartbeat from "../pi-packages/mpi-bash/heartbeat.ts" with { type: "text" };
import bashIndex from "../pi-packages/mpi-bash/index.ts" with { type: "text" };
import bashLogView from "../pi-packages/mpi-bash/log-view.ts" with { type: "text" };
import bashPackageJson from "../pi-packages/mpi-bash/package.json" with { type: "text" };
import bashToolDisplayConfig from "../pi-packages/mpi-bash/tool-display-config.ts" with {
  type: "text",
};
import bashWidget from "../pi-packages/mpi-bash/widget.ts" with { type: "text" };
import mpiBatchIndex from "../pi-packages/mpi-batch-skill/index.ts" with { type: "text" };
import mpiBatchPackageJson from "../pi-packages/mpi-batch-skill/package.json" with { type: "text" };
import mpiBatchReadmeMd from "../pi-packages/mpi-batch-skill/README.md" with { type: "text" };
import mpiBatchReadmeZhMd from "../pi-packages/mpi-batch-skill/README.zh.md" with { type: "text" };
import mpiBatchLuaReference from "../pi-packages/mpi-batch-skill/skills/mpi-batch/references/mixcode-batch.d.lua" with {
  type: "text",
};
import mpiBatchTsReference from "../pi-packages/mpi-batch-skill/skills/mpi-batch/references/mixcode-batch.d.ts" with {
  type: "text",
};
import mpiBatchSkillMd from "../pi-packages/mpi-batch-skill/skills/mpi-batch/SKILL.md" with {
  type: "text",
};
import codexRelayIndex from "../pi-packages/mpi-codex-relay/index.ts" with { type: "text" };
import codexRelayPackageJson from "../pi-packages/mpi-codex-relay/package.json" with {
  type: "text",
};
import codexRelayReadme from "../pi-packages/mpi-codex-relay/README.md" with { type: "text" };
import codexRelayReadmeZh from "../pi-packages/mpi-codex-relay/README.zh.md" with { type: "text" };
import codexRelayTomlLicense from "../pi-packages/mpi-codex-relay/vendor/SMOL-TOML-LICENSE" with {
  type: "text",
};
import codexRelayTomlNotice from "../pi-packages/mpi-codex-relay/vendor/SMOL-TOML-NOTICE" with {
  type: "text",
};
import codexRelayTomlTypes from "../pi-packages/mpi-codex-relay/vendor/smol-toml.d.ts" with {
  type: "text",
};
import codexRelayToml from "../pi-packages/mpi-codex-relay/vendor/smol-toml.js" with {
  type: "text",
};
import commandRouterConfig from "../pi-packages/mpi-command-router/config.ts" with { type: "text" };
import commandRouterIndex from "../pi-packages/mpi-command-router/index.ts" with { type: "text" };
import commandRouterSchema from "../pi-packages/mpi-command-router/mpi-command-router.schema.json" with {
  type: "text",
};
import commandRouterPackageJson from "../pi-packages/mpi-command-router/package.json" with {
  type: "text",
};
import commandRouterReadme from "../pi-packages/mpi-command-router/README.md" with { type: "text" };
import commandRouterReadmeZh from "../pi-packages/mpi-command-router/README.zh.md" with {
  type: "text",
};
import commandRouterRouter from "../pi-packages/mpi-command-router/router.ts" with { type: "text" };
import commandRouterSkill from "../pi-packages/mpi-command-router/skills/mpi-command-router/SKILL.md" with {
  type: "text",
};
import cronCronEngine from "../pi-packages/mpi-cron/cron-engine.ts" with { type: "text" };
import cronCronManagementView from "../pi-packages/mpi-cron/cron-management-view.ts" with {
  type: "text",
};
import cronCronWidget from "../pi-packages/mpi-cron/cron-widget.ts" with { type: "text" };
import cronGate from "../pi-packages/mpi-cron/gate.ts" with { type: "text" };
import cronHub from "../pi-packages/mpi-cron/hub.ts" with { type: "text" };
import cronIndex from "../pi-packages/mpi-cron/index.ts" with { type: "text" };
import cronLoopCommand from "../pi-packages/mpi-cron/loop-command.ts" with { type: "text" };
import cronLoopHelpers from "../pi-packages/mpi-cron/loop-helpers.ts" with { type: "text" };
import cronPackageJson from "../pi-packages/mpi-cron/package.json" with { type: "text" };
import cronStorage from "../pi-packages/mpi-cron/storage.ts" with { type: "text" };
import cronTool from "../pi-packages/mpi-cron/tool.ts" with { type: "text" };
import cronTypes from "../pi-packages/mpi-cron/types.ts" with { type: "text" };
import mpiCtlIndex from "../pi-packages/mpi-ctl/index.ts" with { type: "text" };
import mpiCtlPackageJson from "../pi-packages/mpi-ctl/package.json" with { type: "text" };
import mpiCtlReadmeMd from "../pi-packages/mpi-ctl/README.md" with { type: "text" };
import mpiCtlReadmeZhMd from "../pi-packages/mpi-ctl/README.zh.md" with { type: "text" };
import mpiCtlSkillMd from "../pi-packages/mpi-ctl/skills/mpi-ctl/SKILL.md" with { type: "text" };
import mpiCtlTabRefsCore from "../pi-packages/mpi-ctl/tab-refs-core.ts" with { type: "text" };
import diffViewerComponent from "../pi-packages/mpi-diff-viewer/diff-viewer.ts" with {
  type: "text",
};
import diffViewerIndex from "../pi-packages/mpi-diff-viewer/index.ts" with { type: "text" };
import diffViewerPackageJson from "../pi-packages/mpi-diff-viewer/package.json" with {
  type: "text",
};
import diffViewerReview from "../pi-packages/mpi-diff-viewer/review.ts" with { type: "text" };
import diffViewerSessionDiff from "../pi-packages/mpi-diff-viewer/session-diff.ts" with {
  type: "text",
};
import fzfIndex from "../pi-packages/mpi-fzf/index.ts" with { type: "text" };
import fzfPackageJson from "../pi-packages/mpi-fzf/package.json" with { type: "text" };
import mpiGoal_index_ts from "../pi-packages/mpi-goal/index.ts" with { type: "text" };
import mpiGoal_package_json from "../pi-packages/mpi-goal/package.json" with { type: "text" };
import mpiGoal_src_app_ts from "../pi-packages/mpi-goal/src/app.ts" with { type: "text" };
import mpiGoal_src_domain_active_time_ts from "../pi-packages/mpi-goal/src/domain/active-time.ts" with {
  type: "text",
};
import mpiGoal_src_domain_budget_ts from "../pi-packages/mpi-goal/src/domain/budget.ts" with {
  type: "text",
};
import mpiGoal_src_domain_completion_gate_ts from "../pi-packages/mpi-goal/src/domain/completion-gate.ts" with {
  type: "text",
};
import mpiGoal_src_domain_constants_ts from "../pi-packages/mpi-goal/src/domain/constants.ts" with {
  type: "text",
};
import mpiGoal_src_domain_floor_ts from "../pi-packages/mpi-goal/src/domain/floor.ts" with {
  type: "text",
};
import mpiGoal_src_domain_floor_steering_ts from "../pi-packages/mpi-goal/src/domain/floor-steering.ts" with {
  type: "text",
};
import mpiGoal_src_domain_format_ts from "../pi-packages/mpi-goal/src/domain/format.ts" with {
  type: "text",
};
import mpiGoal_src_domain_goal_intent_ts from "../pi-packages/mpi-goal/src/domain/goal-intent.ts" with {
  type: "text",
};
import mpiGoal_src_domain_session_scope_ts from "../pi-packages/mpi-goal/src/domain/session-scope.ts" with {
  type: "text",
};
import mpiGoal_src_domain_telemetry_ts from "../pi-packages/mpi-goal/src/domain/telemetry.ts" with {
  type: "text",
};
import mpiGoal_src_domain_types_ts from "../pi-packages/mpi-goal/src/domain/types.ts" with {
  type: "text",
};
import mpiGoal_src_persistence_goal_store_ts from "../pi-packages/mpi-goal/src/persistence/goal-store.ts" with {
  type: "text",
};
import mpiGoal_src_persistence_queue_store_ts from "../pi-packages/mpi-goal/src/persistence/queue-store.ts" with {
  type: "text",
};
import mpiGoal_src_queue_block_parser_ts from "../pi-packages/mpi-goal/src/queue/block-parser.ts" with {
  type: "text",
};
import mpiGoal_src_queue_steering_ts from "../pi-packages/mpi-goal/src/queue/steering.ts" with {
  type: "text",
};
import mpiGoal_src_runtime_context_reset_ts from "../pi-packages/mpi-goal/src/runtime/context-reset.ts" with {
  type: "text",
};
import mpiGoal_src_runtime_continuation_ts from "../pi-packages/mpi-goal/src/runtime/continuation.ts" with {
  type: "text",
};
import mpiGoal_src_runtime_continuation_ticket_ts from "../pi-packages/mpi-goal/src/runtime/continuation-ticket.ts" with {
  type: "text",
};
import mpiGoal_src_runtime_lifecycle_ts from "../pi-packages/mpi-goal/src/runtime/lifecycle.ts" with {
  type: "text",
};
import mpiGoal_src_runtime_post_completion_ts from "../pi-packages/mpi-goal/src/runtime/post-completion.ts" with {
  type: "text",
};
import mpiGoal_src_runtime_prompts_ts from "../pi-packages/mpi-goal/src/runtime/prompts.ts" with {
  type: "text",
};
import mpiGoal_src_runtime_terminal_workflow_ts from "../pi-packages/mpi-goal/src/runtime/terminal-workflow.ts" with {
  type: "text",
};
import mpiGoal_src_session_gate_ts from "../pi-packages/mpi-goal/src/session-gate.ts" with {
  type: "text",
};
import mpiGoal_src_shell_ts from "../pi-packages/mpi-goal/src/shell.ts" with { type: "text" };
import mpiGoal_src_surface_command_register_ts from "../pi-packages/mpi-goal/src/surface/command/register.ts" with {
  type: "text",
};
import mpiGoal_src_surface_tools_dynamic_ts from "../pi-packages/mpi-goal/src/surface/tools/dynamic.ts" with {
  type: "text",
};
import mpiGoal_src_surface_tools_goal_tools_ts from "../pi-packages/mpi-goal/src/surface/tools/goal-tools.ts" with {
  type: "text",
};
import mpiGoal_src_surface_tools_names_ts from "../pi-packages/mpi-goal/src/surface/tools/names.ts" with {
  type: "text",
};
import mpiGoal_src_surface_tools_output_schemas_ts from "../pi-packages/mpi-goal/src/surface/tools/output-schemas.ts" with {
  type: "text",
};
import mpiGoal_src_surface_tools_queue_tools_ts from "../pi-packages/mpi-goal/src/surface/tools/queue-tools.ts" with {
  type: "text",
};
import mpiGoal_src_surface_tools_results_ts from "../pi-packages/mpi-goal/src/surface/tools/results.ts" with {
  type: "text",
};
import mpiGoal_src_surface_tools_schemas_ts from "../pi-packages/mpi-goal/src/surface/tools/schemas.ts" with {
  type: "text",
};
import mpiGoal_src_surface_ui_goal_overlay_ts from "../pi-packages/mpi-goal/src/surface/ui/goal-overlay.ts" with {
  type: "text",
};
import mpiGoal_src_surface_ui_notify_ts from "../pi-packages/mpi-goal/src/surface/ui/notify.ts" with {
  type: "text",
};
import mpiGoal_src_surface_ui_widget_ts from "../pi-packages/mpi-goal/src/surface/ui/widget.ts" with {
  type: "text",
};
import mpiGoal_src_templates_discover_ts from "../pi-packages/mpi-goal/src/templates/discover.ts" with {
  type: "text",
};
import herdrReportIndex from "../pi-packages/mpi-herdr-report/index.ts" with { type: "text" };
import herdrReportPackageJson from "../pi-packages/mpi-herdr-report/package.json" with {
  type: "text",
};
import modelAttachIndex from "../pi-packages/mpi-model-attach/index.ts" with { type: "text" };
import modelAttachCore from "../pi-packages/mpi-model-attach/model-attach-core.ts" with {
  type: "text",
};
import modelAttachLoader from "../pi-packages/mpi-model-attach/model-attach-loader.ts" with {
  type: "text",
};
import modelAttachSchemaJson from "../pi-packages/mpi-model-attach/mpi-model-attach.schema.json" with {
  type: "text",
};
import modelAttachPackageJson from "../pi-packages/mpi-model-attach/package.json" with {
  type: "text",
};
import permissionBashPolicy from "../pi-packages/mpi-permission/bash-policy.ts" with {
  type: "text",
};
import permissionIndex from "../pi-packages/mpi-permission/index.ts" with { type: "text" };
import permissionSchemaJson from "../pi-packages/mpi-permission/mpi-permission.schema.json" with {
  type: "text",
};
import permissionPackageJson from "../pi-packages/mpi-permission/package.json" with {
  type: "text",
};
import permissionCore from "../pi-packages/mpi-permission/permission-core.ts" with { type: "text" };
import permissionOverlay from "../pi-packages/mpi-permission/permission-overlay.ts" with {
  type: "text",
};
import permissionReadmeMd from "../pi-packages/mpi-permission/README.md" with { type: "text" };
import permissionReadmeZhMd from "../pi-packages/mpi-permission/README.zh.md" with { type: "text" };
import permissionSkillMd from "../pi-packages/mpi-permission/skills/mpi-permission/SKILL.md" with {
  type: "text",
};
import permissionUnbashLicense from "../pi-packages/mpi-permission/vendor/UNBASH-LICENSE" with {
  type: "text",
};
import permissionUnbashNotice from "../pi-packages/mpi-permission/vendor/UNBASH-NOTICE" with {
  type: "text",
};
import permissionUnbashDts from "../pi-packages/mpi-permission/vendor/unbash.d.ts" with {
  type: "text",
};
import permissionUnbashJs from "../pi-packages/mpi-permission/vendor/unbash.js" with {
  type: "text",
};
import permissionUnbashTypesDts from "../pi-packages/mpi-permission/vendor/unbash-types.d.ts" with {
  type: "text",
};
import promptHistoryConfigUi from "../pi-packages/mpi-prompt-history/config-ui.ts" with {
  type: "text",
};
import promptHistoryStore from "../pi-packages/mpi-prompt-history/history-store.ts" with {
  type: "text",
};
import processesExtensionsProcessesClientTs from "../pi-packages/mpi-processes/extensions/processes/client.ts" with { type: "text" };
import processesExtensionsProcessesCommandsIndexTs from "../pi-packages/mpi-processes/extensions/processes/commands/index.ts" with { type: "text" };
import processesExtensionsProcessesCommandsOverviewTs from "../pi-packages/mpi-processes/extensions/processes/commands/overview.ts" with { type: "text" };
import processesExtensionsProcessesComponentsNotificationMessageTs from "../pi-packages/mpi-processes/extensions/processes/components/notification-message.ts" with { type: "text" };
import processesExtensionsProcessesComponentsOverviewComponentTs from "../pi-packages/mpi-processes/extensions/processes/components/overview-component.ts" with { type: "text" };
import processesExtensionsProcessesComponentsOverviewPanelTs from "../pi-packages/mpi-processes/extensions/processes/components/overview-panel.ts" with { type: "text" };
import processesExtensionsProcessesComponentsStoppedNoticeMessageTs from "../pi-packages/mpi-processes/extensions/processes/components/stopped-notice-message.ts" with { type: "text" };
import processesExtensionsProcessesConfigDefaultsTs from "../pi-packages/mpi-processes/extensions/processes/config/defaults.ts" with { type: "text" };
import processesExtensionsProcessesConfigIndexTs from "../pi-packages/mpi-processes/extensions/processes/config/index.ts" with { type: "text" };
import processesExtensionsProcessesConfigLoaderTs from "../pi-packages/mpi-processes/extensions/processes/config/loader.ts" with { type: "text" };
import processesExtensionsProcessesConfigMigrations000ImportLegacyProcessConfigTs from "../pi-packages/mpi-processes/extensions/processes/config/migrations/000-import-legacy-process-config.ts" with { type: "text" };
import processesExtensionsProcessesConfigMigrations001V094ToV0100ConfigTs from "../pi-packages/mpi-processes/extensions/processes/config/migrations/001-v0-9-4-to-v0-10-0-config.ts" with { type: "text" };
import processesExtensionsProcessesConfigMigrations002StampConfigVersionTs from "../pi-packages/mpi-processes/extensions/processes/config/migrations/002-stamp-config-version.ts" with { type: "text" };
import processesExtensionsProcessesConfigMigrationsIndexTs from "../pi-packages/mpi-processes/extensions/processes/config/migrations/index.ts" with { type: "text" };
import processesExtensionsProcessesConfigSchemaTs from "../pi-packages/mpi-processes/extensions/processes/config/schema.ts" with { type: "text" };
import processesExtensionsProcessesConfigTypesTs from "../pi-packages/mpi-processes/extensions/processes/config/types.ts" with { type: "text" };
import processesExtensionsProcessesConstantsTs from "../pi-packages/mpi-processes/extensions/processes/constants.ts" with { type: "text" };
import processesExtensionsProcessesDockClientTs from "../pi-packages/mpi-processes/extensions/processes-dock/client.ts" with { type: "text" };
import processesExtensionsProcessesDockComponentsLogDockComponentTs from "../pi-packages/mpi-processes/extensions/processes-dock/components/log-dock-component.ts" with { type: "text" };
import processesExtensionsProcessesDockDockStateTs from "../pi-packages/mpi-processes/extensions/processes-dock/dock-state.ts" with { type: "text" };
import processesExtensionsProcessesDockLogsClientTs from "../pi-packages/mpi-processes/extensions/processes-dock/logs-client.ts" with { type: "text" };
import processesExtensionsProcessesDockWidgetSetupTs from "../pi-packages/mpi-processes/extensions/processes-dock/widget/setup.ts" with { type: "text" };
import processesExtensionsProcessesDockWidgetStatusTs from "../pi-packages/mpi-processes/extensions/processes-dock/widget/status.ts" with { type: "text" };
import processesExtensionsProcessesDockWidgetTypesTs from "../pi-packages/mpi-processes/extensions/processes-dock/widget/types.ts" with { type: "text" };
import processesExtensionsProcessesHandlersCommandsTs from "../pi-packages/mpi-processes/extensions/processes/handlers/commands.ts" with { type: "text" };
import processesExtensionsProcessesHandlersKillProcessTs from "../pi-packages/mpi-processes/extensions/processes/handlers/kill-process.ts" with { type: "text" };
import processesExtensionsProcessesHandlersNotificationsTs from "../pi-packages/mpi-processes/extensions/processes/handlers/notifications.ts" with { type: "text" };
import processesExtensionsProcessesHandlersRequestsTs from "../pi-packages/mpi-processes/extensions/processes/handlers/requests.ts" with { type: "text" };
import processesExtensionsProcessesHandlersSubscriptionsTs from "../pi-packages/mpi-processes/extensions/processes/handlers/subscriptions.ts" with { type: "text" };
import processesExtensionsProcessesHooksBackgroundBlockerTs from "../pi-packages/mpi-processes/extensions/processes/hooks/background-blocker.ts" with { type: "text" };
import processesExtensionsProcessesHooksCleanupTs from "../pi-packages/mpi-processes/extensions/processes/hooks/cleanup.ts" with { type: "text" };
import processesExtensionsProcessesHooksEventBridgeTs from "../pi-packages/mpi-processes/extensions/processes/hooks/event-bridge.ts" with { type: "text" };
import processesExtensionsProcessesHooksStoppedNoticeTs from "../pi-packages/mpi-processes/extensions/processes/hooks/stopped-notice.ts" with { type: "text" };
import processesExtensionsProcessesI18nIndexTs from "../pi-packages/mpi-processes/extensions/processes/i18n/index.ts" with { type: "text" };
import processesExtensionsProcessesI18nMessagesTs from "../pi-packages/mpi-processes/extensions/processes/i18n/messages.ts" with { type: "text" };
import processesExtensionsProcessesI18nTranslatorTs from "../pi-packages/mpi-processes/extensions/processes/i18n/translator.ts" with { type: "text" };
import processesExtensionsProcessesIndexTs from "../pi-packages/mpi-processes/extensions/processes/index.ts" with { type: "text" };
import processesExtensionsProcessesLogsClientTs from "../pi-packages/mpi-processes/extensions/processes-logs/client.ts" with { type: "text" };
import processesExtensionsProcessesLogsCommandsLogsTs from "../pi-packages/mpi-processes/extensions/processes-logs/commands/logs.ts" with { type: "text" };
import processesExtensionsProcessesLogsComponentsLogFileViewerTs from "../pi-packages/mpi-processes/extensions/processes-logs/components/log-file-viewer.ts" with { type: "text" };
import processesExtensionsProcessesLogsComponentsLogOverlayComponentTs from "../pi-packages/mpi-processes/extensions/processes-logs/components/log-overlay-component.ts" with { type: "text" };
import processesExtensionsProcessesLogsLogsClientTs from "../pi-packages/mpi-processes/extensions/processes-logs/logs-client.ts" with { type: "text" };
import processesExtensionsProcessesMessageRendererTs from "../pi-packages/mpi-processes/extensions/processes/message-renderer.ts" with { type: "text" };
import processesExtensionsProcessesNotificationsClassifyTs from "../pi-packages/mpi-processes/extensions/processes/notifications/classify.ts" with { type: "text" };
import processesExtensionsProcessesNotificationSenderTs from "../pi-packages/mpi-processes/extensions/processes/notification-sender.ts" with { type: "text" };
import processesExtensionsProcessesNotificationsLogMatchersTs from "../pi-packages/mpi-processes/extensions/processes/notifications/log-matchers.ts" with { type: "text" };
import processesExtensionsProcessesNotificationsRegistryTs from "../pi-packages/mpi-processes/extensions/processes/notifications/registry.ts" with { type: "text" };
import processesExtensionsProcessesNotificationsRenderContentTs from "../pi-packages/mpi-processes/extensions/processes/notifications/render-content.ts" with { type: "text" };
import processesExtensionsProcessesNotificationsServiceTs from "../pi-packages/mpi-processes/extensions/processes/notifications/service.ts" with { type: "text" };
import processesExtensionsProcessesNotificationsTypesTs from "../pi-packages/mpi-processes/extensions/processes/notifications/types.ts" with { type: "text" };
import processesExtensionsProcessesSettingsIndexTs from "../pi-packages/mpi-processes/extensions/processes/settings/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsClearIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/clear/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsClearRenderTs from "../pi-packages/mpi-processes/extensions/processes/tools/clear/render.ts" with { type: "text" };
import processesExtensionsProcessesToolsComponentsIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/components/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsComponentsProcessActionHeaderTs from "../pi-packages/mpi-processes/extensions/processes/tools/components/process-action-header.ts" with { type: "text" };
import processesExtensionsProcessesToolsComponentsProcessActionTitleTs from "../pi-packages/mpi-processes/extensions/processes/tools/components/process-action-title.ts" with { type: "text" };
import processesExtensionsProcessesToolsComponentsToolLayoutTs from "../pi-packages/mpi-processes/extensions/processes/tools/components/tool-layout.ts" with { type: "text" };
import processesExtensionsProcessesToolsComponentsWatchTs from "../pi-packages/mpi-processes/extensions/processes/tools/components/watch.ts" with { type: "text" };
import processesExtensionsProcessesToolsIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsListIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/list/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsListRenderTs from "../pi-packages/mpi-processes/extensions/processes/tools/list/render.ts" with { type: "text" };
import processesExtensionsProcessesToolsNotifyTs from "../pi-packages/mpi-processes/extensions/processes/tools/notify.ts" with { type: "text" };
import processesExtensionsProcessesToolsOutputIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/output/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsOutputRenderTs from "../pi-packages/mpi-processes/extensions/processes/tools/output/render.ts" with { type: "text" };
import processesExtensionsProcessesToolsSchemaTs from "../pi-packages/mpi-processes/extensions/processes/tools/schema.ts" with { type: "text" };
import processesExtensionsProcessesToolsStartIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/start/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsStartRenderTs from "../pi-packages/mpi-processes/extensions/processes/tools/start/render.ts" with { type: "text" };
import processesExtensionsProcessesToolsStartSessionEnvTs from "../pi-packages/mpi-processes/extensions/processes/tools/start/session-env.ts" with { type: "text" };
import processesExtensionsProcessesToolsStopIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/stop/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsStopRenderTs from "../pi-packages/mpi-processes/extensions/processes/tools/stop/render.ts" with { type: "text" };
import processesExtensionsProcessesToolsUpdateIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/update/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsUpdateRenderTs from "../pi-packages/mpi-processes/extensions/processes/tools/update/render.ts" with { type: "text" };
import processesExtensionsProcessesToolsUtilsTs from "../pi-packages/mpi-processes/extensions/processes/tools/utils.ts" with { type: "text" };
import processesExtensionsProcessesToolsWatchFormatTs from "../pi-packages/mpi-processes/extensions/processes/tools/watch-format.ts" with { type: "text" };
import processesExtensionsProcessesToolsWriteIndexTs from "../pi-packages/mpi-processes/extensions/processes/tools/write/index.ts" with { type: "text" };
import processesExtensionsProcessesToolsWriteRenderTs from "../pi-packages/mpi-processes/extensions/processes/tools/write/render.ts" with { type: "text" };
import processesExtensionsSharedDisplayTextTs from "../pi-packages/mpi-processes/extensions/shared/display-text.ts" with { type: "text" };
import processesExtensionsSharedLineBufferTs from "../pi-packages/mpi-processes/extensions/shared/line-buffer.ts" with { type: "text" };
import processesExtensionsSharedLogLineTs from "../pi-packages/mpi-processes/extensions/shared/log-line.ts" with { type: "text" };
import processesExtensionsSharedProcessTabsTs from "../pi-packages/mpi-processes/extensions/shared/process-tabs.ts" with { type: "text" };
import processesExtensionsSharedProtocolBroadcastsTs from "../pi-packages/mpi-processes/extensions/shared/protocol/broadcasts.ts" with { type: "text" };
import processesExtensionsSharedProtocolChannelsTs from "../pi-packages/mpi-processes/extensions/shared/protocol/channels.ts" with { type: "text" };
import processesExtensionsSharedProtocolCommandsTs from "../pi-packages/mpi-processes/extensions/shared/protocol/commands.ts" with { type: "text" };
import processesExtensionsSharedProtocolIndexTs from "../pi-packages/mpi-processes/extensions/shared/protocol/index.ts" with { type: "text" };
import processesExtensionsSharedProtocolLogsTs from "../pi-packages/mpi-processes/extensions/shared/protocol/logs.ts" with { type: "text" };
import processesExtensionsSharedProtocolNotificationsTs from "../pi-packages/mpi-processes/extensions/shared/protocol/notifications.ts" with { type: "text" };
import processesExtensionsSharedProtocolRequestsTs from "../pi-packages/mpi-processes/extensions/shared/protocol/requests.ts" with { type: "text" };
import processesExtensionsSharedShortcutHintsTs from "../pi-packages/mpi-processes/extensions/shared/shortcut-hints.ts" with { type: "text" };
import processesExtensionsSharedShortcutsOverlayTs from "../pi-packages/mpi-processes/extensions/shared/shortcuts-overlay.ts" with { type: "text" };
import processesExtensionsSharedUiTs from "../pi-packages/mpi-processes/extensions/shared/ui.ts" with { type: "text" };
import processesExtensionsSharedWrapTs from "../pi-packages/mpi-processes/extensions/shared/wrap.ts" with { type: "text" };
import processesIndexTs from "../pi-packages/mpi-processes/index.ts" with { type: "text" };
import processesLICENSE from "../pi-packages/mpi-processes/LICENSE" with { type: "text" };
import processesPackageJson from "../pi-packages/mpi-processes/package.json" with { type: "text" };
import processesSkillsMpiProcessesSKILLMd from "../pi-packages/mpi-processes/skills/mpi-processes/SKILL.md" with { type: "text" };
import processesSrcManagerIndexTs from "../pi-packages/mpi-processes/src/manager/index.ts" with { type: "text" };
import processesSrcManagerInternalTypesTs from "../pi-packages/mpi-processes/src/manager/internal-types.ts" with { type: "text" };
import processesSrcManagerLimitsTs from "../pi-packages/mpi-processes/src/manager/limits.ts" with { type: "text" };
import processesSrcManagerProcessLogStoreTs from "../pi-packages/mpi-processes/src/manager/process-log-store.ts" with { type: "text" };
import processesSrcManagerProcessLogWriterTs from "../pi-packages/mpi-processes/src/manager/process-log-writer.ts" with { type: "text" };
import processesSrcManagerProcessOutputTs from "../pi-packages/mpi-processes/src/manager/process-output.ts" with { type: "text" };
import processesSrcManagerProcessRegistryTs from "../pi-packages/mpi-processes/src/manager/process-registry.ts" with { type: "text" };
import processesSrcManagerProcessRuntimeControllerTs from "../pi-packages/mpi-processes/src/manager/process-runtime-controller.ts" with { type: "text" };
import processesSrcTypesTs from "../pi-packages/mpi-processes/src/types.ts" with { type: "text" };
import processesSrcUtilsAnsiTs from "../pi-packages/mpi-processes/src/utils/ansi.ts" with { type: "text" };
import processesSrcUtilsBufferTs from "../pi-packages/mpi-processes/src/utils/buffer.ts" with { type: "text" };
import processesSrcUtilsCommandExecutorTs from "../pi-packages/mpi-processes/src/utils/command-executor.ts" with { type: "text" };
import processesSrcUtilsFormatTs from "../pi-packages/mpi-processes/src/utils/format.ts" with { type: "text" };
import processesSrcUtilsIndexTs from "../pi-packages/mpi-processes/src/utils/index.ts" with { type: "text" };
import processesSrcUtilsMatchLineTs from "../pi-packages/mpi-processes/src/utils/match-line.ts" with { type: "text" };
import processesSrcUtilsPlatformTs from "../pi-packages/mpi-processes/src/utils/platform.ts" with { type: "text" };
import processesSrcUtilsProcessGroupTs from "../pi-packages/mpi-processes/src/utils/process-group.ts" with { type: "text" };
import processesSrcUtilsProcessTableTs from "../pi-packages/mpi-processes/src/utils/process-table.ts" with { type: "text" };
import processesSrcUtilsShellUtilsTs from "../pi-packages/mpi-processes/src/utils/shell-utils.ts" with { type: "text" };
import processesSrcUtilsShortenPathTs from "../pi-packages/mpi-processes/src/utils/shorten-path.ts" with { type: "text" };
import processesSrcUtilsSignalsTs from "../pi-packages/mpi-processes/src/utils/signals.ts" with { type: "text" };
import processesVendorDependenciesJs from "../pi-packages/mpi-processes/vendor/dependencies.js" with { type: "text" };
import processesVendorShLICENSE from "../pi-packages/mpi-processes/vendor/sh.LICENSE" with { type: "text" };
import promptHistoryIndex from "../pi-packages/mpi-prompt-history/index.ts" with { type: "text" };
import promptHistorySchemaJson from "../pi-packages/mpi-prompt-history/mpi-prompt-history.schema.json" with {
  type: "text",
};
import promptHistoryPackageJson from "../pi-packages/mpi-prompt-history/package.json" with {
  type: "text",
};
import promptHistoryPidLock from "../pi-packages/mpi-prompt-history/pid-lock.ts" with {
  type: "text",
};
import promptHistoryBrowser from "../pi-packages/mpi-prompt-history/prompt-history-browser.ts" with {
  type: "text",
};
import restartIndex from "../pi-packages/mpi-restart/index.ts" with { type: "text" };
import restartLaunch from "../pi-packages/mpi-restart/launch.ts" with { type: "text" };
import restartPackageJson from "../pi-packages/mpi-restart/package.json" with { type: "text" };
import sessionSyncIndex from "../pi-packages/mpi-session-sync/index.ts" with { type: "text" };
import sessionSyncPackageJson from "../pi-packages/mpi-session-sync/package.json" with {
  type: "text",
};
import skillRefsIndex from "../pi-packages/mpi-skill-refs/index.ts" with { type: "text" };
import skillRefsPackageJson from "../pi-packages/mpi-skill-refs/package.json" with { type: "text" };
import skillRefsReadme from "../pi-packages/mpi-skill-refs/README.md" with { type: "text" };
import skillRefsReadmeZh from "../pi-packages/mpi-skill-refs/README.zh.md" with { type: "text" };
import skillRefsCore from "../pi-packages/mpi-skill-refs/skill-core.ts" with { type: "text" };
import stuckGuardConfig from "../pi-packages/mpi-stuck-guard/config.ts" with { type: "text" };
import stuckGuardConfigCommand from "../pi-packages/mpi-stuck-guard/config-command.ts" with {
  type: "text",
};
import stuckGuardConfigOverlay from "../pi-packages/mpi-stuck-guard/config-overlay.ts" with {
  type: "text",
};
import stuckGuardCycleDetection from "../pi-packages/mpi-stuck-guard/cycle-detection.ts" with {
  type: "text",
};
import stuckGuardDoomLoop from "../pi-packages/mpi-stuck-guard/doom-loop.ts" with { type: "text" };
import stuckGuardIndex from "../pi-packages/mpi-stuck-guard/index.ts" with { type: "text" };
import stuckGuardSchemaJson from "../pi-packages/mpi-stuck-guard/mpi-stuck-guard.schema.json" with {
  type: "text",
};
import stuckGuardPackageJson from "../pi-packages/mpi-stuck-guard/package.json" with {
  type: "text",
};
import stuckGuardProviderPicker from "../pi-packages/mpi-stuck-guard/provider-picker.ts" with {
  type: "text",
};
import stuckGuardProviderWatchdog from "../pi-packages/mpi-stuck-guard/provider-watchdog.ts" with {
  type: "text",
};
import stuckGuardProviderWrapper from "../pi-packages/mpi-stuck-guard/provider-wrapper.ts" with {
  type: "text",
};
import stuckGuardReadme from "../pi-packages/mpi-stuck-guard/README.md" with { type: "text" };
import stuckGuardReadmeZh from "../pi-packages/mpi-stuck-guard/README.zh.md" with { type: "text" };
import stuckGuardSchemaHint from "../pi-packages/mpi-stuck-guard/schema-hint.ts" with {
  type: "text",
};
import stuckGuardSearchGuard from "../pi-packages/mpi-stuck-guard/search-guard.ts" with {
  type: "text",
};
import stuckGuardStats from "../pi-packages/mpi-stuck-guard/stats.ts" with { type: "text" };
import stuckGuardStatsOverlay from "../pi-packages/mpi-stuck-guard/stats-overlay.ts" with {
  type: "text",
};
import subagentWatchdogIndex from "../pi-packages/mpi-subagent-watchdog/index.ts" with {
  type: "text",
};
import subagentWatchdogPackageJson from "../pi-packages/mpi-subagent-watchdog/package.json" with {
  type: "text",
};
import subagentWatchdogReadme from "../pi-packages/mpi-subagent-watchdog/README.md" with {
  type: "text",
};
import subagentWatchdogReadmeZh from "../pi-packages/mpi-subagent-watchdog/README.zh.md" with {
  type: "text",
};
import swarmBlockedCloseView from "../pi-packages/mpi-swarm/blocked-close-view.ts" with { type: "text" };
import swarmBoardView from "../pi-packages/mpi-swarm/board-view.ts" with { type: "text" };
import swarmCtlBridge from "../pi-packages/mpi-swarm/ctl-bridge.ts" with { type: "text" };
import swarmHub from "../pi-packages/mpi-swarm/hub.ts" with { type: "text" };
import swarmIndex from "../pi-packages/mpi-swarm/index.ts" with { type: "text" };
import swarmPackageJson from "../pi-packages/mpi-swarm/package.json" with { type: "text" };
import swarmReadmeMd from "../pi-packages/mpi-swarm/README.md" with { type: "text" };
import swarmReadmeZhMd from "../pi-packages/mpi-swarm/README.zh.md" with { type: "text" };
import swarmStore from "../pi-packages/mpi-swarm/store.ts" with { type: "text" };
import swarmTools from "../pi-packages/mpi-swarm/tools.ts" with { type: "text" };
import swarmTypes from "../pi-packages/mpi-swarm/types.ts" with { type: "text" };
import swarmWidget from "../pi-packages/mpi-swarm/widget.ts" with { type: "text" };
import swarmWorkspace from "../pi-packages/mpi-swarm/workspace.ts" with { type: "text" };
import systemInspectEditor from "../pi-packages/mpi-system-inspect/editor.ts" with { type: "text" };
import systemInspectIndex from "../pi-packages/mpi-system-inspect/index.ts" with { type: "text" };
import systemInspectPackageJson from "../pi-packages/mpi-system-inspect/package.json" with {
  type: "text",
};
import systemInspectPrompt from "../pi-packages/mpi-system-inspect/system-prompt.ts" with {
  type: "text",
};
import systemInspectTools from "../pi-packages/mpi-system-inspect/system-tools.ts" with {
  type: "text",
};
import systemInspectTokenBreakdown from "../pi-packages/mpi-system-inspect/token-breakdown.ts" with {
  type: "text",
};
import systemInspectTokenEstimate from "../pi-packages/mpi-system-inspect/token-estimate.ts" with {
  type: "text",
};
import todoIndex from "../pi-packages/mpi-todo/index.ts" with { type: "text" };
import todoPackageJson from "../pi-packages/mpi-todo/package.json" with { type: "text" };
import todoConfig from "../pi-packages/mpi-todo/config.ts" with { type: "text" };
import todoTypes from "../pi-packages/mpi-todo/types.ts" with { type: "text" };
import todoStore from "../pi-packages/mpi-todo/store.ts" with { type: "text" };
import todoTool from "../pi-packages/mpi-todo/tool.ts" with { type: "text" };
import todoToolRender from "../pi-packages/mpi-todo/tool-render.ts" with { type: "text" };
import todoReminders from "../pi-packages/mpi-todo/reminders.ts" with { type: "text" };
import todoUi from "../pi-packages/mpi-todo/ui.ts" with { type: "text" };
import todoWidget from "../pi-packages/mpi-todo/widget.ts" with { type: "text" };
import todoPanel from "../pi-packages/mpi-todo/panel.ts" with { type: "text" };
import todoSkill from "../pi-packages/mpi-todo/skills/mpi-todo/SKILL.md" with { type: "text" };
import todoLicense from "../pi-packages/mpi-todo/LICENSE" with { type: "text" };
import todoReadme from "../pi-packages/mpi-todo/README.md" with { type: "text" };
import todoReadmeZh from "../pi-packages/mpi-todo/README.zh.md" with { type: "text" };
import toolDisplayAnsiUtils from "../pi-packages/mpi-tool-display/ansi-utils.ts" with {
  type: "text",
};
import toolDisplayBashDisplay from "../pi-packages/mpi-tool-display/bash-display.ts" with {
  type: "text",
};
import toolDisplayCompactMode from "../pi-packages/mpi-tool-display/compact-mode.ts" with {
  type: "text",
};
import toolDisplayCompactPresets from "../pi-packages/mpi-tool-display/compact-presets.ts" with {
  type: "text",
};
import toolDisplayConfig from "../pi-packages/mpi-tool-display/config.ts" with { type: "text" };
import toolDisplayConfigOverlay from "../pi-packages/mpi-tool-display/config-overlay.ts" with {
  type: "text",
};
import toolDisplayDiffPresentation from "../pi-packages/mpi-tool-display/diff-presentation.ts" with {
  type: "text",
};
import toolDisplayDiffRenderer from "../pi-packages/mpi-tool-display/diff-renderer.ts" with {
  type: "text",
};
import toolDisplayDisposable from "../pi-packages/mpi-tool-display/disposable.ts" with {
  type: "text",
};
import toolDisplayExtensionLifecycle from "../pi-packages/mpi-tool-display/extension-lifecycle.ts" with {
  type: "text",
};
import toolDisplayIndex from "../pi-packages/mpi-tool-display/index.ts" with { type: "text" };
import toolDisplayLineWidthSafety from "../pi-packages/mpi-tool-display/line-width-safety.ts" with {
  type: "text",
};
import toolDisplayPackageJson from "../pi-packages/mpi-tool-display/package.json" with {
  type: "text",
};
import toolDisplayPendingDiffPreview from "../pi-packages/mpi-tool-display/pending-diff-preview.ts" with {
  type: "text",
};
import toolDisplayReadme from "../pi-packages/mpi-tool-display/README.md" with { type: "text" };
import toolDisplayReadmeZh from "../pi-packages/mpi-tool-display/README.zh.md" with {
  type: "text",
};
import toolDisplayRenderUtils from "../pi-packages/mpi-tool-display/render-utils.ts" with {
  type: "text",
};
import toolDisplayThirdPartyNotices from "../pi-packages/mpi-tool-display/THIRD_PARTY_NOTICES.md" with {
  type: "text",
};
import toolDisplayThinkingLabel from "../pi-packages/mpi-tool-display/thinking-label.ts" with {
  type: "text",
};
import toolDisplayToolCallRenderer from "../pi-packages/mpi-tool-display/tool-call-renderer.ts" with {
  type: "text",
};
import toolDisplayToolSummaries from "../pi-packages/mpi-tool-display/tool-summaries.ts" with {
  type: "text",
};
import toolDisplayTypes from "../pi-packages/mpi-tool-display/types.ts" with { type: "text" };
import toolDisplayWriteDisplayUtils from "../pi-packages/mpi-tool-display/write-display-utils.ts" with {
  type: "text",
};
import toolToggleIndex from "../pi-packages/mpi-tool-toggle/index.ts" with { type: "text" };
import toolToggleSchemaJson from "../pi-packages/mpi-tool-toggle/mpi-tool-toggle.schema.json" with {
  type: "text",
};
import toolTogglePackageJson from "../pi-packages/mpi-tool-toggle/package.json" with {
  type: "text",
};
import toolToggleSkillMd from "../pi-packages/mpi-tool-toggle/skills/mpi-tool-toggle/SKILL.md" with {
  type: "text",
};
import toolToggleCore from "../pi-packages/mpi-tool-toggle/tool-toggle-core.ts" with {
  type: "text",
};
import toolToggleOverlay from "../pi-packages/mpi-tool-toggle/tool-toggle-overlay.ts" with {
  type: "text",
};
import tpsConfig from "../pi-packages/mpi-tps/config.ts" with { type: "text" };
import tpsConfigOverlay from "../pi-packages/mpi-tps/config-overlay.ts" with { type: "text" };
import tpsIndex from "../pi-packages/mpi-tps/index.ts" with { type: "text" };
import tpsSchemaJson from "../pi-packages/mpi-tps/mpi-tps.schema.json" with { type: "text" };
import tpsPackageJson from "../pi-packages/mpi-tps/package.json" with { type: "text" };
import transcriptCacheMiss from "../pi-packages/mpi-transcript/cache-miss.ts" with { type: "text" };
import transcriptConfig from "../pi-packages/mpi-transcript/config.ts" with { type: "text" };
import transcriptConfigOverlay from "../pi-packages/mpi-transcript/config-overlay.ts" with {
  type: "text",
};
import transcriptEditor from "../pi-packages/mpi-transcript/editor.ts" with { type: "text" };
import transcriptIndex from "../pi-packages/mpi-transcript/index.ts" with { type: "text" };
import transcriptSchemaJson from "../pi-packages/mpi-transcript/mpi-transcript.schema.json" with {
  type: "text",
};
import transcriptPackageJson from "../pi-packages/mpi-transcript/package.json" with {
  type: "text",
};
import workingTimerIndex from "../pi-packages/mpi-working-timer/index.ts" with { type: "text" };
import workingTimerPackageJson from "../pi-packages/mpi-working-timer/package.json" with {
  type: "text",
};
import photonWasmPath from "../vendor/pi/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" with {
  type: "file",
};
import packageChangelog from "../vendor/pi/packages/coding-agent/CHANGELOG.md" with {
  type: "text",
};
import packageJson from "../vendor/pi/packages/coding-agent/package.json" with { type: "json" };
import packageReadme from "../vendor/pi/packages/coding-agent/README.md" with { type: "text" };
import exportTemplateCss from "../vendor/pi/packages/coding-agent/src/core/export-html/template.css" with {
  type: "text",
};
import exportTemplateHtml from "../vendor/pi/packages/coding-agent/src/core/export-html/template.html" with {
  type: "text",
};
import exportTemplateJs from "../vendor/pi/packages/coding-agent/src/core/export-html/template.js" with {
  type: "text",
};
import exportVendorHighlight from "../vendor/pi/packages/coding-agent/src/core/export-html/vendor/highlight.min.js" with {
  type: "text",
};
import exportVendorMarked from "../vendor/pi/packages/coding-agent/src/core/export-html/vendor/marked.min.js" with {
  type: "text",
};
import exportVendorMarkedCjk from "../vendor/pi/packages/coding-agent/src/core/export-html/vendor/marked-cjk-friendly.min.js" with {
  type: "text",
};
import clankolasImagePath from "../vendor/pi/packages/coding-agent/src/modes/interactive/assets/clankolas.png" with {
  type: "file",
};
import darkTheme from "../vendor/pi/packages/coding-agent/src/modes/interactive/theme/dark.json" with {
  type: "json",
};
import lightTheme from "../vendor/pi/packages/coding-agent/src/modes/interactive/theme/light.json" with {
  type: "json",
};
import darwinArm64Helper from "../vendor/pi/packages/tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node" with {
  type: "file",
};
import darwinX64Helper from "../vendor/pi/packages/tui/native/darwin/prebuilds/darwin-x64/darwin-platform.node" with {
  type: "file",
};
import linuxArm64Helper from "../vendor/pi/packages/tui/native/linux/prebuilds/linux-arm64/linux-platform-x11.node" with {
  type: "file",
};
import linuxX64Helper from "../vendor/pi/packages/tui/native/linux/prebuilds/linux-x64/linux-platform-x11.node" with {
  type: "file",
};
import win32Arm64Helper from "../vendor/pi/packages/tui/native/win32/prebuilds/win32-arm64/win32-platform.node" with {
  type: "file",
};
import win32X64Helper from "../vendor/pi/packages/tui/native/win32/prebuilds/win32-x64/win32-platform.node" with {
  type: "file",
};
import { ensurePackageExtensions } from "./ensure-package-extensions.js";
import { installMixcodeDocs, materializeBinaryRuntimeAssets } from "./fork-binary-assets.js";
import { codingAgentDocs, forkDocs } from "./fork-docs.generated.js";
import { forkExamples } from "./fork-examples.generated.js";

// Fast-path lightweight MixCode CLI subcommands (`status`, `ctl`) before extracting
// embedded runtime assets or loading the full coding-agent bundle. These subcommands
// only inspect `<agentDir>/mixcode-pi/instances/<host>/` and speak over a Unix socket.
function isFastMixcodeCliSubcommand(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return false;
    if (arg === "--agent-dir") {
      i++;
      continue;
    }
    return arg === "status" || arg === "ctl";
  }
  return false;
}

async function tryFastMixcodeCliSubcommand(): Promise<boolean> {
  const rawCliArgs = process.argv.slice(2);
  if (!isFastMixcodeCliSubcommand(rawCliArgs)) return false;
  const { applyAgentDirArg } = await import(
    "../vendor/pi/packages/coding-agent/src/cli/agent-dir-arg.ts"
  );
  const { handleMixcodeCliSubcommand } = await import(
    "../vendor/pi/packages/coding-agent/src/cli/mixcode/subcommands.ts"
  );
  const agentDirArg = applyAgentDirArg(rawCliArgs);
  if (agentDirArg.kind === "error") {
    console.error(`Error: ${agentDirArg.message}`);
    process.exitCode = 1;
    return true;
  }
  return await handleMixcodeCliSubcommand(agentDirArg.args);
}

if (!(await tryFastMixcodeCliSubcommand())) {
  // Keep large extracted assets in the user cache on Linux, not the shared system tmp.
  const xdgCacheHome = process.env.XDG_CACHE_HOME;
  const runtimeBase =
    process.platform === "linux"
      ? path.join(
          xdgCacheHome && path.isAbsolute(xdgCacheHome)
            ? xdgCacheHome
            : path.join(os.homedir(), ".cache"),
          "mpi",
          "tmp",
        )
      : os.tmpdir();
  if (process.platform === "linux") fs.mkdirSync(runtimeBase, { recursive: true, mode: 0o700 });

  // Sync mkdtemp/rm for process-exit cleanup (no async allowed on exit handlers).
  const runtimeDir = fs.mkdtempSync(path.join(runtimeBase, "mixcode-pi-"));

  function cleanup() {
    try {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup only.
    }
  }
  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  await materializeBinaryRuntimeAssets(runtimeDir, {
    darkTheme,
    lightTheme,
    exportTemplateCss,
    exportTemplateHtml,
    exportTemplateJs,
    exportVendorMarked,
    exportVendorMarkedCjk,
    exportVendorHighlight,
    interactiveAssets: { "clankolas.png": clankolasImagePath },
    photonWasmPath,
    nativePlatformHelpers: {
      "darwin/prebuilds/darwin-arm64/darwin-platform.node": darwinArm64Helper,
      "darwin/prebuilds/darwin-x64/darwin-platform.node": darwinX64Helper,
      "linux/prebuilds/linux-arm64/linux-platform-x11.node": linuxArm64Helper,
      "linux/prebuilds/linux-x64/linux-platform-x11.node": linuxX64Helper,
      "win32/prebuilds/win32-arm64/win32-platform.node": win32Arm64Helper,
      "win32/prebuilds/win32-x64/win32-platform.node": win32X64Helper,
    },
    packageJson,
    packageReadme,
    packageChangelog,
    forkDocs,
    codingAgentDocs,
    forkExamples,
    builtinPackages: {
      "mpi-ask-user-question": {
        "index.ts": askUserIndex,
        "config.ts": askUserConfig,
        "config-overlay.ts": askUserConfigOverlay,
        "mpi-ask-user-question.schema.json": askUserSchemaJson,
        "skills/mpi-ask-user-question/SKILL.md": askUserSkillMd,
        "types.ts": askUserTypes,
        "state.ts": askUserState,
        "dialog.ts": askUserDialog,
        "transcript.ts": askUserTranscript,
        "package.json": askUserPackageJson,
        "README.md": askUserReadmeMd,
        "README.zh.md": askUserReadmeZhMd,
      },
      "mpi-codex-relay": {
        "index.ts": codexRelayIndex,
        "package.json": codexRelayPackageJson,
        "README.md": codexRelayReadme,
        "README.zh.md": codexRelayReadmeZh,
        "vendor/smol-toml.js": codexRelayToml,
        "vendor/smol-toml.d.ts": codexRelayTomlTypes,
        "vendor/SMOL-TOML-LICENSE": codexRelayTomlLicense,
        "vendor/SMOL-TOML-NOTICE": codexRelayTomlNotice,
      },
      "mpi-diff-viewer": {
        "index.ts": diffViewerIndex,
        "session-diff.ts": diffViewerSessionDiff,
        "diff-viewer.ts": diffViewerComponent,
        "review.ts": diffViewerReview,
        "package.json": diffViewerPackageJson,
      },
      "mpi-transcript": {
        "index.ts": transcriptIndex,
        "cache-miss.ts": transcriptCacheMiss,
        "config.ts": transcriptConfig,
        "editor.ts": transcriptEditor,
        "config-overlay.ts": transcriptConfigOverlay,
        "mpi-transcript.schema.json": transcriptSchemaJson,
        "package.json": transcriptPackageJson,
      },
      "mpi-command-router": {
        "index.ts": commandRouterIndex,
        "config.ts": commandRouterConfig,
        "router.ts": commandRouterRouter,
        "mpi-command-router.schema.json": commandRouterSchema,
        "skills/mpi-command-router/SKILL.md": commandRouterSkill,
        "package.json": commandRouterPackageJson,
        "README.md": commandRouterReadme,
        "README.zh.md": commandRouterReadmeZh,
      },
      "mpi-fzf": {
        "index.ts": fzfIndex,
        "package.json": fzfPackageJson,
      },
      "mpi-bash": {
        "index.ts": bashIndex,
        "exec.ts": bashExec,
        "widget.ts": bashWidget,
        "bash-logs.ts": bashLogs,
        "log-view.ts": bashLogView,
        "heartbeat.ts": bashHeartbeat,
        "tool-display-config.ts": bashToolDisplayConfig,
        "package.json": bashPackageJson,
      },
      "mpi-todo": {
        "index.ts": todoIndex,
        "package.json": todoPackageJson,
        "config.ts": todoConfig,
        "types.ts": todoTypes,
        "store.ts": todoStore,
        "tool.ts": todoTool,
        "tool-render.ts": todoToolRender,
        "reminders.ts": todoReminders,
        "ui.ts": todoUi,
        "widget.ts": todoWidget,
        "panel.ts": todoPanel,
        "skills/mpi-todo/SKILL.md": todoSkill,
        "LICENSE": todoLicense,
        "README.md": todoReadme,
        "README.zh.md": todoReadmeZh,
      },
      "mpi-tool-display": {
        "index.ts": toolDisplayIndex,
        "package.json": toolDisplayPackageJson,
        "config.ts": toolDisplayConfig,
        "config-overlay.ts": toolDisplayConfigOverlay,
        "types.ts": toolDisplayTypes,
        "ansi-utils.ts": toolDisplayAnsiUtils,
        "render-utils.ts": toolDisplayRenderUtils,
        "diff-presentation.ts": toolDisplayDiffPresentation,
        "line-width-safety.ts": toolDisplayLineWidthSafety,
        "write-display-utils.ts": toolDisplayWriteDisplayUtils,
        "pending-diff-preview.ts": toolDisplayPendingDiffPreview,
        "diff-renderer.ts": toolDisplayDiffRenderer,
        "bash-display.ts": toolDisplayBashDisplay,
        "compact-mode.ts": toolDisplayCompactMode,
        "compact-presets.ts": toolDisplayCompactPresets,
        "disposable.ts": toolDisplayDisposable,
        "tool-summaries.ts": toolDisplayToolSummaries,
        "thinking-label.ts": toolDisplayThinkingLabel,
        "extension-lifecycle.ts": toolDisplayExtensionLifecycle,
        "tool-call-renderer.ts": toolDisplayToolCallRenderer,
        "README.md": toolDisplayReadme,
        "README.zh.md": toolDisplayReadmeZh,
        "THIRD_PARTY_NOTICES.md": toolDisplayThirdPartyNotices,
      },
      "mpi-herdr-report": {
        "index.ts": herdrReportIndex,
        "package.json": herdrReportPackageJson,
      },
      "mpi-cron": {
        "index.ts": cronIndex,
        "loop-command.ts": cronLoopCommand,
        "loop-helpers.ts": cronLoopHelpers,
        "cron-engine.ts": cronCronEngine,
        "gate.ts": cronGate,
        "storage.ts": cronStorage,
        "hub.ts": cronHub,
        "types.ts": cronTypes,
        "tool.ts": cronTool,
        "cron-widget.ts": cronCronWidget,
        "cron-management-view.ts": cronCronManagementView,
        "package.json": cronPackageJson,
      },
      "mpi-processes": {
        "extensions/processes/client.ts": processesExtensionsProcessesClientTs,
        "extensions/processes/commands/index.ts": processesExtensionsProcessesCommandsIndexTs,
        "extensions/processes/commands/overview.ts": processesExtensionsProcessesCommandsOverviewTs,
        "extensions/processes/components/notification-message.ts": processesExtensionsProcessesComponentsNotificationMessageTs,
        "extensions/processes/components/overview-component.ts": processesExtensionsProcessesComponentsOverviewComponentTs,
        "extensions/processes/components/overview-panel.ts": processesExtensionsProcessesComponentsOverviewPanelTs,
        "extensions/processes/components/stopped-notice-message.ts": processesExtensionsProcessesComponentsStoppedNoticeMessageTs,
        "extensions/processes/config/defaults.ts": processesExtensionsProcessesConfigDefaultsTs,
        "extensions/processes/config/index.ts": processesExtensionsProcessesConfigIndexTs,
        "extensions/processes/config/loader.ts": processesExtensionsProcessesConfigLoaderTs,
        "extensions/processes/config/migrations/000-import-legacy-process-config.ts": processesExtensionsProcessesConfigMigrations000ImportLegacyProcessConfigTs,
        "extensions/processes/config/migrations/001-v0-9-4-to-v0-10-0-config.ts": processesExtensionsProcessesConfigMigrations001V094ToV0100ConfigTs,
        "extensions/processes/config/migrations/002-stamp-config-version.ts": processesExtensionsProcessesConfigMigrations002StampConfigVersionTs,
        "extensions/processes/config/migrations/index.ts": processesExtensionsProcessesConfigMigrationsIndexTs,
        "extensions/processes/config/schema.ts": processesExtensionsProcessesConfigSchemaTs,
        "extensions/processes/config/types.ts": processesExtensionsProcessesConfigTypesTs,
        "extensions/processes/constants.ts": processesExtensionsProcessesConstantsTs,
        "extensions/processes-dock/client.ts": processesExtensionsProcessesDockClientTs,
        "extensions/processes-dock/components/log-dock-component.ts": processesExtensionsProcessesDockComponentsLogDockComponentTs,
        "extensions/processes-dock/dock-state.ts": processesExtensionsProcessesDockDockStateTs,
        "extensions/processes-dock/logs-client.ts": processesExtensionsProcessesDockLogsClientTs,
        "extensions/processes-dock/widget/setup.ts": processesExtensionsProcessesDockWidgetSetupTs,
        "extensions/processes-dock/widget/status.ts": processesExtensionsProcessesDockWidgetStatusTs,
        "extensions/processes-dock/widget/types.ts": processesExtensionsProcessesDockWidgetTypesTs,
        "extensions/processes/handlers/commands.ts": processesExtensionsProcessesHandlersCommandsTs,
        "extensions/processes/handlers/kill-process.ts": processesExtensionsProcessesHandlersKillProcessTs,
        "extensions/processes/handlers/notifications.ts": processesExtensionsProcessesHandlersNotificationsTs,
        "extensions/processes/handlers/requests.ts": processesExtensionsProcessesHandlersRequestsTs,
        "extensions/processes/handlers/subscriptions.ts": processesExtensionsProcessesHandlersSubscriptionsTs,
        "extensions/processes/hooks/background-blocker.ts": processesExtensionsProcessesHooksBackgroundBlockerTs,
        "extensions/processes/hooks/cleanup.ts": processesExtensionsProcessesHooksCleanupTs,
        "extensions/processes/hooks/event-bridge.ts": processesExtensionsProcessesHooksEventBridgeTs,
        "extensions/processes/hooks/stopped-notice.ts": processesExtensionsProcessesHooksStoppedNoticeTs,
        "extensions/processes/i18n/index.ts": processesExtensionsProcessesI18nIndexTs,
        "extensions/processes/i18n/messages.ts": processesExtensionsProcessesI18nMessagesTs,
        "extensions/processes/i18n/translator.ts": processesExtensionsProcessesI18nTranslatorTs,
        "extensions/processes/index.ts": processesExtensionsProcessesIndexTs,
        "extensions/processes-logs/client.ts": processesExtensionsProcessesLogsClientTs,
        "extensions/processes-logs/commands/logs.ts": processesExtensionsProcessesLogsCommandsLogsTs,
        "extensions/processes-logs/components/log-file-viewer.ts": processesExtensionsProcessesLogsComponentsLogFileViewerTs,
        "extensions/processes-logs/components/log-overlay-component.ts": processesExtensionsProcessesLogsComponentsLogOverlayComponentTs,
        "extensions/processes-logs/logs-client.ts": processesExtensionsProcessesLogsLogsClientTs,
        "extensions/processes/message-renderer.ts": processesExtensionsProcessesMessageRendererTs,
        "extensions/processes/notifications/classify.ts": processesExtensionsProcessesNotificationsClassifyTs,
        "extensions/processes/notification-sender.ts": processesExtensionsProcessesNotificationSenderTs,
        "extensions/processes/notifications/log-matchers.ts": processesExtensionsProcessesNotificationsLogMatchersTs,
        "extensions/processes/notifications/registry.ts": processesExtensionsProcessesNotificationsRegistryTs,
        "extensions/processes/notifications/render-content.ts": processesExtensionsProcessesNotificationsRenderContentTs,
        "extensions/processes/notifications/service.ts": processesExtensionsProcessesNotificationsServiceTs,
        "extensions/processes/notifications/types.ts": processesExtensionsProcessesNotificationsTypesTs,
        "extensions/processes/settings/index.ts": processesExtensionsProcessesSettingsIndexTs,
        "extensions/processes/tools/clear/index.ts": processesExtensionsProcessesToolsClearIndexTs,
        "extensions/processes/tools/clear/render.ts": processesExtensionsProcessesToolsClearRenderTs,
        "extensions/processes/tools/components/index.ts": processesExtensionsProcessesToolsComponentsIndexTs,
        "extensions/processes/tools/components/process-action-header.ts": processesExtensionsProcessesToolsComponentsProcessActionHeaderTs,
        "extensions/processes/tools/components/process-action-title.ts": processesExtensionsProcessesToolsComponentsProcessActionTitleTs,
        "extensions/processes/tools/components/tool-layout.ts": processesExtensionsProcessesToolsComponentsToolLayoutTs,
        "extensions/processes/tools/components/watch.ts": processesExtensionsProcessesToolsComponentsWatchTs,
        "extensions/processes/tools/index.ts": processesExtensionsProcessesToolsIndexTs,
        "extensions/processes/tools/list/index.ts": processesExtensionsProcessesToolsListIndexTs,
        "extensions/processes/tools/list/render.ts": processesExtensionsProcessesToolsListRenderTs,
        "extensions/processes/tools/notify.ts": processesExtensionsProcessesToolsNotifyTs,
        "extensions/processes/tools/output/index.ts": processesExtensionsProcessesToolsOutputIndexTs,
        "extensions/processes/tools/output/render.ts": processesExtensionsProcessesToolsOutputRenderTs,
        "extensions/processes/tools/schema.ts": processesExtensionsProcessesToolsSchemaTs,
        "extensions/processes/tools/start/index.ts": processesExtensionsProcessesToolsStartIndexTs,
        "extensions/processes/tools/start/render.ts": processesExtensionsProcessesToolsStartRenderTs,
        "extensions/processes/tools/start/session-env.ts": processesExtensionsProcessesToolsStartSessionEnvTs,
        "extensions/processes/tools/stop/index.ts": processesExtensionsProcessesToolsStopIndexTs,
        "extensions/processes/tools/stop/render.ts": processesExtensionsProcessesToolsStopRenderTs,
        "extensions/processes/tools/update/index.ts": processesExtensionsProcessesToolsUpdateIndexTs,
        "extensions/processes/tools/update/render.ts": processesExtensionsProcessesToolsUpdateRenderTs,
        "extensions/processes/tools/utils.ts": processesExtensionsProcessesToolsUtilsTs,
        "extensions/processes/tools/watch-format.ts": processesExtensionsProcessesToolsWatchFormatTs,
        "extensions/processes/tools/write/index.ts": processesExtensionsProcessesToolsWriteIndexTs,
        "extensions/processes/tools/write/render.ts": processesExtensionsProcessesToolsWriteRenderTs,
        "extensions/shared/display-text.ts": processesExtensionsSharedDisplayTextTs,
        "extensions/shared/line-buffer.ts": processesExtensionsSharedLineBufferTs,
        "extensions/shared/log-line.ts": processesExtensionsSharedLogLineTs,
        "extensions/shared/process-tabs.ts": processesExtensionsSharedProcessTabsTs,
        "extensions/shared/protocol/broadcasts.ts": processesExtensionsSharedProtocolBroadcastsTs,
        "extensions/shared/protocol/channels.ts": processesExtensionsSharedProtocolChannelsTs,
        "extensions/shared/protocol/commands.ts": processesExtensionsSharedProtocolCommandsTs,
        "extensions/shared/protocol/index.ts": processesExtensionsSharedProtocolIndexTs,
        "extensions/shared/protocol/logs.ts": processesExtensionsSharedProtocolLogsTs,
        "extensions/shared/protocol/notifications.ts": processesExtensionsSharedProtocolNotificationsTs,
        "extensions/shared/protocol/requests.ts": processesExtensionsSharedProtocolRequestsTs,
        "extensions/shared/shortcut-hints.ts": processesExtensionsSharedShortcutHintsTs,
        "extensions/shared/shortcuts-overlay.ts": processesExtensionsSharedShortcutsOverlayTs,
        "extensions/shared/ui.ts": processesExtensionsSharedUiTs,
        "extensions/shared/wrap.ts": processesExtensionsSharedWrapTs,
        "index.ts": processesIndexTs,
        "LICENSE": processesLICENSE,
        "package.json": processesPackageJson,
        "skills/mpi-processes/SKILL.md": processesSkillsMpiProcessesSKILLMd,
        "src/manager/index.ts": processesSrcManagerIndexTs,
        "src/manager/internal-types.ts": processesSrcManagerInternalTypesTs,
        "src/manager/limits.ts": processesSrcManagerLimitsTs,
        "src/manager/process-log-store.ts": processesSrcManagerProcessLogStoreTs,
        "src/manager/process-log-writer.ts": processesSrcManagerProcessLogWriterTs,
        "src/manager/process-output.ts": processesSrcManagerProcessOutputTs,
        "src/manager/process-registry.ts": processesSrcManagerProcessRegistryTs,
        "src/manager/process-runtime-controller.ts": processesSrcManagerProcessRuntimeControllerTs,
        "src/types.ts": processesSrcTypesTs,
        "src/utils/ansi.ts": processesSrcUtilsAnsiTs,
        "src/utils/buffer.ts": processesSrcUtilsBufferTs,
        "src/utils/command-executor.ts": processesSrcUtilsCommandExecutorTs,
        "src/utils/format.ts": processesSrcUtilsFormatTs,
        "src/utils/index.ts": processesSrcUtilsIndexTs,
        "src/utils/match-line.ts": processesSrcUtilsMatchLineTs,
        "src/utils/platform.ts": processesSrcUtilsPlatformTs,
        "src/utils/process-group.ts": processesSrcUtilsProcessGroupTs,
        "src/utils/process-table.ts": processesSrcUtilsProcessTableTs,
        "src/utils/shell-utils.ts": processesSrcUtilsShellUtilsTs,
        "src/utils/shorten-path.ts": processesSrcUtilsShortenPathTs,
        "src/utils/signals.ts": processesSrcUtilsSignalsTs,
        "vendor/dependencies.js": processesVendorDependenciesJs,
        "vendor/sh.LICENSE": processesVendorShLICENSE,
      },
      "mpi-prompt-history": {
        "index.ts": promptHistoryIndex,
        "prompt-history-browser.ts": promptHistoryBrowser,
        "history-store.ts": promptHistoryStore,
        "pid-lock.ts": promptHistoryPidLock,
        "config-ui.ts": promptHistoryConfigUi,
        "mpi-prompt-history.schema.json": promptHistorySchemaJson,
        "package.json": promptHistoryPackageJson,
      },
      "mpi-skill-refs": {
        "index.ts": skillRefsIndex,
        "skill-core.ts": skillRefsCore,
        "package.json": skillRefsPackageJson,
        "README.md": skillRefsReadme,
        "README.zh.md": skillRefsReadmeZh,
      },
      "mpi-stuck-guard": {
        "index.ts": stuckGuardIndex,
        "doom-loop.ts": stuckGuardDoomLoop,
        "cycle-detection.ts": stuckGuardCycleDetection,
        "README.md": stuckGuardReadme,
        "README.zh.md": stuckGuardReadmeZh,
        "search-guard.ts": stuckGuardSearchGuard,
        "provider-watchdog.ts": stuckGuardProviderWatchdog,
        "provider-wrapper.ts": stuckGuardProviderWrapper,
        "config.ts": stuckGuardConfig,
        "config-command.ts": stuckGuardConfigCommand,
        "config-overlay.ts": stuckGuardConfigOverlay,
        "provider-picker.ts": stuckGuardProviderPicker,
        "stats.ts": stuckGuardStats,
        "stats-overlay.ts": stuckGuardStatsOverlay,
        "mpi-stuck-guard.schema.json": stuckGuardSchemaJson,
        "schema-hint.ts": stuckGuardSchemaHint,
        "package.json": stuckGuardPackageJson,
      },
      "mpi-subagent-watchdog": {
        "index.ts": subagentWatchdogIndex,
        "package.json": subagentWatchdogPackageJson,
        "README.md": subagentWatchdogReadme,
        "README.zh.md": subagentWatchdogReadmeZh,
      },
      "mpi-batch-skill": {
        "index.ts": mpiBatchIndex,
        "package.json": mpiBatchPackageJson,
        "skills/mpi-batch/SKILL.md": mpiBatchSkillMd,
        "skills/mpi-batch/references/mixcode-batch.d.ts": mpiBatchTsReference,
        "skills/mpi-batch/references/mixcode-batch.d.lua": mpiBatchLuaReference,
        "README.md": mpiBatchReadmeMd,
        "README.zh.md": mpiBatchReadmeZhMd,
      },
      "mpi-ctl": {
        "index.ts": mpiCtlIndex,
        "tab-refs-core.ts": mpiCtlTabRefsCore,
        "package.json": mpiCtlPackageJson,
        "skills/mpi-ctl/SKILL.md": mpiCtlSkillMd,
        "README.md": mpiCtlReadmeMd,
        "README.zh.md": mpiCtlReadmeZhMd,
      },
      "mpi-goal": {
        "index.ts": mpiGoal_index_ts,
        "package.json": mpiGoal_package_json,
        "src/app.ts": mpiGoal_src_app_ts,
        "src/shell.ts": mpiGoal_src_shell_ts,
        "src/session-gate.ts": mpiGoal_src_session_gate_ts,
        "src/domain/active-time.ts": mpiGoal_src_domain_active_time_ts,
        "src/domain/session-scope.ts": mpiGoal_src_domain_session_scope_ts,
        "src/domain/budget.ts": mpiGoal_src_domain_budget_ts,
        "src/domain/completion-gate.ts": mpiGoal_src_domain_completion_gate_ts,
        "src/domain/constants.ts": mpiGoal_src_domain_constants_ts,
        "src/domain/floor-steering.ts": mpiGoal_src_domain_floor_steering_ts,
        "src/domain/floor.ts": mpiGoal_src_domain_floor_ts,
        "src/domain/format.ts": mpiGoal_src_domain_format_ts,
        "src/domain/goal-intent.ts": mpiGoal_src_domain_goal_intent_ts,
        "src/domain/telemetry.ts": mpiGoal_src_domain_telemetry_ts,
        "src/domain/types.ts": mpiGoal_src_domain_types_ts,
        "src/persistence/goal-store.ts": mpiGoal_src_persistence_goal_store_ts,
        "src/persistence/queue-store.ts": mpiGoal_src_persistence_queue_store_ts,
        "src/queue/block-parser.ts": mpiGoal_src_queue_block_parser_ts,
        "src/queue/steering.ts": mpiGoal_src_queue_steering_ts,
        "src/runtime/context-reset.ts": mpiGoal_src_runtime_context_reset_ts,
        "src/runtime/continuation-ticket.ts": mpiGoal_src_runtime_continuation_ticket_ts,
        "src/runtime/continuation.ts": mpiGoal_src_runtime_continuation_ts,
        "src/runtime/lifecycle.ts": mpiGoal_src_runtime_lifecycle_ts,
        "src/runtime/post-completion.ts": mpiGoal_src_runtime_post_completion_ts,
        "src/runtime/prompts.ts": mpiGoal_src_runtime_prompts_ts,
        "src/runtime/terminal-workflow.ts": mpiGoal_src_runtime_terminal_workflow_ts,
        "src/surface/command/register.ts": mpiGoal_src_surface_command_register_ts,
        "src/surface/tools/dynamic.ts": mpiGoal_src_surface_tools_dynamic_ts,
        "src/surface/tools/goal-tools.ts": mpiGoal_src_surface_tools_goal_tools_ts,
        "src/surface/tools/names.ts": mpiGoal_src_surface_tools_names_ts,
        "src/surface/tools/output-schemas.ts": mpiGoal_src_surface_tools_output_schemas_ts,
        "src/surface/tools/queue-tools.ts": mpiGoal_src_surface_tools_queue_tools_ts,
        "src/surface/tools/results.ts": mpiGoal_src_surface_tools_results_ts,
        "src/surface/tools/schemas.ts": mpiGoal_src_surface_tools_schemas_ts,
        "src/surface/ui/goal-overlay.ts": mpiGoal_src_surface_ui_goal_overlay_ts,
        "src/surface/ui/notify.ts": mpiGoal_src_surface_ui_notify_ts,
        "src/surface/ui/widget.ts": mpiGoal_src_surface_ui_widget_ts,
        "src/templates/discover.ts": mpiGoal_src_templates_discover_ts,
      },
      "mpi-permission": {
        "index.ts": permissionIndex,
        "permission-core.ts": permissionCore,
        "bash-policy.ts": permissionBashPolicy,
        "permission-overlay.ts": permissionOverlay,
        "package.json": permissionPackageJson,
        "mpi-permission.schema.json": permissionSchemaJson,
        "vendor/unbash.js": permissionUnbashJs,
        "vendor/unbash.d.ts": permissionUnbashDts,
        "vendor/unbash-types.d.ts": permissionUnbashTypesDts,
        "vendor/UNBASH-LICENSE": permissionUnbashLicense,
        "vendor/UNBASH-NOTICE": permissionUnbashNotice,
        "skills/mpi-permission/SKILL.md": permissionSkillMd,
        "README.md": permissionReadmeMd,
        "README.zh.md": permissionReadmeZhMd,
      },
      "mpi-bg-compact": {
        "index.ts": bgCompactIndex,
        "config.ts": bgCompactConfig,
        "skills/mpi-bg-compact/SKILL.md": bgCompactSkill,
        "summary.ts": bgCompactSummary,
        "details.ts": bgCompactDetails,
        "package.json": bgCompactPackageJson,
      },
      "mpi-auto-rename": {
        "index.ts": autoRenameIndex,
        "config.ts": autoRenameConfig,
        "config-overlay.ts": autoRenameConfigOverlay,
        "package.json": autoRenamePackageJson,
        "mpi-auto-rename.schema.json": autoRenameSchemaJson,
      },
      "mpi-model-attach": {
        "index.ts": modelAttachIndex,
        "model-attach-core.ts": modelAttachCore,
        "model-attach-loader.ts": modelAttachLoader,
        "package.json": modelAttachPackageJson,
        "mpi-model-attach.schema.json": modelAttachSchemaJson,
      },
      "mpi-tool-toggle": {
        "index.ts": toolToggleIndex,
        "tool-toggle-core.ts": toolToggleCore,
        "tool-toggle-overlay.ts": toolToggleOverlay,
        "package.json": toolTogglePackageJson,
        "mpi-tool-toggle.schema.json": toolToggleSchemaJson,
        "skills/mpi-tool-toggle/SKILL.md": toolToggleSkillMd,
      },
      "mpi-working-timer": {
        "index.ts": workingTimerIndex,
        "package.json": workingTimerPackageJson,
      },
      "mpi-restart": {
        "index.ts": restartIndex,
        "launch.ts": restartLaunch,
        "package.json": restartPackageJson,
      },
      "mpi-session-sync": {
        "index.ts": sessionSyncIndex,
        "package.json": sessionSyncPackageJson,
      },
      "mpi-swarm": {
        "index.ts": swarmIndex,
        "types.ts": swarmTypes,
        "store.ts": swarmStore,
        "workspace.ts": swarmWorkspace,
        "ctl-bridge.ts": swarmCtlBridge,
        "hub.ts": swarmHub,
        "tools.ts": swarmTools,
        "widget.ts": swarmWidget,
        "blocked-close-view.ts": swarmBlockedCloseView,
        "board-view.ts": swarmBoardView,
        "package.json": swarmPackageJson,
        "README.md": swarmReadmeMd,
        "README.zh.md": swarmReadmeZhMd,
      },
      "mpi-system-inspect": {
        "index.ts": systemInspectIndex,
        "editor.ts": systemInspectEditor,
        "system-prompt.ts": systemInspectPrompt,
        "system-tools.ts": systemInspectTools,
        "token-breakdown.ts": systemInspectTokenBreakdown,
        "token-estimate.ts": systemInspectTokenEstimate,
        "package.json": systemInspectPackageJson,
      },
      "mpi-tps": {
        "index.ts": tpsIndex,
        "config.ts": tpsConfig,
        "config-overlay.ts": tpsConfigOverlay,
        "package.json": tpsPackageJson,
        "mpi-tps.schema.json": tpsSchemaJson,
      },
    },
  });

  process.env.PI_PACKAGE_DIR = runtimeDir;
  const { getAgentDir } = await import("../vendor/pi/packages/coding-agent/src/config.ts");
  const agentDir = getAgentDir();
  await installMixcodeDocs(agentDir, forkDocs);

  ensurePackageExtensions(runtimeDir, { agentDir });
  await import("../vendor/pi/packages/coding-agent/dist/bun/cli.js");
}

import type { Path, Plugin, ServerAPI } from "@signalk/server-api";
import { ALARM_STATE } from "./alarmState";
import {
  clearSendTestMessage,
  configSchema,
  configUiSchema,
  defaultConfig,
  persistModemId,
  PluginConfig,
} from "./config";
import { TeltonikaClient } from "./teltonika/client";
import { RateLimiter } from "./rateLimiter";
import { SmsSender } from "./smsSender";
import { NotificationTracker } from "./notificationTracker";
import { loadCachedModemStatus, saveCachedModemStatus } from "./modemCache";
import { chooseDefaultModemId } from "./modemSelection";
import { applyLengthLimit, formatNotificationText } from "./messageFormat";

const NOTIFICATIONS_PREFIX = "notifications.";

function stripNotificationsPrefix(path: string): string {
  return path.startsWith(NOTIFICATIONS_PREFIX) ? path.slice(NOTIFICATIONS_PREFIX.length) : path;
}

function isNotificationValue(value: unknown): value is { state: ALARM_STATE; message?: string; location?: unknown } {
  return typeof value === "object" && value !== null && "state" in value;
}

export function createPlugin(app: ServerAPI): Plugin {
  let cachedModemStatus = loadCachedModemStatus(app);
  let unsubscribe: (() => void) | undefined;
  let activeSender: SmsSender | undefined;
  // Bumped by every start() and stop(), so a beginRelay() still waiting on the router when the
  // plugin is stopped or restarted knows it's stale and doesn't subscribe.
  let generation = 0;

  /**
   * Fetches modem status (only when needed - see `needsFetch` below, so "Refresh modem list on
   * start" actually gates a live call rather than firing on every start), then resolves an
   * effective `modemId`: the configured one if set, otherwise auto-picked via
   * `chooseDefaultModemId` and persisted back to config so the admin UI reflects it on next load
   * (see `persistModemId`'s doc comment) - this is what removes the "empty dropdown until you've
   * already saved once" awkwardness the config field otherwise has.
   */
  async function resolveModemId(client: TeltonikaClient, pluginConfig: PluginConfig): Promise<string> {
    const needsFetch = pluginConfig.refreshModemsOnStart || cachedModemStatus.length === 0;
    if (needsFetch) {
      try {
        cachedModemStatus = await client.getModemStatus({ refresh: true });
        saveCachedModemStatus(app, cachedModemStatus);
      } catch (err) {
        app.error(`failed to fetch modem status: ${(err as Error).message}`);
      }
    }
    if (pluginConfig.modemId) {
      return pluginConfig.modemId;
    }
    const picked = chooseDefaultModemId(cachedModemStatus);
    if (!picked) {
      return "";
    }
    app.debug(`auto-selected SMS modem "${picked}" (none configured, ${cachedModemStatus.length} known)`);
    await persistModemId(app, picked);
    return picked;
  }

  async function beginRelay(client: TeltonikaClient, pluginConfig: PluginConfig, startedAs: number): Promise<void> {
    const modemId = await resolveModemId(client, pluginConfig);
    if (startedAs !== generation) {
      app.debug("stopped while fetching modem status - not relaying");
      return;
    }

    const rateLimiter = new RateLimiter(pluginConfig.rateLimit);
    const sender = new SmsSender(
      client,
      rateLimiter,
      {
        modemId,
        recipients: pluginConfig.recipients,
        retryCount: pluginConfig.retryCount,
        retryPauseSeconds: pluginConfig.retryPauseSeconds,
      },
      { debug: (message) => app.debug(message), error: (message) => app.error(message) },
    );
    // A prior instance's `stop()` may not have run yet (or at all, on some restart paths) by the
    // time this new instance is ready - stopping it here too ensures a restart never leaves two
    // `SmsSender`s live at once, see `SmsSender.stop()`'s own doc comment for why that matters.
    activeSender?.stop();
    activeSender = sender;
    const tracker = new NotificationTracker();

    // Seed from current notification state without sending anything - a plugin restart
    // shouldn't re-text for an alarm that's still active and was already texted about.
    // `app.notifications` is only there from server 2.28.0. On older servers there's nothing to
    // seed from, so an alarm still active across a restart may be texted again.
    const current: ReturnType<ServerAPI["notifications"]["list"]> = app.notifications?.list() ?? {};
    for (const { context, path, value } of Object.values(current)) {
      if (context !== app.selfContext || !isNotificationValue(value)) continue;
      tracker.seed(stripNotificationsPrefix(path), value.state);
    }

    unsubscribe?.();
    // Every path, filtered here: getSelfBus() takes an exact path, and treats a `*` as part of its name. With none it
    // gives them all, as its docs say, though its type insists on one.
    unsubscribe = app.streambundle.getSelfBus(undefined as unknown as Path).onValue((delta) => {
      if (!delta.path.startsWith(NOTIFICATIONS_PREFIX) || delta.isMeta || !isNotificationValue(delta.value)) return;
      const path = stripNotificationsPrefix(delta.path);
      const state = delta.value.state;
      const shouldNotify = tracker.considerNotification(path, state, {
        minPriority: pluginConfig.minPriority,
        includePatterns: pluginConfig.includePatterns,
        excludePatterns: pluginConfig.excludePatterns,
        notifyOnClear: pluginConfig.notifyOnClear,
      });
      if (!shouldNotify) return;
      const location = typeof delta.value.location === "string" ? delta.value.location : undefined;
      const fullText = formatNotificationText(
        state,
        path,
        delta.value.message ?? "",
        pluginConfig.includeStatePrefix,
        location,
      );
      const parts = applyLengthLimit(fullText, pluginConfig.smsMaxLength, pluginConfig.overLengthBehavior);
      parts.forEach((text, index) => {
        const label = parts.length > 1 ? `${path} (part ${index + 1}/${parts.length})` : path;
        void sender.enqueue({ priority: state, text, label });
      });
    });

    app.setPluginStatus(
      `Relaying notifications to ${pluginConfig.recipients.length} recipient(s) via modem "${modemId}"`,
    );

    if (pluginConfig.sendTestMessage) {
      app.setPluginStatus("Sending confirmation test message...");
      void sender
        .enqueue({
          priority: ALARM_STATE.emergency,
          text: "SignalK Teltonika SMS plugin: this is a confirmation test message - your setup works.",
          label: "confirmation test message",
        })
        .then((ok) => {
          if (ok) {
            clearSendTestMessage(app);
            app.setPluginStatus(
              `Test message sent - relaying notifications to ${pluginConfig.recipients.length} recipient(s)`,
            );
          } else {
            app.setPluginStatus(
              "Test message failed to send - check router/credentials/modem/recipients and see the plugin log",
            );
          }
        });
    }
  }

  const plugin: Plugin = {
    id: "signalk-teltonika-sms-plugin",
    name: "Teltonika SMS Notifications",
    description: "Relays SignalK notifications as SMS via a Teltonika router's RutOS API",
    schema: () => configSchema(cachedModemStatus),
    uiSchema: () => configUiSchema(),

    start(config: object) {
      const pluginConfig: PluginConfig = { ...defaultConfig(), ...(config as Partial<PluginConfig>) };
      const client = new TeltonikaClient({
        baseUrl: pluginConfig.routerBaseUrl,
        username: pluginConfig.username,
        password: pluginConfig.password,
        allowSelfSignedCert: pluginConfig.allowSelfSignedCert,
      });
      generation += 1;
      beginRelay(client, pluginConfig, generation).catch((err: unknown) => {
        app.setPluginError(`failed to start: ${(err as Error).message}`);
      });
    },

    stop() {
      generation += 1;
      unsubscribe?.();
      unsubscribe = undefined;
      activeSender?.stop();
      activeSender = undefined;
      app.debug("stopped");
    },
  };

  return plugin;
}

import { Connection } from "./core/Connection.js";
import { startWebServer, stopWebServer } from "./web/server.js";
import { logger } from "@dim/shared/node";
import { executeHelperMode, reportSelfUpdateOutcome } from "./services/SelfUpdateService.js";
import { WorkGate } from "./core/WorkGate.js";
import { ContainerReplacement } from "./services/ContainerReplacement.js";
import { createDockerode, DockerService } from "./services/DockerService.js";
import { ActivityService } from "./services/ActivityService.js";
import { UpdateHistoryService } from "./services/UpdateHistoryService.js";
import { PolicyService } from "./services/PolicyService.js";
import { AutoPruneService } from "./services/AutoPruneService.js";
import { AutoUpdateService } from "./services/AutoUpdateService.js";
import { ensureDataDir } from "./core/DataStore.js";

// In helper mode too: the helper writes the outcome of the self-update there.
ensureDataDir();

if (process.env.DIM_HELPER_MODE === "true") {
    logger.info("Starting in HELPER MODE for self-update...");
    executeHelperMode();
} else {
    await DockerService.assertMinApiVersion();

    // Before anything can touch a container: what the last run left halfway is settled first.
    await ContainerReplacement.recover(createDockerode());

    // Which routes it serves -- and whether it starts at all -- follows from config.yaml;
    // see getWebRoutes(). Awaited so the process handlers below are only in place once
    // startup is done. startWebServer() already catches and logs a failed listen(); without
    // the await, a failing plugin registration would end up in the unhandledRejection
    // handler instead of aborting the start.
    await startWebServer();

    // Read before the first connection: the agent acts on the policy it already has, so an
    // unreachable server means the last known one, not none at all.
    const policy = PolicyService.get();
    if (!policy) {
        logger.info("No auto-update policy stored yet -- waiting for the server to send one");
    }

    // Before the connection, deliberately: the schedules belong to the host, not to the
    // link. An agent that comes up while the server is unreachable still updates what it
    // was last told to update, and reports it once there is somewhere to report to.
    AutoUpdateService.start();
    AutoPruneService.start();

    // What the last self-update came to, left by its helper: this agent is either the new
    // one or the old one it was rolled back to. Queued like any event, before the connection.
    reportSelfUpdateOutcome();

    // Try to connect to server
    Connection.connect();

    // Handle graceful shutdown
    const shutdown = async () => {
        logger.info("Received shutdown signal, terminating client...");
        // Well inside the ten seconds Docker waits before it kills the process.
        await WorkGate.settle(5_000);
        // Before anything else: whatever the server has not acknowledged is only in memory
        // and in a write that may still be pending, and this process is about to end.
        ActivityService.persistNow();
        UpdateHistoryService.persistNow();
        await stopWebServer();
        process.exit(0);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    // Registered only after startup, so a failed start (Docker API version, web
    // server plugins) still fails fast instead of being swallowed here. Helper mode
    // is left out: it is a short-lived one-shot that ends with its own exit code.

    // The agent has to survive a stray rejection: it holds the connection the server
    // manages this host through, and nobody is watching it interactively.
    process.on("unhandledRejection", (reason) => {
        logger.error({ err: reason }, "Unhandled promise rejection");
    });

    // An uncaught exception leaves the process in an unknown state. Log it and exit so
    // the supervisor restarts us (compose.yaml: restart: unless-stopped).
    process.on("uncaughtException", (err) => {
        logger.fatal({ err }, "Uncaught exception, terminating");
        // The coalesced write may still be pending; the events it holds would die with the
        // process. Guarded, because the state that threw may be the queue's own.
        try {
            ActivityService.persistNow();
        } catch (persistErr) {
            logger.error({ err: persistErr }, "Could not persist the activity queue");
        }
        try {
            UpdateHistoryService.persistNow();
        } catch (persistErr) {
            logger.error({ err: persistErr }, "Could not persist the update queue");
        }
        // Give the pino transport worker a moment to flush before we go.
        setTimeout(() => process.exit(1), 250);
    });
}

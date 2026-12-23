import WebSocket from "ws";

import os from "os";
import { config } from "./Config.js";
import {
    AGENT_CAPABILITIES,
    WS_EVENTS,
    WsMessage,
    AgentMessages,
    ActivityAckSchema,
    ContainerUpdateAckSchema,
    DockerActionSchema,
    firstIssue,
} from "@dim/shared";

import { logger } from "@dim/shared/node";
import { getIdentity } from "./Identity.js";
import { getWebSocketUrl } from "./RegistrationState.js";
import { VERSION } from "./Version.js";
import { isCertificateError } from "./ServerHttp.js";
import { DockerService } from "../services/DockerService.js";
import { ActivityService } from "../services/ActivityService.js";
import { UpdateHistoryService } from "../services/UpdateHistoryService.js";
import { AutoPruneService } from "../services/AutoPruneService.js";
import { AutoUpdateService } from "../services/AutoUpdateService.js";
import { PolicyService } from "../services/PolicyService.js";
import { StateReporter, listenerChannel } from "./StateReporter.js";

/**
 * Backoff for reconnect attempts, in milliseconds. The same ladder as
 * ClientConnector.RECONNECT_DELAYS on the server, which dials outbound agents: both
 * directions of the same link should behave alike.
 */
const RECONNECT_DELAYS_MS = [5000, 10000, 30000, 60000];

/** Added per attempt, so a fleet does not come back in lockstep after a server restart. */
const RECONNECT_JITTER_MS = 3000;

/**
 * What this agent tells the server it can do, in every AUTH payload. The server decides
 * from this list what to send and what to expect -- rather than comparing version strings,
 * which would have to be taught every release.
 */
const CAPABILITIES: string[] = [
    AGENT_CAPABILITIES.AUTO_UPDATE,
    AGENT_CAPABILITIES.PROJECT_QUERY,
    AGENT_CAPABILITIES.PROJECT_RANK,
    AGENT_CAPABILITIES.UPDATE_HISTORY,
    AGENT_CAPABILITIES.AUTO_PRUNE,
];

/**
 * The zone node-cron plans the auto-update schedules in, reported so the dashboard can say
 * which clock a cron expression runs on. Read once: `TZ` does not change under a process.
 */
const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export class Connection {
    private static wsInstance: WebSocket | null = null;
    /** One timer for the whole agent: two of them would be two reconnect loops. */
    private static reconnectTimer: NodeJS.Timeout | null = null;
    /**
     * The handshake under way, if any. Every caller while it runs gets this same attempt:
     * a second connect() used to close the socket still shaking hands and start over, so
     * calling it in a loop -- POST /api/connect needs no login -- kept a disconnected agent
     * from ever finishing a handshake. Settles within the 5s attempt timeout at the latest.
     */
    private static connecting: Promise<{ connected: boolean; error?: string }> | null =
        null;
    private static reconnectAttempts = 0;

    /**
     * Checks if the WebSocket connection to the server is currently open.
     */
    static isConnected(): boolean {
        return (
            this.wsInstance !== null &&
            this.wsInstance.readyState === WebSocket.OPEN
        );
    }

    /**
     * Sends a typed message payload to the server over the WebSocket connection. Returns
     * whether it went out: without an open connection it is dropped, and the caller decides
     * whether that matters -- events stay queued, a state is sent anew on the next connection.
     */
    static send<T extends keyof AgentMessages>(
        type: T,
        payload: AgentMessages[T],
    ): boolean {
        if (this.wsInstance && this.wsInstance.readyState === WebSocket.OPEN) {
            this.wsInstance.send(JSON.stringify({ type, payload }));
            return true;
        }
        logger.debug({ type }, "No connection to the server; message dropped");
        return false;
    }

    /** What this agent says about itself in AUTH, the same in both connection modes. */
    private static authPayload(): AgentMessages["AUTH"] {
        return {
            hostname: os.hostname(),
            version: VERSION,
            capabilities: CAPABILITIES,
            timezone: TIMEZONE,
        };
    }

    /**
     * Sends a typed message on a given socket. The action result has to go back over the
     * socket the action arrived on, which is not necessarily wsInstance by the time the
     * action has finished.
     */
    private static sendOn<T extends keyof AgentMessages>(
        ws: WebSocket,
        type: T,
        payload: AgentMessages[T],
    ): void {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type, payload }));
        }
    }

    /**
     * The states this agent reports, see `StateReporter`. A state the server should hear about
     * is one more channel here; nothing in the connection code below has to change for it.
     */
    private static readonly states = new StateReporter(
        [
            {
                type: WS_EVENTS.DOCKER_UPDATE,
                // The server asks for a fresh read (REQUEST_STATE_UPDATE) and waits for it.
                dedupe: false,
                subscribe: (emit) => void DockerService.watch(emit),
                refresh: () => DockerService.pushState(),
            },
            listenerChannel(
                WS_EVENTS.AGENT_STATUS,
                () => ({
                    autoUpdate: AutoUpdateService.summary(),
                    autoPrune: AutoPruneService.summary(),
                    docker: DockerService.health(),
                }),
                (listener) => {
                    AutoUpdateService.onStateChange(listener);
                    AutoPruneService.onStateChange(listener);
                    DockerService.onHealthChange(listener);
                },
            ),
            listenerChannel(
                WS_EVENTS.IMAGE_CHECKS,
                () => ({ checks: AutoUpdateService.imageChecks() }),
                (listener) => AutoUpdateService.onStateChange(listener),
            ),
        ],
        (type, payload) => Connection.send(type, payload as never),
    );

    /** Whether ActivityService has been handed its way onto the wire. */
    private static activityWired = false;

    /**
     * Everything an authenticated connection starts with, in either connection mode.
     *
     * The two modes used to carry their own copy of these steps, and a state added to one
     * copy was never sent on the other. Both handshakes end here now.
     */
    private static onAuthenticated(): void {
        // ActivityService reports whether a batch went out, and a `false` leaves the events
        // queued: they are held until the server acknowledges their ids, not until they have
        // been sent. That is what lets an unattended run at three in the morning still be
        // accounted for -- the queue is offered again on the next connection, and the ids it
        // carries make a second delivery a no-op on the server.
        if (!Connection.activityWired) {
            Connection.activityWired = true;
            ActivityService.setTransport((events) => Connection.send(WS_EVENTS.ACTIVITY, { events }));
            UpdateHistoryService.setTransport((updates) => Connection.send(WS_EVENTS.UPDATES, { updates }));
        }
        // The first call also starts the Docker event watcher, which every read of the
        // Docker state is handed to.
        Connection.states.connected();
        // Whatever piled up while there was nowhere to send it.
        ActivityService.flush();
        UpdateHistoryService.flush();
    }

    /**
     * Runs a DOCKER_ACTION from the server once it has been checked.
     *
     * The server validates the action it sends, but this is the side that owns the Docker
     * socket, so it does not rely on that: a server of another build, or a malformed
     * message, must not reach Dockerode. A rejected action that still carries an actionId
     * is answered with a failure at once -- the server is waiting for it, and silence would
     * cost it the full action timeout. Without an actionId nobody can be told.
     */
    private static handleDockerAction(ws: WebSocket, payload: unknown): void {
        const parsed = DockerActionSchema.safeParse(payload);
        if (!parsed.success) {
            const actionId = (payload as { actionId?: unknown } | null)?.actionId;
            logger.warn(
                { actionId, issues: parsed.error.issues },
                "Rejecting malformed DOCKER_ACTION from server",
            );
            if (typeof actionId === "string" && actionId) {
                Connection.sendOn(ws, WS_EVENTS.DOCKER_ACTION_RESULT, {
                    actionId,
                    success: false,
                    error: `Invalid action: ${firstIssue(parsed.error)}`,
                });
            }
            return;
        }

        DockerService.executeAction(parsed.data).then((result) => {
            Connection.sendOn(ws, WS_EVENTS.DOCKER_ACTION_RESULT, result);
            DockerService.pushState();
        });
    }

    /**
     * What the server may send an authenticated agent, and who handles it.
     *
     * The same two branches used to stand in both message handlers -- once for the
     * connection this agent dials and once for the one the server dials -- although the
     * server sends the same messages either way. The table is the one place a new message
     * type has to be added; a copy that was forgotten would have left one of the two
     * directions silently ignoring it.
     *
     * The handshake is not in here on purpose. `AUTH_SUCCESS` belongs to connect(), which
     * ties the attempt timeout, the reconnect ladder and the promise it has to settle to
     * it -- none of which a table entry could carry.
     */
    private static readonly SERVER_MESSAGE_HANDLERS: Record<
        string,
        (ws: WebSocket, payload: unknown) => void
    > = {
        [WS_EVENTS.DOCKER_ACTION]: (ws, payload) =>
            Connection.handleDockerAction(ws, payload),
        [WS_EVENTS.REQUEST_STATE_UPDATE]: () => {
            DockerService.pushState();
        },
        [WS_EVENTS.AUTO_UPDATE_POLICY]: (_ws, payload) => {
            PolicyService.apply(payload);
        },
        // Carries nothing: the run is the message. Which containers take part is this host's
        // own reading, and it is the same reading a scheduled run makes.
        [WS_EVENTS.AUTO_UPDATE_RUN]: () => {
            AutoUpdateService.runNow();
        },
        [WS_EVENTS.ACTIVITY_ACK]: (_ws, payload) => {
            const parsed = ActivityAckSchema.safeParse(payload);
            if (!parsed.success) {
                logger.warn(
                    { issues: parsed.error.issues },
                    "Ignoring malformed ACTIVITY_ACK from server",
                );
                return;
            }
            ActivityService.acknowledge(parsed.data.ids);
        },
        [WS_EVENTS.UPDATES_ACK]: (_ws, payload) => {
            const parsed = ContainerUpdateAckSchema.safeParse(payload);
            if (!parsed.success) {
                logger.warn(
                    { issues: parsed.error.issues },
                    "Ignoring malformed UPDATES_ACK from server",
                );
                return;
            }
            UpdateHistoryService.acknowledge(parsed.data.ids);
        },
    };

    /**
     * Dispatches one message from the server. An unknown type is dropped: a server of a
     * newer build may know messages this agent does not, which is not an error on either
     * side. Returns whether the message was handled, so a caller that owns further types
     * of its own -- the handshake in connect() -- can tell.
     */
    private static routeServerMessage(ws: WebSocket, message: WsMessage): boolean {
        const handler = Connection.SERVER_MESSAGE_HANDLERS[message.type];
        if (!handler) return false;
        handler(ws, message.payload);
        return true;
    }

    /**
     * Shared setup for an established WebSocket connection, in either connection mode.
     * Attaches heartbeat, message routing, and close handler to the socket.
     * The caller is responsible for the AUTH handshake before calling this.
     */
    static setupConnection(ws: WebSocket, onClose?: () => void): void {
        this.wsInstance = ws;

        let pingTimeout: NodeJS.Timeout;

        function heartbeat() {
            clearTimeout(pingTimeout);
            pingTimeout = setTimeout(() => {
                logger.warn("WebSocket heartbeat timeout. Terminating connection.");
                ws.terminate();
            }, 35000);
        }

        heartbeat();
        ws.on("ping", heartbeat);

        ws.on("message", (data: WebSocket.RawData) => {
            heartbeat();
            try {
                const message = JSON.parse(data.toString()) as WsMessage;
                Connection.routeServerMessage(ws, message);
            } catch (err) {
                logger.error({ err }, "Failed to parse message");
            }
        });

        ws.on("close", (code: number, reason: Buffer) => {
            clearTimeout(pingTimeout);
            // A socket that has already been replaced must not clear its successor.
            if (this.wsInstance === ws) this.wsInstance = null;
            const reasonStr = reason.toString() || "No reason provided";
            logger.warn(`Disconnected (Code: ${code}, Reason: ${reasonStr}).`);
            onClose?.();
        });

        ws.on("error", (err: Error) => {
            logger.error("Connection error: " + err.message);
            ws.close();
        });

        Connection.onAuthenticated();
    }

    /**
     * Handles a WebSocket connection the server opened to this agent -- `outbound` mode,
     * named from the server's side, which is the side the mode names come from.
     * The server already authenticated the client via token check in the HTTP upgrade.
     * The client sends AUTH to complete the handshake, then calls setupConnection().
     */
    static handleIncoming(ws: WebSocket): void {
        if (this.wsInstance) {
            try { this.wsInstance.close(4000, "Replaced by new connection"); } catch { /* already closing */ }
            this.wsInstance = null;
        }

        logger.info("Server opened a connection to this agent (outbound mode), sending AUTH...");

        Connection.sendOn(ws, WS_EVENTS.AUTH, Connection.authPayload());

        const authTimeout = setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) {
                ws.close(4001, "Authentication timed out");
            }
        }, 5000);

        ws.once("message", (data: WebSocket.RawData) => {
            try {
                const message = JSON.parse(data.toString()) as WsMessage;
                if (message.type === WS_EVENTS.AUTH_SUCCESS) {
                    clearTimeout(authTimeout);
                    logger.info("Authenticated successfully (outbound mode)");
                    Connection.setupConnection(ws, () => {
                        // No auto-reconnect in outbound mode — the server dials again
                    });
                } else {
                    clearTimeout(authTimeout);
                    logger.warn(`Unexpected message during outbound-mode auth: ${message.type}`);
                    ws.close(4003, "Unexpected auth response");
                }
            } catch (err) {
                clearTimeout(authTimeout);
                logger.error({ err }, "Failed to parse the outbound-mode auth response");
                ws.close(4000, "Protocol error");
            }
        });
    }

    /**
     * Queues the next connection attempt. Every reconnect goes through here, and the single
     * timer is cleared first -- see connect() for how two loops used to come about.
     */
    private static scheduleReconnect(): void {
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);

        const step = Math.min(this.reconnectAttempts, RECONNECT_DELAYS_MS.length - 1);
        const delay =
            RECONNECT_DELAYS_MS[step] + Math.floor(Math.random() * RECONNECT_JITTER_MS);
        this.reconnectAttempts++;

        logger.warn(`Reconnecting in ${Math.round(delay / 1000)}s...`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            Connection.connect();
        }, delay);
    }

    /**
     * Establishes a WebSocket connection to the central backend server -- `inbound` mode,
     * named from the server's side: the agent dials in. Reconnects with backoff after a
     * disconnect, which is this side's job here, unlike in outbound mode.
     */
    static connect(): Promise<{ connected: boolean; error?: string }> {
        if (this.connecting) return this.connecting;

        // A manual connect (the status page's retry) supersedes a queued one; otherwise the
        // pending timer would fire on top of the connection this call is about to open.
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }

        if (this.isConnected()) {
            return Promise.resolve({ connected: true });
        }

        const websocketURL = getWebSocketUrl();
        if (!websocketURL) {
            logger.warn("No Websocket URL configured. Connection skipped.");
            return Promise.resolve({
                connected: false,
                error: "No Websocket URL configured.",
            });
        }

        // Both halves, because both go on the wire below: the server resolves the pair and
        // refuses a connection that presents only one of them.
        const identity = getIdentity();
        if (!identity) {
            logger.warn("No identity. Please register first. Connection skipped.");
            return Promise.resolve({
                connected: false,
                error: "No identity. Register first.",
            });
        }

        // Close any stale instance before retrying
        if (this.wsInstance) {
            try { this.wsInstance.close(); } catch { /* already closing */ }
            this.wsInstance = null;
        }

        const wsUrl = new URL(websocketURL);
        wsUrl.searchParams.set("clientId", identity.clientId);
        wsUrl.searchParams.set("token", identity.authToken);

        // The URL carries the auth token; the log gets it without, since logs travel further
        // than this host (`docker logs`, a collector).
        const logUrl = new URL(wsUrl);
        logUrl.searchParams.set("token", "***");
        logger.info(`Connecting to ${logUrl.toString()}...`);

        // Explicit rather than inherited from the process: the certificate check used to
        // depend on whether the web UI had set NODE_TLS_REJECT_UNAUTHORIZED earlier.
        const ws = new WebSocket(wsUrl.toString(), {
            rejectUnauthorized: !config.allowSelfSignedCertificates,
        });
        this.wsInstance = ws;

        const attempt = new Promise<{ connected: boolean; error?: string }>((resolve) => {
            let pingTimeout: NodeJS.Timeout;

            function heartbeat() {
                clearTimeout(pingTimeout);
                pingTimeout = setTimeout(() => {
                    logger.warn("WebSocket heartbeat timeout. Terminating connection.");
                    ws.terminate();
                }, 35000);
            }

            // The socket is closed on a timeout, and that is the point: it used to stay open while
            // the caller was told the attempt had failed. The next connect() then closed it, and
            // its close handler scheduled a reconnect of its own next to the attempt already
            // running -- two loops overtaking each other. Terminating routes the failure
            // through the one close handler below.
            const timeout = setTimeout(() => {
                logger.warn("Connection attempt timed out after 5s.");
                resolve({ connected: false, error: "Connection timeout (5s)." });
                ws.terminate();
            }, 5000);

            ws.on("open", () => {
                heartbeat();
                logger.info("Connected to server");
                Connection.send(WS_EVENTS.AUTH, Connection.authPayload());
            });

            ws.on("ping", heartbeat);

            ws.on("message", (data: WebSocket.RawData) => {
                heartbeat();
                try {
                    const message = JSON.parse(data.toString()) as WsMessage;

                    // The handshake first: it is this connection's own, and only it knows
                    // about the attempt timeout and the promise waiting on the result.
                    if (message.type === WS_EVENTS.AUTH_SUCCESS) {
                        clearTimeout(timeout);
                        // Reset on AUTH, not on open: a socket accepted and dropped before the
                        // handshake is not a working connection and must not restart the ladder.
                        Connection.reconnectAttempts = 0;
                        logger.info("Authenticated successfully");
                        resolve({ connected: true });
                        Connection.onAuthenticated();
                        return;
                    }

                    Connection.routeServerMessage(ws, message);
                } catch (err) {
                    logger.error({ err }, "Failed to parse message");
                }
            });

            ws.on("close", (code: number, reason: Buffer) => {
                clearTimeout(pingTimeout);
                clearTimeout(timeout);
                const reasonStr = reason.toString() || "No reason provided";
                resolve({ connected: false, error: `${reasonStr} (Code: ${code})` });

                // Closed because something newer took its place -- a later connect() or a
                // session the server opened. That one owns the connection now; scheduling a
                // reconnect from here is how a second loop used to start.
                if (this.wsInstance !== ws) {
                    logger.debug(`Superseded connection closed (Code: ${code}).`);
                    return;
                }
                this.wsInstance = null;
                logger.warn(`Disconnected (Code: ${code}, Reason: ${reasonStr}).`);
                Connection.scheduleReconnect();
            });

            ws.on("error", (err: Error) => {
                logger.error("Connection error: " + err.message);
                if (isCertificateError(err)) {
                    logger.error(
                        "The server's certificate could not be verified. If it is self-signed on purpose, set allowSelfSignedCertificates: true in config.yaml.",
                    );
                }
                ws.close();
            });
        });
        this.connecting = attempt;
        void attempt.finally(() => {
            if (this.connecting === attempt) this.connecting = null;
        });
        return attempt;
    }
}

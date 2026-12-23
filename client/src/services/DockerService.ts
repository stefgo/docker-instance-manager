import Dockerode from "dockerode";
import fs from "fs";
import {
    DockerContainer,
    DockerImage,
    DockerVolume,
    DockerNetwork,
    DockerState,
    DockerHealth,
    DockerAction,
    ImagePlatform,
    DockerActionResult,
    ActivitySubject,
    containerNameOf,
    familiarImageRef,
} from "@dim/shared";
import { logger } from "@dim/shared/node";
import { config } from "../core/Config.js";
import { WorkGate, WorkGateClosedError } from "../core/WorkGate.js";
import { isOwnContainer, spawnHelperContainer } from "./SelfUpdateService.js";
import { ContainerReplacement } from "./ContainerReplacement.js";
import { roleHere } from "./OwnContainer.js";
import { buildCreateOptions, imageConfigOf } from "./ContainerConfig.js";
import { ActivityService, CorrelationScope, HealthWait } from "./ActivityService.js";
import { DockerEvent, mapDockerEvent } from "./DockerEventMapper.js";
import { EventCursor, EventLineBuffer } from "./EventCursor.js";
import { SnapshotCoalescer } from "./SnapshotCoalescer.js";
import { UpdateHistoryService } from "./UpdateHistoryService.js";
import { DockerOutcome, nextDockerHealth } from "./DockerHealth.js";

function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function resolveSocket(): string {
    if (config.dockerSocket) return config.dockerSocket;
    // Docker Desktop on macOS uses a user-scoped socket
    const macSocket = `${process.env.HOME}/.docker/run/docker.sock`;
    if (process.platform === "darwin" && fs.existsSync(macSocket)) {
        return macSocket;
    }
    return "/var/run/docker.sock";
}

export function createDockerode(): Dockerode {
    return new Dockerode({ socketPath: resolveSocket() });
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** The id `ref` resolves to on this host, or null while it has no such image. */
async function localImageId(docker: Dockerode, ref: string): Promise<string | null> {
    try {
        return (await docker.getImage(ref).inspect()).Id;
    } catch {
        return null;
    }
}

/**
 * Starts a container through `start`, and ties its first health status to `scope` if it has
 * a healthcheck.
 *
 * The healthcheck is read before the start, from the container's own configuration, which
 * carries the image's default as well. Read afterwards, a fast first probe could report
 * before anybody waits for it -- and the wait would then hang on for a second status that
 * a healthy container never sends.
 */
async function startWithHealth(
    container: Dockerode.Container,
    scope: CorrelationScope | undefined,
    start: () => Promise<unknown>,
): Promise<void> {
    let wait: HealthWait | null = null;
    if (scope) {
        const info = await container.inspect();
        const test = info.Config.Healthcheck?.Test;
        if (Array.isArray(test) && test.length > 0 && test[0] !== "NONE") wait = scope.expectHealth(info.Id);
    }
    try {
        await start();
    } catch (err) {
        wait?.cancel();
        throw err;
    }
    wait?.arm();
}

/** How `executeAction` files an action it did not get from the server. */
interface ExecuteOptions {
    /** `auto` for an action the agent started itself. The server's actions are `manual`. */
    trigger?: "auto" | "manual";
    /** Added to the data of the outcome event, to say where the action came from. */
    data?: Record<string, unknown>;
}

/** Whether an `image:update` recreates containers already on the new image too. */
function forceOf(params: Record<string, unknown> | undefined): boolean {
    return params?.force === true;
}

/**
 * The containers an `image:update` is limited to, from its `params`. Anything but a list of
 * ids is no limit: the action then covers every container on the image, as it always has.
 */
function containerIdsOf(params: Record<string, unknown> | undefined): string[] | undefined {
    const ids = params?.containerIds;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id.length > 0)) return undefined;
    return ids as string[];
}

// ── Constants ───────────────────────────────────────────────────────────────

const RELEVANT_DOCKER_ACTIONS = {
    container: new Set(["create", "start", "restart", "stop", "die", "destroy", "kill", "oom", "pause", "unpause", "rename", "update", "health_status"]),
    image:     new Set(["pull", "tag", "untag", "delete", "import", "load"]),
    volume:    new Set(["create", "destroy"]),
    network:   new Set(["create", "destroy", "connect", "disconnect", "remove"]),
};

// ── Helpers ────────────────────────────────────────────────────────────────

/** A timestamp from `State`, or undefined for Docker's "never" (`0001-01-01T00:00:00Z`). */
function dockerTime(value: string | undefined): string | undefined {
    return value && !value.startsWith("0001-") ? value : undefined;
}

async function mapContainer(c: Dockerode.ContainerInfo, docker: Dockerode): Promise<DockerContainer> {
    let configImage: string | undefined;
    let health: DockerContainer["health"];
    let startedAt: string | undefined;
    let finishedAt: string | undefined;
    let exitCode: number | undefined;
    try {
        const info = await docker.getContainer(c.Id).inspect();
        configImage = info.Config.Image;
        startedAt = dockerTime(info.State.StartedAt);
        finishedAt = dockerTime(info.State.FinishedAt);
        exitCode = info.State.ExitCode;
        // Health is only present on containers with a HEALTHCHECK, and dockerode's
        // State type does not carry it.
        const rawHealth = (info.State as { Health?: { Status?: string } }).Health?.Status;
        if (rawHealth === "healthy" || rawHealth === "unhealthy" || rawHealth === "starting") {
            health = rawHealth;
        } else if (rawHealth !== undefined) {
            health = "none";
        }
    } catch { /* container may have been removed between list and inspect */ }

    return {
        id: c.Id,
        names: c.Names,
        image: c.Image,
        imageId: c.ImageID,
        command: c.Command,
        created: c.Created,
        state: c.State,
        health,
        startedAt,
        finishedAt,
        exitCode,
        ports: (c.Ports || []).map((p) => ({
            ip: p.IP,
            privatePort: p.PrivatePort,
            publicPort: p.PublicPort,
            type: p.Type,
        })),
        labels: c.Labels || {},
        configImage,
    };
}

function mapImage(img: Dockerode.ImageInfo, platform: ImagePlatform | undefined): DockerImage {
    return {
        id: img.Id,
        parentId: img.ParentId,
        repoTags: img.RepoTags || [],
        repoDigests: img.RepoDigests || [],
        created: img.Created,
        size: img.Size,
        labels: img.Labels || null,
        ...(platform ? { platform } : {}),
    };
}

/**
 * The platform of every local image, by image id. `listImages` does not report it, so
 * each image is inspected once; an id names the same content for good, so the answer
 * never goes stale and is dropped only when the image is gone. A failed inspect is not
 * remembered and is tried again with the next state.
 */
const imagePlatforms = new Map<string, ImagePlatform>();

async function resolveImagePlatforms(
    images: Dockerode.ImageInfo[],
    docker: Dockerode,
): Promise<Map<string, ImagePlatform>> {
    const present = new Set(images.map((img) => img.Id));
    for (const id of imagePlatforms.keys()) {
        if (!present.has(id)) imagePlatforms.delete(id);
    }
    await Promise.all(
        images
            .filter((img) => !imagePlatforms.has(img.Id))
            .map(async (img) => {
                try {
                    const info = await docker.getImage(img.Id).inspect();
                    if (info.Os && info.Architecture) {
                        imagePlatforms.set(img.Id, { os: info.Os, architecture: info.Architecture });
                    }
                } catch { /* image may have been removed between list and inspect */ }
            }),
    );
    return imagePlatforms;
}

function mapVolume(v: Dockerode.VolumeInspectInfo): DockerVolume {
    return {
        name: v.Name,
        driver: v.Driver,
        mountpoint: v.Mountpoint,
        createdAt: (v as { CreatedAt?: string }).CreatedAt || "",
        labels: v.Labels || null,
        scope: v.Scope,
    };
}

function mapNetwork(n: Dockerode.NetworkInspectInfo): DockerNetwork {
    return {
        id: n.Id || "",
        name: n.Name || "",
        driver: n.Driver || "",
        scope: n.Scope || "",
        ipam: {
            driver: n.IPAM?.Driver || "",
            config: (n.IPAM?.Config || []).map((cfg: { Subnet?: string; Gateway?: string }) => ({
                subnet: cfg.Subnet,
                gateway: cfg.Gateway,
            })),
        },
        internal: n.Internal || false,
        attachable: n.Attachable || false,
        labels: n.Labels || null,
        created: n.Created || "",
    };
}

/**
 * What an action's outcome is about, in the same terms its Docker events use -- or nothing,
 * for a target no event names (a volume, a network) or an action without one (image:prune,
 * system:prune).
 */
function actionSubject(type: string, target: string): ActivitySubject | null {
    if (!target) return null;
    if (type.startsWith("image:")) return { imageRef: target };
    if (type.startsWith("container:")) return { containerId: target };
    return null;
}

// ── DockerService ───────────────────────────────────────────────────────────

export class DockerService {
    private static eventStream: NodeJS.ReadableStream | null = null;
    private static onUpdate: ((state: Omit<DockerState, "updatedAt">) => void) | null = null;
    /** One timer for the watcher: two of them would be two streams, and every event twice. */
    private static rewatchTimer: NodeJS.Timeout | null = null;
    /** Set while the stream is down: what it missed is made up for once it is back. */
    private static missedEvents = false;
    /** How far the stream has been read, so that a new one resumes there. */
    private static readonly cursor = new EventCursor();
    /** Whether the daemon answered the last attempt to reach it; `null` before the first. */
    private static dockerHealth: DockerHealth | null = null;
    private static healthListeners: Array<() => void> = [];

    /** Whether the Docker daemon answered the last read or watch, and since when. */
    static health(): DockerHealth | null {
        return this.dockerHealth;
    }

    /** Registers a listener for a change in `health()`. */
    static onHealthChange(listener: () => void): void {
        this.healthListeners.push(listener);
    }

    /**
     * Records what one attempt to reach the daemon came to. Every read of the state and every
     * start or loss of the event stream is one; a daemon that stays away is retried by the
     * watcher, whose next success reads the state again.
     */
    private static recordReach(outcome: DockerOutcome): void {
        const next = nextDockerHealth(this.dockerHealth, outcome, new Date());
        if (next === this.dockerHealth) return;
        this.dockerHealth = next;
        for (const listener of this.healthListeners) {
            try {
                listener();
            } catch (err) {
                logger.error({ err }, "A Docker health listener failed");
            }
        }
    }

    /**
     * Every state that leaves this agent is read here, one at a time. The waits for a first
     * health status are checked against each of them, see `ActivityService.reconcileHealth`.
     */
    private static readonly snapshots = new SnapshotCoalescer(
        async () => {
            const mark = ActivityService.healthMark();
            const state = await DockerService.getState();
            DockerService.recordReach({ ok: true });
            ActivityService.reconcileHealth(state.containers, mark);
            UpdateHistoryService.observe(state, ContainerReplacement.names());
            return state;
        },
        (state) => DockerService.onUpdate?.(state),
        (err) => {
            logger.warn({ err }, "Failed to read the Docker state");
            DockerService.recordReach({ ok: false, error: messageOf(err) });
        },
    );

    /**
     * Checks that the Docker daemon exposes API v1.44 or newer.
     * Exits the process with code 1 if the requirement is not met.
     */
    static async assertMinApiVersion(): Promise<void> {
        const docker = createDockerode();
        const info = await docker.version();
        const apiVersion = info.ApiVersion ?? "0";
        const [major, minor] = apiVersion.split(".").map(Number);
        const supported = major > 1 || (major === 1 && minor >= 44);
        if (!supported) {
            logger.error(
                `Docker API version ${apiVersion} is not supported. ` +
                `Please upgrade Docker to Engine 25+ (API ≥ 1.44).`
            );
            process.exit(1);
        }
        logger.info(`Docker API version ${apiVersion} OK`);
    }

    /**
     * Fetches the complete Docker state (containers, images, volumes, networks).
     */
    static async getState(): Promise<Omit<DockerState, "updatedAt">> {
        const docker = createDockerode();
        const [containers, images, volumesResp, networks] = await Promise.all([
            docker.listContainers({ all: true }),
            docker.listImages({ all: false }),
            docker.listVolumes(),
            docker.listNetworks(),
        ]);

        const platforms = await resolveImagePlatforms(images, docker);
        // One set aside while its successor proves itself is no container of the host's: an
        // auto-update would find it due by its labels.
        const present = containers.filter((c) => !ContainerReplacement.isParked(c.Id));
        return {
            containers: await Promise.all(present.map((c) => mapContainer(c, docker))),
            images: images.map((img) => mapImage(img, platforms.get(img.Id))),
            volumes: (volumesResp.Volumes || []).map(mapVolume),
            networks: (networks as Dockerode.NetworkInspectInfo[]).map(mapNetwork),
        };
    }

    /**
     * Asks for the current state to be read and handed to whoever `watch` was given. A burst
     * of requests is answered by few reads, see `SnapshotCoalescer`; nothing is handed over
     * before `watch` has been called.
     */
    static pushState(): void {
        this.snapshots.request();
    }

    /**
     * Starts watching Docker events. Every relevant one asks for a fresh state, and the ones
     * that stand for something worth reporting also become an activity event.
     *
     * A stream that broke is resumed where it stopped: the daemon is asked for its events
     * since the last one read here, replays what it still holds and carries on with what
     * happens from then on. It holds a limited number of events and none from before its own
     * restart, so what a long break or a restarted daemon swallowed stays lost -- the state
     * is read again either way.
     *
     * The event's *content* used to be dropped here -- the watcher looked only at whether
     * the action was relevant and then sent a snapshot. Reading it is what makes an exit
     * code, an OOM kill or a health transition reportable at all: none of them survives the
     * comparison of two snapshots the server used to do in its place.
     */
    static async watch(callback: (state: Omit<DockerState, "updatedAt">) => void) {
        this.onUpdate = callback;

        try {
            const docker = createDockerode();
            const since = this.cursor.since();
            const stream = await docker.getEvents({
                filters: { type: ["container", "image", "volume", "network"] },
                ...(since !== undefined ? { since } : {}),
            });
            this.eventStream = stream;
            this.cursor.begin(Date.now());
            this.recordReach({ ok: true });

            // One event per line, but a chunk is not a line: a replay hands over many at once.
            stream.setEncoding("utf8");
            const lines = new EventLineBuffer();
            stream.on("data", (chunk: string) => {
                // A stream that has been given up may still hand over what it had buffered.
                if (this.eventStream !== stream) return;
                for (const line of lines.push(chunk)) this.handleEvent(line);
            });

            stream.on("error", (err: Error) => {
                if (this.eventStream !== stream) return;
                logger.warn({ err }, "Docker event stream error – reconnecting in 10s");
                this.recordReach({ ok: false, error: messageOf(err) });
                this.rewatch(callback, 10_000);
            });

            stream.on("end", () => {
                if (this.eventStream !== stream) return;
                logger.warn("Docker event stream ended – reconnecting in 10s");
                this.recordReach({ ok: false, error: "The Docker event stream ended" });
                this.rewatch(callback, 10_000);
            });

            logger.info(`Docker event watcher started (socket: ${resolveSocket()})`);

            // Whatever changed while nobody was listening raised no event here, and on a
            // quiet host no later one would come along to have the state read. The same
            // read ends the waits for a health status that fell into the gap.
            if (this.missedEvents) {
                this.missedEvents = false;
                this.pushState();
            }
        } catch (err) {
            this.recordReach({ ok: false, error: messageOf(err) });
            logger.warn(
                { socket: resolveSocket() },
                "Docker daemon not reachable – retrying in 15s. " +
                "Set 'dockerSocket' in config.yaml to override the socket path.",
            );
            this.rewatch(callback, 15_000);
        }
    }

    private static handleEvent(line: string): void {
        try {
            const event = JSON.parse(line) as DockerEvent;
            // The replay after a break starts with events that have been through here.
            if (!this.cursor.advance(event)) return;
            // health_status carries its state in the action ("health_status: healthy"),
            // so the set is checked against the first word.
            const action = String(event.Action ?? "").split(":")[0].trim();
            if (!RELEVANT_DOCKER_ACTIONS[event.Type as keyof typeof RELEVANT_DOCKER_ACTIONS]?.has(action)) return;
            logger.debug({ event: event.Type, action: event.Action }, "Docker event");

            const activity = mapDockerEvent(event);
            if (activity) ActivityService.report(activity);

            this.pushState();
        } catch (e) {
            logger.error({ err: e }, "Docker event parse error");
        }
    }

    /**
     * Gives the current stream up and starts a new one after `delayMs`. A stream that fails
     * reports an error and then its end, and each of the two used to schedule a watcher of
     * its own.
     */
    private static rewatch(callback: (state: Omit<DockerState, "updatedAt">) => void, delayMs: number): void {
        this.eventStream = null;
        this.missedEvents = true;
        if (this.rewatchTimer) return;
        this.rewatchTimer = setTimeout(() => {
            this.rewatchTimer = null;
            void this.watch(callback);
        }, delayMs);
    }

    /**
     * Pulls `target` and reports which image the tag pointed to before and after. Pulling is
     * all it does: which containers move to the new image is the caller's decision, because
     * a manual action and a scheduled run answer it differently.
     *
     * `scope` is told which containers this is about to touch, as soon as the list is
     * known -- here and in `updateContainer`. That is the whole of the correlation: the
     * events Docker sends back arrive at the watcher above and are stamped with the operation
     * that caused them, because the side doing the work said in advance what it was going to do.
     */
    static async updateImage(
        target: string,
        docker: Dockerode = createDockerode(),
        scope?: CorrelationScope,
    ): Promise<{ previousId: string | null; currentId: string | null }> {
        // With its tag spelled out: without one, Docker pulls every tag of the repository.
        const ref = familiarImageRef(target);
        scope?.covers(target, ref);
        const previousId = await localImageId(docker, ref);
        logger.debug(`Pulling image ${ref} (Id: ${previousId})`);
        await new Promise<void>((resolve, reject) => {
            docker.pull(ref, (err: Error | null, stream: NodeJS.ReadableStream) => {
                if (err) return reject(err);
                docker.modem.followProgress(stream, (err2: Error | null) => {
                    if (err2) reject(err2); else resolve();
                });
            });
        });
        return { previousId, currentId: await localImageId(docker, ref) };
    }

    /**
     * Recreates one container from its own configuration, on `image` or -- without one -- on
     * the reference it was configured with, which after a pull is the new image.
     *
     * The agent's own container is not recreated from inside itself: `spawnHelperContainer`
     * takes that over, and this process ends shortly after. A caller with more to do puts
     * this container last. The helper starts only once no other action or auto-update run
     * is under way (`WorkGate`), and this call waits for that.
     */
    static async updateContainer(
        target: string,
        docker: Dockerode = createDockerode(),
        scope?: CorrelationScope,
        image?: string,
    ): Promise<void> {
        const container = docker.getContainer(target);
        const info = await container.inspect();
        const name = info.Name.replace(/^\//, "");
        const ref = image ?? info.Config.Image;
        scope?.covers(name, info.Id);
        const role = roleHere(info);
        if (role === "unclear") {
            const error =
                "This may be the container this agent runs in, and it cannot tell. Recreate it on the host, with Docker Compose for example.";
            UpdateHistoryService.reportFailure({
                containerName: name,
                containerId: info.Id,
                imageRef: ref,
                error,
                cause: scope ?? null,
            });
            throw new Error(error);
        }
        // The update this recreate causes is credited to the run or action -- also when the
        // container is this agent's own, whose successor is the one to see it.
        if (scope) UpdateHistoryService.expect(name, scope);

        if (role === "self") {
            logger.info("Self-update detected: handing over to a helper container");
            // The scope's id goes with it, so the outcome the next agent reports joins this
            // action or run. A request that joins a self-update already waiting has its own
            // spawn dropped, and the outcome then belongs to the first one.
            await WorkGate.replaceSelf(() => spawnHelperContainer(ref, scope?.id ?? null));
            return;
        }

        const options = buildCreateOptions(info, ref, await imageConfigOf(docker, info));
        const wasRunning = info.State.Running || info.State.Paused;
        scope?.expect(`container.removed:${info.Id}`);
        if (wasRunning) scope?.expect(`container.started:${name}`);

        logger.debug(`Recreating container ${info.Id} (${name}) with image ${ref}`);
        try {
            if (info.HostConfig.AutoRemove) {
                // Started with --rm: Docker removes it as it stops, so it cannot be set aside.
                if (wasRunning) await container.stop().catch(() => {});
                await container.remove({ force: true }).catch(() => {});
                const created = await docker.createContainer(options);
                if (wasRunning) await startWithHealth(created, scope, () => created.start());
            } else {
                await ContainerReplacement.replace(docker, info, options, (created) =>
                    startWithHealth(created, scope, () => created.start()),
                );
            }
        } catch (err) {
            // The old container is back in its place, so no state will ever show this update.
            UpdateHistoryService.reportFailure({
                containerName: name,
                containerId: info.Id,
                imageRef: ref,
                error: messageOf(err),
                cause: scope ?? null,
            });
            throw err;
        } finally {
            // Read again: the states up to here left this container out as undecided.
            this.pushState();
        }
        logger.debug(`Container ${name} recreated`);
    }

    /**
     * Pull & recreate, as the dashboard asks for it: pulls `target`, then recreates every
     * container configured with it that does not run the image the tag now points to --
     * limited to `containerIds` where the request names them. A container already on the
     * new image is left alone, which also makes a pull that brought nothing new a no-op --
     * unless `force` is set: then every container configured with it is recreated.
     *
     * Configured with the reference is read in two ways: the tag the container was created
     * from, or the image the tag pointed to before the pull, for a container whose
     * configuration names a bare `sha256:` id.
     */
    static async pullAndRecreate(
        target: string,
        docker: Dockerode = createDockerode(),
        scope?: CorrelationScope,
        containerIds?: string[],
        force = false,
    ): Promise<void> {
        const wanted = containerIds ? new Set(containerIds) : null;
        let pulled: Awaited<ReturnType<typeof DockerService.updateImage>>;
        try {
            pulled = await this.updateImage(target, docker, scope);
        } catch (err) {
            await this.reportPullFailure(target, wanted, scope, messageOf(err));
            throw err;
        }
        const { previousId, currentId } = pulled;
        const { containers } = await this.getState();

        const affected = containers.filter((c) => {
            if (wanted && !wanted.has(c.id)) return false;
            if (!force && currentId && c.imageId === currentId) return false;
            const ref = c.configImage ?? c.image;
            return familiarImageRef(ref) === familiarImageRef(target) || (previousId !== null && c.imageId === previousId);
        });
        // Its own container ends this process, so it goes last.
        affected.sort((a, b) => Number(isOwnContainer(a.id)) - Number(isOwnContainer(b.id)));

        logger.debug(`Recreating ${affected.length} containers using the updated image ${target}`);
        for (const c of affected) {
            const configured = c.configImage ?? c.image;
            await this.updateContainer(c.id, docker, scope, configured.startsWith("sha256:") ? target : undefined);
        }
    }

    /**
     * A pull that failed is a failed update of every container that was to follow it. Which
     * ones those are is read off the state as it is, since nothing has changed yet.
     */
    private static async reportPullFailure(
        target: string,
        wanted: ReadonlySet<string> | null,
        scope: CorrelationScope | undefined,
        error: string,
    ): Promise<void> {
        try {
            const { containers } = await this.getState();
            for (const c of containers) {
                if (wanted && !wanted.has(c.id)) continue;
                if (familiarImageRef(c.configImage ?? c.image) !== familiarImageRef(target)) continue;
                UpdateHistoryService.reportFailure({
                    containerName: containerNameOf(c),
                    containerId: c.id,
                    imageRef: target,
                    error,
                    cause: scope ?? null,
                });
            }
        } catch (err) {
            logger.warn({ err, imageRef: target }, "Could not report the failed update of the containers on an image");
        }
    }

    /**
     * Removes every image no container uses, tagged or not -- `docker image prune -a`. An
     * image a stopped container runs is in use and stays.
     *
     * The images it is about to remove are covered first: their `delete` events arrive while
     * the prune runs, and only a scope that already knows them claims them for this action.
     */
    private static async pruneUnusedImages(docker: Dockerode, scope: CorrelationScope): Promise<void> {
        const [containers, images] = await Promise.all([
            docker.listContainers({ all: true }),
            docker.listImages({ all: false }),
        ]);
        const used = new Set(containers.map((c) => c.ImageID));
        for (const img of images) {
            if (!used.has(img.Id)) scope.covers(img.Id, ...(img.RepoTags ?? []));
        }

        const pruned = await docker.pruneImages({ filters: { dangling: ["false"] } });
        logger.info({ deleted: pruned.ImagesDeleted?.length ?? 0, spaceReclaimed: pruned.SpaceReclaimed }, "Image prune completed");
    }

    /**
     * `docker system prune`, without `-a` and without `--volumes`: stopped containers, unused
     * networks, images without a tag and the build cache. Volumes and tagged images stay.
     *
     * Like `pruneUnusedImages`, it covers what it is about to remove first, so the `destroy`
     * and `delete` events that arrive while it runs are grouped under this action.
     */
    private static async pruneSystem(docker: Dockerode, scope: CorrelationScope): Promise<void> {
        const [stopped, dangling] = await Promise.all([
            docker.listContainers({ all: true, filters: { status: ["created", "exited", "dead"] } }),
            docker.listImages({ filters: { dangling: ["true"] } }),
        ]);
        if (!ContainerReplacement.isPending()) for (const c of stopped) scope.covers(c.Id, ...(c.Names ?? []));
        for (const img of dangling) scope.covers(img.Id);

        // One after the other, in the order the Docker CLI uses: a removed container frees
        // the networks and images it held.
        // A container set aside for an update is stopped, too, and the only way back.
        const keepStopped = ContainerReplacement.isPending();
        if (keepStopped) logger.info("Not pruning stopped containers while one is being recreated");
        const containers = keepStopped ? { ContainersDeleted: null, SpaceReclaimed: 0 } : await docker.pruneContainers();
        const networks = await docker.pruneNetworks();
        const images = await docker.pruneImages({ filters: { dangling: ["true"] } });
        const cache = await docker.pruneBuilder();
        logger.info(
            {
                containers: containers.ContainersDeleted?.length ?? 0,
                networks: networks.NetworksDeleted?.length ?? 0,
                images: images.ImagesDeleted?.length ?? 0,
                spaceReclaimed: (containers.SpaceReclaimed ?? 0) + (images.SpaceReclaimed ?? 0) + (cache.SpaceReclaimed ?? 0),
            },
            "System prune completed",
        );
    }

    /**
     * Executes a Docker action requested by the server -- or, with `trigger: "auto"`, one the
     * agent started itself (the auto-prune) -- and returns the result.
     *
     * The whole action runs inside a correlation scope keyed on the server's `actionId`.
     * Everything Docker reports because of it is stamped with that id on its way through
     * the watcher, so the dashboard groups the request with its consequences without
     * anybody matching names inside a time window.
     *
     * The outcome is reported here too, as an event of the same group. The result goes back
     * over the socket the action came in on, and if that has closed by now it is lost; the
     * event waits in the queue until the server has it.
     */
    static async executeAction(action: DockerAction, options: ExecuteOptions = {}): Promise<DockerActionResult> {
        const { actionId, action: type, target } = action;
        const scope = ActivityService.beginScope(actionId, options.trigger ?? "manual");
        scope.covers(target);
        let result: DockerActionResult;
        // A refusal is expected and passes once the agent has reconnected, so it is reported
        // as a failed action, but not as one anybody has to look at.
        let refused = false;
        try {
            // A unit of work, so a self-update waits for it -- and refuses it while one is
            // under way, which comes back as an ordinary failed action.
            result = await WorkGate.run(`action ${type}`, () => this.runAction(action, scope));
        } catch (err) {
            refused = err instanceof WorkGateClosedError;
            if (refused) logger.info({ action: type, target }, (err as Error).message);
            else logger.error({ err, action: type, target }, "Docker action failed");
            result = {
                actionId,
                success: false,
                error: err instanceof Error ? err.message : String(err),
            };
        }
        // The outcome is the last step of its group, so it waits for the events the action
        // caused: they come over the event stream, after the call that caused them returned.
        const occurredAt = result.success
            ? await ActivityService.settled(scope)
            : ActivityService.outcomeTime(scope);
        // Named explicitly: the outcome is no Docker event a scope could recognise.
        ActivityService.report({
            kind: result.success ? "action.completed" : "action.failed",
            level: result.success || refused ? "info" : "warning",
            occurredAt,
            correlationId: actionId,
            subject: actionSubject(type, target),
            data: result.success
                ? { ...options.data, action: type }
                : { ...options.data, action: type, error: result.error },
        });
        // Ends the scope on every path out. It then lives only for the events still on
        // their way, and closes as soon as it has seen the ones it was told to expect.
        ActivityService.endScope(scope);
        return { ...result, reported: true };
    }

    private static async runAction(action: DockerAction, scope: CorrelationScope): Promise<DockerActionResult> {
        const docker = createDockerode();
        const { actionId, action: type, target, params } = action;
        switch (type) {
            case "container:start": {
                scope.expect(`container.started:${target}`);
                const container = docker.getContainer(target);
                await startWithHealth(container, scope, () => container.start());
                break;
            }
            case "container:stop":
                scope.expect(`container.stopped:${target}`);
                await docker.getContainer(target).stop();
                break;
            case "container:restart": {
                scope.expect(`container.started:${target}`);
                const container = docker.getContainer(target);
                await startWithHealth(container, scope, () => container.restart());
                break;
            }
            case "container:remove":
                scope.expect(`container.removed:${target}`);
                await docker.getContainer(target).remove({ force: true });
                break;
            case "container:pause":
                await docker.getContainer(target).pause();
                break;
            case "container:unpause":
                await docker.getContainer(target).unpause();
                break;
            case "container:recreate":
                await this.updateContainer(target, docker, scope);
                break;
            case "image:prune":
                await this.pruneUnusedImages(docker, scope);
                break;
            case "system:prune":
                await this.pruneSystem(docker, scope);
                break;
            case "image:remove":
                scope.expect(`image.removed:${target}`);
                await docker.getImage(target).remove({ force: params?.force === true });
                break;
            case "image:pull":
                scope.expect(`image.pulled:${target}`);
                await this.updateImage(target, docker, scope);
                break;
            case "image:update":
                await this.pullAndRecreate(target, docker, scope, containerIdsOf(params), forceOf(params));
                break;
            case "volume:remove":
                await docker.getVolume(target).remove();
                break;
            case "network:remove":
                await docker.getNetwork(target).remove();
                break;
            default:
                return { actionId, success: false, error: `Unknown action: ${type}` };
        }
        return { actionId, success: true };
    }
}

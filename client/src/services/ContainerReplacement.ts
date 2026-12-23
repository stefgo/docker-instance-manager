import type Dockerode from "dockerode";
import { logger } from "@dim/shared/node";
import { readJsonFile, removeDataFile, writeJsonFile } from "../core/DataStore.js";

/**
 * Puts a new container in the place of an old one, and the old one back when the new one
 * does not work. The old container is set aside -- renamed and stopped -- and removed only
 * once the new one runs. What is under way is written to the data directory before the first
 * step, so an agent that ended in between settles it on its next start.
 *
 * It brings back the container, not its data: a new version that has converted its volume
 * before it failed leaves the old one with the converted data.
 */

const JOURNAL_FILE = "replacements.json";

/** How long a new container has to run without failing to count as up. */
const STABLE_MS = 10_000;
/** How long one with a healthcheck may take to answer it; one still starting then is kept. */
const HEALTH_MS = 120_000;
const POLL_MS = 1_000;

/** One replacement under way. */
export interface Replacement {
    containerId: string;
    name: string;
    parkedName: string;
    /** Whether the container ran, and so has to run again. */
    running: boolean;
    /** The new container, from the moment it exists. */
    newId?: string;
    startedAt: string;
}

type State = Pick<Dockerode.ContainerInspectInfo["State"], "Running" | "Restarting" | "ExitCode"> & {
    Health?: { Status: string };
};

export type Verdict = "ok" | "wait" | "still-starting" | { failed: string };

/**
 * What the state of a new container says after it has run for `elapsed` ms. One that ended
 * with 0 did its work, as a one-shot container does.
 */
export function judge(state: State, hasHealthcheck: boolean, elapsed: number): Verdict {
    if (!state.Running || state.Restarting) {
        return state.ExitCode === 0 ? "ok" : { failed: `it stopped with exit code ${state.ExitCode}` };
    }
    if (hasHealthcheck) {
        if (state.Health?.Status === "unhealthy") return { failed: "it reported unhealthy" };
        if (state.Health?.Status !== "healthy") return elapsed >= HEALTH_MS ? "still-starting" : "wait";
    }
    return elapsed >= STABLE_MS ? "ok" : "wait";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isGone = (err: unknown): boolean => (err as { statusCode?: number })?.statusCode === 404;

function hasHealthcheck(info: Dockerode.ContainerInspectInfo): boolean {
    const test = info.Config.Healthcheck?.Test;
    return Array.isArray(test) && test.length > 0 && test[0] !== "NONE";
}

async function inspectOrNull(container: Dockerode.Container): Promise<Dockerode.ContainerInspectInfo | null> {
    try {
        return await container.inspect();
    } catch (err) {
        if (isGone(err)) return null;
        throw err;
    }
}

function parseJournal(value: unknown): Replacement[] {
    if (!Array.isArray(value)) return [];
    return value.filter(
        (r): r is Replacement =>
            !!r &&
            typeof r === "object" &&
            ["containerId", "name", "parkedName", "startedAt"].every((k) => typeof r[k] === "string") &&
            typeof r.running === "boolean",
    );
}

export class ContainerReplacement {
    /** What this process has under way. */
    private static readonly active = new Map<string, Replacement>();
    /** What an earlier process left behind and could not be settled yet. */
    private static unsettled: Replacement[] = [];

    /** The names whose container is being replaced: what runs under them is not decided yet. */
    static names(): Set<string> {
        return new Set([...this.active.values()].map((r) => r.name));
    }

    /** Whether this container is one set aside by a replacement under way. */
    static isParked(containerId: string): boolean {
        return this.active.has(containerId);
    }

    /** Whether a stopped container may be one that is still needed: no container prune then. */
    static isPending(): boolean {
        return this.active.size > 0 || this.unsettled.length > 0;
    }

    private static save(): void {
        const all = [...this.unsettled, ...this.active.values()];
        if (all.length === 0) removeDataFile(JOURNAL_FILE);
        else writeJsonFile(JOURNAL_FILE, all);
    }

    /**
     * Replaces the container `info` describes with one created from `options`. `start` starts
     * the new one, and is called only where the old one was running. Throws when the new one
     * did not work; the message says whether the old one is back.
     */
    static async replace(
        docker: Dockerode,
        info: Dockerode.ContainerInspectInfo,
        options: Dockerode.ContainerCreateOptions,
        start: (created: Dockerode.Container) => Promise<unknown>,
    ): Promise<void> {
        const name = info.Name.replace(/^\//, "");
        if (this.active.has(info.Id) || this.names().has(name)) {
            throw new Error(`Container ${name} is already being recreated`);
        }
        const old = docker.getContainer(info.Id);
        const record: Replacement = {
            containerId: info.Id,
            name,
            parkedName: `${name}-rollback-${Date.now()}`,
            running: info.State.Running || info.State.Paused,
            startedAt: new Date().toISOString(),
        };
        this.active.set(info.Id, record);
        this.save();

        try {
            await old.rename({ name: record.parkedName });
            if (record.running) {
                // A paused container takes no signal, and would keep its ports.
                if (info.State.Paused) await old.unpause().catch(() => {});
                await old.stop().catch(() => {});
            }
            const created = await docker.createContainer(options);
            record.newId = created.id;
            this.save();
            if (record.running) {
                await start(created);
                await this.verify(created, name);
            }
        } catch (err) {
            await this.rollBack(docker, record, err);
        }

        // One that cannot be removed is left behind stopped, which costs disk space only. Its
        // volumes stay in any case: the new container uses them.
        await old.remove({ force: true }).catch((err) => {
            if (!isGone(err)) logger.warn({ err, container: record.parkedName }, "Could not remove the replaced container; remove it by hand");
        });
        this.active.delete(info.Id);
        this.save();
    }

    private static async verify(container: Dockerode.Container, name: string): Promise<void> {
        const began = Date.now();
        for (;;) {
            const info = await container.inspect();
            const verdict = judge(info.State as State, hasHealthcheck(info), Date.now() - began);
            if (verdict === "ok") return;
            if (verdict === "still-starting") {
                logger.warn({ container: name }, "The new container has not become healthy yet; it is kept");
                return;
            }
            if (typeof verdict === "object") throw new Error(`The new container did not work: ${verdict.failed}`);
            await sleep(POLL_MS);
        }
    }

    /** Puts the old container back, and throws either way: the update has failed. */
    private static async rollBack(docker: Dockerode, record: Replacement, cause: unknown): Promise<never> {
        logger.error({ err: cause, container: record.name }, "Recreating a container failed; putting the old one back");
        try {
            await this.restore(docker, record);
        } catch (err) {
            logger.error({ err, container: record.name, parkedAs: record.parkedName }, "Could not put the old container back");
            // Kept in the journal: the next start of the agent tries again.
            this.active.delete(record.containerId);
            this.unsettled.push(record);
            this.save();
            throw new Error(
                `${messageOf(cause)}. The previous container could not be put back (${messageOf(err)}); it is kept as ${record.parkedName}`,
                { cause: err },
            );
        }
        this.active.delete(record.containerId);
        this.save();
        throw new Error(`${messageOf(cause)}. The previous container was put back`, { cause });
    }

    /** Removes the new container, if there is one, and gives the old one its name back. */
    private static async restore(docker: Dockerode, record: Replacement): Promise<void> {
        if (record.newId) {
            await docker
                .getContainer(record.newId)
                .remove({ force: true })
                .catch((err) => {
                    if (!isGone(err)) throw err;
                });
        }
        const old = docker.getContainer(record.containerId);
        const info = await old.inspect();
        if (info.Name.replace(/^\//, "") !== record.name) await old.rename({ name: record.name });
        if (record.running && !info.State.Running) await old.start();
    }

    /**
     * Settles what an agent that ended halfway through left behind: the new container stays
     * where it works, and the old one comes back where it does not or never existed. Called
     * once at start, before anything else touches a container. Never throws.
     */
    static async recover(docker: Dockerode): Promise<void> {
        const left = parseJournal(readJsonFile(JOURNAL_FILE));
        for (const record of left) {
            try {
                await this.settle(docker, record);
            } catch (err) {
                logger.error(
                    { err, container: record.name, parkedAs: record.parkedName },
                    "Could not settle an interrupted recreate; it is tried again at the next start",
                );
                this.unsettled.push(record);
            }
        }
        if (left.length > 0) this.save();
    }

    private static async settle(docker: Dockerode, record: Replacement): Promise<void> {
        const old = docker.getContainer(record.containerId);
        // Without the old one there is nothing left to do: the replacement was through.
        if (!(await inspectOrNull(old))) return;

        // By name as well: the agent may have ended before it noted the id, and somebody may
        // have recreated the container by hand since.
        const current = await inspectOrNull(docker.getContainer(record.newId ?? record.name)) ??
            await inspectOrNull(docker.getContainer(record.name));
        if (current && current.Id !== record.containerId) {
            const verdict = judge(current.State as State, hasHealthcheck(current), HEALTH_MS);
            // One created and never started reports exit code 0, and has shown nothing.
            const neverStarted = (current.State as { Status?: string }).Status === "created";
            if (typeof verdict === "string" && !(record.running && neverStarted)) {
                await old.remove({ force: true });
                logger.info({ container: record.name }, "Finished a recreate the last run of the agent had begun");
                return;
            }
            record.newId = current.Id;
        }
        await this.restore(docker, record);
        logger.warn({ container: record.name }, "Put back a container whose recreate was interrupted");
    }
}

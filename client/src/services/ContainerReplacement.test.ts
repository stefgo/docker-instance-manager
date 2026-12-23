import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type Dockerode from "dockerode";

const disk = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../core/DataStore.js", () => ({
    readJsonFile: (name: string) => disk.get(name) ?? null,
    writeJsonFile: (name: string, value: unknown) => {
        disk.set(name, JSON.parse(JSON.stringify(value)));
        return true;
    },
    removeDataFile: (name: string) => void disk.delete(name),
}));

const JOURNAL = "replacements.json";

interface Fake {
    id: string;
    name: string;
    status: "created" | "running" | "paused" | "exited";
    exitCode: number;
    health?: string;
    healthcheck?: boolean;
}

/** What a container does once it is started. */
type Behaviour = (c: Fake) => void;

/** As much of Docker as a replacement needs: names are unique, and every call is counted. */
class FakeDocker {
    containers = new Map<string, Fake>();
    calls: string[] = [];
    onStart: Behaviour = () => {};
    /** The agent is gone after this many changes: nothing it does any more takes effect. */
    dieAfter = Infinity;
    failOn: string | null = null;

    add(c: Partial<Fake> & { id: string; name: string }): void {
        this.containers.set(c.id, { status: "running", exitCode: 0, ...c });
    }

    byName(name: string): Fake | undefined {
        return [...this.containers.values()].find((c) => c.name === name);
    }

    private async change(what: string, apply: () => void): Promise<void> {
        if (this.calls.length >= this.dieAfter) await new Promise(() => {});
        this.calls.push(what);
        if (this.failOn === what) throw new Error(`${what} failed`);
        apply();
    }

    getContainer(ref: string): Dockerode.Container {
        const find = (): Fake => {
            const c = this.containers.get(ref) ?? this.byName(ref);
            if (!c) throw Object.assign(new Error("no such container"), { statusCode: 404 });
            return c;
        };
        return {
            id: ref,
            inspect: async () => {
                const c = find();
                return {
                    Id: c.id,
                    Name: `/${c.name}`,
                    Config: { Healthcheck: c.healthcheck ? { Test: ["CMD", "x"] } : undefined },
                    State: {
                        Status: c.status,
                        Running: c.status === "running" || c.status === "paused",
                        Paused: c.status === "paused",
                        Restarting: false,
                        ExitCode: c.exitCode,
                        Health: c.health ? { Status: c.health } : undefined,
                    },
                };
            },
            rename: ({ name }: { name: string }) =>
                this.change("rename", () => {
                    if (this.byName(name)) throw new Error(`name ${name} is taken`);
                    find().name = name;
                }),
            stop: () => this.change("stop", () => void (find().status = "exited")),
            unpause: () => this.change("unpause", () => void (find().status = "running")),
            start: () =>
                this.change("start", () => {
                    const c = find();
                    c.status = "running";
                    if (c.id !== "old") this.onStart(c);
                }),
            remove: () => this.change("remove", () => void this.containers.delete(find().id)),
        } as unknown as Dockerode.Container;
    }

    async createContainer(options: { name: string }): Promise<Dockerode.Container> {
        await this.change("create", () => {
            if (this.byName(options.name)) throw new Error(`name ${options.name} is taken`);
            this.add({ id: "new", name: options.name, status: "created" });
        });
        return this.getContainer("new");
    }
}

let docker: FakeDocker;
let ContainerReplacement: typeof import("./ContainerReplacement.js").ContainerReplacement;
let judge: typeof import("./ContainerReplacement.js").judge;

/** A new agent process: the module's memory is gone, the disk and Docker are not. */
async function restartAgent(): Promise<void> {
    vi.resetModules();
    ({ ContainerReplacement, judge } = await import("./ContainerReplacement.js"));
}

const asDocker = () => docker as unknown as Dockerode;
const begin = async () =>
    ContainerReplacement.replace(
        asDocker(),
        await docker.getContainer("old").inspect(),
        { name: "db" } as Dockerode.ContainerCreateOptions,
        (created) => created.start(),
    );
/** Runs the replacement to its end; answers its error message, or null. */
async function replace(): Promise<string | null> {
    const done = begin().then(
        () => null,
        (err: Error) => err.message,
    );
    await vi.advanceTimersByTimeAsync(130_000);
    return done;
}
const onlyOne = () => [...docker.containers.values()].map((c) => [c.id, c.name, c.status]);

beforeEach(async () => {
    vi.useFakeTimers();
    disk.clear();
    docker = new FakeDocker();
    docker.add({ id: "old", name: "db" });
    await restartAgent();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("replace", () => {
    it("removes the old container only once the new one has run for a while", async () => {
        const done = begin();
        await vi.advanceTimersByTimeAsync(8_000);
        expect(docker.containers.has("old")).toBe(true);
        expect(ContainerReplacement.isParked("old")).toBe(true);
        expect(ContainerReplacement.isPending()).toBe(true);
        await vi.advanceTimersByTimeAsync(5_000);
        await done;
        expect(onlyOne()).toEqual([["new", "db", "running"]]);
        expect(disk.has(JOURNAL)).toBe(false);
        expect(ContainerReplacement.isPending()).toBe(false);
    });

    it("puts the old container back when the new one ends with an error", async () => {
        docker.onStart = (c) => {
            c.status = "exited";
            c.exitCode = 1;
        };
        expect(await replace()).toMatch(/exit code 1.*was put back/);
        expect(onlyOne()).toEqual([["old", "db", "running"]]);
        expect(disk.has(JOURNAL)).toBe(false);
    });

    it("puts it back when the new one reports unhealthy, however late", async () => {
        docker.onStart = (c) => {
            c.healthcheck = true;
            c.health = "starting";
            setTimeout(() => void (c.health = "unhealthy"), 90_000);
        };
        expect(await replace()).toMatch(/unhealthy.*was put back/);
        expect(onlyOne()).toEqual([["old", "db", "running"]]);
    });

    it.each(["rename", "create", "start"])("puts it back when %s fails", async (call) => {
        docker.failOn = call;
        // The old one is started again by the same call that failed for the new one.
        if (call === "start") docker.onStart = () => {};
        const start = docker.failOn;
        const message = replace();
        await vi.advanceTimersByTimeAsync(0);
        expect(await message).toContain(`${start} failed`);
        if (call !== "start") expect(onlyOne()).toEqual([["old", "db", "running"]]);
        // Where even the way back failed, the next start of the agent finishes it.
        docker.failOn = null;
        await restartAgent();
        await ContainerReplacement.recover(asDocker());
        expect(onlyOne()).toEqual([["old", "db", "running"]]);
        expect(disk.has(JOURNAL)).toBe(false);
    });

    it("keeps one that is still starting, and one that did its work", async () => {
        docker.onStart = (c) => {
            c.healthcheck = true;
            c.health = "starting";
        };
        expect(await replace()).toBeNull();
        expect(onlyOne()).toEqual([["new", "db", "running"]]);
        expect(judge({ Running: false, Restarting: false, ExitCode: 0 }, false, 0)).toBe("ok");
    });

    it("creates the new one for a stopped container and does not start it", async () => {
        docker.containers.get("old")!.status = "exited";
        expect(await replace()).toBeNull();
        expect(onlyOne()).toEqual([["new", "db", "created"]]);
        expect(docker.calls).not.toContain("start");
    });

    it("wakes a paused container, so that it can be stopped", async () => {
        docker.containers.get("old")!.status = "paused";
        expect(await replace()).toBeNull();
        expect(docker.calls.slice(0, 3)).toEqual(["rename", "unpause", "stop"]);
    });

    it("refuses a second replacement of the same container", async () => {
        const first = begin();
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(begin()).rejects.toThrow(/already being recreated/);
        await vi.advanceTimersByTimeAsync(15_000);
        await first;
    });
});

describe("recover", () => {
    // rename, stop, create, start, remove: the agent dies after each of them in turn.
    it.each([0, 1, 2, 3, 4])("leaves exactly one running container when the agent ended after %i steps", async (steps) => {
        docker.dieAfter = steps;
        void begin();
        await vi.advanceTimersByTimeAsync(130_000);
        expect(docker.calls).toHaveLength(steps);

        docker.dieAfter = Infinity;
        await restartAgent();
        await ContainerReplacement.recover(asDocker());
        // From the start of the new one on it is the one that works.
        expect(onlyOne()).toEqual([[steps >= 4 ? "new" : "old", "db", "running"]]);
        expect(disk.has(JOURNAL)).toBe(false);
    });

    it("puts the old one back when the new one has failed meanwhile", async () => {
        docker.dieAfter = 4;
        void begin();
        await vi.advanceTimersByTimeAsync(2_000);
        Object.assign(docker.containers.get("new")!, { status: "exited", exitCode: 137 });
        docker.dieAfter = Infinity;
        await restartAgent();
        await ContainerReplacement.recover(asDocker());
        expect(onlyOne()).toEqual([["old", "db", "running"]]);
    });

    it("keeps what it cannot settle for the next start, and no prune until then", async () => {
        docker.dieAfter = 3;
        void begin();
        await vi.advanceTimersByTimeAsync(2_000);
        docker.dieAfter = Infinity;
        docker.failOn = "rename";
        await restartAgent();
        await ContainerReplacement.recover(asDocker());
        expect(disk.has(JOURNAL)).toBe(true);
        expect(ContainerReplacement.isPending()).toBe(true);
    });

    it("does nothing without a journal, or with one it cannot read", async () => {
        await ContainerReplacement.recover(asDocker());
        disk.set(JOURNAL, [{ name: "db" }, null, "x"]);
        await ContainerReplacement.recover(asDocker());
        expect(docker.calls).toEqual([]);
    });
});

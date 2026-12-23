import fs from "fs";
import type Dockerode from "dockerode";

/**
 * Which container this agent runs in. It must never recreate that one itself -- stopping it
 * ends the process halfway through -- so what cannot be told is said to be unclear.
 */

const FULL_ID = /(?:^|\/)([0-9a-f]{64})\//;
const HOSTNAME_ID = /^[0-9a-f]{12,64}$/;
/** The files Docker mounts into every container from the directory it keeps for it. */
const DOCKER_FILES = new Set(["/etc/hostname", "/etc/hosts", "/etc/resolv.conf"]);

/**
 * The id from `/proc/self/mountinfo`: Docker mounts `/etc/hostname` and two more files from
 * `…/containers/<id>/`. Unlike the hostname this holds with `network_mode: host`, where the
 * container carries the host's name, and with a `hostname:` of its own.
 */
export function idFromMountinfo(mountinfo: string): string | null {
    for (const line of mountinfo.split("\n")) {
        // mountinfo(5): id, parent, major:minor, root within the file system, mount point, …
        const [, , , root, mountPoint] = line.split(" ");
        if (!root || !DOCKER_FILES.has(mountPoint)) continue;
        const id = FULL_ID.exec(root)?.[1];
        if (id) return id;
    }
    return null;
}

/** The id from both sources. A hostname that is no id says nothing and gives none. */
export function ownIdFrom(mountinfo: string, hostname: string | undefined): string | null {
    return idFromMountinfo(mountinfo) ?? (hostname && HOSTNAME_ID.test(hostname) ? hostname : null);
}

/** Whether `containerId` and the own id name one container; either may be the short form. */
export function sameContainer(containerId: string, ownId: string | null): boolean {
    return !!ownId && (containerId.startsWith(ownId) || ownId.startsWith(containerId));
}

export type Role = "self" | "other" | "unclear";

/**
 * What a container is to this agent. An agent's container is known by `DIM_CONTAINER`, which
 * its image sets. One of those that is not recognisably this one counts as another agent only
 * where the own id can be relied on: a container that shares another one's network is given
 * that one's `/etc/hostname`, and the id read from it is then the wrong one.
 */
export function roleOf(
    info: Pick<Dockerode.ContainerInspectInfo, "Id"> & {
        Config: { Env?: string[] | null };
        HostConfig: { NetworkMode?: string };
    },
    ownId: string | null,
    ownImageSetsMarker = process.env.DIM_CONTAINER === "true",
): Role {
    const isAgent = (info.Config.Env ?? []).includes("DIM_CONTAINER=true");
    const matches = sameContainer(info.Id, ownId);
    // An image that does not set the variable, while this process has it, is no agent's: the
    // id came from the container whose network this one shares.
    if (!isAgent) return matches && !ownImageSetsMarker ? "self" : "other";
    if (matches) return "self";
    const sharesNetwork = (info.HostConfig.NetworkMode ?? "").startsWith("container:");
    return ownId === null || sharesNetwork ? "unclear" : "other";
}

let cached: string | null | undefined;

/** The id of the container this process runs in, or null outside one or when it cannot be told. */
export function ownContainerId(): string | null {
    if (cached !== undefined) return cached;
    cached = null;
    if (!inContainer()) return cached;
    let mountinfo = "";
    try {
        mountinfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
        // The hostname is what is left.
    }
    cached = ownIdFrom(mountinfo, process.env.HOSTNAME);
    return cached;
}

export function inContainer(): boolean {
    return process.env.DIM_CONTAINER === "true" || fs.existsSync("/.dockerenv");
}

/** `roleOf` for this process. One that runs in no container is none of them. */
export function roleHere(info: Parameters<typeof roleOf>[0]): Role {
    return inContainer() ? roleOf(info, ownContainerId()) : "other";
}

import path from "node:path";
import Dockerode from "dockerode";

/** `Config` of a container or an image, read loosely: dockerode's types miss half of it. */
type ConfigShape = Record<string, unknown>;

/**
 * Settings a container carries that its image may have supplied. Each is compared with the
 * old image and kept only where it differs -- see `buildCreateOptions`.
 */
const IMAGE_DEFAULTS = ["User", "WorkingDir", "Entrypoint", "Cmd", "Healthcheck", "StopSignal"] as const;

/** Settings only a container has, copied as they are. */
const CONTAINER_ONLY = ["Domainname", "Tty", "OpenStdin", "StdinOnce", "StopTimeout"] as const;

/** Empty and absent are the same setting; `inspect` reports them either way. */
function normalized(value: unknown): unknown {
    if (value === undefined || value === null || value === "") return null;
    if (Array.isArray(value) && value.length === 0) return null;
    return value;
}

function sameValue(a: unknown, b: unknown): boolean {
    return JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));
}

/**
 * A mount target the way Docker lists it among the mounts. The settings keep it as it was
 * typed, `/data/` included, and Docker refuses two mounts that differ only in that.
 */
const cleanTarget = (target: string): string => path.posix.resolve("/", target);

/**
 * The host configuration with every volume the container uses named in it. A volume nobody
 * named -- `VOLUME` in the image, `-v /data` -- is in none of the settings, only among the
 * mounts, and a container created without it gets a new, empty one: a database started that
 * way comes up without its data. Docker Compose carries them over the same way.
 */
function withKeptVolumes(info: Dockerode.ContainerInspectInfo): Dockerode.HostConfig {
    const host = info.HostConfig;
    const volumes = new Map(
        ((info.Mounts ?? []) as { Type?: string; Name?: string; Destination: string; RW: boolean }[])
            .filter((m) => m.Type === "volume" && m.Name)
            .map((m) => [m.Destination, m]),
    );
    // `source:/target[:mode]`; a target cannot contain a colon.
    for (const bind of host.Binds ?? []) volumes.delete(cleanTarget(bind.split(":")[1]));

    const mounts = (host.Mounts ?? []).map((mount) => {
        const target = cleanTarget(mount.Target);
        const used = volumes.get(target);
        volumes.delete(target);
        return used && mount.Type === "volume" && !mount.Source ? { ...mount, Source: used.Name! } : mount;
    });
    for (const [target, used] of volumes) {
        mounts.push({ Type: "volume", Source: used.Name!, Target: target, ReadOnly: !used.RW });
    }
    return mounts.length > 0 ? { ...host, Mounts: mounts } : host;
}

/**
 * The configuration a container is created from again, on `image`.
 *
 * `inspect` reports a container's configuration merged with the defaults of the image it was
 * created from, and nothing marks which is which. Copied whole, those defaults would outlive
 * the image they came from: a release that changes its entrypoint, its working directory or
 * an environment default would be recreated with the old one. So whatever the old image
 * already had is left out and the new image supplies its own; what differs is what somebody
 * set, and that is kept. Without the old image to compare against, everything is copied.
 *
 * A carried entrypoint takes its command along even where that equals the image's: Docker
 * drops the image's command as soon as an entrypoint is given, so leaving it out would run
 * the entrypoint without one.
 */
export function buildCreateOptions(
    info: Dockerode.ContainerInspectInfo,
    image: string,
    imageConfig: ConfigShape | null,
): Dockerode.ContainerCreateOptions {
    const config = info.Config as unknown as ConfigShape;
    const options: ConfigShape = {
        name: info.Name.replace(/^\//, ""),
        Image: image,
    };

    const inherited = (key: string): boolean => imageConfig !== null && sameValue(config[key], imageConfig[key]);
    for (const key of IMAGE_DEFAULTS) {
        if (normalized(config[key]) !== null && !inherited(key)) options[key] = config[key];
    }
    if ("Entrypoint" in options && config.Cmd != null) options.Cmd = config.Cmd;

    for (const key of CONTAINER_ONLY) {
        if (config[key] !== undefined && config[key] !== null) options[key] = config[key];
    }

    // A container in another one's network namespace (`network_mode: container:…`) has no
    // network settings of its own, yet `inspect` reports the other container's hostname and
    // the image's exposed ports for it. Docker refuses both on create.
    const sharedNetwork = (info.HostConfig.NetworkMode ?? "").startsWith("container:");

    // Docker names a container's host after its own id unless told otherwise. Carried over,
    // the old id would become a fixed hostname -- and the agent finds its own container by
    // exactly that value.
    const hostname = typeof config.Hostname === "string" ? config.Hostname : "";
    if (hostname && !sharedNetwork && !info.Id.startsWith(hostname)) options.Hostname = hostname;

    const imageEnv = new Set(Array.isArray(imageConfig?.Env) ? (imageConfig.Env as string[]) : []);
    const env = (info.Config.Env ?? []).filter((entry) => !imageEnv.has(entry));
    if (env.length > 0) options.Env = env;

    const imageLabels = (imageConfig?.Labels ?? {}) as Record<string, string>;
    const labels = Object.fromEntries(
        Object.entries(info.Config.Labels ?? {}).filter(([key, value]) => imageLabels[key] !== value),
    );
    if (Object.keys(labels).length > 0) options.Labels = labels;

    if (info.Config.ExposedPorts && !sharedNetwork) options.ExposedPorts = info.Config.ExposedPorts;
    options.HostConfig = withKeptVolumes(info);

    // API ≥ v1.44: all networks can be passed at once in NetworkingConfig.
    const networks = info.NetworkSettings.Networks ?? {};
    if (Object.keys(networks).length > 0) options.NetworkingConfig = { EndpointsConfig: networks };

    return options as Dockerode.ContainerCreateOptions;
}

/** The configuration of the image a container was created from, or null once it is gone. */
export async function imageConfigOf(
    docker: Dockerode,
    info: Dockerode.ContainerInspectInfo,
): Promise<ConfigShape | null> {
    try {
        const image = await docker.getImage(info.Image).inspect();
        return (image.Config as unknown as ConfigShape) ?? null;
    } catch {
        return null;
    }
}

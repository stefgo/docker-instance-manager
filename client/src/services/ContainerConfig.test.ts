import { describe, expect, it } from "vitest";
import type Dockerode from "dockerode";
import { buildCreateOptions } from "./ContainerConfig.js";

const ID = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const inspect = (
    config: Record<string, unknown> = {},
    networkMode = "bridge",
    networks: Record<string, unknown> = { bridge: {} },
): Dockerode.ContainerInspectInfo =>
    ({
        Id: ID,
        Name: "/web",
        Config: { Image: "nginx:1.27", Hostname: ID.slice(0, 12), ...config },
        HostConfig: { NetworkMode: networkMode },
        NetworkSettings: { Networks: networks },
    }) as unknown as Dockerode.ContainerInspectInfo;

describe("buildCreateOptions", () => {
    it("carries a hostname somebody set, but not the one Docker derived from the id", () => {
        expect(buildCreateOptions(inspect(), "nginx:1.28", null).Hostname).toBeUndefined();
        expect(buildCreateOptions(inspect({ Hostname: "web" }), "nginx:1.28", null).Hostname).toBe("web");
    });

    it("carries exposed ports and networks", () => {
        const options = buildCreateOptions(inspect({ ExposedPorts: { "80/tcp": {} } }), "nginx:1.28", null);
        expect(options.ExposedPorts).toEqual({ "80/tcp": {} });
        expect(options.NetworkingConfig).toEqual({ EndpointsConfig: { bridge: {} } });
    });

    it("keeps the volumes nobody named, and leaves the named ones to their settings", () => {
        const info = inspect();
        Object.assign(info, {
            HostConfig: {
                NetworkMode: "bridge",
                Binds: ["config:/etc/app:ro", "/srv/data:/srv"],
                Mounts: [{ Type: "volume", Source: "", Target: "/cache" }, { Type: "volume", Source: "logs", Target: "/logs" }],
            },
            Mounts: [
                { Type: "volume", Name: "config", Destination: "/etc/app", RW: false },
                { Type: "bind", Source: "/srv/data", Destination: "/srv", RW: true },
                { Type: "volume", Name: "aaa", Destination: "/cache", RW: true },
                { Type: "volume", Name: "logs", Destination: "/logs", RW: true },
                { Type: "volume", Name: "bbb", Destination: "/var/lib/postgresql/data", RW: true },
            ],
        });
        const host = buildCreateOptions(info, "postgres:17", null).HostConfig;
        expect(host?.Binds).toEqual(["config:/etc/app:ro", "/srv/data:/srv"]);
        expect(host?.Mounts).toEqual([
            { Type: "volume", Source: "aaa", Target: "/cache" },
            { Type: "volume", Source: "logs", Target: "/logs" },
            { Type: "volume", Source: "bbb", Target: "/var/lib/postgresql/data", ReadOnly: false },
        ]);
    });

    it("recognises a volume whose target was typed with extra slashes", () => {
        const info = inspect();
        const hostConfig = {
            NetworkMode: "bridge",
            Binds: ["data:/data/", "sub://srv//sub/:ro"],
            Mounts: [{ Type: "volume", Source: "logs", Target: "/logs/" }, { Type: "volume", Source: "", Target: "/cache/" }],
        };
        Object.assign(info, {
            HostConfig: hostConfig,
            Mounts: [
                { Type: "volume", Name: "data", Destination: "/data", RW: true },
                { Type: "volume", Name: "sub", Destination: "/srv/sub", RW: false },
                { Type: "volume", Name: "logs", Destination: "/logs", RW: true },
                { Type: "volume", Name: "aaa", Destination: "/cache", RW: true },
            ],
        });
        const host = buildCreateOptions(info, "postgres:17", null).HostConfig;
        expect(host?.Binds).toEqual(hostConfig.Binds);
        // Nothing twice, and the unnamed one keeps its data.
        expect(host?.Mounts).toEqual([
            { Type: "volume", Source: "logs", Target: "/logs/" },
            { Type: "volume", Source: "aaa", Target: "/cache/" },
        ]);
    });

    it("leaves hostname and exposed ports out for a container in another one's network", () => {
        const info = inspect(
            { Hostname: "fedcba987654", ExposedPorts: { "3000/tcp": {} } },
            "container:fedcba9876543210",
            {},
        );
        const options = buildCreateOptions(info, "ghcr.io/tale/headplane:latest", null);
        expect(options.Hostname).toBeUndefined();
        expect(options.ExposedPorts).toBeUndefined();
        expect(options.NetworkingConfig).toBeUndefined();
        expect(options.HostConfig?.NetworkMode).toBe("container:fedcba9876543210");
    });
});

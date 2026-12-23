import { describe, expect, it } from "vitest";
import { idFromMountinfo, ownIdFrom, roleOf } from "./OwnContainer.js";

const ID = "0123456789abcdef".repeat(4);
const OTHER = "fedcba9876543210".repeat(4);
const mount = (root: string, at: string) => `1234 1200 8:1 ${root} ${at} rw,relatime - ext4 /dev/sda1 rw`;

describe("idFromMountinfo", () => {
    it("reads the id off the files Docker mounts, wherever its directory is", () => {
        for (const dir of ["/var/lib/docker/containers", "/containers", "", "/home/u/.local/share/docker/containers"]) {
            const text = [mount("/", "/"), mount(`${dir}/${ID}/hostname`, "/etc/hostname")].join("\n");
            expect(idFromMountinfo(text), dir).toBe(ID);
        }
    });

    it("does not take another container's directory for its own", () => {
        const text = mount(`/var/lib/docker/containers/${OTHER}/logs`, "/logs");
        expect(idFromMountinfo(text)).toBeNull();
        expect(idFromMountinfo("")).toBeNull();
    });
});

describe("ownIdFrom", () => {
    it("takes the hostname only where it is an id", () => {
        expect(ownIdFrom("", ID.slice(0, 12))).toBe(ID.slice(0, 12));
        // network_mode: host, or a hostname of its own.
        expect(ownIdFrom("", "docker-host-01")).toBeNull();
        expect(ownIdFrom("", undefined)).toBeNull();
        expect(ownIdFrom(mount(`/x/${ID}/hosts`, "/etc/hosts"), "docker-host-01")).toBe(ID);
    });
});

describe("roleOf", () => {
    const info = (Id: string, agent: boolean, NetworkMode = "bridge") => ({
        Id,
        Config: { Env: agent ? ["DIM_CONTAINER=true"] : [] },
        HostConfig: { NetworkMode },
    });

    it("recognises itself by the short id as well", () => {
        expect(roleOf(info(ID, true), ID, true)).toBe("self");
        expect(roleOf(info(ID, true), ID.slice(0, 12), true)).toBe("self");
    });

    it("tells another container and another agent apart from itself", () => {
        expect(roleOf(info(OTHER, false), ID, true)).toBe("other");
        expect(roleOf(info(OTHER, true), ID, true)).toBe("other");
        expect(roleOf(info(OTHER, false), null, true)).toBe("other");
    });

    it("says so where it cannot tell", () => {
        expect(roleOf(info(ID, true), null, true)).toBe("unclear");
        // Shares the network of OTHER, and so reads that one's id as its own.
        expect(roleOf(info(ID, true, `container:${OTHER}`), OTHER, true)).toBe("unclear");
        expect(roleOf(info(OTHER, false), OTHER, true)).toBe("other");
    });

    it("recognises an image of one's own that does not set the variable", () => {
        expect(roleOf(info(ID, false), ID, false)).toBe("self");
    });
});

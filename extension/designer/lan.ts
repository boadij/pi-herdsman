import childProcess from "node:child_process";
import { createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import fs, {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { herdsmanDataRoot } from "../storage.ts";

export function privateIPv4(address: string) {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function lanInterfaces(interfaces = networkInterfaces()) {
  const entries = Object.entries(interfaces).flatMap(([name, values]) =>
    (values ?? []).map(({ address, internal, mac }) => ({ name, address, internal, mac })),
  );
  return entries.filter(
    ({ name, address, internal, mac }) =>
      !internal &&
      privateIPv4(address) &&
      /^[\w.:-]+$/.test(name) &&
      /^(?:[\da-f]{2}:){5}[\da-f]{2}$/i.test(mac) &&
      mac !== "00:00:00:00:00:00" &&
      entries.filter((entry) => entry.address === address).length === 1,
  );
}

export type LanInterface = ReturnType<typeof lanInterfaces>[number];
export type LanPrompt = (message: string, signal: AbortSignal) => Promise<string | undefined>;

export function assigned(selected: LanInterface, interfaces = networkInterfaces()) {
  return lanInterfaces(interfaces).some(
    ({ name, address, mac }) =>
      selected.name === name && selected.address === address && selected.mac === mac,
  );
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid Designer HTTPS identity");
}

// Never follow a redirected storage path, fix permissions, replace or regenerate existing material.
export function lanCertificate(address: string, root = herdsmanDataRoot()) {
  try {
    check(isIPv4(address) && isAbsolute(root) && process.getuid);
    const uid = process.getuid();
    const destination = join(root, "designer");
    let directory = destination;
    const directoryId = (path: string) => {
      const stat = lstatSync(path, { bigint: true });
      check(stat.isDirectory() && stat.uid === BigInt(uid) && realpathSync.native(path) === path);
      check(path === directory ? (stat.mode & 0o7777n) === 0o700n : !(stat.mode & 0o022n));
      return [stat.dev, stat.ino].join(":");
    };
    const agent = dirname(root);
    const parent = directoryId(agent);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const data = directoryId(root);
    const fresh = !lstatSync(destination, { throwIfNoEntry: false });
    if (fresh) directory = fs.mkdtempSync(join(root, ".designer-"));
    const id = directoryId(directory);
    function stable() {
      check(
        directoryId(agent) === parent &&
          directoryId(root) === data &&
          directoryId(directory) === id,
      );
    }
    const files: (() => boolean)[] = [];
    const cleanup: (() => void)[] = [];
    function material(name: string, create: () => Buffer | string) {
      stable();
      const path = join(directory, name);
      if (fresh) {
        const bytes = create();
        stable();
        const output = openSync(path, "wx", 0o600);
        try {
          const created = fstatSync(output, { bigint: true });
          cleanup.push(() => {
            const live = lstatSync(path, { bigint: true, throwIfNoEntry: false });
            if (live?.dev === created.dev && live.ino === created.ino) unlinkSync(path);
          });
          writeFileSync(output, bytes);
        } finally {
          closeSync(output);
        }
      }
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd, { bigint: true });
        check(
          stat.isFile() &&
            stat.uid === BigInt(uid) &&
            stat.nlink === 1n &&
            (stat.mode & 0o7777n) === 0o600n &&
            stat.size <= 16384n,
        );
        const bytes = readFileSync(fd);
        files.push(() => {
          const live = lstatSync(join(directory, name), { bigint: true });
          return live.dev === stat.dev && live.ino === stat.ino && live.ctimeNs === stat.ctimeNs;
        });
        stable();
        return bytes;
      } finally {
        closeSync(fd);
      }
    }
    try {
      const key = material("key.pem", () =>
        generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
          type: "pkcs8",
          format: "pem",
        }),
      );
      const cert = material("cert.pem", () => {
        const result = childProcess.spawnSync(
          "openssl",
          [
            "req",
            "-x509",
            "-key",
            join(directory, "key.pem"),
            "-config",
            "/dev/null",
            "-subj",
            "/CN=Herdsman Designer",
            "-days",
            "90",
            "-addext",
            "basicConstraints=critical,CA:FALSE",
            "-addext",
            "subjectAltName=IP:" + address,
          ],
          { cwd: "/", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 16384 },
        );
        check(result.status === 0);
        stable();
        return result.stdout;
      });
      const leaf = new X509Certificate(cert);
      const valid = () => {
        stable();
        return (
          files.every((current) => current()) &&
          leaf.validFromDate.getTime() <= Date.now() &&
          Date.now() < leaf.validToDate.getTime()
        );
      };
      check(
        valid() &&
          !leaf.ca &&
          leaf.subjectAltName === "IP Address:" + address &&
          leaf.checkIP(address) === address &&
          leaf.checkPrivateKey(createPrivateKey(key)) &&
          leaf.verify(leaf.publicKey) &&
          leaf.checkIssued(leaf),
      );
      if (fresh) {
        // Publish both files together. POSIX rename cannot replace a nonempty identity.
        check(!lstatSync(destination, { throwIfNoEntry: false }));
        renameSync(directory, destination);
        directory = destination;
        check(valid());
      }
      return { key, cert: leaf.toString(), fingerprint: leaf.fingerprint256, valid };
    } finally {
      if (directory !== destination) {
        stable();
        for (const remove of cleanup) remove();
        rmdirSync(directory);
      }
    }
  } catch {
    throw new Error(
      "Cannot verify Designer HTTPS identity. Check private agent storage, certificate IP and validity, matching key and OpenSSL support. Existing files are not replaced.",
    );
  }
}

export function lanTransport(selected: LanInterface) {
  check(assigned(selected));
  const tls = lanCertificate(selected.address);
  return { ...tls, address: selected.address, valid: () => tls.valid() && assigned(selected) };
}

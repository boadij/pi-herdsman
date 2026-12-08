#!/usr/bin/env bash
set -euo pipefail

# Compare published-format blobs, not just BuildKit cache hits or image IDs.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/context"
git archive HEAD | tar -x -C "$work/context"

build() {
  docker buildx build --platform linux/amd64 --no-cache-filter system \
    --provenance=false --sbom=false --output "type=oci,dest=$work/$1.tar" "$work/context"
}

build before
node - "$work/context" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[2];
const manifestPath = path.join(root, "package.json");
const lockPath = path.join(root, "package-lock.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath));
const lock = JSON.parse(fs.readFileSync(lockPath));
if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error("expected a stable release version");
const [major, minor, patch] = manifest.version.split(".").map(Number);
const version = [major, minor, patch + 1].join(".");
manifest.version = lock.version = lock.packages[""].version = version;
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
JS
build after

python3 - "$work/before.tar" "$work/after.tar" <<'PY'
import json
import sys
import tarfile

# Check the actual content of each layer rather than its Dockerfile history.
markers = {
    "Herdr": "usr/local/bin/herdr",
    "Pi": "opt/pi/pi",
    "mise": "usr/local/bin/mise",
    "CLI installs": "usr/local/share/mise/installs/",
    "CLI links": "usr/local/bin/gh",
    "Companion archives": "opt/pi-herdsman-optional-seed/pi-file.tgz",
    "Herdsman": "opt/pi-herdsman-seed.tgz",
}


def inspect(filename):
    with tarfile.open(filename) as archive:
        def blob(digest):
            algorithm, value = digest.split(":", 1)
            return archive.extractfile(f"blobs/{algorithm}/{value}")

        index = json.load(archive.extractfile("index.json"))
        assert len(index["manifests"]) == 1, "expected one runnable image"
        manifest = json.load(blob(index["manifests"][0]["digest"]))
        layers = {}
        for descriptor in manifest["layers"]:
            found = set()
            with tarfile.open(fileobj=blob(descriptor["digest"]), mode="r|*") as layer:
                for entry in layer:
                    name = entry.name.removeprefix("./").lstrip("/")
                    for component, marker in markers.items():
                        if name == marker or (marker.endswith("/") and name.startswith(marker)):
                            found.add(component)
            for component in found:
                assert component not in layers, f"{component} spans multiple image layers"
                layers[component] = descriptor["digest"]
        assert layers.keys() == markers.keys(), f"missing layers: {markers.keys() - layers.keys()}"
        return layers, {layer["digest"]: layer["size"] for layer in manifest["layers"]}


before, old_sizes = inspect(sys.argv[1])
after, new_sizes = inspect(sys.argv[2])
for component in markers:
    unchanged = before[component] == after[component]
    assert unchanged == (component != "Herdsman"), f"unexpected layer change: {component}"
    print(f"{component}: {'reused' if unchanged else 'changed'} ({new_sizes[after[component]]} compressed bytes)")
print(f"New image layer bytes: {sum(size for digest, size in new_sizes.items() if digest not in old_sizes)}")
print(f"Total image layer bytes: {sum(new_sizes.values())}")
PY

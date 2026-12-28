# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:26.15.1-trixie-slim
ARG MISE_VERSION=2026.12.21

# Project only the independent build inputs; package.json remains authoritative.
FROM ${NODE_IMAGE} AS metadata
WORKDIR /src
COPY package.json package-lock.json ./
ARG TARGETARCH
RUN node -e '\
const fs = require("node:fs"); \
const manifest = require("./package.json"); \
const lock = require("./package-lock.json"); \
const runtime = manifest.piHerdsman?.runtime; \
if (!runtime?.pi || !runtime.herdr?.version || !runtime.herdr?.sha256) \
  throw new Error("runtime metadata missing"); \
if (lock.version !== manifest.version || lock.packages[""].version !== manifest.version) \
  throw new Error("package and lockfile versions differ"); \
const arch = { amd64: "x64", arm64: "arm64" }[process.env.TARGETARCH]; \
if (!arch || arch !== process.arch) throw new Error("unsupported target architecture"); \
const target = "linux-" + arch; \
const {version, archives} = runtime.herdrCore; \
const {name, sha256} = archives[target]; \
if (!/^[0-9]+[.][0-9]+[.][0-9]+$/.test(version) || !/^[a-zA-Z0-9._-]+[.]tar[.]gz$/.test(name) || !/^[a-f0-9]{64}$/.test(sha256)) \
  throw new Error("invalid Core archive pin"); \
fs.writeFileSync("/core-target", target); \
fs.writeFileSync("/core-runtime.json", JSON.stringify({version, name, sha256})); \
fs.writeFileSync("/image-contract.json", JSON.stringify({schemaVersion: 1, piVersion: runtime.pi, coreVersion: version}), {mode: 0o444}); \
fs.writeFileSync("/runtime-dir-v1", ""); \
fs.writeFileSync("/pi-version", runtime.pi); \
fs.writeFileSync("/herdr-runtime.json", JSON.stringify(runtime.herdr)); \
manifest.version = lock.version = lock.packages[""].version = "0.0.0"; \
fs.mkdirSync("/deps"); \
fs.writeFileSync("/deps/package.json", JSON.stringify(manifest)); \
fs.writeFileSync("/deps/package-lock.json", JSON.stringify(lock));'

FROM rust:1.100.1-slim-trixie AS observer
WORKDIR /src
COPY extension/native/herdr-core-observer/ extension/native/herdr-core-observer/
COPY scripts/build-herdr-core-observer.sh scripts/
# Use the same isolated staging layout as native npm preparation.
RUN cargo fetch --locked --manifest-path extension/native/herdr-core-observer/Cargo.toml \
 && mkdir /observer && touch /observer/index.js \
 && RUSTFLAGS="--remap-path-prefix=$PWD=/source --remap-path-prefix=$CARGO_HOME=/cargo" \
    sh scripts/build-herdr-core-observer.sh /observer \
 && install -Dm 0644 "$CARGO_HOME"/registry/src/*/libc-*/LICENSE-MIT /licenses/herdr-core-observer-libc-LICENSE-MIT

FROM ${NODE_IMAGE} AS package

# Keep the audited checkout path distinct from standard Rust /src paths.
WORKDIR /build/pi-herdsman

COPY --from=metadata /deps/ ./
RUN npm ci
# Restore the actual release manifests before building or packaging.
COPY package.json package-lock.json ./

COPY extension ./extension
COPY bin ./bin
COPY scripts/build.mjs scripts/node-target.mjs scripts/package-audit.mjs scripts/package-observers.mjs ./scripts/
COPY README.md CHANGELOG.md LICENSE .gitignore ./
COPY docs ./docs
COPY skills ./skills

RUN npm run build -- --portable \
 && npm run package:audit

COPY --from=metadata /core-target /core-target
COPY --from=observer --chmod=0755 /observer/herdr-core-observer-* ./dist/
RUN target="$(cat /core-target)" \
 && tarball="$(npm pack --ignore-scripts --silent)" \
 && npm run package:audit -- --image "$target" "$tarball" \
 && mv "$tarball" /pi-herdsman-seed.tgz \
 && mkdir /package \
 && tar -xzf /pi-herdsman-seed.tgz -C /package --strip-components=1

FROM ${NODE_IMAGE} AS companions
COPY docker/bundled-extensions.cjs /bundled-extensions.cjs
RUN node /bundled-extensions.cjs optional

FROM package AS seeds
COPY --from=companions /optional-seeds /optional-seeds
COPY --from=companions /optional-unpacked /optional-unpacked
COPY docker/bundled-extensions.cjs /bundled-extensions.cjs
RUN node /bundled-extensions.cjs assemble \
 && npm run package:audit -- --image "$(cat /core-target)" /pi-herdsman-seed.tgz /npm-seed/node_modules/pi-herdsman

# Only build-time utilities; the independently refreshed system stage below
# owns the actual Debian packages shipped to users.
FROM ${NODE_IMAGE} AS artifact-tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl file git unzip \
 && rm -rf /var/lib/apt/lists/*

FROM artifact-tools AS pi
ARG TARGETARCH
COPY --from=metadata /pi-version /tmp/pi-version
RUN set -eu; \
    pi_version="$(cat /tmp/pi-version)"; \
    case "$TARGETARCH" in \
      amd64) pi_arch=x64 ;; \
      arm64) pi_arch=arm64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    asset="pi-linux-${pi_arch}.tar.gz"; \
    release="https://github.com/earendil-works/pi/releases/download/v${pi_version}"; \
    curl -fsSL "$release/$asset" -o "/tmp/$asset"; \
    curl -fsSL "$release/SHA256SUMS" -o /tmp/SHA256SUMS; \
    (cd /tmp && grep -F "  $asset" SHA256SUMS | sha256sum -c -); \
    mkdir -p /opt/pi; \
    tar -xzf "/tmp/$asset" -C /opt/pi --strip-components=1; \
    test "$(/opt/pi/pi --version)" = "$pi_version"; \
    rm -f /tmp/SHA256SUMS "/tmp/$asset"; \
    mkdir -p /licenses; \
    curl -fsSL "https://raw.githubusercontent.com/earendil-works/pi/v${pi_version}/LICENSE" -o /licenses/pi-LICENSE

FROM artifact-tools AS herdr-core
COPY --from=metadata /core-runtime.json /tmp/core-runtime.json
RUN set -eu; \
    version="$(node -p 'require("/tmp/core-runtime.json").version')"; \
    name="$(node -p 'require("/tmp/core-runtime.json").name')"; \
    sha256="$(node -p 'require("/tmp/core-runtime.json").sha256')"; \
    curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 \
      "https://releases.herdr.dev/core/$version/$name" -o /tmp/core.tar.gz; \
    printf '%s  %s\n' "$sha256" /tmp/core.tar.gz | sha256sum -c -; \
    tar -xzf /tmp/core.tar.gz -C /tmp herdr-core LICENSE THIRD-PARTY-NOTICES; \
    install -Dm 0755 /tmp/herdr-core /opt/herdr-core/herdr-core; \
    test "$(/opt/herdr-core/herdr-core --version)" = "hc $version"; \
    for notice in LICENSE THIRD-PARTY-NOTICES; do \
      test -s "/tmp/$notice"; \
      install -Dm 0644 "/tmp/$notice" "/licenses/herdr-core-$notice"; \
    done

FROM artifact-tools AS herdr
ARG TARGETARCH
COPY --from=metadata /herdr-runtime.json /tmp/herdr-runtime.json
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) herdr_arch=x86_64 ;; \
      arm64) herdr_arch=aarch64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    herdr_target="linux-${herdr_arch}"; \
    herdr_version="$(node -p 'require("/tmp/herdr-runtime.json").version')"; \
    herdr_sha256="$(node -p 'require("/tmp/herdr-runtime.json").sha256[process.argv[1]]' "$herdr_target")"; \
    curl -fsSL "https://github.com/herdrdev/herdr/releases/download/v${herdr_version}/herdr-linux-${herdr_arch}" -o /tmp/herdr; \
    printf '%s  %s\n' "$herdr_sha256" /tmp/herdr | sha256sum -c -; \
    install -m 0755 /tmp/herdr /usr/local/bin/herdr; \
    test "$(herdr --version | awk '{ print $NF }')" = "$herdr_version"; \
    rm -f /tmp/herdr; \
    mkdir -p /licenses; \
    curl -fsSL "https://raw.githubusercontent.com/herdrdev/herdr/v${herdr_version}/LICENSE" -o /licenses/herdr-LICENSE

FROM ghcr.io/jdx/mise:${MISE_VERSION} AS mise

FROM artifact-tools AS mise-license
ARG MISE_VERSION
RUN mkdir -p /licenses \
 && curl -fsSL "https://raw.githubusercontent.com/jdx/mise/v${MISE_VERSION}/LICENSE" -o /licenses/mise-LICENSE

FROM artifact-tools AS cli
COPY --from=mise /usr/local/bin/mise /usr/local/bin/mise
COPY docker/mise.toml docker/mise.lock /opt/pi-herdsman-cli/
RUN set -eu; \
    cd /opt/pi-herdsman-cli; \
    export MISE_LOCKED=1 MISE_LOCKED_VERIFY_PROVENANCE=1 MISE_CACHE_DIR=/tmp/pi-herdsman-mise-cache; \
    mise lock --check --platform linux-x64,linux-arm64; \
    mise install --system; \
    mkdir -p /cli-bin /licenses; \
    for cmd in gh rg fd fzf jq git-lfs; do \
      resolved="$(mise which "$cmd")"; \
      target="$(realpath -e "$resolved")"; \
      case "$target" in \
        /usr/local/share/mise/installs/*) ;; \
        *) echo "Unexpected image CLI location: $target" >&2; exit 1 ;; \
      esac; \
      test -x "$target"; \
      ln -s "$target" "/cli-bin/$cmd"; \
    done; \
    export PATH=/cli-bin:$PATH; \
    notices=/licenses; \
    rg_version_info="$(rg --version)"; \
    pcre2_version="$(printf '%s\n' "$rg_version_info" | awk '/^PCRE2 [0-9]+\.[0-9]+ is available/ {print $2}')"; \
    test -n "$pcre2_version"; \
    curl -fsSL "https://raw.githubusercontent.com/PCRE2Project/pcre2/pcre2-$pcre2_version/LICENCE.md" -o "$notices/rg-PCRE2-LICENCE.md"; \
    curl -fsSL "https://raw.githubusercontent.com/junegunn/fzf/v$(mise current fzf)/LICENSE" -o "$notices/fzf-LICENSE"; \
    jq_release="jq-$(mise current jq)"; \
    curl -fsSL "https://github.com/jqlang/jq/releases/download/$jq_release/$jq_release.tar.gz" -o "$MISE_CACHE_DIR/jq-source.tar.gz"; \
    tar -xOzf "$MISE_CACHE_DIR/jq-source.tar.gz" "$jq_release/COPYING" > "$notices/jq-COPYING"; \
    tar -xOzf "$MISE_CACHE_DIR/jq-source.tar.gz" "$jq_release/vendor/oniguruma/COPYING" > "$notices/jq-Oniguruma-COPYING"; \
    curl -fsSL "https://raw.githubusercontent.com/git-lfs/git-lfs/v$(mise current git-lfs)/LICENSE.md" -o "$notices/git-lfs-LICENSE"; \
    rm -rf "$MISE_CACHE_DIR"

FROM ${NODE_IMAGE} AS system

ENV LANG=C.UTF-8 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    PI_SELF_UPDATE_COMMAND="/usr/local/bin/pi-container-update {version}"

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      curl \
      dnsutils \
      file \
      git \
      iproute2 \
      less \
      lsof \
      netcat-openbsd \
      openssh-client \
      openssh-server \
      pkg-config \
      procps \
      psmisc \
      python3 \
      python3-venv \
      rsync \
      sqlite3 \
      tree \
      unzip \
      util-linux \
      zip \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /etc/ssh/ssh_host_*

RUN groupmod -n herdsman node \
 && usermod -l herdsman -d /home/herdsman -m node \
 && passwd -d herdsman \
 && install -d -m 0755 /run/sshd \
 && install -d -m 0700 /var/lib/herdsman/ssh

RUN cat >> /etc/bash.bashrc <<'EOF'

# Open Herdr for direct interactive access, not inside Herdr TUI or Core.
if [ "$(id -un)" = herdsman ]; then
  export HOME=/home/herdsman
  export USER=herdsman
  export LOGNAME=herdsman
  export PATH=/opt/herdr-core:/home/herdsman/.local/share/mise/shims:/home/herdsman/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

  if [ -t 0 ] && [ -t 1 ] && [ "${HERDR_ENV:-}" != 1 ] &&
    [[ ! -v HC_TERMINAL_ID && ! -v HC_TERMINAL_SOCKET ]] && command -v herdr >/dev/null 2>&1; then
    herdr
  fi
fi
EOF

FROM tailscale/tailscale:v1.106.6 AS tailscale

FROM artifact-tools AS tailscale-license
RUN mkdir -p /licenses \
 && for name in LICENSE PATENTS; do \
      curl -fsSL "https://raw.githubusercontent.com/tailscale/tailscale/bd219a1824803eebe7d61aa7454d94c684f2d22d/$name" \
        -o "/licenses/tailscale-$name" || exit 1; \
    done

FROM system AS runtime

COPY --link --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscale
COPY --link --from=tailscale-license /licenses/ /usr/share/doc/pi-herdsman/third-party/

COPY --link --from=herdr /usr/local/bin/herdr /usr/local/bin/herdr
COPY --link --from=herdr /licenses/ /usr/share/doc/pi-herdsman/third-party/
COPY --link --from=cli /usr/local/share/mise/ /usr/local/share/mise/
COPY --link --from=cli /cli-bin/ /usr/local/bin/
COPY --link --from=cli /licenses/ /usr/share/doc/pi-herdsman/third-party/
COPY --link docker/mise.toml docker/mise.lock /opt/pi-herdsman-cli/
COPY --link docker/cli-go-NOTICES.txt docker/cli-rust-NOTICES.txt docker/fd-jemalloc-COPYING.txt /usr/share/doc/pi-herdsman/third-party/
RUN git lfs install --system --skip-repo

COPY --link --from=herdr-core /opt/herdr-core /opt/herdr-core
COPY --link --from=herdr-core /licenses/ /usr/share/doc/pi-herdsman/third-party/
COPY --link --from=observer /licenses/ /usr/share/doc/pi-herdsman/third-party/
COPY --link --from=metadata /image-contract.json /usr/local/share/pi-herdsman/image-contract.json
COPY --link --from=metadata --chown=0:0 --chmod=0444 /runtime-dir-v1 /usr/local/share/pi-herdsman/runtime-dir-v1
COPY --link --from=pi --chown=0:0 /opt/pi /opt/pi
COPY --link --from=pi /licenses/ /usr/share/doc/pi-herdsman/third-party/
COPY --link --chmod=0755 docker/pi /usr/local/bin/pi
COPY --link --chmod=0755 docker/pi-container-update /usr/local/bin/pi-container-update
RUN --mount=type=bind,from=metadata,source=/pi-version,target=/tmp/pi-version \
    --mount=type=bind,from=metadata,source=/herdr-runtime.json,target=/tmp/herdr-runtime.json \
    test "$(pi --version)" = "$(cat /tmp/pi-version)" \
 && test "$(herdr --version | awk '{ print $NF }')" = "$(node -p 'require("/tmp/herdr-runtime.json").version')"

COPY --link --from=mise /usr/local/bin/mise /usr/local/bin/mise
COPY --link --from=mise-license /licenses/ /usr/share/doc/pi-herdsman/third-party/

COPY --link --from=companions /optional-seeds /opt/pi-herdsman-optional-seed
COPY --link --from=companions /optional-licenses /usr/share/doc/pi-herdsman/third-party/
COPY --link --from=package /package /opt/pi-herdsman
COPY --link --from=seeds /npm-seed /opt/pi-herdsman-npm-seed
COPY --link --from=seeds /npm-seed-cache /opt/pi-herdsman-npm-cache
COPY --link --from=package /pi-herdsman-seed.tgz /opt/pi-herdsman-seed.tgz
COPY --link docker/bundled-extensions.cjs /opt/pi-herdsman-bundled-extensions.cjs
COPY --link --chmod=0444 docker/herdsman-package.cjs /usr/local/bin/herdsman-package.cjs
COPY --link --chmod=0755 docker/pi-herdsman-peer /usr/local/bin/pi-herdsman-peer
COPY --link --chmod=0444 docker/AGENTS.md /AGENTS.md
COPY --link --chmod=0755 docker/entrypoint.sh /usr/local/bin/container-entrypoint
COPY --link --chmod=0600 docker/sshd_config /etc/ssh/sshd_config
COPY --link --chmod=0644 docker/designer-sshd-env.sh /usr/local/lib/designer-sshd-env.sh

WORKDIR /home/herdsman

EXPOSE 22
ENTRYPOINT ["/usr/local/bin/container-entrypoint"]

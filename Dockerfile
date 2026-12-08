# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:26.14.0-trixie-slim
ARG MISE_VERSION=2026.12.5

FROM ${NODE_IMAGE} AS package

WORKDIR /src

COPY package.json package-lock.json ./
RUN npm ci

COPY extension ./extension
COPY bin ./bin
COPY scripts/build.mjs scripts/node-target.mjs scripts/package-audit.mjs ./scripts/
COPY docker/bundled-extensions.cjs ./docker/
COPY README.md CHANGELOG.md LICENSE .gitignore ./
COPY docs ./docs
COPY skills ./skills

RUN npm run build \
 && npm run package:audit \
 && node -e '\
const runtime = require("./package.json").piHerdsman?.runtime; \
if (!runtime?.pi || !runtime.herdr?.version || !runtime.herdr?.sha256) \
  throw new Error("runtime metadata missing"); \
process.stdout.write(JSON.stringify(runtime));' > /runtime.json \
 && tarball="$(npm pack --ignore-scripts --silent)" \
 && mv "$tarball" /pi-herdsman-seed.tgz \
 && mkdir /package \
 && tar -xzf /pi-herdsman-seed.tgz -C /package --strip-components=1 \
 && node docker/bundled-extensions.cjs

FROM ghcr.io/jdx/mise:${MISE_VERSION} AS mise

FROM ${NODE_IMAGE} AS runtime

ARG TARGETARCH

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

# Open Herdr for direct interactive access. Herdr panes set HERDR_ENV=1.
if [ "$(id -un)" = herdsman ]; then
  export HOME=/home/herdsman
  export USER=herdsman
  export LOGNAME=herdsman
  export PATH=/home/herdsman/.local/share/mise/shims:/home/herdsman/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

  if [ -t 0 ] && [ -t 1 ] && [ "${HERDR_ENV:-}" != 1 ] && command -v herdr >/dev/null 2>&1; then
    herdr
  fi
fi
EOF

COPY --from=package /runtime.json /tmp/runtime.json

RUN set -eu; \
    pi_version="$(node -p 'require("/tmp/runtime.json").pi')"; \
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
    rm -f /tmp/SHA256SUMS "/tmp/$asset"

COPY --chmod=0755 docker/pi /usr/local/bin/pi
COPY --chmod=0755 docker/pi-container-update /usr/local/bin/pi-container-update

RUN test "$(pi --version)" = "$(node -p 'require("/tmp/runtime.json").pi')"

RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) herdr_arch=x86_64 ;; \
      arm64) herdr_arch=aarch64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    herdr_target="linux-${herdr_arch}"; \
    herdr_version="$(node -p 'require("/tmp/runtime.json").herdr.version')"; \
    herdr_sha256="$(node -p 'require("/tmp/runtime.json").herdr.sha256[process.argv[1]]' "$herdr_target")"; \
    curl -fsSL "https://github.com/herdrdev/herdr/releases/download/v${herdr_version}/herdr-linux-${herdr_arch}" -o /tmp/herdr; \
    printf '%s  %s\n' "$herdr_sha256" /tmp/herdr | sha256sum -c -; \
    install -m 0755 /tmp/herdr /usr/local/bin/herdr; \
    test "$(herdr --version | awk '{ print $NF }')" = "$herdr_version"; \
    rm -f /tmp/herdr

RUN set -eu; \
    mkdir -p /usr/share/doc/pi-herdsman/third-party; \
    pi_version="$(node -p 'require("/tmp/runtime.json").pi')"; \
    herdr_version="$(node -p 'require("/tmp/runtime.json").herdr.version')"; \
    curl -fsSL "https://raw.githubusercontent.com/earendil-works/pi/v${pi_version}/LICENSE" -o /usr/share/doc/pi-herdsman/third-party/pi-LICENSE; \
    curl -fsSL "https://raw.githubusercontent.com/herdrdev/herdr/v${herdr_version}/LICENSE" -o /usr/share/doc/pi-herdsman/third-party/herdr-LICENSE; \
    rm -f /tmp/runtime.json

COPY --from=package /package /opt/pi-herdsman
COPY --from=package /npm-seed /opt/pi-herdsman-npm-seed
COPY --from=package /npm-seed-cache /opt/pi-herdsman-npm-cache
COPY --from=package /pi-herdsman-seed.tgz /opt/pi-herdsman-seed.tgz
COPY --from=package /optional-seeds /opt/pi-herdsman-optional-seed
COPY --from=package /optional-licenses /usr/share/doc/pi-herdsman/third-party/
COPY docker/bundled-extensions.cjs /opt/pi-herdsman-bundled-extensions.cjs
COPY --chmod=0755 docker/pi-herdsman-peer /usr/local/bin/pi-herdsman-peer
COPY --chmod=0444 docker/AGENTS.md /AGENTS.md
COPY docker/entrypoint.sh /usr/local/bin/container-entrypoint
COPY docker/sshd_config /etc/ssh/sshd_config

RUN chmod 0755 /usr/local/bin/container-entrypoint \
 && chmod 0600 /etc/ssh/sshd_config

COPY --from=mise /usr/local/bin/mise /usr/local/bin/mise
ARG MISE_VERSION
RUN curl -fsSL "https://raw.githubusercontent.com/jdx/mise/v${MISE_VERSION}/LICENSE" \
    -o /usr/share/doc/pi-herdsman/third-party/mise-LICENSE

COPY docker/mise.toml docker/mise.lock /opt/pi-herdsman-cli/
RUN set -eu; \
    cd /opt/pi-herdsman-cli; \
    export MISE_LOCKED=1 MISE_LOCKED_VERIFY_PROVENANCE=1 MISE_CACHE_DIR=/tmp/pi-herdsman-mise-cache; \
    mise lock --check --platform linux-x64,linux-arm64; \
    mise install --system; \
    for cmd in gh rg fd fzf jq git-lfs; do \
      resolved="$(mise which "$cmd")"; \
      target="$(realpath -e "$resolved")"; \
      case "$target" in \
        /usr/local/share/mise/installs/*) ;; \
        *) echo "Unexpected image CLI location: $target" >&2; exit 1 ;; \
      esac; \
      test -x "$target"; \
      ln -s "$target" "/usr/local/bin/$cmd"; \
    done; \
    git lfs install --system --skip-repo; \
    notices=/usr/share/doc/pi-herdsman/third-party; \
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

COPY docker/cli-go-NOTICES.txt docker/cli-rust-NOTICES.txt docker/fd-jemalloc-COPYING.txt /usr/share/doc/pi-herdsman/third-party/

WORKDIR /home/herdsman

EXPOSE 22
ENTRYPOINT ["/usr/local/bin/container-entrypoint"]

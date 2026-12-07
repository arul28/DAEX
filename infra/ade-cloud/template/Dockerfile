# ADE's machine template on the provider: a Debian 12 box (or VM) whose main process
# is the ADE brain. Built by the provider's cloud build (see ../build-template.sh); runs as
# the default `node` user with /home/node on the box's persistent disk.
FROM node:24-bookworm-slim

# gawk for ADE itself (git is built below); tini as PID 1; the Linux Desktop lane screen needs
# xvfb, openbox, dbus, at-spi2-core, ffmpeg and a browser.
#
# The lane screen's "Browser", "Terminal" and "Files" buttons need one app of
# each kind: chromium, xterm (2.7 MB installed) and thunar (14.7 MB: GTK 3,
# which chromium already brings, so the accessibility tree reads it; pcmanfm
# is GTK 2 here and adds 32 MB). Fonts: fontconfig already brings DejaVu
# (sans, serif, mono); fonts-liberation (2.0 MB) gives pages Arial/Times/
# Courier metrics, fonts-noto-color-emoji (10.5 MB) draws emoji instead of
# boxes, and librsvg2-common (0.1 MB) lets GTK draw its SVG icons. About
# 30 MB in all (Debian 12 package sizes, --no-install-recommends).
#
# build-essential and pkg-config: npm packages with native code and no
# prebuilt binary for this platform (node-pty, some sqlite and bcrypt builds,
# canvas) compile on install with node-gyp, which needs make and a C/C++
# compiler. Without them every such project's setup failed on ADE Cloud, on
# every size ("gyp ERR!"). About 200 MB.
#
# bubblewrap: the sandbox Codex runs each shell command in. Codex prefers a
# `bwrap` on PATH to its bundled one, and /usr/bin/bwrap is ADE's wrapper
# (bwrap-gvisor.sh) around the real one: under gVisor a network namespace
# can't be set up, so for Codex, which blocks the network with its own
# seccomp filter, the wrapper drops that one flag. Without it no Codex
# command ran on ADE Cloud outside full-auto. About 0.2 MB.
#
# /etc/machine-id stays absent: ADE's hardware anchor hashes it, and one value
# baked into the image would be shared by every box made from it, which makes
# the account directory merge different boxes into one row.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils gawk tini python3 unzip procps build-essential pkg-config bubblewrap \
      xvfb openbox dbus at-spi2-core ffmpeg chromium \
      xterm thunar fonts-liberation fonts-noto-color-emoji librsvg2-common \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /etc/machine-id /var/lib/dbus/machine-id

# Git from source: Debian 12 ships git 2.39, and `git backfill` (git 2.49 and
# newer) is what fills a cloud lane's partial clone with its history in one
# pass (`startPartialCloneBackfill` in cloudPartialClone.ts); an older git
# refetches all of HEAD's history instead. Pinned to a release and its
# kernel.org SHA-256, built without Perl, Python, Tcl/Tk, translations or
# optional Rust support (Git 2.56 enables Rust by default and needs cargo;
# none of these are needed by ADE or an agent's git), installed under /usr/local
# (and linked as /usr/bin/git), the only git in the image. The
# -dev packages go after the build; the libraries git runs on stay. The build
# checks the version, that `git backfill` is there, and that HTTPS works.
ARG GIT_VERSION=2.56.1
ARG GIT_SHA256=f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends libcurl4-openssl-dev libexpat1-dev zlib1g-dev libssl-dev; \
    apt-mark manual libcurl4 libexpat1 zlib1g libssl3 > /dev/null; \
    curl -4fsSL --connect-timeout 20 --retry 3 --retry-delay 2 "https://mirrors.edge.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" -o /tmp/git.tar.xz \
      || curl -4fsSL --connect-timeout 20 --retry 3 --retry-delay 2 "https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" -o /tmp/git.tar.xz; \
    echo "${GIT_SHA256}  /tmp/git.tar.xz" | sha256sum -c -; \
    mkdir /tmp/git-src; tar -xJf /tmp/git.tar.xz -C /tmp/git-src --strip-components=1; \
    flags="prefix=/usr/local NO_PERL=YesPlease NO_PYTHON=YesPlease NO_TCLTK=YesPlease NO_GETTEXT=YesPlease NO_RUST=YesPlease INSTALL_SYMLINKS=YesPlease"; \
    for target in all install; do \
      make -C /tmp/git-src -j"$(nproc)" $flags "$target" > /tmp/git-build.log 2>&1 \
        || { tail -n 50 /tmp/git-build.log >&2; exit 1; }; \
    done; \
    rm -rf /tmp/git-src /tmp/git.tar.xz /tmp/git-build.log; \
    apt-get purge -y libcurl4-openssl-dev libexpat1-dev zlib1g-dev libssl-dev > /dev/null; \
    rm -rf /var/lib/apt/lists/*; \
    ln -sf /usr/local/bin/git /usr/bin/git; \
    hash -r; \
    [ "$(command -v git)" = /usr/local/bin/git ]; \
    git --version | grep -qx "git version ${GIT_VERSION}"; \
    git backfill -h 2>&1 | grep -q "usage: git backfill"; \
    git ls-remote https://github.com/git/git.git HEAD > /dev/null; \
    echo "git: $(git --version), backfill and https ok"

# The released ADE, installed into the image under /opt (the home folder is
# masked by the persistent disk at runtime). ADE_VERSION pins a release;
# "latest" takes the newest one at build time. `daex` is the command's name
# and `ade` its permanent alias: both are on PATH, and both run the same binary
# (the binary stays `ade`; `daex` links to it). A release older than 1.2.138
# reads a `daex` link as a command, so for one of those the links are dropped
# and the image keeps `ade` only. From 1.2.138 on (prereleases included) a
# `daex` that does not answer fails the build: that is a real regression.
# DAEX-OLD-RELEASES: drop the old-release branch once templates are never
# built from a release older than 1.2.138.
ARG ADE_VERSION=latest
RUN curl -fsSL https://daex.dev/install.sh -o /tmp/install.sh \
 && HOME=/opt ADE_HOME=/opt/ade ADE_VERSION="$ADE_VERSION" \
      ADE_INSTALL_NO_PROMPT=1 ADE_INSTALL_NO_PATH=1 sh /tmp/install.sh \
 && chmod -R a+rX /opt/ade && rm /tmp/install.sh \
 && ln -s /opt/ade/bin/ade /usr/local/bin/ade \
 && DO_NOT_TRACK=1 ADE_SENTRY_DISABLED=1 ADE_TEMPLATE_CHECK=1 ade --version \
 && ln -sf ade /opt/ade/bin/daex \
 && ln -sf /opt/ade/bin/daex /usr/local/bin/daex \
 && version="$(DO_NOT_TRACK=1 ADE_SENTRY_DISABLED=1 ADE_TEMPLATE_CHECK=1 ade --version | head -n 1)" \
 && renamed="$(printf '%s\n' "$version" | awk '{ split($2, v, /[.-]/); print ((v[1] > 1 || (v[1] == 1 && (v[2] > 2 || (v[2] == 2 && v[3] >= 138)))) ? 1 : 0) }')" \
 && if DO_NOT_TRACK=1 ADE_SENTRY_DISABLED=1 ADE_TEMPLATE_CHECK=1 daex --version | grep -Eq '^(ade|daex) [0-9]'; then \
      echo "daex answers ($version)"; \
    elif [ "$renamed" = 1 ]; then \
      echo "FAIL: $version is from the DAEX rename on, and daex does not answer through its link (the build-static argv bug, see #2740)." >&2; \
      exit 1; \
    else \
      echo "$version is from before the DAEX names and does not answer to daex; the image keeps ade only."; \
      rm -f /opt/ade/bin/daex /usr/local/bin/daex; \
    fi

# The GitHub CLI. Agents run `gh` (PRs, issues, checks), and ADE's `gh` shim
# (githubShellShim.ts) only adds the account's GitHub token and then runs the
# real one: with no `gh` in the image, every `gh` on ADE Cloud was "command
# not found". From GitHub's own apt repository: Debian bookworm's package is
# years behind. About 50 MB.
RUN install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod a+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/* \
 && gh --version

# Docker, for projects whose setup starts a stack (docker compose, Supabase).
# Only a VM's own kernel runs it; on a sandboxed box the entrypoint skips it.
# dockerd needs root, and the brain runs as `node`: the one thing `node` may
# run as root is the entrypoint's own `--root-setup` step (sudoers below).
# Docker access is root-equivalent anyway, and the machine is the person's.
RUN install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && chmod a+r /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update && apt-get install -y --no-install-recommends \
      docker-ce docker-ce-cli containerd.io docker-compose-plugin docker-buildx-plugin \
      iptables kmod sudo \
 && rm -rf /var/lib/apt/lists/* \
 && usermod -aG docker node \
 && echo 'node ALL=(root) NOPASSWD: /usr/local/bin/ade-entrypoint.sh --root-setup' > /etc/sudoers.d/ade-root-setup \
 && chmod 440 /etc/sudoers.d/ade-root-setup

# The Android SDK, for the Android tool on a VM (a sandboxed box has no
# /dev/kvm and never uses it). In the image rather than on the machine's disk:
# read-only at runtime, and it costs nothing against the disk. Java is only
# for sdkmanager here: ADE needs none at runtime. The entrypoint sets
# ANDROID_HOME for the brain.
ARG ANDROID_CMDLINE_TOOLS_ZIP=commandlinetools-linux-16111833_latest.zip
ARG ANDROID_SYSTEM_IMAGE="system-images;android-34;google_apis;x86_64"
RUN apt-get update && apt-get install -y --no-install-recommends \
      default-jre-headless libgl1 libglu1-mesa libnss3 libpulse0 libasound2 libdbus-1-3 \
      libxcomposite1 libxcursor1 libxdamage1 libxi6 libxrandr2 libxtst6 libxkbcommon-x11-0 libfontconfig1 \
 && sdk=/opt/android-sdk \
 && curl -fsSL "https://dl.google.com/android/repository/${ANDROID_CMDLINE_TOOLS_ZIP}" -o /tmp/clt.zip \
 && mkdir -p "$sdk/cmdline-tools" && unzip -q /tmp/clt.zip -d "$sdk/cmdline-tools" \
 && mv "$sdk/cmdline-tools/cmdline-tools" "$sdk/cmdline-tools/latest" && rm /tmp/clt.zip \
 && yes | ANDROID_HOME="$sdk" "$sdk/cmdline-tools/latest/bin/sdkmanager" --licenses > /dev/null \
 && ANDROID_HOME="$sdk" "$sdk/cmdline-tools/latest/bin/sdkmanager" --install "platform-tools" "emulator" "$ANDROID_SYSTEM_IMAGE" > /dev/null \
 # Java only runs sdkmanager here: ADE writes AVDs and reads hardware profiles
 # itself (androidAvds.ts), so the image doesn't carry a JRE.
 && apt-get purge -y default-jre-headless && apt-get autoremove -y --purge \
 && { rm -rf /var/lib/apt/lists/* /root/.android "$sdk/.temp" || true; } \
 && chmod -R a+rX "$sdk"

# Package managers a project's setup may ask for, so its first `pnpm install`,
# `yarn`, `bun install` or `uv sync` doesn't fetch the tool first:
# - pnpm and Yarn through corepack (its shims go on PATH; the versions below
#   are in its cache, COREPACK_HOME on the system layer, and a project's own
#   `packageManager` pin downloads there, with no prompt). Corepack itself is
#   the newest release first: the copy bundled with Node carries npm's
#   signing keys of its day, and refuses a pnpm signed with a newer one
#   ("Cannot find matching keyid").
# - Bun and uv (with uvx), pinned releases from their own installers.
# Their caches are on the system layer (`/var/cache/ade`) with the others.
# Before the agents, so the agents' size check counts them.
ARG COREPACK_VERSION=latest
ARG PNPM_VERSION=latest
ARG YARN_VERSION=stable
ARG BUN_VERSION=1.4.5
ARG UV_VERSION=0.13.13
ENV COREPACK_HOME=/var/cache/ade/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN set -eu; \
    mkdir -p /var/cache/ade/corepack; \
    npm install -g --no-audit --no-fund "corepack@${COREPACK_VERSION}" > /dev/null; \
    rm -rf /root/.npm; \
    corepack enable; \
    corepack install -g "pnpm@${PNPM_VERSION}" "yarn@${YARN_VERSION}"; \
    pnpm --version > /dev/null; yarn --version > /dev/null; \
    curl -fsSL https://bun.sh/install -o /tmp/bun-install.sh; \
    # Its own HOME: the installer adds itself to the shell profile it finds there.
    mkdir /tmp/bun-home; HOME=/tmp/bun-home BUN_INSTALL=/opt/bun bash /tmp/bun-install.sh "bun-v${BUN_VERSION}" > /dev/null; \
    rm -rf /tmp/bun-install.sh /tmp/bun-home; \
    ln -sf /opt/bun/bin/bun /usr/local/bin/bun; ln -sf /opt/bun/bin/bun /usr/local/bin/bunx; \
    chmod -R a+rX /opt/bun; \
    bun --version | grep -qx "${BUN_VERSION}"; \
    curl -fsSL "https://astral.sh/uv/${UV_VERSION}/install.sh" -o /tmp/uv-install.sh; \
    UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh /tmp/uv-install.sh > /dev/null; \
    rm -f /tmp/uv-install.sh; \
    uv --version | grep -q "^uv ${UV_VERSION}"; uvx --version > /dev/null; \
    echo "pnpm $(pnpm --version), yarn $(yarn --version), bun ${BUN_VERSION}, uv ${UV_VERSION}"

# The agents this ADE release pins, baked in read-only under /opt/ade-tools
# (the tools cache's own layout), so a lane's first turn on Codex, Claude or
# OpenCode downloads nothing. They are exactly the versions the ADE above pins:
# `ade tools ensure` installs its own manifest. ADE uses a baked copy only
# while its version is the pin, so an `ade brain update` past this image
# downloads the new pin instead (onto the system layer, below).
#
# Last of the big steps, so the size check sees the whole image: a tool that
# would take the image's files past ADE_IMAGE_MAX_BYTES (13.5 GB, under the
# provider's 15 GB image cap) is left out, and a tool whose download fails is left out too; either
# way the lane downloads it on first use. Each tool installs alone first, so
# its size is known before it joins the image.
ARG ADE_BAKED_TOOLS="codex claude-code opencode copilot cursor-cli droid"
ARG ADE_IMAGE_MAX_BYTES=13500000000
RUN set -eu; baked=/opt/ade-tools; scratch=/tmp/ade-bake; mkdir -p "$baked"; \
    for tool in $ADE_BAKED_TOOLS; do \
      root="$scratch/$tool"; \
      if ! HOME="$scratch/home" ADE_HOME="$scratch/home/.ade" ADE_TOOLS_ROOT="$root" \
           DO_NOT_TRACK=1 ADE_SENTRY_DISABLED=1 ADE_TEMPLATE_CHECK=1 \
           ade tools ensure "$tool" > "$scratch.log" 2>&1 \
         || [ -z "$(find "$root" -name .install-complete 2>/dev/null | head -n 1)" ]; then \
        echo "bake: $tool did not install; it downloads on first use" >&2; cat "$scratch.log" >&2 || true; \
        rm -rf "$root"; continue; \
      fi; \
      rm -rf "$root/.staging" "$root/.locks" "$root"/.*.json; \
      tool_kb=$(du -sk "$root" | cut -f1); \
      image_kb=$(du -sxk --exclude="$scratch" / 2>/dev/null | cut -f1); \
      if [ $(( (image_kb + tool_kb) * 1024 )) -gt "$ADE_IMAGE_MAX_BYTES" ]; then \
        echo "bake: $tool ($tool_kb KB) would take the image past $ADE_IMAGE_MAX_BYTES bytes; left out" >&2; \
        rm -rf "$root"; continue; \
      fi; \
      cp -a "$root/." "$baked/"; rm -rf "$root"; \
      echo "bake: $tool baked ($tool_kb KB; image now about $(( (image_kb + tool_kb) / 1024 )) MB)"; \
    done; \
    # The bake runs as root: its ADE leaves its shims folder in /tmp, private to root.
    rm -rf "$scratch" "$scratch.log" /tmp/ade-cli-shims /tmp/ade-cli-shims-0; chmod -R a+rX "$baked"; \
    # The system layer's cache folder (see ADE_SYSTEM_CACHE_ROOT below).
    mkdir -p /var/cache/ade/tools && chown -R node:node /var/cache/ade

COPY ade-entrypoint.sh /usr/local/bin/ade-entrypoint.sh
RUN chmod 755 /usr/local/bin/ade-entrypoint.sh
# The real bubblewrap moves aside (dpkg keeps it there on upgrades); the wrapper takes its name.
RUN dpkg-divert --local --rename --divert /usr/bin/bwrap.real --add /usr/bin/bwrap
COPY bwrap-gvisor.sh /usr/bin/bwrap
RUN chmod 755 /usr/bin/bwrap && /usr/bin/bwrap --version
# Debian's /etc/profile resets PATH in a login shell, and Codex runs every
# command as `bash -lc` (ADE's terminals are `bash -l`). /etc/profile saves
# the PATH it was given first; profile.d/ade-shims.sh puts it back in front.
COPY ade-shims-profile.sh /etc/profile.d/ade-shims.sh
RUN chmod 644 /etc/profile.d/ade-shims.sh \
 && sed -i '1i ade_login_inherited_path=${PATH:-}' /etc/profile \
 && [ "$(env -i PATH=/ade-test:/usr/bin:/bin HOME=/tmp sh -lc 'echo ${PATH%%:*}')" = /ade-test ]

USER node
WORKDIR /home/node
# Where ADE keeps what it can rebuild, read by the brain (tools/paths.ts) and
# the package managers the lane runs. /home/node is the person's billed disk;
# everything outside it is the provider's unbilled system layer, which an
# image update resets. So: the baked agents first; agents downloaded later and
# package caches on the system layer, brought within ~7 GB of its 10 GB and its
# free space each time an agent installs (old agent versions out first, then
# package caches), falling back to /home/node only when that cannot fit. After
# an image update the folder starts empty and each agent downloads again on
# its first use, so nothing needs restoring (no post-image-update hook).
# ADE_TOOLS_PREFETCH=used: the brain fetches at startup only the agents this
# computer ran, never every agent whose sign-in was copied here.
# npm_config_cache lives under /home/node/.npm/_cacache so it survives ade@N
# template updates and is naturally preserved by the per-repo snapshot scrub allow-list.
ENV ADE_HOME=/home/node/.ade \
    ADE_RUNTIME_ROOT=/opt/ade/runtime/linux-x64 \
    ADE_RUNTIME_NODE_MODULES=/opt/ade/runtime/linux-x64/node_modules \
    NODE_PATH=/opt/ade/runtime/linux-x64/node_modules \
    ADE_TOOLS_BAKED_ROOTS=/opt/ade-tools \
    ADE_SYSTEM_CACHE_ROOT=/var/cache/ade \
    ADE_SYSTEM_CACHE_BUDGET_BYTES=7000000000 \
    ADE_TOOLS_PREFETCH=used \
    npm_config_cache=/home/node/.npm/_cacache \
    PIP_CACHE_DIR=/var/cache/ade/pip \
    YARN_CACHE_FOLDER=/var/cache/ade/yarn \
    UV_CACHE_DIR=/var/cache/ade/uv \
    BUN_INSTALL_CACHE_DIR=/var/cache/ade/bun
ENTRYPOINT ["tini", "--", "/usr/local/bin/ade-entrypoint.sh"]

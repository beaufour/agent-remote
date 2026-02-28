#!/bin/bash
set -euo pipefail

# Shared base setup for agent containers.
# Installs system build deps, Rust + tauri-cli, Node.js 22, and Python via uv.

# 1. System packages
apt-get update && apt-get install -y \
    build-essential \
    pkg-config \
    curl \
    wget \
    git \
    ca-certificates \
    file \
    libssl-dev \
    libwebkit2gtk-4.1-dev \
    libayatana-appindicator3-dev \
    librsvg2-dev \
    libxdo-dev \
    sqlite3 \
    tmux

# 2. Rust toolchain + tauri-cli
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
export PATH="/root/.cargo/bin:${PATH}"
rustup component add rustfmt clippy
cargo install tauri-cli

# 3. Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs

# 4. Python via uv
curl -LsSf https://astral.sh/uv/install.sh | sh
export PATH="/root/.local/bin:${PATH}"
uv python install 3.10 3.11 3.12 3.13
ln -sf "$(uv python find 3.13)" /usr/local/bin/python3

# 5. Cleanup (Rust docs ~740MB, registry src ~300MB)
rm -rf /var/lib/apt/lists/* \
    /root/.rustup/toolchains/*/share/doc \
    /root/.cargo/registry/src \
    /root/.cargo/registry/cache

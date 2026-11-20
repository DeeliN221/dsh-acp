#!/bin/bash
set -euo pipefail
TASK_ROOT="$(pwd)"
mkdir -p .runtime/apt/lists/partial .runtime/apt/cache/archives/partial .runtime/browser-libs
apt-get -o APT::Sandbox::User=root -o Dir::State::lists="$TASK_ROOT/.runtime/apt/lists" -o Dir::Cache="$TASK_ROOT/.runtime/apt/cache" update
apt-get -o APT::Sandbox::User=root -o Dir::State::lists="$TASK_ROOT/.runtime/apt/lists" -o Dir::Cache="$TASK_ROOT/.runtime/apt/cache" --download-only -y install libglib2.0-0 libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libdbus-1-3 libx11-6 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libgbm1 libxcb1 libxkbcommon0 libasound2 libatspi2.0-0 fonts-noto-cjk
for pkg in .runtime/apt/cache/archives/*.deb; do dpkg-deb -x "$pkg" .runtime/browser-libs; done

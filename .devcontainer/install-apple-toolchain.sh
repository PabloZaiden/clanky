#!/usr/bin/env bash

set -euo pipefail

source /etc/os-release
if [[ "$ID" != "ubuntu" || "$VERSION_ID" != "24.04" ]]; then
  echo "The Apple Linux toolchain requires Ubuntu 24.04." >&2
  exit 1
fi

rcodesign_only=false
install_sdk=false
for arg in "$@"; do
  case "$arg" in
    --rcodesign-only) rcodesign_only=true ;;
    --install-sdk) install_sdk=true ;;
    *)
      echo "Usage: $0 [--rcodesign-only] [--install-sdk]" >&2
      exit 1
      ;;
  esac
done

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
config_file="${repo_root}/native/Configuration/apple-linux-toolchain.json"
if [[ ! -f "$config_file" ]]; then
  echo "Missing Apple Linux toolchain configuration: ${config_file}." >&2
  exit 1
fi

arch="$(dpkg --print-architecture)"
swift_version="$(jq -er '.swift.version' "$config_file")"
swift_fingerprint="$(jq -er '.swift.releaseKeyFingerprint' "$config_file")"
xtool_version="$(jq -er '.xtool.version' "$config_file")"
xtool_sha256="$(jq -er --arg arch "$arch" '.xtool.sha256[$arch]' "$config_file")"
rcodesign_version="$(jq -er '.rcodesign.version' "$config_file")"
rcodesign_sha256="$(jq -er --arg arch "$arch" '.rcodesign.sha256[$arch]' "$config_file")"

case "$arch" in
  amd64)
    swift_platform="ubuntu2404"
    swift_archive="swift-${swift_version}-RELEASE-ubuntu24.04"
    xtool_architecture="x86_64"
    rcodesign_target="x86_64-unknown-linux-musl"
    ;;
  arm64)
    swift_platform="ubuntu2404-aarch64"
    swift_archive="swift-${swift_version}-RELEASE-ubuntu24.04-aarch64"
    xtool_architecture="aarch64"
    rcodesign_target="aarch64-unknown-linux-musl"
    ;;
  *)
    echo "The Apple Linux toolchain requires amd64 or arm64." >&2
    exit 1
    ;;
esac

installation="/opt/clanky-apple-toolchain"
swift_directory="${installation}/swift-${swift_version}"
xtool_directory="${installation}/xtool-${xtool_version}"
rcodesign_directory="${installation}/rcodesign-${rcodesign_version}"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "${temporary_directory}"' EXIT

link_tool() {
  local source="$1"
  local destination="/usr/local/bin/$(basename "$source")"
  if [[ -e "$destination" || -L "$destination" ]]; then
    local target=""
    if [[ -L "$destination" ]]; then
      target="$(readlink "$destination")"
    fi
    if [[ ! -L "$destination" || ( "$target" != "${installation}/"* && "$target" != "/usr/share/swift/"* ) ]]; then
      echo "Refusing to replace an unrelated tool: ${destination}." >&2
      exit 1
    fi
  fi
  sudo ln -sfn "$source" "$destination"
}

ensure_installation_dir() {
  sudo install -d -o "$(id -u)" -g "$(id -g)" "$installation"
}

if [[ ! -e "$rcodesign_directory" && ! -L "$rcodesign_directory" ]]; then
  echo "Installing rcodesign ${rcodesign_version}..."
  rcodesign_tar="${temporary_directory}/rcodesign.tar.gz"
  curl --fail --location --silent --show-error --retry 3 --connect-timeout 15 --max-time 300 \
    "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F${rcodesign_version}/apple-codesign-${rcodesign_version}-${rcodesign_target}.tar.gz" \
    -o "$rcodesign_tar"
  printf '%s  %s\n' "$rcodesign_sha256" "$rcodesign_tar" | sha256sum --check
  mkdir "${temporary_directory}/rcodesign"
  tar -xzf "$rcodesign_tar" --strip-components=1 -C "${temporary_directory}/rcodesign"
  ensure_installation_dir
  mv "${temporary_directory}/rcodesign" "$rcodesign_directory"
fi
if [[ "$("${rcodesign_directory}/rcodesign" --version)" != "apple-codesign ${rcodesign_version}" ]]; then
  echo "The installed rcodesign does not match version ${rcodesign_version}." >&2
  exit 1
fi
link_tool "${rcodesign_directory}/rcodesign"
if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n' "${rcodesign_directory}" >> "$GITHUB_PATH"
fi
rcodesign --version

if [[ "$rcodesign_only" == "true" ]]; then
  exit 0
fi

if [[ ! -e "$swift_directory" && ! -L "$swift_directory" ]]; then
  echo "Installing Swift ${swift_version}..."
  swift_url="https://download.swift.org/swift-${swift_version}-release/${swift_platform}/swift-${swift_version}-RELEASE/${swift_archive}.tar.gz"
  curl --fail --location --silent --show-error --retry 3 --connect-timeout 15 --max-time 1800 \
    "$swift_url" -o "${temporary_directory}/swift.tar.gz"
  curl --compressed --fail --location --silent --show-error --retry 3 --connect-timeout 15 --max-time 120 \
    "${swift_url}.sig" -o "${temporary_directory}/swift.tar.gz.sig"
  curl --compressed --fail --location --silent --show-error --retry 3 --connect-timeout 15 --max-time 120 \
    https://swift.org/keys/release-key-swift-6.x.asc -o "${temporary_directory}/swift-keys.asc"
  mkdir -m 700 "${temporary_directory}/gnupg"
  fingerprint="$(
    gpg --batch --homedir "${temporary_directory}/gnupg" --with-colons \
      --show-keys "${temporary_directory}/swift-keys.asc" |
      awk -F: '$1 == "fpr" { print $10; exit }'
  )"
  if [[ "$fingerprint" != "$swift_fingerprint" ]]; then
    echo "The Swift release signing key has an unexpected fingerprint." >&2
    exit 1
  fi
  gpg --batch --homedir "${temporary_directory}/gnupg" \
    --import "${temporary_directory}/swift-keys.asc"
  gpg --batch --homedir "${temporary_directory}/gnupg" --export "$fingerprint" \
    > "${temporary_directory}/swift-release-key.gpg"
  gpgv --homedir "${temporary_directory}/gnupg" \
    --keyring "${temporary_directory}/swift-release-key.gpg" \
    "${temporary_directory}/swift.tar.gz.sig" "${temporary_directory}/swift.tar.gz"
  mkdir "${temporary_directory}/swift"
  tar -xzf "${temporary_directory}/swift.tar.gz" --strip-components=1 \
    -C "${temporary_directory}/swift"
  ensure_installation_dir
  mv "${temporary_directory}/swift" "$swift_directory"
fi
"${swift_directory}/usr/bin/swift" --version | grep -F "Swift version ${swift_version}"

if [[ ! -e "$xtool_directory" && ! -L "$xtool_directory" ]]; then
  echo "Installing xtool ${xtool_version} without FUSE..."
  appimage="${temporary_directory}/xtool.AppImage"
  curl --fail --location --silent --show-error --retry 3 --connect-timeout 15 --max-time 300 \
    "https://github.com/xtool-org/xtool/releases/download/${xtool_version}/xtool-${xtool_architecture}.AppImage" \
    -o "$appimage"
  printf '%s  %s\n' "$xtool_sha256" "$appimage" | sha256sum --check
  chmod +x "$appimage"
  (
    cd "$temporary_directory"
    "$appimage" --appimage-extract > xtool-extract.log
  )
  ensure_installation_dir
  mv "${temporary_directory}/squashfs-root" "$xtool_directory"
fi
if [[ "$("${xtool_directory}/usr/bin/xtool" --version)" != "xtool ${xtool_version}" ]]; then
  echo "The installed xtool does not match version ${xtool_version}." >&2
  exit 1
fi

for tool in "${swift_directory}/usr/bin"/swift*; do
  if [[ -x "$tool" && ! -d "$tool" ]]; then
    link_tool "$tool"
  fi
done
link_tool "${swift_directory}/usr/bin/sourcekit-lsp"
link_tool "${xtool_directory}/usr/bin/xtool"
if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n%s\n' "${swift_directory}/usr/bin" "${xtool_directory}/usr/bin" >> "$GITHUB_PATH"
fi
export PATH="${swift_directory}/usr/bin:${xtool_directory}/usr/bin:${rcodesign_directory}:${PATH}"

if [[ "$install_sdk" == "true" ]]; then
  if [[ -z "${CLANKY_APPLE_DARWIN_SDK_URL:-}" ]]; then
    echo "CLANKY_APPLE_DARWIN_SDK_URL is required for --install-sdk." >&2
    exit 1
  fi
  sdk_sha256="$(jq -er --arg arch "$arch" '.darwinSdk.sha256[$arch]' "$config_file")"
  swiftpm_dir="${XDG_CONFIG_HOME:+${XDG_CONFIG_HOME}/swiftpm}"
  swiftpm_dir="${swiftpm_dir:-${HOME}/.swiftpm}"
  sdk_parent="${swiftpm_dir}/swift-sdks"
  sdk_dir="${sdk_parent}/darwin.artifactbundle"
  sdk_marker="${sdk_parent}/.darwin-sdk.sha256"
  if [[ ! -d "$sdk_dir" || ! -f "$sdk_marker" || "$(cat "$sdk_marker")" != "$sdk_sha256" ]]; then
    echo "Downloading private Darwin SDK..."
    sdk_tar="${temporary_directory}/darwin-sdk.tar.gz"
    curl --fail --location --silent --show-error --retry 3 --connect-timeout 15 --max-time 600 \
      "$CLANKY_APPLE_DARWIN_SDK_URL" -o "$sdk_tar"
    printf '%s  %s\n' "$sdk_sha256" "$sdk_tar" | sha256sum --check
    mkdir -p "$sdk_parent"
    rm -rf "$sdk_dir"
    tar -xzf "$sdk_tar" -C "$sdk_parent"
    if [[ ! -d "$sdk_dir" ]]; then
      echo "Extracted Darwin SDK archive did not create ${sdk_dir}." >&2
      exit 1
    fi
    printf '%s' "$sdk_sha256" > "$sdk_marker"
  fi
fi

swift --version
xtool --version
xtool sdk status
if [[ "$install_sdk" != "true" ]]; then
  echo "Apple build tools are installed. Private SDK provisioning is separate from this installer."
fi

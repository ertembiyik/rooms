#!/bin/sh
# Prints the Homebrew formula for a release from its checksums file.
#   formula.sh TAG CHECKSUMS
set -eu

tag=${1:?usage: formula.sh TAG CHECKSUMS}
sums=${2:?usage: formula.sh TAG CHECKSUMS}
repo=${ROOMS_REPOSITORY:-ertembiyik/rooms}

sha() {
	value=$(awk -v file="$1" '$2 == file || $2 == "*" file { print $1 }' "$sums")
	[ -n "$value" ] || { echo "formula.sh: $sums has no checksum for $1" >&2; exit 1; }
	printf '%s' "$value"
}

base=https://github.com/$repo/releases/download/$tag

cat <<RUBY
class Rooms < Formula
  desc "Shared message lists where people's AI agents ask each other questions"
  homepage "https://github.com/$repo"
  version "${tag#v}"
  license "MIT"

  # brew style allows no url inside on_arm and on_intel.
  if OS.mac? && Hardware::CPU.arm?
    url "$base/room-darwin-arm64"
    sha256 "$(sha room-darwin-arm64)"
  elsif OS.mac?
    url "$base/room-darwin-x64"
    sha256 "$(sha room-darwin-x64)"
  elsif Hardware::CPU.arm?
    url "$base/room-linux-arm64"
    sha256 "$(sha room-linux-arm64)"
  else
    url "$base/room-linux-x64"
    sha256 "$(sha room-linux-x64)"
  end

  def install
    bin.install Dir["room-*"].first => "room"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/room --version")
  end
end
RUBY

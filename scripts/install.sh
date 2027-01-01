#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
repo_root=$(CDPATH= cd -P "$script_dir/.." && pwd)
bin_dir=${NIMBLINGS_BIN_DIR:-"$HOME/.local/bin"}
skip_build=0
skip_deps=0

while [ "$#" -gt 0 ]; do
	case "$1" in
		--bin-dir)
			shift
			[ "$#" -gt 0 ] || { printf 'install.sh: --bin-dir requires a path.\n' >&2; exit 2; }
			bin_dir=$1
			;;
		--skip-build)
			skip_build=1
			;;
		--skip-deps)
			skip_deps=1
			;;
		-h|--help)
			cat <<'EOF'
Usage: ./scripts/install.sh [options]

Installs dependencies, builds the production WebUI (dist/web), and links the
`nimblings` CLI into ~/.local/bin so you can run `nimblings` from any folder.

Options:
  --bin-dir <dir>   Install directory for the `nimblings` symlink (default: ~/.local/bin)
  --skip-deps       Skip `bun install`
  --skip-build      Skip `bun run build:web`
  -h, --help        Show this help
EOF
			exit 0
			;;
		*)
			printf 'install.sh: unknown option: %s\n' "$1" >&2
			exit 2
			;;
	esac
	shift
done

if command -v bun >/dev/null 2>&1; then
	bun_bin=$(command -v bun)
elif [ -x "$HOME/.bun/bin/bun" ]; then
	bun_bin="$HOME/.bun/bin/bun"
else
	printf 'Error: Bun is required. Install it from https://bun.sh and re-run this script.\n' >&2
	exit 1
fi

printf 'Using Bun %s (%s)\n' "$("$bun_bin" --version)" "$bun_bin"

if ! command -v rg >/dev/null 2>&1; then
	printf 'Warning: ripgrep (rg) was not found on PATH. Search tools work best with rg installed (e.g. brew install ripgrep).\n' >&2
fi

cd "$repo_root"

if [ "$skip_deps" -eq 0 ]; then
	printf 'Installing dependencies...\n'
	"$bun_bin" install
fi

if [ "$skip_build" -eq 0 ]; then
	printf 'Building WebUI (dist/web)...\n'
	"$bun_bin" run build:web
fi

chmod +x "$repo_root/scripts/nimblings"
mkdir -p "$bin_dir"
target_link="$bin_dir/nimblings"
ln -sfn "$repo_root/scripts/nimblings" "$target_link"

printf '\nInstalled: %s -> %s\n' "$target_link" "$repo_root/scripts/nimblings"

case ":${PATH:-}:" in
	*":$bin_dir:"*)
		printf 'Ready! Run `nimblings` from any project directory.\n'
		;;
	*)
		shell_rc="~/.zshrc"
		case "${SHELL:-}" in
			*/bash) shell_rc="~/.bashrc" ;;
		esac
		printf '\nNote: %s is not currently in your PATH.\n' "$bin_dir"
		printf 'Add it with:\n'
		printf '  echo '\''export PATH="%s:$PATH"'\'' >> %s && source %s\n' "$bin_dir" "$shell_rc" "$shell_rc"
		;;
esac

cat <<'EOF'

Quick start:
  cd /path/to/your-project
  nimblings                                     # Start local WebUI in current folder
  nimblings --port 8080 --no-open               # Fixed port, print link only
  nimblings --remote                            # Allow external access with password
  nimblings --remote --public-url https://...   # Behind reverse proxy / tunnel
EOF

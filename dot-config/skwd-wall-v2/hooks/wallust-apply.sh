#!/bin/bash

set -u

SYNC_MODE="${WALLUST_APPLY_SYNC:-0}"
if [[ "${1:-}" == "--foreground" ]]; then
	SYNC_MODE="1"
	shift
fi

type="${1:-}"
path="${2:-}"
thumb="${3:-}"

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:$PATH"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
export XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

if [[ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]] && [[ -S "$XDG_RUNTIME_DIR/bus" ]]; then
	export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
fi

if [[ -z "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]] && [[ -d "$XDG_RUNTIME_DIR/hypr" ]]; then
	newest_hypr="$(ls -1t "$XDG_RUNTIME_DIR/hypr" 2>/dev/null | head -n 1 || true)"
	if [[ -n "$newest_hypr" ]] && [[ -d "$XDG_RUNTIME_DIR/hypr/$newest_hypr" ]]; then
		export HYPRLAND_INSTANCE_SIGNATURE="$newest_hypr"
	fi
fi

if [[ -z "${WAYLAND_DISPLAY:-}" ]] && [[ -d "$XDG_RUNTIME_DIR" ]]; then
	newest_wl="$(
		find "$XDG_RUNTIME_DIR" -maxdepth 1 -type s -name 'wayland-*' ! -name '*.lock' -printf '%T@ %f\n' 2>/dev/null \
			| sort -nr | head -n 1 | awk '{print $2}' || true
	)"
	if [[ -n "$newest_wl" ]]; then
		export WAYLAND_DISPLAY="$newest_wl"
	fi
fi

img=""
if [[ "$type" == "static" || "$type" == "image" ]] && [[ -n "$path" && -f "$path" ]]; then
	img="$path"
elif [[ -n "$thumb" && -f "$thumb" ]]; then
	img="$thumb"
elif [[ -n "$path" && -f "$path" ]]; then
	img="$path"
fi

if [[ -n "$img" ]]; then
	printf '$bg = %s\n' "$img" > "$XDG_CONFIG_HOME/hypr/bg.conf"
fi

mkdir -p "$XDG_CACHE_HOME/wallust-themes" "$XDG_CACHE_HOME/skwd-wall-v2"
LOG_FILE="$XDG_CACHE_HOME/skwd-wall-v2/wallust-apply.log"
LOCK_FILE="$XDG_RUNTIME_DIR/wallust-apply.lock"

apply_themes_and_reload() {
	exec 9>"$LOCK_FILE"
	if ! flock -w 30 -x 9; then
		printf '[%s] lock timeout for img=%q\n' "$(date -Is)" "$img"
		return 1
	fi

	if [[ -n "$img" && -f "$XDG_CONFIG_HOME/hypr/bg.conf" ]]; then
		local latest_img=""
		latest_img="$(sed -n 's/^\$bg = //p' "$XDG_CONFIG_HOME/hypr/bg.conf" 2>/dev/null | head -n 1 || true)"
		if [[ -n "$latest_img" && "$img" != "$latest_img" ]]; then
			printf '[%s] skip stale img=%q (latest=%q)\n' "$(date -Is)" "$img" "$latest_img"
			return 0
		fi
	fi

	printf '[%s] start type=%q img=%q\n' "$(date -Is)" "$type" "$img"

	local engine=""
	if [[ -f "$XDG_CONFIG_HOME/skwd-wall-v2/config.json" ]]; then
		engine="$(jq -r '.theme.engine // ""' "$XDG_CONFIG_HOME/skwd-wall-v2/config.json" 2>/dev/null || true)"
	fi

	if [[ "$engine" == "wallust" ]]; then
		for _ in {1..75}; do
			pgrep -x wallust >/dev/null 2>&1 || break
			sleep 0.2
		done
		if [[ -n "$img" && -f "$img" ]]; then
			local cur_wal=""
			cur_wal="$(jq -r '.wallpaper // ""' "$XDG_CACHE_HOME/wal/colors.json" 2>/dev/null || true)"
			if [[ "$cur_wal" != "$img" ]]; then
				wallust run --backend full --skip-sequences "$img" || echo "wallust failed for $img"
			fi
		fi
	else
		if [[ -n "$img" && -f "$img" ]]; then
			wallust run --backend full --skip-sequences "$img" || echo "wallust failed for $img"
		fi
	fi

	"$HOME/scripts/walls/reload-themes.sh" --no-lock

	printf '[%s] done\n' "$(date -Is)"
}

if [[ "$SYNC_MODE" == "1" ]]; then
	apply_themes_and_reload >>"$LOG_FILE" 2>&1
else
	( apply_themes_and_reload ) >>"$LOG_FILE" 2>&1 &
fi

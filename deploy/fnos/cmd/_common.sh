#!/bin/bash
# Shared helpers for the mediary-scout-test FPK lifecycle scripts.
#
# This package only owns the independent test instance:
#   project    mediary-scout-test
#   containers mediary-scout-test-web / -postgres / -pansou
#
# It must never touch the existing mediary-scout Compose project or the
# strmgen container. The guards below reject paths that belong to them.

APP_NAME="mediary-scout-test"
PROJECT_NAME="mediary-scout-test"
WEB_CONTAINER="${APP_NAME}-web"
POSTGRES_CONTAINER="${APP_NAME}-postgres"
PANSOU_CONTAINER="${APP_NAME}-pansou"
DEFAULT_PORT="3010"
DEFAULT_WEB_IMAGE="mediary-scout-fnos-web:latest"
DEFAULT_POSTGRES_IMAGE="docker.1ms.run/library/postgres:16-alpine"
DEFAULT_PANSOU_IMAGE="ghcr.io/fish2018/pansou-web:latest"

CMD_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_TARGET="${TRIM_APPDEST:-$CMD_DIR/../target}"
COMPOSE_FILE="$APP_TARGET/docker/docker-compose.yaml"

# Existing production compose project directory. Reject it and anything below it
# as a data / STRM destination for this test package.
LEGACY_PROJECT_DIR="/vol1/@appshare/OpenCode/projects/mediary-scout"

trim_trailing_slashes() {
  local p="$1"
  while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do
    p="${p%/}"
  done
  printf '%s' "$p"
}

# Write an error both to stderr and to the fnOS user-visible error log file.
fail_msg() {
  local msg="$*"
  printf '%s\n' "$msg" >&2
  if [ -n "${TRIM_TEMP_LOGFILE:-}" ]; then
    printf '%s\n' "$msg" >> "$TRIM_TEMP_LOGFILE" 2>/dev/null || true
  fi
}

# Resolve the effective values from wizard variables, with the same defaults as
# docker-compose.yaml. No side effects.
resolve_runtime() {
  local raw_data="${wizard_data_dir:-}"
  local raw_strm="${wizard_strm_dir:-}"
  local pv
  pv="$(trim_trailing_slashes "${TRIM_PKGVAR:-}")"

  if [ -n "$raw_data" ]; then
    DATA_DIR="$(trim_trailing_slashes "$raw_data")"
  else
    DATA_DIR="${pv:+$pv/data}"
  fi

  if [ -n "$raw_strm" ]; then
    STRM_DIR="$(trim_trailing_slashes "$raw_strm")"
  else
    STRM_DIR="${pv:+$pv/strm}"
  fi

  PORT="${wizard_port:-}"
  if [ -z "$PORT" ]; then
    PORT="${TRIM_SERVICE_PORT:-$DEFAULT_PORT}"
  fi

  PUBLIC_BASE_URL="${wizard_public_base_url:-}"
  WEB_IMAGE="${wizard_web_image:-$DEFAULT_WEB_IMAGE}"
  POSTGRES_IMAGE="${wizard_postgres_image:-$DEFAULT_POSTGRES_IMAGE}"
  PANSOU_IMAGE="${wizard_pansou_image:-$DEFAULT_PANSOU_IMAGE}"
}

validate_port() {
  case "$PORT" in
    ''|*[!0-9]*)
      fail_msg "端口无效：wizard_port='${PORT:-}'。请传入 1024-65535 的整数（默认 3010），例如 wizard_port=3010。"
      return 1
      ;;
  esac
  if [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
    fail_msg "端口 ${PORT} 超出 1024-65535 范围；建议使用 3010。"
    return 1
  fi
  if [ "$PORT" = "3000" ]; then
    fail_msg "端口 3000 已被现有 mediary-scout 部署占用，本测试包不能使用 3000；请改用默认 3010 或其它空闲端口。"
    return 1
  fi
  return 0
}

# Reject any directory that could overlap the existing production deployments,
# plus obviously dangerous targets (/, volume root, traversal, relative paths).
validate_managed_dir() {
  local label="$1"
  local dir="$2"
  local lower=""

  if [ -z "$dir" ]; then
    fail_msg "$label 无法确定：TRIM_PKGVAR 未设置且未显式配置 wizard 目录。"
    return 1
  fi

  case "$dir" in
    /*) ;;
    *)
      fail_msg "$label 必须是绝对路径：$dir"
      return 1
      ;;
  esac

  case "$dir" in
    *$'\n'*|*$'\r'*|*$'\t'*)
      fail_msg "$label 不能包含换行或制表符。"
      return 1
      ;;
    *//*)
      fail_msg "$label 不能包含连续的 //：$dir"
      return 1
      ;;
    *:*)
      fail_msg "$label 不能包含冒号 :（会破坏 Compose 卷映射）：$dir"
      return 1
      ;;
    *\'*|*\"*)
      fail_msg "$label 不能包含单引号或双引号：$dir"
      return 1
      ;;
  esac

  # Reject "." / ".." path segments before any lexical prefix checks; do not try
  # to resolve symlinks, so a link can never be used to sneak past the guards.
  case "/$dir/" in
    */../*|*/./*)
      fail_msg "$label 不能包含 . 或 .. 路径段：$dir"
      return 1
      ;;
  esac

  if [ "$dir" = "/" ] || [[ "$dir" =~ ^/vol[0-9]+/?$ ]]; then
    fail_msg "$label 不能是根目录或存储空间根目录：$dir"
    return 1
  fi

  if [[ ! "$dir" =~ ^/vol[0-9]+/.+$ ]]; then
    fail_msg "$label 必须位于 /volN/ 下（例如 /vol1/@appdata/mediary-scout-test/data）：$dir"
    return 1
  fi

  lower="$(printf '%s' "$dir" | tr '[:upper:]' '[:lower:]')"

  # Never use the existing compose project directory, any child of it, or any
  # case variant of that path. Never read its files either.
  case "$lower" in
    */@appshare/opencode/projects/mediary-scout|*/@appshare/opencode/projects/mediary-scout/*)
      fail_msg "$label 不能使用原 mediary-scout 项目目录（或其中的子目录）：$dir。请为该测试实例另选独立目录，或留空使用 FPK 默认目录。"
      return 1
      ;;
  esac

  # strmgen's output directory is not known to this package; refuse anything
  # whose path mentions strmgen so the existing container's data cannot be hit.
  case "$lower" in
    *strmgen*)
      fail_msg "$label 不能指向 strmgen 相关目录（路径包含 strmgen）：$dir。请为该测试实例另选独立目录，或留空使用 FPK 默认目录。"
      return 1
      ;;
  esac

  return 0
}

validate_dir_overlap() {
  if [ -z "${DATA_DIR:-}" ] || [ -z "${STRM_DIR:-}" ]; then
    return 0
  fi
  if [ "$DATA_DIR" = "$STRM_DIR" ]; then
    fail_msg "数据目录不能与 STRM 目录相同：$DATA_DIR"
    return 1
  fi
  # DATA_DIR inside STRM_DIR is unsafe: STRM export may replace files there.
  # The reverse (STRM_DIR under DATA_DIR) is allowed (e.g. custom data root).
  if [ "${DATA_DIR#"$STRM_DIR"/}" != "$DATA_DIR" ]; then
    fail_msg "数据目录不能放在 STRM 目录内部：data=$DATA_DIR strm=$STRM_DIR"
    return 1
  fi
  return 0
}

validate_public_base_url() {
  case "$PUBLIC_BASE_URL" in
    '') return 0 ;;
    http://?*|https://?*) ;;
    *)
      fail_msg "播放地址（wizard_public_base_url）需以 http:// 或 https:// 开头，或留空：$PUBLIC_BASE_URL"
      return 1
      ;;
  esac
  case "$PUBLIC_BASE_URL" in
    *[[:space:]]*)
      fail_msg "播放地址不能包含空白字符：$PUBLIC_BASE_URL"
      return 1
      ;;
    *\'*|*\"*)
      fail_msg "播放地址不能包含单引号或双引号：$PUBLIC_BASE_URL"
      return 1
      ;;
  esac
  return 0
}

validate_image() {
  local label="$1"
  local img="$2"
  if [ -z "$img" ] || [[ "$img" =~ [[:space:]] ]]; then
    fail_msg "$label 不能为空或包含空白字符：'$img'"
    return 1
  fi
  if [[ ! "$img" =~ ^[A-Za-z0-9][A-Za-z0-9._/:@-]*$ ]]; then
    fail_msg "$label 格式不合法：$img"
    return 1
  fi
  return 0
}

# Authoritative validation used by install_callback and `cmd/main start`.
validate_runtime() {
  local rc=0
  resolve_runtime
  validate_port || rc=1
  validate_managed_dir "数据目录" "$DATA_DIR" || rc=1
  validate_managed_dir "STRM 目录" "$STRM_DIR" || rc=1
  validate_public_base_url || rc=1
  validate_image "Web 镜像（wizard_web_image）" "$WEB_IMAGE" || rc=1
  validate_image "PostgreSQL 镜像（wizard_postgres_image）" "$POSTGRES_IMAGE" || rc=1
  validate_image "PanSou 镜像（wizard_pansou_image）" "$PANSOU_IMAGE" || rc=1
  if [ "$rc" -eq 0 ]; then
    validate_dir_overlap || rc=1
  fi
  return "$rc"
}

is_container_running() {
  local name="$1"
  local state=""
  state="$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" || state=""
  [ "$state" = "true" ]
}

# Compose automatically loads a `.env` file from the compose project directory
# (the directory holding docker-compose.yaml). fnOS normally injects wizard
# values into compose itself, but some fnOS versions do not carry those values
# on later App Center starts. Writing the effective values here is a harmless
# fallback: shell/App Center environment still takes precedence over `.env`.
# Values are single-quoted; the validators reject quotes/newlines/whitespace
# (except spaces in directories, which single quotes preserve literally).
render_compose_env() {
  printf '%s\n' '# Generated by mediary-scout-test install_callback. Do not edit by hand.'
  printf '%s\n' '# Used only as a fallback for Compose interpolation on App Center restarts.'
  printf 'wizard_port=%s\n' "$PORT"
  printf "wizard_public_base_url='%s'\n" "$PUBLIC_BASE_URL"
  printf "wizard_data_dir='%s'\n" "$DATA_DIR"
  printf "wizard_strm_dir='%s'\n" "$STRM_DIR"
  printf "wizard_web_image='%s'\n" "$WEB_IMAGE"
  printf "wizard_postgres_image='%s'\n" "$POSTGRES_IMAGE"
  printf "wizard_pansou_image='%s'\n" "$PANSOU_IMAGE"
}

write_compose_env_to() {
  local destination="$1"
  local directory
  local tmp
  directory="$(dirname "$destination")"
  [ -d "$directory" ] || return 1
  tmp="$destination.tmp.$$"
  if ! render_compose_env > "$tmp" 2>/dev/null; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  if ! mv -f -- "$tmp" "$destination" 2>/dev/null; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  return 0
}

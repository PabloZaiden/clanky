/**
 * Host-side ownership survives descendant process-group/session changes.
 */

export const CODE_PROCESS_WRAPPER = [
  "cleanup() {",
  '  trap "" HUP INT TERM',
  '  bash "$CLANKY_CODE_CLEANUP_FILE" "$CLANKY_CODE_PID_FILE"',
  "}",
  "trap 'status=$?; cleanup || exit 1; exit \"$status\"' EXIT",
  "trap 'exit 130' HUP INT TERM",
  'CLANKY_CODE_SESSION="$CLANKY_CODE_PID_FILE" "$@" &',
  "child=$!",
  'printf "%s\\n" "$child" > "$CLANKY_CODE_PID_FILE"',
  'wait "$child"',
].join("\n");

const CODE_PROCESS_INSPECTION = [
  "set -o pipefail",
  'platform=$(uname -s) || exit 71',
  'case "$platform" in Darwin) environment_flag="-Eww" ;; Linux) environment_flag="eww" ;; *) exit 71 ;; esac',
  'owner=$(id -u) || exit 71',
  "owned_processes() {",
  // Keep the full ownership marker out of scanner argv, including BSD awk's mutable -v arguments.
  '  ps "$environment_flag" -U "$owner" -o pid=,stat=,command= | CLANKY_CODE_MATCH_PATH="$1" awk \'BEGIN {needle = "CLANKY_CODE_" "SESSION=" ENVIRON["CLANKY_CODE_MATCH_PATH"]} index(" " $0 " ", " " needle " ") && $2 !~ /^Z/ && $1 ~ /^[1-9][0-9]*$/ {print $1}\'',
  "}",
];

export const CODE_PROCESS_CLEANUP = [
  ...CODE_PROCESS_INSPECTION,
  'deadline=$((SECONDS + 4))',
  "while :; do",
  '  owned=$(owned_processes "$1" | sort -rn) || exit 71',
  '  [ -n "$owned" ] || exit 0',
  '  [ "$SECONDS" -lt "$deadline" ] || exit 72',
  '  for child in $owned; do',
  '    [[ "$child" =~ ^[1-9][0-9]*$ ]] || exit 73',
  '    kill -STOP "$child" 2>/dev/null || :',
  "  done",
  '  for child in $owned; do kill -KILL "$child" 2>/dev/null || :; done',
  "  sleep 0.05",
  "done",
].join("\n");

export const CODE_PROCESS_LISTENER = [
  ...CODE_PROCESS_INSPECTION,
  'if [ "$platform" = Linux ]; then',
  '  command -v readlink >/dev/null && [ -r /proc/net/tcp ] || exit 71',
  "else",
  '  [ -x /usr/sbin/lsof ] || exit 71',
  "fi",
  // Linux joins the owned process's socket inodes to listening IPv4 sockets.
  "linux_ports() {",
  '  for pid in "$@"; do',
  '    for fd in "/proc/$pid/fd/"*; do',
  '      target=$(readlink "$fd" 2>/dev/null) || continue',
  '      if [[ "$target" =~ ^socket:\\[([0-9]+)\\]$ ]]; then printf "%s\\n" "${BASH_REMATCH[1]}"; fi',
  "    done",
  "  done | awk 'FILENAME == \"-\" { inodes[$1] = 1; next } $2 ~ /^0100007F:/ && $4 == \"0A\" && ($10 in inodes) { print substr($2, 10) }' - /proc/net/tcp |",
  '    while IFS= read -r hex; do printf "%d\\n" "0x$hex"; done',
  "}",
  "mac_ports() {",
  '  for pid in "$@"; do',
  '    fields=$(/usr/sbin/lsof -wnP -a -p "$pid" -iTCP -sTCP:LISTEN -F n)',
  "    case $? in",
  "      0) printf '%s\\n' \"$fields\" | awk '/^n127[.]0[.]0[.]1:[0-9]+$/ { print substr($0, 12) }' || return 71 ;;",
  "      1) ;;",
  "      *) return 71 ;;",
  "    esac",
  "  done",
  "}",
  "while :; do",
  '  owned=$(owned_processes "$1") || exit 71',
  '  if [ -n "$owned" ]; then',
  '    if [ "$platform" = Linux ]; then ports=$(linux_ports $owned | sort -u) || exit 71',
  '    else ports=$(mac_ports $owned | sort -u) || exit 71; fi',
  '    if [ -n "$ports" ]; then',
  '      [[ "$ports" =~ ^[1-9][0-9]*$ ]] || exit 74',
  '      printf "%s\\n" "$ports"',
  '      exit 0',
  "    fi",
  "  fi",
  "  sleep 0.1",
  "done",
].join("\n");

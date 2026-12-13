#!/bin/sh
# Generate local-only credentials once. No Node, dotenv evaluation, or secret output.
set -eu
umask 077

fail() { printf '%s\n' "Local memory initialization refused: $1" >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || fail 'openssl is required.'
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || fail 'cannot resolve deploy directory.'
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd -P) || fail 'cannot resolve project directory.'
DIR="$ROOT/.local-memory"
UID_NOW=$(id -u)

# GNU and BSD stat are supported; do not inspect file contents using shell evaluation.
if stat -c '%a' "$ROOT" >/dev/null 2>&1; then
  attributes() { stat -c '%a:%u:%h' "$1"; }
else
  attributes() { stat -f '%Lp:%u:%l' "$1"; }
fi

check_file() {
  file=$1
  expected_user=$2
  user_key=$3
  password_key=$4
  [ ! -L "$file" ] && [ -f "$file" ] || fail 'credential files must be regular files, not symlinks.'
  [ "$(attributes "$file")" = "600:$UID_NOW:1" ] || fail 'credential files must be private (0600), singly linked, and owned by the current user.'
  # Exactly two ordered lines with a final newline. Read as data, never source/eval.
  LC_ALL=C awk -v u="$expected_user" -v uk="$user_key" -v pk="$password_key" '
    NR == 1 { if ($0 != uk "=" u) exit 1; next }
    NR == 2 { prefix = pk "="; if (index($0, prefix) != 1) exit 1;
      value = substr($0, length(prefix) + 1);
      if (length(value) != 64 || value !~ /^[0-9a-f]+$/) exit 1; next }
    { exit 1 }
    END { if (NR != 2) exit 1 }
  ' "$file" || fail 'credential contents are malformed.'
  [ "$(wc -l < "$file" | tr -d '[:space:]')" = 2 ] || fail 'credential files must contain two complete lines.'
}

validate() {
  [ ! -L "$DIR" ] && [ -d "$DIR" ] || fail 'credential directory must not be a symlink or non-directory.'
  dir_attributes=$(attributes "$DIR") || fail 'cannot inspect directory permissions.'
  case "$dir_attributes" in "700:$UID_NOW:"*) ;; *) fail 'credential directory must be private (0700) and owned by the current user.' ;; esac
  for entry in "$DIR"/* "$DIR"/.[!.]* "$DIR"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    case "$entry" in "$DIR/root.env"|"$DIR/app.env") ;; *) fail 'credential directory contains unexpected entries.' ;; esac
  done
  check_file "$DIR/root.env" pygmalion_bootstrap SURREAL_USER SURREAL_PASS
  check_file "$DIR/app.env" pygmalion_memory PYGMALION_MEMORY_SURREAL_USER PYGMALION_MEMORY_SURREAL_PASSWORD
  root_value=$(awk -F= 'NR == 2 { print $2 }' "$DIR/root.env")
  app_value=$(awk -F= 'NR == 2 { print $2 }' "$DIR/app.env")
  [ "$root_value" != "$app_value" ] || fail 'root and application credentials must be distinct.'
  unset root_value app_value
}

prepare_data_dir() {
  # Bind sources must exist explicitly; Compose must not silently create an empty
  # database path. Never follow symlinks or change existing data/ permissions.
  for path in "$ROOT/data" "$ROOT/data/surrealdb"; do
    [ ! -L "$path" ] || fail 'data directories must not be symlinks.'
    if [ -e "$path" ]; then
      [ -d "$path" ] || fail 'data paths must be directories.'
    else
      mkdir -- "$path" || fail 'cannot create host database directory.'
    fi
  done
}

if [ -e "$DIR" ] || [ -L "$DIR" ]; then
  validate
  prepare_data_dir
  printf '%s\n' 'Local memory credentials already initialized; unchanged. Host data directory ready.'
  exit 0
fi

# Generate both secrets before creating any files. Never repair or reuse a partial init.
root_password=$(openssl rand -hex 32) || fail 'secure random generation failed.'
app_password=$(openssl rand -hex 32) || fail 'secure random generation failed.'
case "$root_password$app_password" in *[!0-9a-f]*) fail 'secure random output is invalid.' ;; esac
[ "${#root_password}" = 64 ] && [ "${#app_password}" = 64 ] && [ "$root_password" != "$app_password" ] || fail 'secure random output is invalid.'
mkdir -- "$DIR" || fail 'credential directory appeared concurrently; inspect it before retrying.'
# noclobber prevents replacement even if another initializer races this process.
set -C
printf 'SURREAL_USER=pygmalion_bootstrap\nSURREAL_PASS=%s\n' "$root_password" > "$DIR/root.env" || fail 'root credentials could not be created; partial state was preserved.'
printf 'PYGMALION_MEMORY_SURREAL_USER=pygmalion_memory\nPYGMALION_MEMORY_SURREAL_PASSWORD=%s\n' "$app_password" > "$DIR/app.env" || fail 'app credentials could not be created; partial state was preserved.'
unset root_password app_password
validate
prepare_data_dir
printf '%s\n' 'Local memory credentials initialized. Host data: data/surrealdb/. Keep the private credential directory with your database backups.'

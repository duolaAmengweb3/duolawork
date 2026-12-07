#!/usr/bin/env bash
set -eo pipefail

if [[ $# -lt 3 ]]; then exit 2; fi
workspace=$1
agy=$2
shift 2
profile=()
while [[ $# -gt 0 && $1 != -- ]]; do
  profile+=("$1")
  shift
done
if [[ ${1-} != -- ]]; then exit 2; fi
shift
cd "$workspace"

case "${SSH_ORIGINAL_COMMAND-}" in
  '')
    exec "$agy" "${profile[@]}" "$@"
    ;;
  duolawork-agy-quota-usage)
    exec "$agy" "${profile[@]}" --print /usage --output-format json --print-timeout 15s
    ;;
  duolawork-agy-quota-credits)
    exec "$agy" "${profile[@]}" --print /credits --output-format json --print-timeout 15s
    ;;
  *)
    exit 126
    ;;
esac

#!/bin/sh

load_release_compatibility() {
  default_contract=$1
  contract=${CATALYST_RELEASE_COMPATIBILITY_PATH:-$default_contract}
  validator=$(dirname -- "$default_contract")/validate-release-compatibility.mjs
  values=$(node "$validator" "$contract" --shell-values) || {
    printf '%s\n' 'invalid release compatibility contract' >&2
    return 1
  }
  set -- $values
  [ "$#" -eq 4 ] || return 1
  release_private_skill_bundle_format=$1
  release_runtime_private_protocol_version=$2
  release_minimum_skill_private_protocol_version=$3
  release_maximum_skill_private_protocol_version=$4
}

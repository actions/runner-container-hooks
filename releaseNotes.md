## Fixes

- k8s-novolume: preserve supported workspace symlinks and skip pod-local or unsupported links instead of failing the copy ([#489](https://github.com/actions/runner-container-hooks/pull/489), [#496](https://github.com/actions/runner-container-hooks/pull/496), [#500](https://github.com/actions/runner-container-hooks/pull/500)).
- k8s-novolume: limit runner memory use during large workspace copies without timing out healthy connections while the copy is paused ([#490](https://github.com/actions/runner-container-hooks/pull/490)).
- k8s-novolume: clean up partially copied files after the retry wait so the next attempt starts cleanly ([#497](https://github.com/actions/runner-container-hooks/pull/497), [#499](https://github.com/actions/runner-container-hooks/pull/499)).

## Misc

- Update npm dependencies across packages ([#498](https://github.com/actions/runner-container-hooks/pull/498)).

## SHA-256 Checksums

The SHA-256 checksums for the packages included in this build are shown below. Each archive is also published with a matching `.sha256` sidecar file.

- actions-runner-hooks-docker-<HOOK_VERSION>.zip <DOCKER_SHA>
- actions-runner-hooks-k8s-<HOOK_VERSION>.zip <K8S_SHA>
- actions-runner-hooks-k8s-novolume-<HOOK_VERSION>.zip <K8S_NOVOLUME_SHA>

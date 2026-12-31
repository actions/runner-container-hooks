# K8s Novolume Hooks

## Description
This implementation provides a way to dynamically spin up pods to run container workflows, rather than relying on the default docker implementation. It is meant to be used when the runner itself is running in k8s, for example when using the [Actions Runner Controller](https://github.com/actions-runner-controller/actions-runner-controller)

Unlike the [k8s hooks](../k8s/README.md), the job pods do not mount the runner's workspace volume. During job preparation, the workspace is copied into the job pod using the Kubernetes `exec` API. Script and JavaScript action steps reuse that pod, so workspace changes persist there between steps. Each step copies runner temporary files into the pod (and downloaded actions when they change; see below), then copies the repository workspace and `_runner_file_commands` back to the runner, even when the step fails. This lets the runner discover local actions such as `uses: ./composite` after checkout, and makes actions downloaded for nested composite steps available in the job pod. Workspace copies replace the previous snapshot, including deletions, without replacing runner control directories such as `_actions` and `_temp`. A failed copy fails the step rather than silently leaving the runner with stale files.

After the first step, the hooks list the job pod's workspace with `find` and `stat -c` and copy back only files and symlinks whose type, size, inode or timestamps changed since the previous step, and remove deleted paths. Any file changed within the same second as the previous listing is copied again. If the listing or the partial copy fails, or the job pod's `find`, `stat` or `tar` cannot do this, the whole workspace is copied as before. Copying only changed files needs the `v5.channel.k8s.io` exec protocol (Kubernetes 1.30 or later) to close stdin; with older API servers the hooks always copy the whole workspace. Set `ACTIONS_RUNNER_HOOK_WORKSPACE_SYNC=full` to always copy the whole workspace.

Set `ACTIONS_RUNNER_HOOK_WORKSPACE_SYNC=actions` to copy back only directories that contain an `action.yml` or `action.yaml` (outside `node_modules` and `.git`), which is what the runner needs to load local and composite actions such as `uses: ./path`. The rest of the workspace stays in the job pod, as it did before 0.9.0, so runner-side features that read workspace files, such as `hashFiles()`, see only those directories. This mode avoids listing and copying large trees such as `node_modules` after every step.

Downloaded actions (`_actions`) are copied into the job pod before the first step, and again only when the runner's copy changes, for example after an action is downloaded for a nested composite step. The copy counts only once its contents are verified in the pod. Changes a step makes inside the job pod's `_actions` persist for later steps, as they do with a shared work directory.

Workspace transfers use the same WebSocket heartbeat as job steps. Configure it with `ACTIONS_RUNNER_HEARTBEAT_PERIOD_MS` and `ACTIONS_RUNNER_HEARTBEAT_DEADLINE_MS`; timed-out transfers are retried.

When copying workspace files from a job pod, the hooks omit absolute symlinks and relative symlinks that point outside the workspace (such as a virtualenv's link to a system interpreter). The job pod's workspace is unchanged. Copies of runner file commands still use the default symlink validation.

Container actions run in separate pods initialized with a snapshot of the job pod's workspace. Their workspace changes are not copied back to the job pod or runner and are discarded when the action pod is deleted. This implementation avoids shared storage and same-node placement requirements, at the cost of copying files between pods and the runner.

Use these hooks when shared storage is not available in your cluster. Otherwise, prefer the [k8s hooks](../k8s/README.md), which are significantly faster. Copying the whole repository workspace for the first script or JavaScript action step can be expensive for large checkouts.

## Pre-requisites 
Some things are expected to be set when using these hooks
- The runner itself should be running in a pod, with a service account with the following permissions
```
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  namespace: default
  name: runner-role
rules:
- apiGroups: [""]
  resources: ["pods"]
  verbs: ["get", "list", "create", "delete"]
- apiGroups: [""]
  resources: ["pods/exec"]
  verbs: ["get", "create"]
- apiGroups: [""]
  resources: ["pods/log"]
  verbs: ["get", "list", "watch",]
- apiGroups: [""]
  resources: ["secrets"]
  verbs: ["get", "list", "create", "delete"]
```
- The `ACTIONS_RUNNER_POD_NAME` env should be set to the name of the pod
- The `ACTIONS_RUNNER_REQUIRE_JOB_CONTAINER` env should be set to true to prevent the runner from running any jobs outside of a container
- The runner must have a writable `_work` directory. Job pods use `emptyDir` volumes, and workspace files are copied through the Kubernetes `exec` API. No persistent volume claim or `ACTIONS_RUNNER_CLAIM_NAME` setting is required.
- Some actions runner env's are expected to be set. These are set automatically by the runner.
    - `RUNNER_WORKSPACE` is expected to be set to the workspace of the runner
    - `GITHUB_WORKSPACE` is expected to be set to the workspace of the job


## Limitations
Job and service container shell `entryPointArgs` such as `["-c", "echo hello world"]` preserve the script as one argument. Shell-quoted arguments split on spaces by the runner are also supported and decoded before creating the container, including when `-c` is unquoted but the script is quoted (for example, `["-c", "'echo", "hello", "world'"]`).

With an unquoted `-c`, a complete script in one array entry is treated as raw argv: quotes in `["-c", "\"$TOOL\""]` must be preserved so an executable path containing spaces remains intact. Decoding applies when the script's outer quotes span multiple entries or `-c` itself is runner-quoted. Ambiguous single-entry scripts take raw-argv precedence.

- A [job containers](https://docs.github.com/en/actions/using-jobs/running-jobs-in-a-container) will be required for all jobs
- Building container actions from a dockerfile is not supported at this time
- Container actions will not have access to the services network or job container network
- Workspace changes made by container actions are not available to later steps.
- Docker [create options](https://docs.github.com/en/actions/using-workflows/workflow-syntax-for-github-actions#jobsjob_idcontaineroptions) are not supported
- Container actions will have to specify the entrypoint, since the default entrypoint will be overridden to run the commands from the workflow.
- Container actions need to have the following binaries in their container image: `sh`, `env`, `tail`.

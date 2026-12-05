---
name: setup-environment
description: Prepare the selected repositories, rehearse one Environment setup script and its repository checks, and submit the draft for human review.
user-invocable: false
---

# Set up an environment

## Prepare the selected repositories

Write one portable Bash setup script for **all** assigned repositories at `~/factory-environment-setup.sh`, plus one numbered Bash check per repository. Put the setup steps in that single script. A definition file or wrapper that relies on other scripts in the scratch home cannot reproduce the setup on a fresh build.

When the setup request supplies checkout assignments, prepare them **in this chat**, before inspecting project files or installing dependencies. Use the exact URL and destination paired for each repository; do not derive directory names from URLs. If an assignment is missing or ambiguous, stop and report it instead of choosing another location.

- For each assignment, use ordinary foreground `Execute` to run `bash '<skill-directory>/prepare-checkout.sh' '<selected-url>' '<assigned-path>'`. Use the directory containing this `SKILL.md` and shell-quote the actual values. This command uses the Computer's configured Git access, stages missing clones before publishing, and reuses matching checkouts without updating them. Never request, embed or print tokens, credential-bearing URLs or Git configuration dumps.
- On failure or cancellation, keep completed checkouts. Retry the same preparation command only for unfinished repositories. If an assigned destination contains a different checkout, a symlink or other user files, report the conflict; do not remove it or guess a new destination.
- Check all selected roots and origins before continuing. A partially successful clone is not successful setup. Report which repository needs attention and why without exposing credentials. Keep these preparation commands **out of the saved setup candidate**: the Environment build clones its own repositories.

## Install project dependencies

- Install each repository's toolchain and locked dependencies, and its own package for development, as its package manager does by default.
- Later sessions start without shell startup files, so put each runtime and package manager you install on the default PATH: install it into `/usr/local/bin`, or link it there with `sudo -n ln -s`. Keep any file already at that path, and report the name conflict instead.

## Verify a baseline for each repository

Checks run on a fresh Computer built from the image, which can be slower than the setup Computer. Keep each check well under its [5-minute cap](../../../backend/src/services/sandboxEnvironments/e2b.ts#L123) and leave time for other steps in the shared [15-minute validation budget](../../../backend/src/services/sandboxEnvironments/constants.ts#L14).

Build the targets and warm the compilation caches your checks need in `~/factory-environment-setup.sh`. For Go, compile the packages and tests the check will exercise; `go mod download` only fetches dependencies. The setup script runs during the image build, so keep it well under the [45-minute build deadline](../../../../packages/server/src/sandbox-environments/constants/index.ts#L166) to leave time for the rest of the build.

1. Inspect the checkout: read its README, entry points, manifests, build scripts and workflows. Identify one property a working setup must support and what observable result would disprove it. An existing test can check that property, but a missing test suite is not a reason to stop investigating.
2. Write a small, fail-fast Bash check for each repository in the assignment order: `~/factory-environment-check-1.sh`, `~/factory-environment-check-2.sh`, and so on. The human will review its contents and the build will run it from a fresh checkout. Use relative paths, no secrets and no scratch-only helpers. Compile a documented target, exercise an entry point and assert its output, or validate configuration against its consumer. An install or version print alone is not a baseline.
3. Rehearse with ordinary foreground `Execute` and normal permissions. Start with empty build caches (for Go, point `GOCACHE` at the same fresh directory for setup and checks). Time `bash -eu -o pipefail ~/factory-environment-setup.sh` from the scratch home, then time the first run of `bash -eu -o pipefail ~/factory-environment-check-1.sh` from its assigned checkout, and likewise for each remaining check.
4. If setup or a check fails, inspect the output and fix the cause. If a check runs close to its budget, move preparation into setup only if the build has room. After either change, repeat setup and all checks from empty build caches. If you cannot leave headroom in both phases, report the blocker. Never mask a failure or change the project to make a check pass.

## Submit the draft for review

Passing checks do not open Review. As the final step after a successful rehearsal, run `python3 '<skill-directory>/submit-for-review.py' '<first-repository-url>' ...` with ordinary foreground `Execute`. Use the directory containing this loaded `SKILL.md` and pass every exact assigned URL once, in order. Before revising a submitted draft, run the helper with `--withdraw`; rehearse the revised scripts before submitting again.

Wait for the helper to exit successfully. If it fails or is missing, say the draft was **not submitted** and explain the specific blocker. Do not look for a save or approval tool, hand the user a file to save, or ask them to approve in chat.

On success, summarize what passed and its limits. Tell the user the draft was submitted and the Environment review panel should open in this setup chat once it is idle and connected. If it does not, tell them to stay in this chat and follow any reconnect or Retry guidance shown. Only the human clicking **Approve and build** there saves the reviewed scripts and starts a build. A chat reply such as “approved” does neither.

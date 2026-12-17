# Code Signing Policy

This project uses [SignPath](https://signpath.io) to sign its Windows release artifacts. Code signing is provided by the SignPath Foundation for open-source projects, and signed binaries will show **SignPath Foundation** as the publisher.

## Roles

- **Author / committer**: Aenvo (project maintainer) writes and commits the code.
- **Reviewer**: Aenvo reviews all changes merged into `main`. External contributions arrive as pull requests and are reviewed by the maintainer before merging; changes affecting security-sensitive code paths (file access scoping, token handling, command execution, approvals) receive an additional review pass before release.
- **Approver**: Aenvo approves each release and each signing request. No release is signed without the maintainer's explicit approval.

## What gets signed

Only artifacts built by this repository's GitHub Actions release workflow from tagged commits on `main` are submitted for signing:

- `MuseLink-<version>-windows-x64-setup.exe` (Windows NSIS installer)

Portable archives, Linux packages, and macOS builds are distributed unsigned (macOS builds are ad-hoc signed and not notarized; this is documented in the release notes). Release checksums (`SHA256SUMS.txt`) and Minisign signatures for the in-app updater continue to be published alongside every release.

## Build integrity

- Release builds run exclusively in GitHub Actions (`.github/workflows/release.yml`) from the public source in this repository. Locally built binaries are never signed or distributed as releases.
- Build provenance attestation is generated for releases (see the release workflow).
- Signing requests are submitted only for artifacts produced by a successful, fully green release workflow run.

## Security disclosure

MuseLink is a local capability extender that lets the Muse AI assistant access user-authorized files, optionally run sandboxed commands, and coordinate local coding agents on the user's own computer. This functionality is intentional, documented, and gated:

- File access is limited to folders the user explicitly authorizes, scoped per access token.
- Local agent task collaboration binds its local MCP endpoint to `127.0.0.1` only with a dedicated local token, isolates code changes in managed Git worktrees by default, and gates task pickup and reverse handoffs behind user approval.
- Command execution is off by default; when enabled, commands run inside authorized project directories with local user approval (or an optional out-of-band remote approval console with PIN) and a native write-restricted sandbox on Windows, Linux, and macOS (fail-closed if unavailable).
- Access tokens are stored hash-only on disk and can be revoked per token.
- The tool does not bypass any operating-system security mechanism; it runs with the user's own privileges and requires the user's local approval for sensitive actions.

## Account security

- Multi-factor authentication is enabled on the maintainer's GitHub account and on the SignPath account used for signing requests.
- Repository and signing credentials are never shared; signing is performed through SignPath's service, and no private signing keys are stored in this repository or on maintainer machines.

## Privacy

MuseLink does not collect telemetry. Signing does not change this: signed artifacts contain no additional tracking.

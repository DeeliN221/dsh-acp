# DSH unified ACP main chat

Version 0.2.8 restores the existing unified main-chat implementation for the maintained DSH 0.2.3 fork, and makes a failed model switch report its own cause instead of one opaque sentence. Select an advertised AGY Gemini or Copilot Claude model in the existing model picker; continue using the normal input, streaming, approval and stop controls. This bundle runs complete external Agents, without registering an LLM adapter or adding a separate chat panel.

## Failure diagnostics

`subscriptionFailure()` keeps exact first-party copy for every failure it can
classify. The last resort appends a redacted, path-stripped excerpt of the first
cause (at most 120 characters), so `此订阅暂时不可用，请稍后重试或切换订阅（原因：…）`
names the adapter or stage that failed instead of hiding it. Every caught failure
is also appended once to `<stateDir>/diagnostics.jsonl` as
`{"at","stage","cause","code"}`; credentials and absolute paths are redacted.

## Compatibility

Node 24 or newer and the maintained core containing commit `439e53fda169ba21aeb7b0297e65ae4366615c92` are required. The Host must also pass `AgentDriverInput.runtime` with `createScope(key)` and `agentEvents(agent)`; the driver uses only those, never its own copies of the scope or agent packages, and an older Host without them is rejected when a session is created, before any scope or CLI is started. Core peers use `>=0.2.3 <0.3.0`; a matching version number alone does not guarantee the external-Agent driver and controller contracts. The Host rejects a core without the driver registry. An installed package resolves its own peer copies, so a package vendored beside an older core copy of `@deepseek-ai/dsh-session` cannot append plugin records to the Host's Session instances (`Receiver must be an instance of class Session`). Those records are bookkeeping only: they are skipped, the reason is recorded once in `diagnostics.jsonl`, and the model switch, the turn and the confirmed selection are unaffected. Install a package whose peers resolve to the running core to keep the records. SDK is pinned to `@agentclientprotocol/sdk@2.8.0`.

## Installation and required configuration

Build with `npm run build`, test with `npm test`, and package with `npm pack`. Install the artifact through the DSH bundle manager into an isolated profile first. The bundle must be enabled in that profile, not merely installed as a dependency. Its Host entry is `dsh-unified-acp`; it supplies the `externalAgents` service and the client conversation nodes.

Override the bundle entry configuration with:

- Dedicated absolute `workspaceRoot` and `stateDir` directories.
- Explicit `ownerIdentity.userId` and `ownerIdentity.device` for the local owner. Keep these stable; persisted mappings pin the owner.
- `engines.agy.executable` and `engines.copilot.executable`: verified absolute official CLI paths. Default arguments are `[acp]` and `[--acp, --stdio]` respectively.
- `engines.<engine>.home`: the same existing official CLI HOME used by that owner on this Host. No credentials are copied or exported.
- `engines.<engine>.env.PATH` when a CLI launcher uses `/usr/bin/env node`: include the supported Node bin directory and required system command paths. When overriding `env`, supply any required proxy variables explicitly. Only the plugin's basic environment allowlist is forwarded; token and model-API variables are excluded.

See `examples/unified.patch.yml` for placeholders. Resolve placeholders before installing; never publish private deployment paths or identity configuration. Official login remains on the device running that CLI: use the CLI's documented interactive authorization flow and reload the model catalog afterward. An unavailable or unauthenticated engine contributes an actionable catalog failure; no model list is fabricated and no API fallback is used.

## Publishing

The fork is also published to the private registry scope as
`@deelin221/dsh-copilot-acp` (`npm.pkg.github.com`). The published tarball is a
staging transform of this tree, not this tree: the `dsh-nas-stack`
`scripts/publish-fork.sh` step renames the package, re-stamps the bundle's
`__ModuleLoader__.load({ id })` registration and the `cordis.patch.yml` row, and
writes root `client.js` / `index.js` mirrors. Those mirrors and the scoped
manifest exist only in the tarball — keep them out of the repository, because
the browser entry is resolved from `exports["./client"]` and a `github:` install
resolves the flat package name.

`dist/client.js` is generated from `src/mainchat-client.js` by `npm run build`;
the build only substitutes `__CSS__`, so the output is byte-identical on any
checkout path. Rebuild and commit it with every client change.

## Supported behavior

The official CLI owns its model, tools and hidden context. The Host accepts plain text; images, files, steering and automatic DSH-context injection are unsupported. A model switch inside one engine waits for its ACP confirmation. Switching engines creates a new DSH session without moving hidden context. Tool requests use one-time approval; no permanent allow is offered.

Browser refresh reconnects to an existing Host process without resending prompts. Archiving a session releases its owned CLI and leaves read-only history, including after unarchiving; create a new session to execute again. Ordinary Stop retains the live external context. After Host restart, old external sessions are read-only archives; create a new session to continue. Advertised ACP resume capabilities are not an implemented restart-resume guarantee. The working directory and per-request approval are not an OS sandbox.

The dedicated state directory contains private prompts, replies and tool arguments; do not publish it. CLI stderr is not persisted. Only the owner browser may execute the external Agent; remote principals are rejected by the maintained core.

## Validation status

Unit and stdio fixtures are synthetic protocol regressions, not official generation. Current official CLI checks are delivered separately with sanitized results and exact artifact hashes. Historical 0.1.1 separate-panel acceptance does not establish 0.2.0 main-chat acceptance. See `UNIFIED-MAINCHAT.md` for implementation scope. Production installation and assembled main-chat acceptance belong to the deployment owner.

## Release packaging / 发布打包

English: `npm run release:package -- --out <new dir> --core <core product dir> --esbuild <abs esbuild lib/main.js> --commit <sha>` builds from a frozen commit in an isolated directory (fails if the output exists). The result is a candidate, pending real Agent validation against the core; it is not verified for release.

中文：`npm run release:package -- --out <新目录> --core <core 产品目录> --esbuild <esbuild lib/main.js 绝对路径> --commit <sha>` 从冻结提交在隔离目录构建（输出目录已存在则失败）。产物仅为候选，尚待 core 真实 Agent 验证，未获发布放行。

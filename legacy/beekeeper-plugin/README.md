# Gatekeeper for Beekeeper Studio 1.3.2

The Gatekeeper plugin for Beekeeper Studio, built from the
[v1.3.1 release](https://github.com/Gldywn/gatekeeper/releases/tag/v1.3.1): the files of its
`gatekeeper-1.3.1.zip` (sha256
`ffd4c984b9aaaedf8a84c6c7960ce08a0d44ab6bcfa539a4a66cec4a95f304df`), except its `LICENSE` and
`README.md`. `SHA256SUMS` lists the digests of the files here.

One change since that release: the plugin no longer looks up the latest GitHub release, so its
version indicator never offers an update (`return null;` at the start of that lookup in
`dist/assets/index-CfCx7NAJ.js`). `manifest.json` numbers this build 1.3.2. The plugin's own
settings still show 1.3.1, the version built into its code.

## Install

Install Gatekeeper from Beekeeper Studio's plugin manager, as the
[install guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md#1-the-plugin)
describes. To install it by hand, copy this folder into Beekeeper's plugins folder under the
name `gatekeeper`, so that `manifest.json` sits directly in `gatekeeper/`, then restart
Beekeeper.

The plugin works with the MCP server and the agent skills 1.3.1:

```bash
npx -y --allow-scripts=better-sqlite3 @gldywn/gatekeeper-mcp-server@1.3.1
npx skills add https://github.com/Gldywn/gatekeeper/tree/v1.3.1
```

Register the server with your agent and pair the plugin once, as the
[install guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md) describes.

## Changing these files

Do not. CI checks them against `SHA256SUMS`.

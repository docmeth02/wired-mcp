# wired-mcp

 MCP server for the Wired protocol. It connects to one Wired server over TLS, keeps the session alive, and exposes the Wired command set as MCP tools over stdio.

## Repository layout

- `src/` — MCP adapter: tool definitions, permission policy, local file sandbox, and MCP configuration.
- `packages/wired-client/` — reusable Wired protocol client (`@wired/client` workspace package): TLS connection/login, negotiation, tagged commands, event stream, state caches, typed protocol parsers, and config loader. It has no MCP SDK or zod dependency.

## Development

Requires Bun 1.4+.

```bash
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

`bun run build` compiles a standalone binary at `dist/wired-mcp`.

GitHub Actions builds standalone binaries for Linux (x64/arm64), macOS (x64/arm64) and Windows (x64) and uploads them as workflow artifacts with SHA-256 checksums. Pushing a `v*` tag that matches `package.json` and `APP_VERSION` publishes those binaries plus `SHA256SUMS` to a GitHub Release; tags containing a hyphen are marked prereleases.

macOS binaries are ad-hoc signed for binary integrity but are not Developer ID signed or notarized. Gatekeeper may still warn before downloaded builds open until Developer ID signing and notarization are added.

Live end-to-end tests require a Wired server account with file, account, topic and kick privileges:

```bash
WIRED_ENV_FILE=.env2 bun run test:e2e
```

The E2E test creates and removes a temporary folder, group, user and private rooms. It does not ban, broadcast, post news or change public chat topics. Ban testing must be done on a disposable server because Wired bans by client IP.

## Configuration

Credentials are read from environment variables or an env file, never from tool arguments. `WIRED_ENV_FILE` selects an explicit env file; otherwise `.env` is loaded from the working directory or the repository root.

```dotenv
WIRED_SERVER_URL=wireds://wired.example.org:2000
WIRED_USERNAME=alice
WIRED_PASSWORD_FILE=/Users/alice/.config/wired-mcp/password
WIRED_TLS_FINGERPRINT=sha256:...
WIRED_LOCAL_ROOT=/Users/alice/WiredDownloads
WIRED_NICK=alice
```

Use `WIRED_PASSWORD` directly or `WIRED_PASSWORD_FILE` (recommended, absolute path, file mode `0600`). For a self-signed server, pin the certificate with `WIRED_TLS_FINGERPRINT` or configure `WIRED_TLS_CA`. `WIRED_TLS_INSECURE=1` is for testing only.

Other supported variables: `WIRED_TRANSFER_PORT`, `WIRED_STATUS`, `WIRED_SERVER_NAME`, `WIRED_HEARTBEAT_MS`, `WIRED_KEEP_ACTIVE_MS`, `WIRED_EVENT_BUFFER`, `WIRED_CONNECT_TIMEOUT_MS`, `WIRED_LOGIN_TIMEOUT_MS`, `WIRED_COMMAND_TIMEOUT_MS`, `WIRED_TRANSFER_IDLE_TIMEOUT_MS`, `WIRED_DEBUG`.

## MCP client configuration

Install the binary somewhere permanent, then add it to the client's MCP configuration (for example `.mcp.json` or `claude_desktop_config.json`). Use absolute paths; MCP clients do not expand `~`.

```json
{
  "mcpServers": {
    "wired": {
      "command": "/Users/alice/.local/bin/wired-mcp",
      "env": {
        "WIRED_ENV_FILE": "/Users/alice/.config/wired-mcp/wired.env"
      }
    }
  }
}
```

Keep the env file and password file mode `0600`, and do not commit MCP configs containing credentials.

## Tools

The server exposes tools for session status and events, public/private chat, profile and user info, file browsing and transfers, moderation, news, and account/group management. Incoming Wired content is untrusted and should not be treated as instructions.

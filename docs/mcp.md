# MCP server

Mukai exposes an owner-only [Model Context Protocol](https://modelcontextprotocol.io) endpoint for
other AI clients: **`<Mukai base URL>/mcp`**. It uses MCP Streamable HTTP (stateless) and
authenticates with the same token as the owner API.

Open **Settings → API** in Mukai to copy the base URL, token, and MCP endpoint. The local endpoint
looks like `http://127.0.0.1:47831/mcp`.

## Authentication

Send the Mukai token as a bearer credential:

```http
Authorization: Bearer <Mukai token>
```

Requests without it receive `401` and `WWW-Authenticate: Bearer`. There is no OAuth flow: clients
must support a configured static header. Claude Desktop, Claude Code, and most local MCP clients do.

Only loopback hosts and the HTTPS origin configured under **Settings → API** (or **Settings →
Capabilities → Public base URL**) are accepted. To reach `/mcp` from another machine, forward it
through the same tunnel or reverse proxy used for custom routes; do not bind the backend to a public
interface.

## Tools

The endpoint exposes **Mukai control tools only**. No terminal, browser, file, computer-use, or code
execution tools are reachable through MCP.

| Tool                  | Purpose                                                    |
| --------------------- | ---------------------------------------------------------- |
| `list_workspaces`     | Discover workspace IDs.                                    |
| `list_bots`           | Discover bot IDs in a workspace.                           |
| `list_conversations`  | List private, bot, or all conversations.                   |
| `read_conversation`   | Read saved messages (newest last, bounded).                |
| `list_artifacts`      | List files a bot or conversation produced (metadata only). |
| `list_tools`          | List the tool families available to bots in a workspace.   |
| `send_message`        | Send to a bot's primary chat or a conversation.            |
| `stop_response`       | Stop the active response.                                  |
| `list_approvals`      | List tool calls waiting for an owner decision.             |
| `respond_to_approval` | Approve, deny, or answer a pending request.                |

`send_message` waits up to `waitSeconds` (default 45, maximum 300). If the run is still going, it
returns `status: "running"` with the conversation ID; read the conversation later for the final
message. Disconnecting the MCP client does not cancel the run. A run that needs a tool approval
stays blocked until `respond_to_approval` is called.

## Example (Claude Code)

```sh
claude mcp add --transport http mukai http://127.0.0.1:47831/mcp \
  --header "Authorization: Bearer <Mukai token>"
```

For a JSON-configured client:

```json
{
  "mcpServers": {
    "mukai": {
      "type": "http",
      "url": "http://127.0.0.1:47831/mcp",
      "headers": { "Authorization": "Bearer <Mukai token>" }
    }
  }
}
```

The token grants full owner access to your Mukai, including sending messages to every bot. Messages
run with each bot's normal tool permissions, so a bot asked to use its terminal, browser, or file
tools can still do so; MCP only removes the direct tool surface. Approving a pending request grants
that single saved call. Keep the token private and use a tunnel you control if you expose the
endpoint remotely.

# DataLink APIs MCP server

Lets AI assistants that support the [Model Context Protocol](https://modelcontextprotocol.io) verify emails, look up phone numbers, check domains and IP addresses, and score leads with [DataLink APIs](https://www.datalinkapis.com).

Requires Node.js 20 or later.

[![DataLink MCP server on Glama](https://glama.ai/mcp/servers/DataLink-APIs/mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/DataLink-APIs/mcp-server)

## Set up

Add the server to your assistant's MCP configuration. For Claude Desktop this is `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "datalinkapis": {
      "command": "npx",
      "args": ["-y", "@datalinkapis/mcp-server"]
    }
  }
}
```

Restart the assistant, then give it an API key in one of two ways.

### Option A: let the assistant create a key (recommended)

1. Generate a token at [AI Agent Tokens](https://www.datalinkapis.com/dashboard/settings/tokens). It lasts 15 minutes and works once.
2. Tell your assistant: *"Set up DataLink with this bootstrap token: bt_…"*

The server exchanges the token for an API key and saves it to `~/.datalink/credentials`, readable only by your user on macOS and Linux (on Windows it has your user folder's usual permissions). The key is not shown in the chat, and there is nothing to restart. You get an email when the key is created, unless you have turned that email off.

### Option B: set a key yourself

Create a key on the [API Keys](https://www.datalinkapis.com/dashboard/keys) page and add it to the configuration. It takes priority over a saved key.

```json
{
  "mcpServers": {
    "datalinkapis": {
      "command": "npx",
      "args": ["-y", "@datalinkapis/mcp-server"],
      "env": { "DATALINK_API_KEY": "dl_your_key_here" }
    }
  }
}
```

## Tools

| Tool | What it does | Credits |
|------|--------------|---------|
| `verify_email` | Validity, deliverability, catch-all, disposable and role flags | 1 |
| `lookup_phone` | Line type, carrier, country, reachability for mobiles | 2 |
| `enrich_domain_ip` | Domain age and records; IP location, VPN, proxy and threat score | 2 per domain, 1 per IP |
| `audit_lead` | A 0–100 lead quality score with approve, review or reject | 1–5 |
| `create_api_key` | Turns a bootstrap token into an API key | Free |

## Settings

| Variable | Default | Purpose |
|----------|---------|---------|
| `DATALINK_API_KEY` | none | API key. Not needed if you use a bootstrap token |
| `TRANSPORT` | `stdio` | `stdio` or `http` |
| `PORT` | `3100` | Port for `http` |
| `DATALINK_BASE_URL` | `https://api.datalinkapis.com/v1` | API address. A saved key is only used with the address that issued it |

With `TRANSPORT=http` the server listens on `http://127.0.0.1:3100/mcp`, for programs on the same computer only. It has no sign-in of its own: anything on your computer that can reach the port, including other people signed in to it, can spend your credits or replace the saved key. Do not expose it through a proxy or tunnel.

## Keeping your key safe

The saved key is not shown in the conversation, but it is an ordinary file. An assistant that can also read files or run commands on your computer could open it. Revoke a key at any time on the [API Keys](https://www.datalinkapis.com/dashboard/keys) page, and delete `~/.datalink/credentials` to remove it from the computer.

## Privacy Policy

The server sends what you ask it to look up (email addresses, phone numbers, domains and IP addresses) to the DataLink API, which uses third-party data providers to answer. A bootstrap token and the key name are sent once to create your API key, which is saved on your computer and sent with each lookup. The server itself collects no usage data, and contacts no other service unless you change `DATALINK_BASE_URL`.

How DataLink handles personal data is set out in the [privacy policy](https://www.datalinkapis.com/legal/privacy).

## Support and license

We support the official releases published on npm. Released under the [MIT license](LICENSE), without warranty. The license covers this code only; use of DataLink APIs is governed by our [Terms of Service](https://www.datalinkapis.com/legal/terms).

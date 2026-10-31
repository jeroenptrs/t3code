# Environment authentication

[The environment](../../SECURITY.md) owns authorization. Neither a [relay](06_t3-connect.md)
login nor a socket handshake authorizes an RPC. Check each method in
[RpcAuthorization](../../apps/server/src/auth/RpcAuthorization.ts).

## Scoped sessions and delegation

- Exchange can only narrow grants. Ignore retired scopes, reject empty results before consuming
  a link and never expand stored grants on upgrade. Preserve legacy scopes alongside exact permissions.
- Issuing credentials requires `access:write` **and every delegated scope**, including guest reads.
  Revocation and Connect device approval need only `access:write`. Execution scopes already confer
  OS-user authority. Return raw credentials only on creation.
- Device keys group listings across environments but prove nothing about another host.
  Revoke only on confirmed hosts, covering all sessions bound to that key there.
- Invalid DPoP proofs never fall back to bearer. Keep RPC tickets proof-bound. Never put
  long-lived credentials in URLs. Only send upgrade headers on verified direct routes when
  pending connections can be cancelled on network change. Start ticket fallback concurrently
  until [headers have worked at that address](../../packages/client-runtime/src/connection/headerAddressStore.ts).
  A later ticket request must check a plain HTTP address again first. Only the connect that made
  a check may rely on it, [before the check expires](../../packages/client-runtime/src/connection/driver.ts)
  (`ATTEMPT_CHECK_TTL_MS`) and on the same network.
  Plain pairings renew in place. CLI and Connect sessions cannot self-renew.
- Saving or using a secret reference requires `providers:manage` in addition to the method grant.
  Hide the picker without it. Plain typed answers need only the method grant.
- Saving project scripts requires both `settings:write` and
  `orchestration:operate` on every path. Keep gate scripts out of MCP scheduling.

## Non-standard principals

- [Guest shares](../../apps/server/src/guest/GuestShareService.ts) never authorize sessions, RPC,
  sockets or MCP. Require the active share and a hostname still served by Connect.
  Closing, replacing or archiving invalidates every token.
- [Outside MCP](../../apps/server/src/auth/McpOAuth.ts) uses PKCE and stateless registration.
  Reject this audience outside `/mcp` except dedicated [peer routes](05_remote.md#peer-links).
  Declare [tool access](../../apps/server/src/mcp/McpToolAccess.ts) and enforce thread-only access
  in handlers. Workflows choose their own modes, so mutations and webhook paths require the
  highest mode allowed here. Narrower callers may read runs.
- Local MCP credentials belong to one current provider session. Worktrees share discovery files.
  Never write credentials, arguments or environment settings there.
- [Layout commands](../../apps/server/src/workspace/TaskFolders.ts) require human approval of
  exact text per project via a `terminal:operate` client. Recheck caller, policy, file and approval
  after waiting. Never run cleanup for a refused creation. Below Full access, agents get neither
  layout nor setup scripts. Missing threads and modes above the administrative ceiling fail closed.
- Below Full access keep Git hooks disabled throughout PR creation except for a human-approved
  push. Cover configured and file hooks, including known shim inputs. Recheck the digest immediately
  before push. Ask again on changes and fail on unreadable inputs. Isolate approved launchers outside
  checkouts and verify executability where supported. Approval covers named inputs only.
- [Elicitation](../../apps/server/src/mcp/McpClientInput.ts) can restart a sessionless tool.
  Consume the reply before side effects. Decline or cancellation always stops the push.
  Where the app asks the person, require their recorded one-use answer for that exact request
  and state. Never accept an adapter's substitute. Without elicitation keep hooks off.

### Desktop frontend selection

Only the [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) may grant bridge access
to a new source. Pin a canonical folder or origin plus worktree key. A port can change hands.
[Verify fresh proofs](../../apps/desktop/src/electron/FrontendServer.ts) for connections and assets.
Keep signing keys outside the served tree. The renderer may restore the bundled frontend.

### Reusable dev credential

The [dev token](../operations/00_development.md#reusable-dev-credential) grants admin access on
web dev servers only. Keep signing and revocation independent per host. Never fall back to it
after another credential fails.

## Portal users

When an operator configures Microsoft Entra ID, people sign in to the web
portal as themselves. Entra proves identity only. Access comes from the local
[user registry](../../apps/server/src/auth/UserRegistry.ts). A first sign-in
creates a pending user with no access, and an administrator approves them with
a role that maps to a fixed scope set. Users are keyed by tenant and object ID;
email and display name are labels and never authorize anything.

The local record is authoritative, so permissions are not frozen into the
browser credential. A [user-bound session](../../apps/server/src/auth/SessionStore.ts)
stores no scopes of its own. Session lookup already reads the session row on
every request; it joins the user in that same query and derives scopes from
the user's current status and role. A role change or disable therefore applies
to the next HTTP request at no extra cost, and to open sockets through the
mechanism below. A pending or disabled user stays authenticated with no scopes,
so the client can show why it sees nothing. User sessions expire after a fixed
lifetime, and their sockets close at expiry instead of outliving it.

A socket checks RPCs against the scopes it was opened with, so it must not
outlive them. The [socket route](../../apps/server/src/ws.ts) races the
connection against `EnvironmentAuth.awaitSessionAccessChange` and closes it when
the session is revoked or its user's access changes; the client reconnects and
is authenticated again. Any other connection that outlives the request that
authorized it needs the same race; the [device hub
proxy](../../apps/server/src/device/DeviceHubProxy.ts) applies it to its sockets
and video streams. The signal comes from in-process streams, which the
host CLI, running as a separate process, cannot publish to. Its user commands
only grant access, so a socket that misses one holds less than it should. A
session revoked from the CLI keeps its open sockets until they reconnect.

The [sign-in flow](../../apps/server/src/auth/EntraSignIn.ts) builds its
redirect URI from the configured public URL, never from request or forwarded
headers. Behind a TLS-terminating platform those headers are whatever the
client sent.

The callback path is configurable so the redirect URI can follow an
organization's app registration convention. A path outside `/api` still reaches
the server because the router tries static routes before the `*` static and
SPA fallback. Under `vp run dev` it does not: Vite proxies only the
[dev-proxied prefixes](../../packages/shared/src/devProxy.ts), so a custom
callback path outside them is answered by Vite with the SPA. Leave it unset in
dev.

With Entra on, a browser cookie session must belong to a user. Pairing and the
reusable dev credential can no longer create a browser session, and existing
pairing-derived browser sessions stop authenticating. Sign-out still revokes
such a session if its cookie is presented. The rule keys on the session method,
not on headers or client labels, which a client controls.

Pairing credentials and the token exchange keep working, because they are how
services such as Slack obtain bearer credentials. Their tokens are not bound to
a user, so a user must not be able to mint one. It would outlive their access.
With Entra on, the [pairing route](../../apps/server/src/auth/http.ts) refuses
user-bound sessions and startup prints no administrator pairing token. A service session with `access:write`
can still mint them; Slack's credential rotation depends on that. With users
unable to mint, every such session descends from the host CLI. T3 Connect is a
separate path: once an environment is linked, the linked cloud account obtains
pairing credentials through the relay without any environment session. While
Entra is on, the [relay mint](../../apps/server/src/cloud/CloudLink.ts) grants
those credentials the `operator` role's scopes, never the management scopes.

A session with no user that is not a browser cookie, such as a T3 Connect
link, can step up. [EntraSignIn](../../apps/server/src/auth/EntraSignIn.ts)
holds the flow in memory under its `state`, since the sign-in finishes in a
browser the client does not control, and the unchanged callback binds the user
to that session instead of issuing a cookie, so the app registration needs
nothing new. The user's role then replaces the credential's scopes, and the
session expires within the user session lifetime. A DPoP client also binds its
proof key for that lifetime, so the hourly T3 Connect renewal, which proves the
same key, mints a session for the same user, capped at the binding's expiry.
Sign-out or revoking a stepped-up session ends that device's step-up: the key's
binding goes and its other active sessions lose the user, so a renewal cannot
rebind them. Revoking a user's sessions does this for all their devices. Like a device-code flow, whoever completes the URL binds
their identity to the requesting session, so only hand it to people you trust.

Changing a user's access, including revoking their sessions, needs
`access:write` and a session that is itself a user, so the audit log can name
who made the change. The registry, not the transport, refuses to remove the
last active administrator; the host CLI is the recovery path.

Roles are scope sets, and only Reader restricts what someone can do. An
Operator holds `terminal:operate` and runs agents, both as the server's OS
user, so they can reach the host CLI and the state directory and are
effectively as trusted as an Administrator. Reader is for people who direct
agents without reading code: it holds `orchestration:read` alone, so threads,
diffs and plans are visible but file contents, searches and terminal output
are not. Those RPCs need `filesystem:read` or `terminal:read`, which only
pairing credentials grant; such a session is still confined, see the
filesystem boundary below.

Server settings reach every session, Readers included, so a secret the server
only uses must never be in what clients receive. A settings schema field marked with
`secretSetting` is moved to the secret store and redacted by
[`redactServerSettingsForClient`](../../apps/server/src/serverSettings.ts); an
update that echoes the marker back keeps the saved value. Secret fields are found
from the schema in
[`settingsSecrets.ts`](../../apps/server/src/settingsSecrets.ts), so a new
credential needs that annotation, and a new driver needs an entry there.

## The environment is the filesystem boundary

For a session that can operate, `filesystem:read` covers the OS user's readable files. [Writes](../../apps/server/src/workspace/WorkspaceFileSystem.ts)
must stay under the workspace root after resolving symlinks.

A session without `orchestration:operate` is confined, whatever else it holds.
Every RPC that reads at a client-named path or `cwd` (file reads, listings,
search, asset URLs, VCS status and refs) first passes it through
[WorkspaceReadAccess](../../apps/server/src/workspace/WorkspaceReadAccess.ts),
which admits only paths that, symlinks resolved, lie inside an active project's
root or one of its threads' worktrees. The state directory is never admitted,
and neither is anything under a root that contains it. A new RPC that takes a
path or `cwd` from the client must go through the same check, or a read-only
session can read the host through it. Browsing host folders to pick a project needs
`orchestration:operate` outright.

[Signed assets](../../apps/server/src/assets/AssetAccess.ts) remain valid until expiry after revocation.
Recheck canonical file identity on serve. Only workspace HTML may load additional files beneath
its folder. Exclude hidden paths and links escaping the folder.

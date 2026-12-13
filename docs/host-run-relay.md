# Host-run relay

When this server hosts a room and no server address is named, the relay runs in this process.
There is no separate `selvaged` to deploy for a room started through this tool. The relay
speaks the same `selvage/2` session layer: it mints the room and token, assigns `peer_id`,
publishes membership events, and relays sealed binary frames byte for byte.

The invite carries the host's reachable address. Guests join it with the same link they use
today.

## Reaching the host over Tailscale

Install Tailscale on the host and on every guest and join the machines to the same tailnet.
This process prefers `tailscale ip -4` for the address it puts in the invite. Guests dial
that address over the tailnet, so no router port forward is needed. The relay listens on all
local interfaces, so restrict inbound access to the host with firewall or network rules. The
invite address only says where guests should connect. It does not restrict where the listener
answers.

With no Tailscale address the invite names the first non-internal IPv4 address, then
`127.0.0.1`. Pass `server_url`, or set `SELVAGE_SERVER_URL`, to host on a standalone relay
instead.

## Tailcat without a tailnet

Tailcat carries the relay over WireGuard through DERP and NAT traversal. These steps are for
an editor or agent guest, which joins with the `ws://…/session?…` invite form.

Host:

1. Run `session_host` with no server address. Copy the invite URL.
2. Read the port from the invite. In `ws://host:8080/session?…` it is `8080`.
3. Run `tailcat serve 8080` with that port.
4. Send the guest the printed `tc...` address, the port `8080`, and the full invite URL.

The invite ends with a fragment carrying the room key and the host key. It is part of the
URL. The guest must copy it unchanged.

Guest:

1. Run `tailcat forward <tc-addr> 18080:8080`.
2. Insert `127.0.0.1:18080` in place of the invite's `host:port`. Keep `/session`, the
   `?room=…&token=…` query and the `#k=…&h=…` fragment.
3. Join with the new URL, for example through `session_join`:

```
ws://127.0.0.1:18080/session?room=<room-id>&token=<token>#k=<room-key>&h=<host-key>
```

Treat the `tc...` address and the invite as one secret. Rate-limit the relay. Restrict
inbound access to the host with a firewall.

The invite is still a secret. It now carries the host's reachable address as well as the
room key and the host public key.

## What this changes

The host must stay online. It already had to: only the host writes the room's text to the
working copy, and clients end a session after the host-away window. When this process ends,
the relay ends with it.

Nothing on the wire changes. Signatures, counters, roles, holds, awareness and CRDT sync
are peer-side facts and behave exactly as they did with a standalone relay.
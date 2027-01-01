# wanguard

**Per-device WAN routing for OpenWrt.** Put LAN devices into named groups
and send each group out through the uplink you choose: a specific WAN, a
VPN interface, a weighted mix of several WANs, or a mihomo proxy. A LuCI
board lets you drag devices between groups; a watchdog moves groups to a
backup WAN when their uplink dies and back when it recovers.

Typical uses: keep TVs and smart-home gear on one ISP and laptops on
another, send a single device through a VPN, spread heavy downloads across
two lines, or route only some devices through a proxy.

Everything lives in one UCI file, `/etc/config/wanguard`. The browser never
touches the firewall: LuCI edits UCI and the CLI renders the data plane.

## Features

- **Groups by MAC address.** Each group targets one netifd interface
  (`direct`), several interfaces with weights (`direct-lb`), or mihomo
  (`proxy`, at most one group). Devices outside any group keep the main
  routing table.
- **Idempotent apply.** `wanguard apply` diffs UCI against the live nft
  sets, ip rules and routing tables and changes only what differs - no
  flush windows. A keepalive daemon re-runs it every 10 s, so membership
  survives mihomo restarts, firewall reloads and reboots.
- **Failover and failback.** The watchdog probes every WAN through its own
  interface. A dead uplink moves its groups to the first live backup (in the
  order you set) and flushes their stale connections; recovery brings them
  back. Groups can be pinned manually.
- **Degraded-link signal (optional).** With a latency threshold set, a WAN
  whose recent probes are consistently slow is reported as degraded - an
  observation, it does not trigger failover.
- **Fail-safe by design.** A missing group or dead interface falls back to
  the main table; a misconfiguration cannot take the whole network offline.
- **LuCI app** with four pages: an overview board, a devices table, groups
  and routes, and read-only diagnostics.
- **Diagnostics.** An event log (apply, drift, failover, flush), a live
  sync check, per-device inspection (configured vs live route and the
  matching rules) and a downloadable report without secrets.
- **LAN segments (optional).** Label a device `isolated` or `guest`; wanguard
  renders the matching DHCP static lease. Firewall zones stay under your
  control.

## Screenshots

![Overview - the device board](docs/screenshots/overview.png)

- [Devices](docs/screenshots/devices.png) - the searchable device table
- [Groups & Routes](docs/screenshots/groups.png) - groups with their uplinks and the route cards
- [Diagnostics](docs/screenshots/diagnostics.png) - sync state, routing tables, events, device inspector

Taken on a test container with example devices and documentation addresses.

## How it works

```
/etc/config/wanguard   (UCI - the single source of truth)
        |  wanguard apply   (idempotent diff)
        v
nft sets mac_<group> + mark rules      ip rules: fwmark -> table
per-group routing tables: default via the group's interface (+ backup route)
```

- Marks and tables are allocated deterministically: the proxy group gets
  mark 300 / table 500; direct groups, sorted by name, get 100, 200, 400, ...
  and tables 400+.
- The proxy group redirects to mihomo's `redir-port`; mihomo itself decides
  where that traffic goes.

Internals, allocation rules and design decisions:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Installation

Requires OpenWrt 24.10+ or 25.x with apk, nftables (fw4) and ucode (ucode,
ucode-mod-fs, ucode-mod-uci, ucode-mod-ubus - preinstalled on 25.x and
declared as dependencies). The packages are `noarch` (scripts and LuCI
files only), so the same feed works on any target.

```sh
# 1. trust the feed key
curl -o /etc/apk/keys/wanguard.pem \
  https://raw.githubusercontent.com/sers88/wanguard/feed/keys/wanguard.pem

# 2. add the feed
echo "https://raw.githubusercontent.com/sers88/wanguard/feed/packages/noarch/packages.adb" \
  >> /etc/apk/repositories.d/customfeeds.list

# 3. install
apk update
apk add wanguard luci-app-wanguard

# 4. start from the example config (only if you have none yet)
cp /usr/share/wanguard/etc.config.wanguard.example /etc/config/wanguard

# 5. services
/etc/init.d/wanguard enable && /etc/init.d/wanguard start
/etc/init.d/wan-watch enable && /etc/init.d/wan-watch start   # optional main-path check
```

The feed is built by CI from `vX.Y.Z` tags and published to the
[`feed`](https://github.com/sers88/wanguard/tree/feed) branch; the index is
signed with [`keys/wanguard.pem`](keys/wanguard.pem). Updates:
`apk update && apk upgrade`.

**If `apk upgrade` skips wanguard:** look for a version pin such as
`wanguard=1.2.3-r1` in `/etc/apk/world` (left by `apk add pkg=version`).
apk obeys pins silently. Re-add without a version:
`apk add wanguard luci-app-wanguard`. Hash constraints (`pkg><...`) left by
sysupgrade can be stripped with `sed -i "s/><.*//" /etc/apk/world`.

To keep the packages across a sysupgrade, list them in
`/etc/sysupgrade.conf` or reinstall from the feed afterwards.

## Quick start

```sh
# a group that uses the second WAN, and one that goes through a VPN
wanguard groupadd tv wan2
wanguard groupadd work vpn

# put devices into them (name is optional)
wanguard add 02:00:00:00:00:10 tv living-room-tv
wanguard add 02:00:00:00:00:20 work laptop

wanguard list         # members and sync state
wanguard wanstatus    # WAN health, RTT, which uplink each group uses now
```

Or open **Network -> WAN Guard** in LuCI and drag devices onto groups;
changes apply through the usual Save & Apply.

A weighted group over two WANs (70/30) in UCI:

```
config group 'lb'
	option type 'direct-lb'
	list member_iface 'wan1'
	list member_iface 'wan2'
	option weight_wan1 '70'
	option weight_wan2 '30'
```

Connections stick to the member they started on; a dead member's share
moves to the live ones. See the commented example config for every option.

## Health checks

- **Probes.** Each WAN is checked with HTTP probes bound to its interface
  (`wan_anchors`, default Google/Firefox connectivity URLs). `wan_reliability`
  sets how many probe targets must answer.
- **Failover.** Three failed checks in a row mark a WAN down; its groups
  move to the first live interface of their backup list
  (`wanguard backupset <group> <iface>...`; default: all watched WANs in
  alphabetical order). Six good checks bring it back.
- **Manual pin.** `wanguard wanset <group> <iface>` pins a group and the
  watchdog leaves it alone until `wanguard wanauto <group>`.
- **Degraded.** `wan_degrade_ms` (0 = off) and `wan_degrade_window`
  (default 3) report a WAN as degraded when the average probe RTT over the
  window exceeds the threshold. `wanstatus` shows the window average/max,
  the event log records `degraded` / `recovered`.
- **wan-watch** (optional) watches the main path and re-ups the interface
  when it stays dead.

## CLI reference

| Command | What it does |
|---|---|
| `list` | members and drift status |
| `add <mac> <group> [name]` / `move` / `remove` | manage members (applies immediately) |
| `apply` | reconcile UCI with nft, ip rules and routes |
| `groupadd <name> <iface\|proxy>` / `groupset` / `groupdel` | manage groups |
| `groupset <name> -label V -color V -description V` | display metadata for LuCI |
| `grouplist`, `groupmeta`, `devices` | groups, their metadata, LAN clients |
| `devset <mac> <type\|->` | device icon type for the board |
| `wanstatus` | WAN states, RTT, home/current uplink per group |
| `wanset <group> <iface>` / `wanauto <group>` | pin a group / return it to auto |
| `backupset <group> <iface>...` | backup order for failover |
| `events [N]`, `syncstatus`, `diag [...]`, `inspect <device>`, `diag-report` | read-only diagnostics |
| `segset <mac> <segment\|-> [ip]`, `segapply` | LAN segment labels and DHCP leases |

`wanguard help` prints the full usage.

## Compatibility with wanguard-antidpi

The optional add-on [wanguard-antidpi](https://github.com/sers88/wanguard-antidpi)
adds an Anti-DPI page to this LuCI app and ships from its own feed. The
packages have no versioned dependency on each other; compatibility is a
LuCI menu contract that the add-on's CI checks against this repository's
tags. Last combination verified together:

| wanguard | luci-app-wanguard | wanguard-antidpi | luci-app-wanguard-antidpi |
|---|---|---|---|
| 1.9.10-r1 | 1.9.10-r1 | 1.0.9-r3 | 1.0.9-r3 |

Changes that would break the add-on: the menu.d file name, the parent node
`admin/network/wanguard`, the Anti-DPI placeholder node (order 35, view
`wanguard/antidpi-placeholder`) and the ACL groups the merged menu uses.
See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

| Path | What it is |
|---|---|
| `docs/spike-ucode/wand.uc` | the CLI, installed as `/usr/bin/wanguard` (ucode; the path is historical) |
| `docs/spike-ucode/00-CLI-CONTRACT.md` | frozen CLI output contract, pinned by golden files |
| `router/wanguard-keepalive` | procd daemon: apply + watchdog tick every 10 s |
| `router/wan-watch`, `router/init.d/` | main-path health check and init scripts |
| `router/wanguard.nft` | nft table skeleton |
| `router/etc.config.wanguard.example` | commented UCI template |
| `router/wanguard` | retired POSIX sh CLI, kept only as a differential-test reference |
| `luci-app-wanguard/` | LuCI views, shared core module, menu and ACL |
| `apk/build.sh` | builds both apk packages |
| `tests/` | mock data-plane suite, LuCI view tests (node), golden fixtures |
| `scripts/deploy-*.ps1` | copy a working tree to a test router over ssh |

Tests run in an `openwrt/rootfs` container (see the CI workflow for the
exact commands); the LuCI view tests run with plain `node
tests/luci/run-tests.js`.

Releases go through the signed feed: tag `vX.Y.Z`, let CI build and test,
then `apk upgrade` on the router. The deploy scripts are for test boxes;
after using them, tag a release so the router matches the feed again.

## Documentation policy

This project is for people with their own networks and providers, so the
docs describe principles and generic examples only: placeholder names like
`wan1`/`wan2`/`vpn`, documentation address ranges (192.0.2.0/24,
198.51.100.0/24, locally administered MACs). ISP names, real addresses,
hardware identifiers and other facts of a particular installation do not
belong in this repository.

## License

[MIT](LICENSE)

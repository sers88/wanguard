# wanguard

**Per-device WAN routing for OpenWrt** — named groups of LAN clients (by MAC),
each group pinned to any WAN interface (direct) or to a mihomo proxy, with a
LuCI kanban board and an idempotent generator that renders the whole data plane
from a single UCI config. Move client devices between WAN uplinks: named
MAC-address groups, each bound to its own netifd interface (direct) or routed
through mihomo (proxy, single). Everything is managed from
`/etc/config/wanguard`.

## How it works

```
/etc/config/wanguard  (UCI — the single source of truth)
        │  wanguard apply   ← idempotent diff, no flush windows
        ▼
nft sets mac_<group> + marking/redirect rules (tags wg:<group>:…)
ip rules (fwmark → table)
per-group routing tables: default dev <iface> + backup default metric 200
```

- **Deterministic allocation**: proxy → fwmark 300/table 500; direct groups
  alphabetically → 100, 200, 400… / tables 400+ (300 is reserved for mihomo).
- **Self-healing**: keepalive reruns `apply` every 10s — membership survives
  mihomo restarts, nft flushes, and a full reboot.
- **Fail-safe by construction**: a client outside the sets → main table; a
  group's dead interface → fallback route; nothing can take the whole
  internet down.
- **The browser never touches nft**: LuCI edits UCI and calls `wanguard apply`.
- **Diagnostics data plane** (#44/#45): read-only CLI surfaces for the LuCI
- **Board-first overview (#47)**: search by name/IP/MAC, an "Online
  only" switch, per-column route chips, a pending-changes footer; the
  List view deep-links to the Devices page.
- **LAN segments (#121)**: label a member `isolated`/`guest` (board/table
  chips, `inspect` rows, devices SEGMENT column) and let
  `wanguard segapply` render the matching `/etc/config/dhcp` static
  lease (owned `wg_host_*` sections only, dnsmasq reload on change).
  Firewall access rules stay manual by design.
  Diagnostics page — `wanguard events [N]` (tmpfs event ring: apply/drift/
  failover/flush), `wanguard syncstatus`, `wanguard diag`, `wanguard
  inspect <device>`, and a secrets-free `wanguard diag-report`. See
  ARCHITECTURE.md §5.

Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (allocation, tags,
incident post-mortems, boot order).

## LuCI: WAN Guard (four pages)

**Network → WAN Guard** — four pages, each URL-addressable
(`…/admin/network/wanguard/overview|devices|groups|diagnostics`).
**Overview** — columns = groups + Unclassified, cards = clients
(name/MAC/IP/online). Drag & drop moves a device, applied instantly; tapping a
card opens a "Move to" menu (touch fallback). DRIFT switches the board to
read-only until keepalive re-syncs the state. A table view remains for bulk
edits. **Devices** / **Groups & Routes** — the same grids standalone;
**Diagnostics** — read-only status over the #44/#45 data plane: four
live status cards (Configuration / Routing rules / Mihomo / Last sync),
routing-state tabs (Summary + verbatim IP rules / tables / nftables
dumps, copyable), the event feed, service health, a device inspector
(group → configured vs live route → matching nft rules) and a
`diag-report` download. Old CLIs degrade to "unavailable" panels.

## Installation

### Via the signed apk feed (the standard way)

The feed is published by CI to the
[`feed`](https://github.com/sers88/wanguard/tree/feed) branch on a `vX.Y.Z`
tag push (packages get version `X.Y.Z-r1`). The `packages.adb` index is signed
with an EC key; the public key is [`keys/wanguard.pem`](keys/wanguard.pem).

On the router (OpenWrt 24.10+/25.x, apk 3.0.x). The packages are
architecture-independent (`noarch`): shell/ucode scripts and LuCI htdocs,
nothing is compiled — the same feed installs on any OpenWrt target
(x86_64, aarch64, mips, ...):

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

# 4. config (only if absent yet — apk never touches live UCI)
cp /usr/share/wanguard/etc.config.wanguard.example /etc/config/wanguard

# 5. services
/etc/init.d/wanguard enable && /etc/init.d/wanguard start
/etc/init.d/wan-watch enable && /etc/init.d/wan-watch start   # optional
```

Updates: `apk update && apk upgrade`. For files that must survive a sysupgrade,
add them to `/etc/sysupgrade.conf` (`/usr/bin/wanguard*`,
`/usr/share/wanguard/`, `/etc/init.d/wanguard`, `/etc/init.d/wan-watch`).

**Troubleshooting — silent no-upgrade:** if `apk upgrade` skips
`wanguard`/`luci-app-wanguard`, check `/etc/apk/world` for version pins
(`wanguard=1.2.3-r1`) left behind by a versioned `apk add` — apk v3 obeys
pins and silently no-ops the upgrade. Unpin by re-adding without a version
(`apk add wanguard luci-app-wanguard`). Never install on the router with
`apk add pkg=version`: it re-pins the world file and the next documented
upgrade silently skips again. The same applies to hash-constraint world
entries (`pkg><base64=`) left by the sysupgrade flow — strip them with
`sed -i "s/><.*//" /etc/apk/world` (savepoint first).

### Deploy scripts (development)

Requires ssh key access to the router:

```powershell
powershell .\scripts\deploy-wanguard.ps1    # CLI + keepalive + init.d + nft skeleton
powershell .\scripts\deploy-luci.ps1        # LuCI app
```

**Policy**: production updates must go through the signed feed — push a
`v*` tag, wait for CI, then `apk update && apk upgrade` on the router.
The deploy scripts are for development windows only; anything they put on
the router must be followed by a tag so the feed matches the box again
(the `wanstatus` ANCHORS column doubles as the skew canary).

## Repository layout

| Path | What it is |
|---|---|
| `docs/spike-ucode/wand.uc` | the ucode CLI installed as `/usr/bin/wanguard` (tick/flush/apply/CLI, v1.0.5+) |
| `router/wanguard` | the RETIRED POSIX sh CLI — differential test reference only (not shipped since v1.1.0) |
| `router/wanguard-keepalive` | procd daemon: apply every 10s |
| `router/wan-watch` | main-path health check (main group from UCI), `ifup` on death (#18) |
| `router/init.d/wanguard` | init script (apply at boot) |
| `router/init.d/wan-watch` | health-check init script |
| `router/wanguard.nft` | nft table skeleton |
| `router/etc.config.wanguard.example` | UCI template |
| `router/wanguard-testmark` | debug: temporary MAC marking |
| `luci-app-wanguard/` | 4 views + core module + menu.d + acl.d |
| `apk/build.sh` | apk package build (wanguard + luci-app-wanguard) |
| `keys/wanguard.pem` | feed signing public key |
| `scripts/deploy-*.ps1` | scp/ssh deploy to the router (development) |
| `docs/spike-ucode/` | ucode migration: frozen CLI contract, mock/test harnesses, stage notes |

## Requirements

- OpenWrt with apk (24.10+/25.x), nftables (fw4), bash-free busybox sh
- ucode + ucode-mod-{fs,uci,ubus} (preinstalled on 25.x; declared as
  package dependencies)
- For the proxy group: mihomo with `redir-port` + TUN (a fw4 zone for TUN is
  mandatory)

## Compatibility with wanguard-antidpi

The optional add-on [wanguard-antidpi](https://github.com/sers88/wanguard-antidpi)
ships from its own feed. The packages do not declare versioned
dependencies on each other; compatibility is a LuCI menu contract, checked
by the add-on's CI against this repository's tags. Last combination
accepted on a live router:

| wanguard | luci-app-wanguard | wanguard-antidpi | luci-app-wanguard-antidpi |
|---|---|---|---|
| 1.9.8-r1 | 1.9.8-r1 | 1.0.9-r2 | 1.0.9-r2 |

Changes that break the add-on side (see CONTRIBUTING.md): the menu.d file
name and the parent node `admin/network/wanguard`, the Anti-DPI
placeholder node (order 35, view `wanguard/antidpi-placeholder`), and the
ACL groups referenced by the merged menu.

## Documentation policy (environment-agnostic)

This project serves users with their own networks and providers — the
author's setup is not documented here. Docs, runbooks, examples, and test
fixtures must not contain ISP names, real LAN addresses or hardware
identifiers, tariffs, or any other facts specific to one installation.
Document principles, methodology, and generic examples instead
(placeholder group names like `wan1`/`wan2`, documented-use address
ranges). Setup-specific notes belong to private operations notes, not to
this repository.

## License

[MIT](LICENSE)

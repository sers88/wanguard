# wanguard architecture

## 1. Components

| Component | Role |
|---|---|
| netifd / `ip rule` | policy routing: table selection by fwmark |
| nftables (`table inet wanguard`) | per-source-MAC packet marking |
| mihomo | proxy-group interception (TUN), whitelist → Hysteria2, rest → DIRECT |
| dnsmasq | DHCP for all clients (+ static leases for stable naming) |
| wanguard (CLI) | group membership management (`/etc/config/wanguard` → nft) |
| luci-app-wanguard | web UI over the same UCI |
| wan-watch | main-egress health check (main group read from UCI
  `globals.main_group`, default `a`): 3 dead rounds → `ifup <main-iface>`;
  while the tunnel re-dials, main passively rides the backup default
  (higher metric); 300 s cooldown; `DRYRUN=1` for testing |
| AP mesh | wireless access points, L2 bridge only, no NAT/DHCP |

## 2. Routing: named groups × arbitrary interfaces

Source-MAC selection is done by nftables. `/usr/share/wanguard/wanguard.nft`
is only the **skeleton**: the table, static sets and empty chains. Everything
else — the `mac_<group>` sets, marking/redirect rules, ip rules, routing
tables and fallback routes — is rendered by **`wanguard apply`** from
`/etc/config/wanguard` (idempotent diff, no flush windows).

```
table inet wanguard {                       # skeleton (wanguard.nft)
    set local_v4 { … }    # local/multicast/broadcast — a NAMED set
    set no_mark  { … }    # admin exclusions (from UCI globals.no_mark)
    chain marking  { type filter hook prerouting priority -150; … }   # empty
    chain redirect { type filter hook prerouting priority -100; … }   # empty
}
```

**Why a named set instead of `define`**: a `define` is only expanded inside
`nft -f` files; dynamically added rules (`nft add rule`) never see it. The
semantics are the same — the generator emits `ip daddr != @local_v4`.

Every generated rule carries a tag-comment `wg:<group>:m<mark>` (marking) /
`wg:<group>:r<port>` (redirect). The tag fully identifies the rule body, so
the diff compares tags only and does not depend on nft output normalization
(marks rendered as 0x… etc.). The client-side match is `iifname` over the
LAN segment devices from UCI `globals.lan_device`: one device
renders the classic `iifname "br-lan"`; several render an anonymous set —
`iifname { "br-lan", "br-lan.10", "br-lan.20" }`. Because the tag determines
the body, a non-default device composition appends a `:d<md5-8>` suffix to
every client-rule tag, so changing the device list re-renders already-live
rules; the default composition (`br-lan` only) keeps the bare legacy tags.

**Mark/table/prio allocation** is deterministic, driven by sorting group
names (`config group '<name>'`, type direct|proxy):

| Type | fwmark | table | ip rule prio |
|---|---|---|---|
| `proxy` (max 1 — mihomo redir-port and TUN are singletons) | **300** | **500** | 8000 |
| `direct`, alphabetically: 1st, 2nd, 3rd… | 100, 200, 400, 500… (300 skipped) | 400, 401, 402… (≤99 groups) | 8100, 8101, 8102… |

Migration from the legacy scheme (a=100/400, b=200/401, c=300/500) is
zero-cost: today's marks are reproduced by the generator as a special case.

**The LOCAL_V4 exclusion is mandatory** (now the `@local_v4` set in the
skeleton). Without it, a marked client's traffic to the router itself breaks
(dnsmasq DNS, DHCP renewal, SSH, LuCI): packets go into the TUN instead of
local delivery → "internet completely gone". `no_mark` holds operational per-IP exceptions (e.g. admin or
management hosts during experiments), populated from UCI `globals.no_mark`.

**A fw4 zone for the TUN is mandatory.** The `Meta` interface belongs to no
OpenWrt firewall zone: fw4's base `forward` chain has `policy drop`, and
`forward_lan` only knows `accept_to_wan`/`accept_to_lan`. Without the zone,
ALL forwarded UDP of the proxy group (br-lan→Meta) is rejected with ICMP
port-unreachable: an online game hangs at matchmaking (its UDP ranges
5000-5500/7100-7300), peer-to-peer VPN apps fall back to relays instead of
direct connections, QUIC dies. TCP was unaffected — it is DNAT'ed into
`redir-port :7892` and traverses INPUT, which is why the defect never showed
during acceptance (all tests were TCP-only). Symptom: zero packets on Meta while TCP was alive + an ICMP
storm on br-lan. Fix: fw4 zone `proxy` (device Meta, input ACCEPT, forward
REJECT) + forwarding `lan→proxy`; the zone references the device by name, so
it survives `Meta` being recreated on mihomo restarts.

Mark→table decoupling and fallback routes are generated too (`wanguard
apply`); UCI `/etc/config/network` is no longer needed for this:

```
ip rule: prio 8000: fwmark 300 lookup 500     # proxy group → mihomo
         prio 8100+: fwmark 100/200/… lookup 400/401/…   # direct groups
```

Tables (one per group, generated):

```
table 500: default dev Meta scope link        # proxy → mihomo (UDP), when TUN is alive
table 400+: default dev <group l3_device>     # direct → its own interface
each:       default <main-default> metric 200 # fallback: target unreachable → directly
main:       default …                         # all "unmarked" + the router itself
```

**Proxy group data plane (final, working):**
- **TCP** → nft redirect → mihomo `redir-port: 7892` (the same ingress class
  as mixed-port — proven to work). The sniffer extracts SNI, so domain rules
  and Telegram IP-CIDRs work as usual. TCP is NOT marked (see the
  `meta l4proto != tcp` rule in marking): after DNAT-to-local a marked packet
  would policy-route into the TUN.
- **UDP/rest** → fwmark 300 → table 500 → TUN `Meta` (forward br-lan→Meta is
  permitted by the fw4 zone `proxy` — mandatory, see above; without it the
  group's UDP dies in `handle_reject`).
- TCP-into-TUN does NOT work on the tested hardware: SYN passes forward with oif Meta
  but never reaches the TUN fd, the kernel RSTs the client. Diagnosed with
  double tcpdump + nft trace. Hence TCP via
  redirect.

**Fail-safety by construction:**
- MAC not in any set → main → internet works.
- nft table wiped → no marks, no redirect → main → internet works
  (keepalive rebuilds from the skeleton in ≤10 s).
- A direct group's interface dies → its route is missing → the group's
  packets fall to `metric 200` (main-default) → internet works; when the
  interface returns, keepalive reinstalls the route.
- mihomo stopped → redirect has no listener: proxy-group TCP gets RST
  (fail-close, immediately visible); UDP falls to `metric 200` → direct.
  TODO: fail-open for TCP, if ever wanted — a separate decision.

## 3. mihomo: manual interception (implemented)

Stage 0 (obsolete): `tun.auto-route: true`, `tun.auto-redirect: true` —
mihomo installed ip rules 9000–9002 itself and captured ALL forwarded
traffic. Not viable for multi-WAN: direct groups can't bypass the proxy.

Current state (see `config/mihomo/config.yaml.example`):

```yaml
mixed-port: 7890      # manual HTTP/SOCKS proxy (debugging, special cases)
redir-port: 7892      # nft redirect of the proxy group lands here
tun:
  enable: true
  stack: gvisor
  auto-route: false        # routing is done by ip rule fwmark 300 (wanguard)
  auto-redirect: false     # global interception forbidden
  auto-detect-interface: true   # mihomo's own egress follows the default WAN
```

Nuances:
- mihomo's DIRECT traffic is re-originated from itself — the client's source
  IP cannot be preserved ⇒ per-client WAN selection is only possible in the
  kernel BEFORE mihomo. That is the whole reason for the fwmark scheme.
- `Meta` is recreated on every mihomo restart ⇒ the `default dev Meta` route
  in table 500 is reinstated by the `wanguard-keepalive` loop (procd service
  `wanguard`, START=99): every 10 s it runs `wanguard apply`, which restores
  everything — the nft table from the skeleton, sets, rules, ip rules and
  routes. Verified: after `/etc/init.d/mihomo restart` the route comes back
  on its own.
- After a mihomo restart the Hysteria2 tunnel does not come up instantly.
  For the first ~1–2 minutes proxied connections are dropped: logread fills
  with `dial ... error: authentication failed, status code: 404`, clients
  see TLS breaks. It heals by itself. **Wait a couple of minutes before
  testing or diagnosing** — otherwise warmup is easy to mistake for breakage.
- DNS: clients query the router's dnsmasq (excluded via LOCAL_V4) and get
  **real IPs** — by design: the sniffer gets the domain from TLS SNI/QUIC,
  Telegram is caught by IP-CIDR. Downside: the ISP can poison DNS for
  blocked domains — then only SNI-based domain rules help (enough for
  HTTPS). A client with a hardcoded external DNS (8.8.8.8) lands in the TUN
  → `dns-hijack any:53` catches it.
- The mihomo API (`:9090`) runs without a secret; apply config changes by
  **restarting** the service (`/etc/init.d/mihomo restart`), not PUT /configs
  (it returns 400).

## 4. Boot order

0. `firewall` (fw4) — zone `proxy` by device name `Meta` + forwarding
   `lan→proxy`. Order relative to mihomo does not matter: until `Meta`
   exists, the zone rules simply don't match. Direct-group interfaces must
   be in fw4 zones (wan/lan/…) — wanguard warns but does NOT configure zones.
1. `network` — interfaces, main default. (Legacy `config rule`/`route`
   sections until cleanup — a harmless duplicate.)
2. `mihomo` (procd, late start) — brings up TUN `Meta`, listens on 7890/7892.
3. `wanguard` (procd, START=99, daemon `wanguard-keepalive`) — at boot
   installs the nft table skeleton (if missing), runs `wanguard apply`
   (sets + rules + ip rules + all group tables from UCI) and then repeats
   apply every 10 s: self-healing after mihomo restarts, nft wipes and full
   reboots.
4. `wan-watch` (procd, START=99) — active main-egress health check:
   pings 77.88.8.8/8.8.8.8 via the main group's device (UCI
   `globals.main_group` → `<group>.iface` → its l3_device, re-resolved
   every round), 3 consecutive failures → `ifup <main-iface>` (bounce);
   while the tunnel re-dials, main passively rides the backup default
   (higher metric). Runtime-only netifd actions — no state of its own;
   rollback = reboot or `stop/disable` of the service.

Debug tool: `/usr/bin/wanguard-testmark MAC [sec] [set]` — temporary marking
with self-removal; ignores SIGHUP, run detached:
`setsid wanguard-testmark aa:bb:.. 60 </dev/null >/tmp/tm.log 2>&1 &`
(nohup does not exist on BusyBox). After every window verify
`nft list set inet wanguard mac_c`.

## 5. Config: /etc/config/wanguard

The single source of truth for groups and membership. Read/written uniformly
by `wanguard` (CLI) and luci-app-wanguard; the whole data plane is rendered
by `wanguard apply` (idempotent diff: nft sets and rules by tags, ip rules,
tables).

```
config globals 'globals'
        option redir_port '7892'      # mihomo TCP-redirect (proxy group)
        list no_mark '192.0.2.10'     # never mark/redirect these
        list lan_device 'br-lan'      # LAN client devices: all
        list lan_device 'br-lan.10'   # L2 devices whose clients can be group
        list lan_device 'br-lan.20'   # members; absent -> br-lan only (the
                                      # single-device render and rule tags
                                      # stay byte-identical to older releases)

config group 'a'                      # name = [A-Za-z0-9_], referenced by members
        option type 'direct'          # direct → netifd interface
        option iface 'vpn'

config group 'lb'                     # direct-lb → balance across members
        option type 'direct-lb'       # slots keyed by the SORTED member list
        list member_iface 'wan1'      # (weight edits never re-key slots)
        list member_iface 'wan3'
        option weight_wan1 '70'       # weight_<iface>; absent/garbage/0 → 50
        option label 'Load balance'   # metadata: UI-only display name
        option color 'purple'         # board marker (blue/green/purple/orange/gray)
        option description '...'      # free-form note (column tooltip)

config group 'c'
        option type 'proxy'           # proxy → mihomo (max 1 group)

config member 'm_001122334455'        # section = m_<mac-without-colons>
        option name 'desktop-eth'
        option mac '00:11:22:33:44:55'
        option group 'c'
        option devtype 'pc'           # manual type override (board icon);
                                      # empty = the hostname heuristic decides
```

CLI (`/usr/bin/wanguard`, template: `router/etc.config.wanguard.example`):

```
wanguard list                       members + UCI↔nft drift status
wanguard grouplist                  groups: type/iface/mark/table/device/members
wanguard groupmeta [name]           group metadata: name/label/color/description (TAB)
wanguard devices                    LAN clients: mac/ip/name/online/type (board data;
                                    type = hostname heuristic, devtype overrides)
wanguard add <mac> <group> [name]   register + apply
wanguard move <mac> <group>         change group + apply
wanguard remove <mac>               delete + apply
wanguard apply                      full UCI -> nft + ip rules + tables sync
wanguard groupadd <name> <iface|proxy>   create group + apply
wanguard groupset <name> <iface|proxy>   change group target + apply
wanguard groupset <name> -label V [-color V] [-description V]    metadata
                                    (empty value = clear; color = blue/green/purple/
                                    orange/gray; no apply — UI-only data)
wanguard devset <mac> <type|->       device type override for the board icons
                                    (watch/tv/pc/printer/phone/tablet/generic)
wanguard segset <mac> <segment|-> [ip]    LAN segment label for a member
                                    (isolated|guest; '-' clears segment+ip) +
                                    runs segapply; ip = the static lease address
wanguard segapply                    render /etc/config/dhcp `config host`
                                    static leases (named wg_host_<hexmac>, OWNED —
                                    foreign leases untouched) from members with
                                    segment+ip; dnsmasq resolves the iface by
                                    subnet, so no segment->iface map exists.
                                    Commit + reload only on change; prints
                                    exactly `in-sync` otherwise. A SEPARATE
                                    command on purpose: `apply` stays the frozen
                                    data plane the keepalive re-renders every
                                    10 s; LuCI Save&Apply runs segapply right
                                    after apply. devices/inspect expose the
                                    segment additively (6th TAB column /
                                    segment+lease rows). fw4 access rules
                                    (pinholes/trust lists) stay MANUAL — they
                                    are per-pair administrator decisions, not
                                    per-device renderables
wanguard groupdel <name>                 delete empty group + apply
wanguard events [N]                  event ring tail (default 20): unix-ts,
                                    code, detail (TAB; ucode-only). Codes:
                                    apply_ok/apply_err (the in-sync heartbeat
                                    records the first of a quiet run only),
                                    drift/restored (live edit under unchanged
                                    UCI), flush, failover/failback, lbover,
                                    config_validated (anomalies only). The ring
                                    is tmpfs (WAND_DIR/events, 200 rows) — a
                                    UI feed, not a syslog replacement
wanguard syncstatus                  machine probe, exit 0 always:
                                    status=in-sync|drift (live sets-diff, the
                                    `list` logic — NOT ring-fed), last_apply
                                    (unix ts of the last successful apply),
                                    age (s). DRIFT verdict semantics stay
                                    exclusive to `list`
wanguard diag [all|rules|tables|nft|health]    read-only TAB sections:
                                    full `ip rule show` (foreign rules are the
                                    point), per-slot tables+routes, the nft
                                    table verbatim, health (procd wanguard/
                                    mihomo via `ubus call service list`,
                                    config validity, package version from the
                                    apk build stamp /usr/share/wanguard/version)
wanguard inspect <mac|ip|hostname>   one device: configured vs live (group,
                                    mark/table, configured iface vs live device,
                                    nft set membership, matching wg: rules);
                                    unresolvable = rc 1, ungrouped = valid answer
wanguard diag-report                 full text report (LuCI "Download
                                    report"): sync + all diag sections + the
                                    registered members + the event ring.
                                    Secrets-free by construction: reads ONLY
                                    read-command output and UCI wanguard —
                                    never /etc/config/network (PPPoE/WG
                                    secrets); test-gated in both suites
```

Properties and constraints:
- Mark/table/prio allocation is deterministic (see §2); adding a group that
  sorts before existing ones shifts their marks — the transition is
  fail-safe: a packet with a stale mark and no rule falls to main, keepalive
  fixes rules/routes within ≤10 s.
- Group names cannot be renamed (name = UCI section id): groupadd → move →
  groupdel.
- Exactly one proxy group (validated in CLI and LuCI; a second one in UCI is
  ignored with a warning).
- An interface outside fw4 zones: apply warns but does not configure zones
  (forwarding would be dropped — the game-incident class of failure).
- Members referencing a non-existent group are ignored by the renderer;
  `list` warns (fail-safe: main table).
- MACs are normalized (colons, lowercase) — hyphens/dots/bare hex accepted.
- Every mutation applies the diff immediately (no flush windows); before
  applying, a command batch passes `nft -c`.
- Drift self-heals: the keepalive daemon runs `wanguard apply` every 10 s;
  the init script does the same at boot → membership survives mihomo
  restarts, nft table wipes and full reboots.
- `wanguard list` shows DRIFT when UCI and nft diverge (exit 1).
- CLI↔keepalive races are safe: both sides do an idempotent diff.
- **luci-app-wanguard** — a third client of the same UCI: four file views
  under Network → WAN Guard, each URL-addressable
  (`…/admin/network/wanguard/{overview,devices,groups,diagnostics}`) and
  sharing one core module (`wanguard.core`: RPC declarations, MAC helpers,
  the alloc/LB mirror, parsers, board, grid factories). Every page shows
  the header pill — in-sync/DRIFT state plus device/group counters — on a
  15 s poll.
  **Overview** keeps the "Board / Table" switch. **Board**: columns =
  direct groups alphabetically, proxy, Unclassified; column headers show
  the UCI `label` (fallback: name — target), a palette color dot and the
  `description` tooltip; cards = clients (name/MAC/IP/online) with
  a TYPE icon from the `wanguard devices` 5th column (old 4-column
  CLIs degrade to the icon-less card). Dropping a card applies the move
  silently (uci.save → uci.apply; this LuCI version auto-confirms the
  rollback window ~1 s in — no modal needed); on error — a toast and a
  board rebuild from re-read UCI (the card "bounces back"). Tapping a card
  opens a "Move to" menu (touch/keyboard fallback; HTML5 DnD does not work
  on iOS, period). DRIFT makes the board read-only. A 15 s poll re-reads UCI
  + `wanguard devices` — CLI edits show up by themselves.
  **Table**: groups grid, devices grid (both, as before), adding from
  `/tmp/dhcp.leases`; the groups grid edits label/color/description (UI-only — allocation never reads them) and the devices grid edits the
  member `devtype` override. Save & Apply commits UCI and runs
  `wanguard apply`
  via rpcd file-exec (ACL in acl.d). The **Devices** and **Groups &
  Routes** pages expose the same grids standalone; **Diagnostics**
  is a read-only status page over the  data plane (status cards,
  routing-state tabs, event feed, service health, device inspect, report
  download — see 5.2). The browser never touches nft
  directly — only UCI + CLI apply. Online status and Unclassified come from
  `wanguard devices` (leases + ARP: static IPs are visible; the ACL was not
  extended — no router-side data). Files: `luci-app-wanguard/` (4 views +
  `resources/wanguard/core.js` + menu.d + acl.d), installed from the feed
  (`apk add luci-app-wanguard`). On a test router `scripts/deploy-luci.ps1`
  copies a working tree (and clears LuCI caches, restarts rpcd);
  `scripts/deploy-wanguard.ps1` snapshots the previous files, ruleset,
  ip rules and routes into `/root/rollback/<date>/` before deploying.

### 5.1 LuCI overview board

The Overview page is board-first: a compact sync pill (counters moved to
the footer), a toolbar — search by name/IP/MAC, an "Online only" switch,
Board|List (List deep-links to the Devices page) and a "+ Add" menu —
per-column route chips (`iface · WAN`, `iface · VPN` for wireguard proto,
`Proxy`, `member summary · LB`), cards with type icons whose "…"
opens the move menu (drag stays the primary path), the Unassigned
column, a per-column "Add devices" shortcut into the DHCP lease panel,
a "New group" tile and an honest footer: global totals plus a staged-
changes pill fed by `uci.changes()` — the same source as the "Unsaved
changes" badge; DRIFT keeps the board read-only. The former in-page
table mode is retired: grids live on the Devices and Groups & Routes
pages.

### 5.2 LuCI Diagnostics page

The Diagnostics page is read-only over the  CLI data plane —
`wanguard syncstatus | events | diag | inspect | diag-report`, the same
single `/usr/bin/wanguard` file-exec the ACL already grants (no new
rpcd/ACL surface):

- **Status cards** (on the 15 s poll): Configuration (In sync/DRIFT) and
  Routing rules (Applied/Out of sync) — the `syncstatus` verdict, live
  sets-diff; Mihomo (Running/Stopped) and the Last-successful-sync age
  ("N seconds ago", recomputed between polls) — `diag health` +
  `syncstatus`. DRIFT colors the cards red; the header pill keeps its
  `wanguard list` contract.
- **Routing state** tabs: **Summary** — one row per `wanguard grouplist`
  row (LB = one row per slot, weight matched from the client-side
  math by mark; marks hex like the prototype: 100 → 0x64) with the
  applied/out-of-sync State column and the honesty plate ("not a live
  connectivity test"). **IP rules / Routing tables / nftables** — verbatim
  `diag` dumps: monospace, scrollable, copyable (execCommand fallback on
  the http:// router). The dumps are SNAPSHOTS loaded lazily on tab open
  / Refresh — the light poll (syncstatus/events/health/grouplist) never
  refetches them, so the reader's scroll and selection survive.
- **Recent events** — the  ring (`events 20`), newest first, ok/warn/
  error icons per code, local HH:MM:SS, empty-state when the ring is
  silent.
- **Service health** — Wanguard/Mihomo procd states, config validity
  (warnings listed when invalid) and the package build stamp.
- **Inspect device** — name/IP/MAC search → `wanguard inspect`: group,
  configured route vs live interface (divergence named), routing table,
  LB members; **View matching rules** switches to the nftables tab and
  highlights the group's `wg:<group>:` lines; Advanced details carries
  the raw TAB facts (marks, generated rules, set membership) copyable
  verbatim. An unresolvable query is a valid inline "not found" state,
  not an exception.
- **Download report** — `diag-report` as a text file (Blob + a[download],
  no secure-context requirement on the http:// router); failures degrade
  to a toast with the SSH fallback.

An old CLI (before the diagnostics commands) answers with empty output: `syncstatus` is the
availability probe — the page then renders per-panel "unavailable" states
with an update-the-package hint, without exceptions. Parsers pin the TAB
grammar (`parseSyncstatus/parseEvents/parseDiagHealth/parseDiag/
parseGrouplistFull/parseInspect`; the  `parseGrouplist` contract stays
byte-untouched) — battery GN1–GN23 in `tests/luci`.

## 6. MTU/MSS

| Path | MTU | MSS clamp |
|---|---|---|
| PPTP (nomppe) | ~1436 | yes |
| PPPoE | 1492 | yes |
| TUN Meta | 9000 (internal) | n/a |

## 7. What we deliberately do NOT do

- **No mwan3.** Groups are bound explicitly; switching is a deliberate
  act (manual pin or the watchdog), not a policy engine.
- **No per-flow speed-up from balancing.** `direct-lb` (§7.1) sums the
  aggregate capacity of parallel WANs; a single connection still uses one
  uplink.
- **Failover is ours, firewall zones are yours.** Direct groups fail over
  through `wand-tick`, the main path is watched by `wan-watch`; the
  per-group fallback route (`metric 200`) is always generated. fw4 zones
  for new interfaces are configured by the administrator - wanguard only
  warns.
- **One runtime.** `/usr/bin/wanguard` is a single ucode program
  (`docs/spike-ucode/wand.uc`; the path is historical): tick, flush, apply
  and every subcommand are native. External calls stay external by design:
  the `curl` probe (ucode's uclient cannot bind to a device), `nft`, `ip`,
  `conntrack`. A tick spawns about 4 child processes. The old POSIX sh CLI
  (`router/wanguard`) is kept only as a differential-test reference and is
  not packaged. Rollback = reinstall the previous feed release.
- **Frozen CLI contract.** The output of the original commands is pinned
  byte-for-byte by `docs/spike-ucode/00-CLI-CONTRACT.md` and golden files;
  new subcommands and columns are additive and recorded in the contract.

### 7.1 direct-lb: load balancing across WANs

Model:
- `option type 'direct-lb'` + `list member_iface` + `option
  weight_<iface>` (absent, invalid or 0 -> 50). The group expands into one
  allocation slot per member, sorted by interface name, continuing after
  the direct groups (marks >= 300 skip the mihomo mark, §2). Slots are keyed
  by member name, so weight edits never re-key them; changing the member
  set renumbers slots and triggers a conntrack flush so existing flows are
  re-homed explicitly.
- Marking per group: first the stick rule (restore the ct mark, then
  `return`), then `numgen random mod 100 < cut` draw rules for NEW
  connections (the mwan3 scheme), and the last member as the unconditional
  remainder (`< 100` would be a range error in nft).
- The watchdog watches the members: when one dies its slot is re-targeted
  to a live member (`lbover:<group>:<member>><live>` event, `member_live`
  state) and the dead egress gets a targeted conntrack flush; recovery is
  automatic. With no live member the declared slots stay (fail-open to the
  main table).
- Boundaries: the proxy group and VPN interfaces are not load-balanced;
  LB rules never touch the main table; only the group's own MAC set is
  affected, with the same local/no_mark guards as direct groups.

nft behaviour the renderer depends on (nft 1.1.x, OpenWrt 25.12):
1. **No jhash.** Hash input registers are corrupted by preceding
   expressions in the same rule and by earlier rules; interval maps
   collapse to the first bucket. The renderer uses `numgen random`.
2. **Every member rule ends in `return`.** Without a verdict traversal
   continues into the remainder, which overwrites the mark and sends all
   flows to the last member.
3. **The cascade is order-sensitive.** The tag diff appends rules at the
   end of the chain, so replacing one member rule (a weight change) would
   put a draw after the remainder. Any member-tag change re-renders the
   whole cascade of the group.

**Any future render-path edit must keep these invariants:** the
handle-order asserts `stick < draw < remainder` at render time and after
weight changes (mock LB suites and lab L1), `return` on every member rule,
and the whole-cascade re-render on any member-tag change.

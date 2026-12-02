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

## 2. Routing: named groups × arbitrary interfaces (issue #13)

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
LAN segment devices from UCI `globals.lan_device` (#113/#115): one device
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
local delivery → "internet completely gone". Post-mortem in the issue #5
discussion. `no_mark` holds operational per-IP exceptions (e.g. admin or
management hosts during experiments), populated from UCI `globals.no_mark`.

**A fw4 zone for the TUN is mandatory.** The `Meta` interface belongs to no
OpenWrt firewall zone: fw4's base `forward` chain has `policy drop`, and
`forward_lan` only knows `accept_to_wan`/`accept_to_lan`. Without the zone,
ALL forwarded UDP of the proxy group (br-lan→Meta) is rejected with ICMP
port-unreachable: an online game hangs at matchmaking (its UDP ranges
5000-5500/7100-7300), peer-to-peer VPN apps fall back to relays instead of
direct connections, QUIC dies. TCP was unaffected — it is DNAT'ed into
`redir-port :7892` and traverses INPUT, which is why the defect never showed
during acceptance (all tests were TCP-only). Post-mortem of the 2026-10-07
game-traffic incident: zero packets on Meta while TCP was alive + an ICMP
storm on br-lan. Fix: fw4 zone `proxy` (device Meta, input ACCEPT, forward
REJECT) + forwarding `lan→proxy`; the zone references the device by name, so
it survives `Meta` being recreated on mihomo restarts. A firewall config
backup from before the fix lives on the router (`firewall.bak-<date>`).

Mark→table decoupling and fallback routes are generated too (`wanguard
apply`); UCI `/etc/config/network` is no longer needed for this (legacy
`config rule`/`route` sections are removed manually after #13 acceptance —
until then they coexist harmlessly: apply installs identical rules):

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
  would policy-route into the TUN (post-mortem in issue #5).
- **UDP/rest** → fwmark 300 → table 500 → TUN `Meta` (forward br-lan→Meta is
  permitted by the fw4 zone `proxy` — mandatory, see above; without it the
  group's UDP dies in `handle_reject`).
- TCP-into-TUN does NOT work on this box: SYN passes forward with oif Meta
  but never reaches the TUN fd, the kernel RSTs the client. Diagnosed with
  double tcpdump + nft trace (post-mortem in issue #5). Hence TCP via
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
  TODO: fail-open for TCP, if ever wanted — a separate decision (issue #5).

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
        list lan_device 'br-lan'      # LAN client devices (#113/#115): all
        list lan_device 'br-lan.10'   # L2 devices whose clients can be group
        list lan_device 'br-lan.20'   # members; absent -> br-lan only (the
                                      # single-device render and rule tags
                                      # stay byte-identical to pre-#113)

config group 'a'                      # name = [A-Za-z0-9_], referenced by members
        option type 'direct'          # direct → netifd interface
        option iface 'vpn'

config group 'lb'                     # direct-lb → balance across members
        option type 'direct-lb'       # slots keyed by the SORTED member list
        list member_iface 'wan1'      # (weight edits never re-key slots)
        list member_iface 'wan3'
        option weight_wan1 '70'       # weight_<iface>; absent/garbage/0 → 50
        option label 'Load balance'   # #42 metadata: UI-only display name
        option color 'purple'         # #42: board marker (blue/green/purple/orange/gray)
        option description '...'      # #42: free-form note (column tooltip)

config group 'c'
        option type 'proxy'           # proxy → mihomo (max 1 group)

config member 'm_001122334455'        # section = m_<mac-without-colons>
        option name 'desktop-eth'
        option mac '00:11:22:33:44:55'
        option group 'c'
        option devtype 'pc'           # #43: manual type override (board icon);
                                      # empty = the hostname heuristic decides
```

CLI (`/usr/bin/wanguard`, template: `router/etc.config.wanguard.example`):

```
wanguard list                       members + UCI↔nft drift status
wanguard grouplist                  groups: type/iface/mark/table/device/members
wanguard groupmeta [name]           group metadata: name/label/color/description (TAB, #42)
wanguard devices                    LAN clients: mac/ip/name/online/type (board data;
                                    type = #43 hostname heuristic, devtype overrides)
wanguard add <mac> <group> [name]   register + apply
wanguard move <mac> <group>         change group + apply
wanguard remove <mac>               delete + apply
wanguard apply                      full UCI -> nft + ip rules + tables sync
wanguard groupadd <name> <iface|proxy>   create group + apply
wanguard groupset <name> <iface|proxy>   change group target + apply
wanguard groupset <name> -label V [-color V] [-description V]   #42 metadata
                                    (empty value = clear; color = blue/green/purple/
                                    orange/gray; no apply — UI-only data)
wanguard devset <mac> <type|->      #43 device type override for the board icons
                                    (watch/tv/pc/printer/phone/tablet/generic)
wanguard segset <mac> <segment|-> [ip]   #121 LAN segment label for a member
                                    (isolated|guest; '-' clears segment+ip) +
                                    runs segapply; ip = the static lease address
wanguard segapply                   #121 render /etc/config/dhcp `config host`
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
                                    are per-pair owner decisions, not
                                    per-device renderables
wanguard groupdel <name>                 delete empty group + apply
wanguard events [N]                 #44 event ring tail (default 20): unix-ts,
                                    code, detail (TAB; ucode-only). Codes:
                                    apply_ok/apply_err (the in-sync heartbeat
                                    records the first of a quiet run only),
                                    drift/restored (live edit under unchanged
                                    UCI), flush, failover/failback, lbover,
                                    config_validated (anomalies only). The ring
                                    is tmpfs (WAND_DIR/events, 200 rows) — a
                                    UI feed, not a syslog replacement (#21)
wanguard syncstatus                 #44 machine probe, exit 0 always:
                                    status=in-sync|drift (live sets-diff, the
                                    `list` logic — NOT ring-fed), last_apply
                                    (unix ts of the last successful apply),
                                    age (s). DRIFT verdict semantics stay
                                    exclusive to `list`
wanguard diag [all|rules|tables|nft|health]   #45 read-only TAB sections:
                                    full `ip rule show` (foreign rules are the
                                    point), per-slot tables+routes, the nft
                                    table verbatim, health (procd wanguard/
                                    mihomo via `ubus call service list`,
                                    config validity, package version from the
                                    apk build stamp /usr/share/wanguard/version)
wanguard inspect <mac|ip|hostname>  #45 one device: configured vs live (group,
                                    mark/table, configured iface vs live device,
                                    nft set membership, matching wg: rules);
                                    unresolvable = rc 1, ungrouped = valid answer
wanguard diag-report                #45 full text report (LuCI "Download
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
  under Network → WAN Guard (#46), each URL-addressable
  (`…/admin/network/wanguard/{overview,devices,groups,diagnostics}`) and
  sharing one core module (`wanguard.core`: RPC declarations, MAC helpers,
  the alloc/LB mirror, parsers, board, grid factories). Every page shows
  the header pill — in-sync/DRIFT state plus device/group counters — on a
  15 s poll.
  **Overview** keeps the "Board / Table" switch. **Board**: columns =
  direct groups alphabetically, proxy, Unclassified; column headers show
  the UCI `label` (fallback: name — target), a palette color dot and the
  `description` tooltip (#42); cards = clients (name/MAC/IP/online) with
  a TYPE icon from the `wanguard devices` 5th column (#43; old 4-column
  CLIs degrade to the icon-less card). Dropping a card applies the move
  silently (uci.save → uci.apply; this LuCI version auto-confirms the
  rollback window ~1 s in — no modal needed); on error — a toast and a
  board rebuild from re-read UCI (the card "bounces back"). Tapping a card
  opens a "Move to" menu (touch/keyboard fallback; HTML5 DnD does not work
  on iOS, period). DRIFT makes the board read-only. A 15 s poll re-reads UCI
  + `wanguard devices` — CLI edits show up by themselves.
  **Table**: groups grid, devices grid (both, as before), adding from
  `/tmp/dhcp.leases`; the groups grid edits label/color/description (#42,
  UI-only — allocation never reads them) and the devices grid edits the
  member `devtype` override (#43). Save & Apply commits UCI and runs
  `wanguard apply`
  via rpcd file-exec (ACL in acl.d). The **Devices** and **Groups &
  Routes** pages expose the same grids standalone; **Diagnostics** (#50)
  is a read-only status page over the #44/#45 data plane (status cards,
  routing-state tabs, event feed, service health, device inspect, report
  download — see 5.2). The browser never touches nft
  directly — only UCI + CLI apply. Online status and Unclassified come from
  `wanguard devices` (leases + ARP: static IPs are visible; the ACL was not
  extended — no router-side data). Files: `luci-app-wanguard/` (4 views +
  `resources/wanguard/core.js` + menu.d + acl.d), install via
  `scripts/deploy-luci.ps1` (also removes the retired monolith
  `view/wanguard.js`, clears LuCI caches, restarts rpcd).
- #13 rollback: the pre-deploy snapshot made by `deploy-wanguard.ps1` lands
  in `/root/rollback/<date>/` (files + ruleset + ip rule + routes);
  procedure — see the private repo's plan, stage 8.

### 5.1 LuCI overview board (#47)

The Overview page is board-first: a compact sync pill (counters moved to
the footer), a toolbar — search by name/IP/MAC, an "Online only" switch,
Board|List (List deep-links to the Devices page, #20) and a "+ Add" menu —
per-column route chips (`iface · WAN`, `iface · VPN` for wireguard proto,
`Proxy`, `member summary · LB`), cards with type icons (#43) whose "…"
opens the move menu (drag stays the primary path, #14), the Unassigned
column, a per-column "Add devices" shortcut into the DHCP lease panel,
a "New group" tile and an honest footer: global totals plus a staged-
changes pill fed by `uci.changes()` — the same source as the "Unsaved
changes" badge; DRIFT keeps the board read-only. The former in-page
table mode is retired: grids live on the Devices and Groups & Routes
pages (#46).

### 5.2 LuCI Diagnostics page (#50)

The Diagnostics page is read-only over the #44/#45 CLI data plane —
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
  row (LB = one row per slot, weight matched from the client-side #40
  math by mark; marks hex like the prototype: 100 → 0x64) with the
  applied/out-of-sync State column and the honesty plate ("not a live
  connectivity test"). **IP rules / Routing tables / nftables** — verbatim
  `diag` dumps: monospace, scrollable, copyable (execCommand fallback on
  the http:// router). The dumps are SNAPSHOTS loaded lazily on tab open
  / Refresh — the light poll (syncstatus/events/health/grouplist) never
  refetches them, so the reader's scroll and selection survive.
- **Recent events** — the #44 ring (`events 20`), newest first, ok/warn/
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

An old CLI (pre-#44) answers with empty output: `syncstatus` is the
availability probe — the page then renders per-panel "unavailable" states
with an update-the-package hint, without exceptions. Parsers pin the TAB
grammar (`parseSyncstatus/parseEvents/parseDiagHealth/parseDiag/
parseGrouplistFull/parseInspect`; the #40 `parseGrouplist` contract stays
byte-untouched) — battery GN1–GN23 in `tests/luci`.

## 6. MTU/MSS

| Path | MTU | MSS clamp |
|---|---|---|
| PPTP (nomppe) | ~1436 | yes |
| PPPoE | 1492 | yes |
| TUN Meta | 9000 (internal) | n/a |

## 7. What we deliberately do NOT do

- mwan3 — not needed: groups are hard-bound, switching is deliberate.
- Channel bonding/balancing — the 2026-10-24 «reject» (flows don't get
  faster, complexity is high) was REVERSED on 2026-10-29 for direct
  groups: `direct-lb`, adopted by the owner's verdict on spike #27 —
  see §7.1. Half of the old reasoning still holds: single flows do NOT
  get faster; what changed — parallel WANs sum aggregate bandwidth
  (1.88× proven on the real stack) and the complexity turned out to be
  bounded by the spike.
- Auto-failover for direct groups is done by `wand-tick` (#6), main-egress
  monitoring by `wan-watch` (#18); both exist by owner's decision after the
  incidents of 2026-10-12/14. The per-group fallback route (`metric 200`)
  is still generated as before.
- fw4 zone setup for new interfaces — manually by the owner (wanguard only
  warns).
- **No second runtime: the core is ucode, the POSIX sh core is retired**
  (issue #29 verdict: YES, 2026-10-25; staged migration #30 finished —
  stages v1.0.5 tick / v1.0.6 wan-flush / v1.0.7 apply / v1.0.8 CLI
  CRUD / **v1.1.0 test-suite port + sh retirement, the closing stage**;
  minor bump by owner's call — the completed migration is a feature
  milestone, the contract stays frozen so no major).
  `/usr/bin/wanguard` is a single ucode CLI (`docs/spike-ucode/wand.uc`):
  wand-tick / wan-flush / apply / all 16 subcommands are native; external
  calls stay external by design (`curl` probe: uclient.so cannot
  SO_BINDTODEVICE; `nft`/`ip`/`conntrack`: fork reduction was never the
  goal on those legs — the tick is 4 external children vs 54 in sh).
  The former 939-line sh core stays in the repo (`router/wanguard`) only
  as the lab's differential test reference — it is NOT in the package.
  **Rollback = reinstall the previous feed tag's apk** (single mechanism,
  same UCI/state; since v1.1.0 there is no in-package sh companion to
  fall back to). Contract surfaces are frozen:
  `docs/spike-ucode/00-CLI-CONTRACT.md` + golden byte fixtures
  (`stage5/contract-gate.sh`); additive post-freeze deltas (#42/#43
  metadata/TYPE — new subcommands, an extra `devices` column, no change
  to any frozen byte of the old surfaces) are recorded in the contract's
  §1.1; evidence: `docs/spike-ucode/VERDICT.md` and the stage1–stage5
  notes.

### 7.1 direct-lb: WAN load balancing for direct groups (#27–#41)

Decision history:
- 2026-10-24 — «reject: flows don't get faster, complexity is high» (the
  bonding bullet above carried that verdict).
- 2026-10-29 — **ADOPT** (owner verdict on spike #27): LAB-ALL-GREEN
  (net → client → up → L1 → L2 → L4 → L5, branch `spike/lb`, HEAD
  989939c); aggregate bandwidth sums across parallel WANs — iperf3
  single-WAN 15 034 Mbit/s → 28 294 Mbit/s with both WANs in parallel =
  **1.88×**; stickiness and failover proven (long riders survive a
  weight flip mid-flight with unmoved ct-marks; down → lbover →
  #24-flush → failback; zero-alive fails open to main). Evidence:
  `docs/spike-lb/VERDICT.md` + `docs/spike-lb/DESIGN.md`.
  Implementation: #38 render, #39 tick, #40 LuCI; #41 = this doc + the
  live rollout window — whether the contention-prone CGNAT-style upstream
  adds a real benefit is measured THERE, and «no benefit» is a valid
  outcome (rollback + an
  addendum here, per spike DESIGN §6). **Live window 2026-10-30: keep
  verdict, rollback never triggered** (distribution ≈ weights, stick
  through apply + weight flips, ifdown/ifup failover → failback clean);
  the CGNAT benefit was NOT measured (owner call — a valid outcome per
  DESIGN §6, measurable in a separate session). **Live since v1.2.0.**
- 2026-11-30 — the deferred measurement (spike DESIGN §6) was done as a
  separate session: the member links are independent physical uplinks
  (separate 1 Gb/s ports), the LB aggregate tracks their sum (~92%) and
  beats the best single link by ~22% under ~8× per-flow asymmetry; no
  address-sharing NAT on any leg at measurement time — the original
  CGNAT-contention premise did not hold, the benefit is plain parallel
  capacity. Group kept, weights unchanged (owner call; the through-LB
  confirmation run was skipped for the same reason — the data plane was
  already proven in the live window above).

Model:
- `option type 'direct-lb'` + `list member_iface` + `option
  weight_<iface>` (absent/garbage/0 → 50). The group expands into N
  slots of the SAME allocator — one slot per SORTED member_iface, the
  cascade continues after the direct groups, marks ≥ 300 skip mihomo
  (§2); marks/tables/prios are keyed by the sorted member names, so
  weight edits never re-key slots. Member-set changes DO renumber the
  slots — that is a #24-flush event by design (established flows are
  re-homed explicitly).
- Marking per group: the stick rule comes first (ct-mark restore +
  `return`), then the numgen-random draw rules (`numgen random mod 100
  < cut` — the mwan3 scheme: random on NEW + connmark restore), the
  last member is the unconditional remainder (an nft `< 100` match is a
  range error, hence the remainder form).
- wand-tick watches the LB members (#39): member death →
  `lbover:<g>:<member>><live>` → `member_live` → the slot re-targets to
  a live member and the dead egress gets the targeted #24 conntrack
  flush; recovery (failback) is automatic; zero-alive keeps the
  declared slots (fail-open to main).
- Boundaries kept from #27: proxy (mark 300) and wg_vpn are NOT
  load-balanced; LB rules never touch the main table; only LAN→WAN
  flows of the group's MAC set are affected (same local_v4/no_mark
  guards as direct groups).

nft findings / render-edit rules (nft 1.1.6 + OpenWrt 25.12; found live
in the spike, primary source: `docs/spike-lb/VERDICT.md` §2):
1. **jhash is unrepairable on this stack** → the renderer uses
   `numgen random` (owner consent 2026-10-29): jhash input registers
   are corrupted by any preceding expression of the same rule AND by
   traversal of earlier rules; interval-map collapses to the first
   bucket; `mod 100 0-69` never matches; a gated jhash always yields
   bucket 0; `ip proto . th dport` is a parser dead-end.
2. **A member rule without `return` is not a cascade**: without a
   verdict the traversal continues into the unconditional remainder,
   which overwrites the mark → 100% of flows to the last member. (The
   «uneven numgen» of spike session 1 was exactly this bug; the draws
   themselves were honest — 29/40 first SYNs ≈ 72.5% vs expected 70%.)
3. **The cascade is order-sensitive**: the tag-diff APPENDS rules at
   the end of the chain; replacing a single member rule (a weight flip)
   used to put a draw AFTER the remainder → everything to one member
   again. Fix: ANY member-tag change re-renders the WHOLE cascade of
   the group.
4. ucode does not hoist function declarations here (the tick path calls
   the early `lb_member_ifcs`).

**Standing requirement on any future render-path edit: the cascade
order asserts stay mandatory — handle-based `stick < draw < remainder`
at render AND after flips (mock LB3/LB5/LB7/LB9 + lab L1), the
`return` verdict on every member rule, and the whole-cascade re-render
on any member-tag change. These three are the load-bearing invariants
of the LB render; do not "simplify" them away.**

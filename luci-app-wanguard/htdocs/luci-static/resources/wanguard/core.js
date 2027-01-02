/* luci-app-wanguard core — the shared engine behind the four views
 * (view/wanguard/{overview,devices,groups,diagnostics}.js, issue #46).
 * Thin client over /etc/config/wanguard (same UCI the wanguard CLI uses).
 * The browser never touches nft/routes directly: Save&Apply commits UCI and
 * runs `wanguard apply` which renders everything (issue #13,
 * docs/ARCHITECTURE.md §5).
 *
 * Board (issue #14): columns = groups + Unclassified, cards = clients.
 * Drop applies instantly (uci save -> apply -> confirm, no modal); tap on a
 * card is the touch/keyboard fallback ("Move to" menu). Table view (#8)
 * stays for bulk edits — toggle on top, persisted in localStorage.
 *
 * direct-lb groups (issue #40): board columns show the UCI-derived slot
 * plan (sorted member_iface, weights, mark/table — the same cascade as
 * the CLI allocator), enriched with device state from `wanguard grouplist`
 * when the installed CLI is new enough. Member interfaces and their
 * weight_<iface> options are edited in the group modal; inactive weight
 * fields auto-remove stray options on save (form.js parse semantics).
 *
 * This is a MECHANICAL port of the former monolithic view/wanguard.js
 * (issue #46, pure refactor): methods became functions, per-view fields
 * became `state`, grid construction became factories. Page session state
 * lives in `state` (one browser page = one module instance); tests/luci
 * re-evaluates this file per scenario, providing the same fresh closure
 * the monolith had.
 *
 * Group/device metadata (#42/#43): groupColor() now reads the UCI
 * `option color` (prototype palette) instead of stubbing; board columns
 * show `option label` + a color dot and carry `option description` as
 * the header tooltip; `wanguard devices` TYPE (5th column since the
 * #43 CLI) feeds outline SVG icons on the cards — a 4-column (old CLI)
 * output degrades to the pre-#43 card, no exceptions. The Groups grid
 * edits label/color/description, the Devices grid edits the member
 * `option devtype` override — all plain UCI, Save&Apply as everywhere.
 *
 * Groups & Routes page (#49, designe/generated-image (3).png): inner
 * Groups/Routes tabs, a groups table (dot + label, assigned-route chip /
 * direct-lb slot lines, device counter, per-row "…" menu, search), a
 * routes strip (egress cards from the netifd dump, liveness/RTT/anchors
 * from `wanguard wanstatus`, mihomo when a proxy group exists) and the
 * New/Edit group panel — staged plain UCI with `groupadd` semantics
 * (named section + type/iface + member sections), live allocation
 * preview through the SAME allocPreview/lbSlotMap math (the panel
 * stages into client-side UCI as it edits), device multi-select with
 * the "N devices will use <route>" plate, rename = create new + move
 * members + delete. DRIFT keeps the page read-only; the addGroupsSection
 * GridSection stays for parity tests and possible reuse.
 *
 * Devices table page (#48, designe/generated-image (2).png): the
 * board's toolbar filters (search / group dropdown / Online-only,
 * shared keys) over a sortable 5-column inventory table (Device / IP
 * address / Group / Route / Status) with bulk checkboxes and a
 * one-shot "Move to group" (stage all -> ONE save+apply), plus the
 * "Device details" drawer — the assignment dropdown stages plain UCI
 * like the #49 panel (drawerDirty blocks the poll from reloading
 * mid-edit), copy buttons degrade through execCommand when
 * navigator.clipboard is unavailable (the router LuCI is no secure
 * context), DRIFT keeps everything read-only. The #46 GridSection
 * devices grid (buildDevicesGrid) stays for the M6 parity test but is
 * no longer mounted anywhere.
 */
'use strict';
'require rpc';
'require uci';
'require ui';
'require form';

var callWanguard = rpc.declare({
	object: 'file',
	method: 'exec',
	params: [ 'command', 'params' ],
	expect: { '': {} }
});

var callLeaseFile = rpc.declare({
	object: 'file',
	method: 'read',
	params: [ 'path' ],
	expect: { data: '' }
});

var callIfaceDump = rpc.declare({
	object: 'network.interface',
	method: 'dump',
	expect: { '': {} }
});

/* per-page session state (module closure; one page load = one instance) */
var state = {
	statusOk: null,
	statusText: 'loading…',
	memberCount: 0,
	leases: [],
	inventory: [],
	ifaces: [],
	ifaceProto: {},      /* netifd iface -> proto (wireguard = VPN chip, #47) */
	filter: '',          /* board search substring (#47) */
	groupFilter: '',     /* groups-table search substring (#49) */
	LB_GROUPLIST: {},   /* `wanguard grouplist` rows for direct-lb groups (#40) */
	wanstatus: { wan: {} }, /* parsed `wanguard wanstatus` (#6/#49), {} on old CLIs */
	allIfaces: [],       /* every netifd iface from the dump: { name, up, proto } (#49) */
	groupsRoot: null,    /* groups-page tab container, set by buildGroupsPage (#49) */
	groupPanel: null,    /* open panel session: { origName, stagedNew, stagedName, orig } (#49) */
	devWrap: null,       /* devices-page table container, set by buildDevicesPage (#48) */
	devToolbarHolder: null, /* devices-page toolbar holder, OUTSIDE the table rebuild (#48) */
	devLeaseHolder: null, /* devices-page lease-panel holder, outside the table rebuild (#48) */
	devTable: {          /* devices-table session state (#48) */
		sortKey: 'name', sortDir: 'asc',
		groupFilter: '',   /* '' = all, '(unassigned)' sentinel, else a group name */
		segmentFilter: '', /* '' = all, '(nosegment)' sentinel, else a segment (#142) */
		selected: {},      /* mac -> 1, the bulk-selection set */
		drawerMac: null,   /* open "Device details" drawer */
		drawerDirty: false /* drawer staged some UCI (the poll reloads status only) */
	},
	busy: false,
	statusNode: null,   /* header pill node, set by each view's render() */
	boardWrap: null,    /* board container, set by the overview view */
	footerNode: null,    /* overview footer bar node (#47) */
	leasePanel: null,    /* DHCP lease-add panel node (#47) */
	statusCompact: false, /* overview header shows the short sync pill (#47) */
	saveHost: null,      /* view providing handleSaveApply (lease panel, #46) */
	diag: {              /* Diagnostics page session state (#50) */
		available: null,  /* syncstatus answered -> the #44/#45 CLI is live */
		sync: null,       /* parseSyncstatus: { status, lastApply, ageSec, fetchedAt } */
		events: null,     /* parseEvents: [{ ts, code, detail }] */
		health: null,     /* parseDiagHealth: { wanguard, mihomo, config, warnings, version } */
		grouplist: [],    /* parseGrouplistFull: every grouplist row (all types) */
		dumps: {},        /* diag section -> [verbatim lines] | null (unavailable) */
		busyDump: {},     /* diag section -> true while the exec is in flight */
		loadedTabs: {},   /* diag section -> fetched once (Refresh refetches) */
		activeTab: 'summary',
		inspect: { q: '', busy: false, failed: false, result: null },
		highlightGroup: '', /* nft-tab highlight group (View matching rules) */
		reportBusy: false
	},
	diagHolders: null    /* static page nodes, set by buildDiagnosticsPage (#50) */
};

function normalizeMac(s) {
	var h = (s || '').toUpperCase().replace(/[^0-9A-F]/g, '');
	if (h.length != 12)
		return null;
	return h.replace(/(..)(..)(..)(..)(..)(..)/, '$1:$2:$3:$4:$5:$6').toLowerCase();
}

function validateMac(sid, value) {
	if (!normalizeMac(value))
		return _('Invalid MAC address (aa:bb:cc:dd:ee:ff — dashes/dots/bare hex accepted)');
	return true;
}

function knownMacMap() {
	var known = {};
	(uci.sections('wanguard', 'member') || []).forEach(function(sec) {
		if (sec && sec.mac) {
			var m = normalizeMac(sec.mac);
			if (m)
				known[m] = sec.group || '?';
		}
	});
	return known;
}

/* only one proxy group: mihomo redir-port/TUN are singletons */
function validateSingleProxy(sid, value) {
	if (value != 'proxy')
		return true;
	var others = (uci.sections('wanguard', 'group') || []).filter(function(g) {
		return g['.name'] != sid && g.type == 'proxy';
	});
	if (others.length)
		return _('mihomo is a singleton — only one proxy group is allowed (already: %s)').format(others[0]['.name']);
	return true;
}

/* computed allocation preview: same formula as the CLI allocator */
function allocPreview(sid) {
	var g = uci.sections('wanguard', 'group').filter(function(s) { return s['.name'] == sid; })[0];
	if (!g)
		return '';
	if (g.type == 'proxy')
		return 'fwmark 300 → table 500 (fixed)';
	if (g.type == 'direct-lb')
		return lbPreview(sid);
	var names = (uci.sections('wanguard', 'group') || [])
		.filter(function(s) { return s.type == 'direct'; })
		.map(function(s) { return s['.name']; })
		.sort();
	var k = names.indexOf(sid) + 1;
	if (!k)
		return '—';
	var mark = 100 * k;
	if (mark >= 300)
		mark += 100;
	return 'fwmark %d → table %d'.format(mark, 400 + k - 1);
}

/* ---------- direct-lb helpers (issue #40) ----------
 * JS mirror of the CLI allocator (wand.uc alloc_entries, LB branch):
 * a direct-lb group expands into one slot per SORTED member_iface, the
 * numeric cascade continues after all direct groups (proxy occupies no
 * slot), marks >= 300 skip the mihomo mark, >20 members or a slot
 * number > 99 drops/truncates the group exactly like the CLI. Pinned
 * against the ucode mock numbers by tests/luci. */

/* UCI list option as array (tolerates the single-string form) */
function listOpt(sid, opt) {
	var v = uci.get('wanguard', sid, opt);
	if (Array.isArray(v))
		return v.filter(function(x) { return x != null && '' + x != ''; });
	return (v != null && '' + v != '') ? [ '' + v ] : [];
}

function lbMembers(sid) { /* sorted member iface names */
	return listOpt(sid, 'member_iface').map(function(s) { return '' + s; }).sort();
}

function lbWeight(sid, ifc) { /* CLI rule: absent/garbage/0 -> 50 */
	var v = uci.get('wanguard', sid, 'weight_' + ifc);
	v = (v != null) ? '' + v : '';
	if (!/^[0-9]+$/.test(v))
		return 50;
	var w = parseInt(v, 10);
	return (w > 0) ? w : 50;
}

function lbBuckets(w) { /* CLI lb_buckets: floor + remainder to LAST */
	var out = [], sum = 0, acc = 0;
	for (var i = 0; i < w.length; i++)
		sum += w[i];
	if (sum == 0)
		sum = 1;
	for (i = 0; i < w.length; i++) {
		if (i == w.length - 1) {
			out.push(100 - acc);
			break;
		}
		var b = Math.floor((100 * w[i]) / sum);
		out.push(b);
		acc += b;
	}
	return out;
}

function lbSlotMap() { /* { group: { slots: [...], note: '' } } */
	var secs = (uci.sections('wanguard', 'group') || []);
	var k = secs.filter(function(s) { return s.type == 'direct'; })
		.map(function(s) { return s['.name']; }).sort().length;
	var out = {};
	secs.filter(function(s) { return s.type == 'direct-lb'; })
		.map(function(s) { return s['.name']; }).sort()
		.forEach(function(name) {
			var mem = lbMembers(name);
			if (!mem.length || mem.length > 20) {
				out[name] = { slots: [], note: !mem.length ? 'no members — ignored' : '>20 members — ignored' };
				return;
			}
			var live = listOpt(name, 'member_live'); /* tick-owned (#39) */
			var slots = [];
			for (var i = 0; i < mem.length; i++) {
				k++;
				if (k > 99) {
					out[name] = { slots: slots, note: '>99 slots — truncated' };
					return;
				}
				var m = 100 * k;
				if (m >= 300) /* 300 = mihomo */
					m += 100;
				var li = (live[i] != null && '' + live[i] != '') ? '' + live[i] : mem[i];
				slots.push({ iface: li, member: mem[i], mark: m, table: 400 + k - 1, weight: lbWeight(name, mem[i]) });
			}
			/* the displayed % is the EFFECTIVE bucket (what the nft draw
			 * rules render: numgen mod 100 < bucket), not the raw weight */
			var b = lbBuckets(slots.map(function(s) { return s.weight; }));
			for (i = 0; i < slots.length; i++)
				slots[i].b = b[i];
			out[name] = { slots: slots, note: '' };
		});
	return out;
}

/* `wanguard grouplist` rows for direct-lb groups (authoritative device
 * state), refreshed in load()/reloadState(); empty on old CLIs */
function lbPreview(sid) {
	var plan = lbSlotMap()[sid] || {};
	if (!(plan.slots || []).length)
		return (plan.note) ? '— (%s)'.format(plan.note) : '—';
	var cli = state.LB_GROUPLIST[sid] || [];
	var parts = plan.slots.map(function(s) {
		/* failed-over slot: "declared→live" (member_live, tick #39) */
		var ifc = (s.iface != s.member) ? '%s→%s'.format(s.member, s.iface) : s.iface;
		var txt = '%s %d%% %d/%d'.format(ifc, s.b, s.mark, s.table);
		for (var j = 0; j < cli.length; j++)
			if (cli[j].mark == s.mark && cli[j].device) {
				txt += ' (%s)'.format(cli[j].device);
				break;
			}
		return txt;
	});
	return parts.join(' · ');
}

function groupChoices() {
	var out = [];
	(uci.sections('wanguard', 'group') || []).forEach(function(g) {
		var lbl = g['.name'];
		/* hide the target when it duplicates the group name */
		if (g.type == 'proxy') {
			if (lbl != 'mihomo')
				lbl += ' — mihomo';
		} else if (g.type == 'direct-lb')
			lbl += ' — LB';
		else if (g.iface != lbl)
			lbl += ' — ' + (g.iface || '?');
		out.push([ g['.name'], lbl ]);
	});
	return out;
}

/* group color palette (#42): keys are the CLI-validated UCI values
 * (`wanguard groupset <name> -color <key>` / the ListValue below), hexes
 * from the UI prototypes (designe/). Missing option = no marker (the
 * pre-#42 look). */
var GROUP_COLORS = {
	blue: '#2563EB',
	green: '#22C55E',
	purple: '#7C3AED',
	orange: '#EA580C',
	gray: '#6B7280'
};

/* #53: a group without a color option (and the Unassigned column) gets the
 * neutral palette marker, so every column carries a dot like the prototype;
 * the UCI option stays optional (nothing is written) */
var DEFAULT_GROUP_COLOR = GROUP_COLORS.gray;

/* #53: UI glyphs of the prototype (outline, currentColor) */
var UI_SVG = {
	shield: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2 4 5v6.1c0 5 3.4 9.6 8 10.9 4.6-1.3 8-5.9 8-10.9V5l-8-3Zm0 2.2 6 2.25v4.65c0 3.9-2.5 7.6-6 8.8-3.5-1.2-6-4.9-6-8.8V6.45l6-2.25Z"/><path d="M12 5.6 7.2 7.4v3.7c0 3 1.9 5.9 4.8 7.1V5.6Z" opacity=".55"/></svg>',
	search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
	list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/></svg>',
	plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
	plusCircle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M12 7.5v9M7.5 12h9"/></svg>',
	move: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/></svg>',
	chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>'
};

function uiIcon(name, cls) {
	var el = E('span', { 'class': 'wg-ic' + (cls ? ' ' + cls : '') });
	el.innerHTML = UI_SVG[name] || '';
	return el;
}

function groupColor(name) {
	var g = (uci.sections('wanguard', 'group') || []).filter(function(s) {
		return s['.name'] == name;
	})[0];
	return (g && GROUP_COLORS[g.color]) || '';
}

/* TYPE icons (#43): outline SVG matching the prototype style, one per
 * `wanguard devices` column-5 value. Rendered via innerHTML — static
 * strings from THIS table only, never user data. An unknown/empty type
 * (old 4-column CLI) paints nothing. */
var TYPE_SVG = {
	watch: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="6.5" width="10" height="11" rx="3"/><path d="M9.5 6.5 10 3h4l.5 3.5M9.5 17.5 10 21h4l.5-3.5"/><path d="M12 10.5V13l1.5 1"/></svg>',
	tv: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="12" rx="2"/><path d="M8.5 21h7M12 17v4"/></svg>',
	pc: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="10" rx="1.5"/><path d="M2.5 18.5h19l-1.5-3h-16z"/></svg>',
	printer: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 8V4h10v4"/><rect x="4" y="8" width="16" height="8" rx="1.5"/><path d="M7 14h10v6H7z"/></svg>',
	phone: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="3.5" width="8" height="17" rx="2"/><path d="M11 18h2"/></svg>',
	tablet: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="3.5" width="13" height="17" rx="2"/><path d="M10.5 18h3"/></svg>',
	generic: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M8.5 12h7M12 8.5v7"/></svg>'
};

function typeIcon(type) {
	var t = (type && TYPE_SVG[type]) ? type : '';
	var el = E('span', {
		'class': 'wg-type' + (t ? ' wg-type-' + t : ''),
		'title': t ? _('type: %s').format(t) : ''
	});
	el.innerHTML = TYPE_SVG[t || 'generic'];
	return el;
}

var BOARD_CSS = [
	"/* #53: board look follows the prototype (designe/generated-image (1).png):",
	" * soft gray columns, white raised cards, rounded controls, blue accent.",
	" * Colors are theme-aware: the bootstrap dark mode flips the surfaces. */",
	".wg-col { flex:1 0 14.5em; min-width:14.5em; max-width:22em; background:#f3f4f6;",
	"\tborder:1px solid #e5e7eb; border-radius:10px; display:flex; flex-direction:column; }",
	".wg-col-h { padding:12px 14px 8px; }",
	".wg-col-title { font-weight:600; font-size:1.05em; display:flex; align-items:center; gap:.45em; }",
	".wg-col-sub { font-size:.82em; color:#6b7280; margin-top:.1em; padding-left:1.1em; }",
	".wg-col-chip { font-size:.8em; color:#4b5563; margin-top:.55em; cursor:default; }",
	".wg-cards { padding:4px 10px 10px; display:flex; flex-direction:column; gap:8px; min-height:3.2em; flex:1; }",
	".wg-card { background:#fff; border:1px solid #e5e7eb; box-shadow:0 1px 2px rgba(16,24,40,.06);",
	"\tborder-radius:8px; padding:10px 10px 10px 12px; cursor:pointer; user-select:none; transition:box-shadow .12s, border-color .12s; }",
	".wg-card:hover { border-color:#cbd5e1; box-shadow:0 2px 6px rgba(16,24,40,.10); }",
	".wg-card[draggable=\"true\"] { cursor:grab; }",
	".wg-card.wg-busy { opacity:.5; pointer-events:none; }",
	".wg-card-row { display:flex; gap:.8em; align-items:flex-start; }",
	".wg-card-main { flex:1; min-width:0; }",
	".wg-card .wg-name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }",
	".wg-card .wg-ip { font-size:.82em; color:#6b7280; margin-top:.15em; }",
	".wg-card .wg-status { font-size:.82em; margin-top:.3em; color:#4b5563; }",
	".wg-card-menu { background:none; border:none; cursor:pointer; color:#6b7280; padding:0 .3em; font-size:1.05em; line-height:1.1; border-radius:4px; }",
	".wg-card-menu:hover { color:#111827; background:rgba(128,128,128,.12); }",
	".wg-on { color:#16a34a; }",
	".wg-off { color:#9ca3af; }",
	".wg-card .wg-status.wg-on { color:#374151; }",
	".wg-card .wg-status.wg-on::first-letter { color:#22c55e; }",
	".wg-dot { display:inline-block; width:.65em; height:.65em; border-radius:50%; margin-right:.4em; vertical-align:.05em; }",
	".wg-type { color:#374151; line-height:1; margin-top:.2em; }",
	".wg-type svg { display:inline; vertical-align:-.12em; width:1.2em; height:1.2em; }",
	".wg-card .wg-type svg { width:1.55em; height:1.55em; }",
	".wg-col.wg-drop { outline:2px dashed #2563eb; outline-offset:-3px; background:rgba(37,99,235,.08); }",
	".wg-menu button { display:block; width:100%; margin:.25em 0; }",
	"/* board 3.0: group sidebar + device pane */",
	".wg-board { display:flex; gap:16px; align-items:flex-start; flex-wrap:wrap; overflow:visible; }",
	".wg-side { flex:0 0 17em; background:#f3f4f6; border:1px solid #e5e7eb; border-radius:10px; padding:10px; display:flex; flex-direction:column; gap:6px; }",
	".wg-side-h { font-size:.75em; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:#6b7280; padding:4px 6px; }",
	".wg-gitem { display:flex; align-items:center; gap:8px; padding:8px 10px; border-radius:8px; border:1px solid transparent; cursor:pointer; }",
	".wg-gitem:hover { background:rgba(37,99,235,.06); }",
	".wg-gitem.wg-active { background:#fff; border-color:#2563eb; }",
	".wg-gitem.wg-drop { outline:2px dashed #2563eb; outline-offset:-2px; background:rgba(37,99,235,.10); }",
	".wg-gitem-h { flex:1; min-width:0; }",
	".wg-gitem .wg-col-title { font-size:1em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }",
	".wg-gitem .wg-col-sub { display:none; }",
	".wg-gitem .wg-col-chip { margin-top:.1em; padding-left:1.1em; font-size:.78em; color:#6b7280; }",
	".wg-gcount { font-size:.8em; background:#e5e7eb; border-radius:10px; padding:1px 8px; color:#374151; }",
	".wg-side .wg-newgroup { margin-top:6px; }",
	".wg-side .wg-newgroup-btn { width:100%; border:1px dashed #cbd5e1; border-radius:8px; background:transparent; padding:8px; color:#2563eb; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:.4em; }",
	".wg-pane { flex:1 1 30em; min-width:0; border:1px solid #e5e7eb; border-radius:10px; padding:12px 14px; }",
	".wg-pane-h { display:flex; align-items:center; flex-wrap:wrap; gap:.6em; margin-bottom:10px; }",
	".wg-pane-title { font-weight:600; font-size:1.15em; display:flex; align-items:center; gap:.45em; }",
	".wg-pane-chip { font-size:.8em; background:#eef2ff; color:#3730a3; border-radius:8px; padding:1px 8px; }",
	".wg-pane-meta { font-size:.85em; color:#6b7280; }",
	".wg-pane-tools { margin-left:auto; display:flex; gap:.4em; flex-wrap:wrap; }",
	".wg-selbar { display:flex; align-items:center; gap:.7em; flex-wrap:wrap; background:#1e3a8a; color:#fff; border-radius:8px; padding:6px 12px; margin-bottom:10px; }",
	".wg-selbar .btn { color:#1f2937; }",
	".wg-selbar .wg-selbar-clear { background:transparent; color:#fff; border-color:rgba(255,255,255,.5); }",
	".wg-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(13.5em, 1fr)); gap:8px; padding:0; }",
	".wg-card { position:relative; }",
	".wg-card-check { position:absolute; top:8px; right:30px; margin:0; }",
	".wg-card.wg-picked { outline:2px solid #2563eb; outline-offset:-1px; background:rgba(37,99,235,.05); }",
	".wg-card-group { font-size:.78em; color:#6b7280; }",
	".wg-empty { color:#6b7280; padding:1.5em; text-align:center; grid-column:1/-1; }",
	":root[data-darkmode=\"true\"] .wg-side { background:rgba(255,255,255,.04); border-color:rgba(255,255,255,.10); }",
	":root[data-darkmode=\"true\"] .wg-gitem.wg-active { background:rgba(255,255,255,.06); }",
	":root[data-darkmode=\"true\"] .wg-pane { border-color:rgba(255,255,255,.10); }",
	":root[data-darkmode=\"true\"] .wg-gcount { background:rgba(255,255,255,.12); color:inherit; }",
	"/* #47: toolbar (search, Online-only switch, Board|List, + Add) */",
	".wg-toolbar { display:flex; flex-wrap:wrap; gap:.9em; align-items:center; margin:1.1em 0 1.2em; }",
	".wg-searchbox { flex:1 1 16em; min-width:10em; position:relative; display:flex; align-items:center; }",
	".wg-searchbox > .wg-ic { position:absolute; left:.8em; top:50%; transform:translateY(-50%); display:flex; pointer-events:none; }",
	".wg-searchbox svg { width:1.1em; height:1.1em; color:#6b7280; }",
	".wg-sync { display:inline-flex; align-items:center; gap:.45em; padding:.3em .8em; border-radius:999px; font-size:.9em; font-weight:600; }",
	".wg-sync-dot { width:.55em; height:.55em; border-radius:50%; background:currentColor; }",
	".wg-sync-ok { background:#dcfce7; color:#15803d; }",
	".wg-sync-drift { background:#fee2e2; color:#b91c1c; }",
	".wg-sync-unknown { background:#f3f4f6; color:#6b7280; }",
	":root[data-darkmode=\"true\"] .wg-sync-ok { background:rgba(34,197,94,.15); color:#4ade80; }",
	":root[data-darkmode=\"true\"] .wg-sync-drift { background:rgba(239,68,68,.15); color:#f87171; }",
	".wg-toolbar input.wg-search { width:100%; height:2.5em; box-sizing:border-box; padding:0 .9em 0 2.5em; margin:0;",
	"\tborder:1px solid #d1d5db; border-radius:8px; background:#fff; color:#111827; font-size:.95em; box-shadow:none; }",
	".wg-toolbar input.wg-search:focus { border-color:#2563eb; outline:none; box-shadow:0 0 0 3px rgba(37,99,235,.15); }",
	".wg-switch { display:inline-flex; align-items:center; gap:.6em; cursor:pointer; white-space:nowrap; color:#374151; }",
	".wg-switch input { position:absolute; opacity:0; width:0; height:0; }",
	".wg-switch-track { display:inline-block; width:2.5em; height:1.4em; border-radius:.7em;",
	"\tbackground:#d1d5db; position:relative; transition:background .15s; }",
	".wg-switch-track::after { content:''; position:absolute; top:.15em; left:.15em; width:1.1em; height:1.1em;",
	"\tborder-radius:50%; background:#fff; box-shadow:0 1px 2px rgba(0,0,0,.25); transition:left .15s; }",
	".wg-switch input:checked ~ .wg-switch-track { background:#2563eb; }",
	".wg-switch input:checked ~ .wg-switch-track::after { left:1.25em; }",
	".wg-toolbar .wg-tbtn { display:inline-flex; align-items:center; gap:.5em; height:2.5em; box-sizing:border-box; margin:0;",
	"\tpadding:0 1.1em; border-radius:8px; border:1px solid #d1d5db; background:#fff; color:#374151;",
	"\tfont-weight:500; line-height:1; box-shadow:none; text-transform:none; cursor:pointer; }",
	".wg-toolbar .wg-tbtn:hover { border-color:#9ca3af; background:#f9fafb; }",
	".wg-toolbar .wg-tbtn svg { width:1.05em; height:1.05em; }",
	".wg-toolbar .wg-tbtn-primary { background:#2563eb; border-color:#2563eb; color:#fff; }",
	".wg-toolbar .wg-tbtn-primary:hover { background:#1d4ed8; border-color:#1d4ed8; }",
	".wg-switch input:focus-visible ~ .wg-switch-track { outline:2px solid #4a90d9; outline-offset:1px; }",
	".wg-viewtoggle { display:inline-flex; }",
	".wg-viewtoggle .btn { margin:0; }",
	".wg-viewtoggle .btn + .btn { margin-left:-1px; }",
	".wg-viewtoggle .btn:first-child { border-radius:4px 0 0 4px; }",
	".wg-viewtoggle .btn:last-child { border-radius:0 4px 4px 0; }",
	"/* #47: per-column add + New group tile */",
	".wg-col-add { border-top:1px solid #e5e7eb; text-align:center; padding:6px; }",
	".wg-add-devices { background:none; border:none; color:#2563eb; cursor:pointer; padding:5px 8px; font-weight:500; border-radius:6px; }",
	".wg-add-devices:hover { background:rgba(37,99,235,.08); }",
	".wg-newgroup { flex:0 0 8.5em; min-width:8.5em; max-width:10em; min-height:10.5em; display:flex;",
	"\talign-items:center; justify-content:center; background:transparent; border:1.5px dashed #cbd5e1; }",
	".wg-newgroup-btn { background:none; border:none; color:#2563eb; cursor:pointer; font-weight:500;",
	"\tdisplay:flex; flex-direction:column; align-items:center; gap:.5em; padding:1em; }",
	".wg-newgroup-btn svg { width:1.6em; height:1.6em; }",
	".wg-newgroup-btn:hover { text-decoration:underline; }",
	"/* board 3.0 overrides of the #47 column-era rules */",
	".wg-side .wg-newgroup { flex:none; min-width:0; max-width:none; min-height:0; border:0; background:none; padding:0; margin-top:6px; display:block; }",
	".wg-side .wg-newgroup-btn { width:100%; flex-direction:row; border:1px dashed #cbd5e1; border-radius:8px; padding:8px; }",
	".wg-side .wg-newgroup-btn svg { width:1.15em; height:1.15em; }",
	".wg-pane-tools .wg-add-devices { border:1px solid #d1d5db; background:#fff; color:#2563eb; }",
	".wg-card .wg-card-check { position:absolute; bottom:10px; right:12px; left:auto; top:auto; margin:0; width:auto; height:auto; }",
	".wg-grid .wg-card .wg-card-row { padding-right:4px; }",
	"/* #47: header + footer (#53: shield mark, stacked title, prototype spacing) */",
	".wg-header { display:flex; align-items:center; gap:.9em 1.6em; flex-wrap:wrap; margin:.2em 0 .2em; }",
	".wg-brand { display:flex; align-items:center; gap:.75em; }",
	".wg-logo { width:2.6em; height:2.6em; color:#2563eb; flex:0 0 auto; }",
	".wg-brand h2 { margin:0; font-size:1.6em; line-height:1.15; font-weight:700; }",
	".wg-subtitle { color:#6b7280; display:block; margin-top:.1em; }",
	".wg-header .wg-pill-ok { color:#16a34a; font-weight:500; }",
	".wg-footer { display:flex; justify-content:space-between; align-items:center; gap:1em; flex-wrap:wrap;",
	"\tmargin-top:1.4em; padding-top:1em; border-top:1px solid #e5e7eb; color:#4b5563; font-size:.92em; }",
	".wg-pill .wg-dot { margin-right:.2em; }",
	".wg-pill-ok .wg-dot { background:#22c55e; }",
	".wg-pill-pending .wg-dot { background:#ea580c; }",
	".wg-pill-action { cursor:pointer; } .wg-pill-action:hover { filter:brightness(.95); text-decoration:underline; }",
	".wg-pill-drift .wg-dot { background:#d9534f; }",
	".wg-lease-flash { outline:2px solid #4a90d9; outline-offset:2px; }",
	"/* #53: the lease-add panel is a collapsible strip on the board (opened by",
	" * + Add > Add device and the per-column + Add devices), not a fixture */",
	".wg-lease-panel { display:flex; align-items:center; flex-wrap:wrap; gap:.5em; background:#f8fafc;",
	"\tborder:1px solid #dbe3ee; border-radius:10px; padding:.7em .9em; margin:0 0 1.1em; }",
	".wg-lease-panel.wg-collapsed { display:none; }",
	".wg-lease-panel label { font-weight:500; margin-right:.3em; }",
	".wg-lease-close { margin-left:auto; background:none; border:none; cursor:pointer; color:#6b7280; font-size:1.2em; line-height:1; padding:0 .3em; }",
	".wg-lease-close:hover { color:#111827; }",
	".wg-hint { color:#6b7280; font-size:.88em; text-align:center; margin:1.1em 0 0; display:flex;",
	"\talign-items:center; justify-content:center; gap:.5em; }",
	".wg-hint svg { width:1.15em; height:1.15em; }",
	"/* #53: bootstrap dark mode - same layout, dark surfaces */",
	":root[data-darkmode=\"true\"] .wg-col { background:rgba(255,255,255,.04); border-color:rgba(255,255,255,.10); }",
	":root[data-darkmode=\"true\"] .wg-card { background:rgba(255,255,255,.07); border-color:rgba(255,255,255,.12); box-shadow:none; }",
	":root[data-darkmode=\"true\"] .wg-toolbar input.wg-search, :root[data-darkmode=\"true\"] .wg-toolbar .wg-tbtn:not(.wg-tbtn-primary)",
	"\t{ background:transparent; color:inherit; border-color:rgba(255,255,255,.2); }",
	":root[data-darkmode=\"true\"] .wg-lease-panel { background:rgba(255,255,255,.04); border-color:rgba(255,255,255,.12); }",
	":root[data-darkmode=\"true\"] .wg-type, :root[data-darkmode=\"true\"] .wg-card .wg-status.wg-on, :root[data-darkmode=\"true\"] .wg-switch { color:inherit; }",
	":root[data-darkmode=\"true\"] .wg-col-add, :root[data-darkmode=\"true\"] .wg-footer { border-color:rgba(255,255,255,.10); }",
	"/* #49: Groups & Routes page */",
	".wg-tabs { display:flex; gap:.25em; border-bottom:1px solid rgba(128,128,128,.25); margin:.75em 0; }",
	".wg-tab { background:none; border:none; border-bottom:2px solid transparent; padding:.45em .9em; cursor:pointer; opacity:.6; font-size:1em; }",
	".wg-tab:hover { opacity:.85; }",
	".wg-tab-active { opacity:1; border-bottom-color:#2563eb; font-weight:bold; }",
	".wg-gtoolbar { display:flex; gap:.75em; align-items:center; margin:.5em 0 .75em; }",
	".wg-gtable { width:100%; border-collapse:collapse; margin-bottom:.5em; }",
	".wg-gtable th { text-align:left; font-weight:normal; opacity:.55; font-size:.82em; padding:.4em .75em; border-bottom:1px solid rgba(128,128,128,.25); }",
	".wg-gtable td { padding:.55em .75em; border-bottom:1px solid rgba(128,128,128,.12); vertical-align:middle; }",
	".wg-gname { font-weight:bold; display:inline-flex; align-items:center; gap:.45em; }",
	".wg-chip { display:inline-flex; align-items:center; gap:.35em; padding:.12em .6em; border-radius:1em; font-size:.82em; background:rgba(37,99,235,.10); color:#1d4ed8; white-space:nowrap; cursor:default; }",
	".wg-chip-ic { display:inline-flex; line-height:1; }",
	".wg-chip-ic svg { width:1em; height:1em; }",
	".wg-chip-vpn { background:rgba(124,58,237,.12); color:#6d28d9; }",
	".wg-chip-proxy { background:rgba(234,88,12,.12); color:#c2410c; }",
	".wg-chip-lb { background:rgba(107,114,128,.14); color:#374151; }",
	".wg-slots { font-size:.78em; opacity:.7; margin-top:.2em; line-height:1.45; }",
	".wg-strip { margin-top:1.25em; }",
	".wg-strip-h { display:flex; justify-content:space-between; align-items:center; margin-bottom:.5em; }",
	".wg-strip-h h3 { margin:0; }",
	".wg-rstrip { display:flex; flex-wrap:wrap; gap:.6em; }",
	".wg-rcard { border:1px solid rgba(128,128,128,.3); border-radius:6px; padding:.55em .85em; min-width:11em; background:rgba(128,128,128,.05); }",
	".wg-rcard-title { font-weight:bold; display:flex; align-items:center; gap:.4em; }",
	".wg-rcard-sub { font-size:.78em; opacity:.65; margin-top:.15em; }",
	".wg-rcard-lines { font-size:.78em; opacity:.8; margin-top:.35em; line-height:1.5; }",
	".wg-rcard-sel { cursor:pointer; transition:border-color .12s, box-shadow .12s; }",
	".wg-rcard-sel:hover, .wg-rcard-sel:focus { border-color:#2563eb; outline:none; }",
	".wg-rcard-active { border-color:#2563eb; box-shadow:0 0 0 2px rgba(37,99,235,.18); }",
	".wg-rdetail { margin-top:.75em; border:1px solid rgba(128,128,128,.3); border-radius:8px; padding:.75em 1em; }",
	".wg-rdetail-h { display:flex; justify-content:space-between; align-items:center; margin-bottom:.5em; }",
	".wg-rdetail .wg-rcard { border:0; background:none; padding:0; }",
	".wg-rdetail .wg-rcard-lines { font-size:.9em; }",
	"/* #49: New/Edit group panel */",
	".wg-panel .wg-field { margin:.8em 0; }",
	".wg-panel .wg-field > label { display:block; font-weight:bold; margin-bottom:.3em; }",
	".wg-colors { display:flex; gap:.6em; align-items:center; }",
	".wg-color-opt { display:inline-flex; align-items:center; gap:.3em; cursor:pointer; }",
	".wg-color-opt .wg-dot { width:1em; height:1em; margin:0; }",
	".wg-createroute { margin-top:.3em; }",
	".wg-createroute button { background:none; border:none; color:#2563eb; cursor:pointer; padding:0; }",
	".wg-createroute button:hover { text-decoration:underline; }",
	".wg-devpick { border:1px solid rgba(128,128,128,.25); border-radius:4px; max-height:16em; overflow-y:auto; margin-top:.4em; }",
	".wg-devrow { display:flex; align-items:center; gap:.6em; padding:.35em .6em; cursor:pointer; border-bottom:1px solid rgba(128,128,128,.08); }",
	".wg-devrow:last-child { border-bottom:none; }",
	".wg-devname { flex:1; }",
	".wg-devip { opacity:.6; font-size:.85em; }",
	".wg-weight { width:5em; margin-left:auto; }",
	".wg-plate { display:flex; gap:.4em; align-items:baseline; background:rgba(37,99,235,.08); border:1px solid rgba(37,99,235,.25); border-radius:4px; padding:.5em .75em; margin-top:.8em; font-size:.9em; }",
	".wg-error { color:#c2410c; margin-top:.6em; }",
	".wg-error p { margin:.2em 0; }",
	".wg-empty { opacity:.55; text-align:center; padding:1.2em 0; }",
	".wg-label { opacity:.55; font-size:.82em; margin-left:.4em; }",
	"/* #121: LAN segment chip (board cards + devices table) */",
	".wg-segchip { display:inline-block; margin-left:.5em; padding:0 .45em; border:1px solid #b45309; border-radius:8px; font-size:.72em; color:#b45309; background:rgba(180,83,9,.08); vertical-align:middle; white-space:nowrap; }",
	"/* #48: devices table page */",
	".wg-dtable-wrap { overflow-x:auto; margin:.5em 0; }",
	".wg-dtable { width:100%; border-collapse:collapse; }",
	".wg-dtable th { text-align:left; font-weight:normal; opacity:.55; font-size:.82em; padding:.4em .75em; border-bottom:1px solid rgba(128,128,128,.25); white-space:nowrap; }",
	".wg-dtable td { padding:.55em .75em; border-bottom:1px solid rgba(128,128,128,.12); vertical-align:middle; white-space:nowrap; }",
	".wg-dtable .wg-dcheck { width:2em; }",
	".wg-dtable button.wg-sort { background:none; border:none; cursor:pointer; padding:0; font:inherit; color:inherit; }",
	".wg-dtable button.wg-sort:hover { text-decoration:underline; }",
	".wg-dtable tr[data-mac] { cursor:pointer; }",
	".wg-dtable tr[data-mac]:hover { background:rgba(128,128,128,.06); }",
	".wg-dtable tr.wg-sel { background:rgba(37,99,235,.08); }",
	".wg-devname { margin-left:.35em; }",
	".wg-devgroup { font-weight:bold; }",
	".wg-unassigned { opacity:.5; font-style:italic; }",
	".wg-bulkbar { display:flex; gap:.75em; align-items:center; flex-wrap:wrap; background:rgba(37,99,235,.08); border:1px solid rgba(37,99,235,.25); border-radius:4px; padding:.5em .75em; margin-bottom:.5em; }",
	"/* #48: device drawer (fixed right panel; full-width on phones) */",
	".wg-drawer { position:fixed; top:0; right:0; bottom:0; width:22em; max-width:90vw; background:#f8f8f8; color:#222; border-left:1px solid rgba(128,128,128,.35); box-shadow:-4px 0 12px rgba(0,0,0,.25); padding:1em; overflow-y:auto; z-index:200; }",
	".wg-drawer h3 { margin:0 0 .8em; display:flex; align-items:center; gap:.5em; font-size:1.1em; }",
	".wg-drawer .wg-drawer-close { margin-left:auto; background:none; border:none; cursor:pointer; font-size:1.2em; opacity:.6; padding:0 .2em; color:inherit; }",
	".wg-drawer .wg-drawer-close:hover { opacity:1; }",
	".wg-drawer .wg-field { margin:.8em 0; }",
	".wg-drawer .wg-field > label { display:block; font-weight:bold; margin-bottom:.3em; }",
	".wg-copyrow { display:flex; align-items:center; gap:.5em; flex-wrap:wrap; }",
	".wg-copy { background:none; border:1px solid rgba(128,128,128,.4); border-radius:3px; cursor:pointer; font-size:.78em; padding:.05em .5em; opacity:.7; color:inherit; }",
	".wg-copy:hover { opacity:1; }",
	"/* #50: Diagnostics page */",
	".wg-diag-head { display:flex; justify-content:space-between; align-items:flex-start; gap:1em; flex-wrap:wrap; }",
	".wg-diag-actions { display:flex; gap:.6em; flex-wrap:wrap; flex-shrink:0; }",
	".wg-diag-cards { display:flex; gap:.75em; flex-wrap:wrap; margin:.9em 0; }",
	".wg-dcard { flex:1 1 11em; min-width:10.5em; background:rgba(128,128,128,.06); border:1px solid rgba(128,128,128,.3); border-radius:6px; padding:.65em .85em; }",
	".wg-dcard-bad { border-color:#d9534f; }",
	".wg-dcard-title { font-size:.8em; opacity:.6; margin-bottom:.3em; }",
	".wg-dcard-value { font-weight:bold; display:flex; align-items:center; gap:.45em; }",
	".wg-diag-grid { display:flex; gap:.75em; align-items:flex-start; flex-wrap:wrap; }",
	".wg-diag-col { flex:1 1 24em; min-width:22em; display:flex; flex-direction:column; gap:.75em; }",
	".wg-dpanel { background:rgba(128,128,128,.06); border:1px solid rgba(128,128,128,.3); border-radius:6px; padding:.75em .9em; }",
	".wg-dpanel h3 { margin:0 0 .5em; font-size:1.05em; }",
	".wg-pre { font-family:monospace,monospace; font-size:.82em; background:rgba(128,128,128,.08); border:1px solid rgba(128,128,128,.22); border-radius:4px; padding:.6em; max-height:22em; overflow:auto; white-space:pre; margin:0; }",
	".wg-pre-s { max-height:14em; margin-top:.4em; }",
	".wg-hl { background:rgba(250,204,21,.4); border-radius:2px; }",
	".wg-ev-scroll { max-height:17em; overflow-y:auto; }",
	".wg-ev { display:flex; gap:.6em; align-items:baseline; padding:.32em 0; border-bottom:1px solid rgba(128,128,128,.1); font-size:.9em; }",
	".wg-ev:last-child { border-bottom:none; }",
	".wg-ev-time { opacity:.6; font-variant-numeric:tabular-nums; white-space:nowrap; }",
	".wg-ev-ok { color:#22c55e; }",
	".wg-ev-warn { color:#ea580c; }",
	".wg-ev-error { color:#d9534f; }",
	".wg-drow { display:flex; justify-content:space-between; gap:1em; padding:.35em 0; border-bottom:1px solid rgba(128,128,128,.1); font-size:.92em; }",
	".wg-drow:last-child { border-bottom:none; }",
	".wg-drow-label { opacity:.6; white-space:nowrap; }",
	".wg-drow-val { font-weight:bold; text-align:right; overflow-wrap:anywhere; }",
	".wg-dpill { display:inline-flex; align-items:center; gap:.4em; }",
	".wg-unavail { opacity:.55; font-style:italic; }",
	".wg-adv { margin-top:.7em; }",
	".wg-adv summary { cursor:pointer; opacity:.7; }",
	"@media (max-width:640px) { .wg-drawer { width:100%; max-width:100%; } }"
].join('\n');

/* ---------- parsers ---------- */

/* /tmp/dhcp.leases lines: "expiry mac ip hostname clientid" */
function parseLeases(out) {
	return (out || '').split('\n').map(function(line) {
		var f = line.trim().split(/\s+/);
		if (f.length < 4)
			return null;
		return { mac: f[1].toLowerCase(), ip: f[2], name: f[3] };
	}).filter(function(l) { return l && normalizeMac(l.mac); });
}

function parseDevices(out) {
	/* `wanguard devices` (issue #14): mac<TAB>ip<TAB>name<TAB>online
	 * [<TAB>type since the #43 CLI][<TAB>segment since #121], merged
	 * leases+ARP — includes static-IP clients. type/segment stay '' on
	 * older CLIs (degradation: no icon/chip, current behavior otherwise). */
	return (out || '').split('\n').map(function(line) {
		var f = line.split('\t');
		if (f.length < 4)
			return null;
		return { mac: f[0], ip: (f[1] == '-' ? '' : f[1]), name: (f[2] == '-' ? '' : f[2]), online: (f[3] == '1'), type: (f.length >= 5 && f[4] != '-') ? f[4] : '', segment: (f.length >= 6 && f[5] != '-') ? f[5] : '' };
	}).filter(function(d) { return d && normalizeMac(d.mac); });
}

function parseGrouplist(out) {
	/* `wanguard grouplist` (issue #40): columns are
	 * GROUP TYPE IFACE MARK TABLE DEVICE MEMBERS(count); only the
	 * direct-lb rows are needed (direct/proxy previews are computed
	 * from UCI as before). Degrades to {} on old CLIs (no rows). */
	var rows = {};
	(out || '').split('\n').forEach(function(line) {
		var f = line.trim().split(/\s+/);
		if (f.length < 7 || f[0] == 'GROUP' || f[1] != 'direct-lb')
			return;
		(rows[f[0]] = rows[f[0]] || []).push({
			iface: f[2], mark: parseInt(f[3], 10), table: f[4], device: f[5]
		});
	});
	return rows;
}

/* `wanguard wanstatus` (#6, consumed by the routes strip #49): the FIRST
 * section lists the watched WANs as "WAN DEVICE STATE RTT(s) ANCHORS
 * SINCE" — SINCE may contain a space (`date '+%d.%m %H:%M:%S'`), so a
 * row is 6..7 fields; states carry the /forced suffix. The blank line
 * ends the section — the GROUP table and trailing notes are ignored.
 * Old CLIs without the command degrade to { wan: {} } (cards without
 * liveness). */
function parseWanstatus(out) {
	var wan = {};
	var win = false; /* #25: WINDOW(ms) column (avg/max) on new CLIs */
	(out || '').split('\n').some(function(line) {
		var f = line.trim().split(/\s+/);
		if (!f[0])
			return true; /* blank line = end of the WAN section */
		if (f[0] == 'WAN' && f[1] == 'DEVICE') {
			win = (f[5] == 'WINDOW(ms)');
			return false; /* header row */
		}
		if (f.length < (win ? 7 : 6))
			return false; /* too short — skip */
		wan[f[0]] = {
			device: f[1],
			state: f[2],
			rtt: f[3],
			anchors: f[4],
			window: win ? f[5] : '',
			since: f.slice(win ? 6 : 5).join(' ')
		};
		return false;
	});
	return { wan: wan };
}

function parseStatus(res) {
	if (res && res.stdout) {
		var lines = res.stdout.split('\n').filter(function(l) { return l.trim(); });
		var tail = lines[lines.length - 1] || '';
		var tailIsNft = (tail.indexOf('nft:') === 0);
		state.statusOk = /in-sync/.test(tail);
		state.statusText = tail.replace(/^nft:\s*/, '') || 'unknown';
		state.memberCount = Math.max(0, lines.length - 2 - (tailIsNft ? 1 : 0));
	}
	else {
		state.statusOk = null;
		state.statusText = 'wanguard list unavailable';
	}
}

/* ---------- header (sync pill + counters, issue #46) ---------- */

/* "1 device in 1 group" / "7 devices in 4 groups" (UX pass) */
function countLabel(devs, groups) {
	return '%d %s in %d %s'.format(devs, (devs == 1) ? _('device') : _('devices'),
		groups, (groups == 1) ? _('group') : _('groups'));
}

function updateStatusNode(node) {
	var dot = state.statusOk === true ? '#5cb85c' : (state.statusOk === false ? '#d9534f' : '#999');
	var label;
	if (state.statusCompact) /* #47: overview header pill, counters moved to the footer */
		label = (state.statusOk === true) ? _('Rules synchronized')
			: (state.statusOk === false ? 'DRIFT: %s'.format(state.statusText) : state.statusText);
	else
		label = '%s · %s'.format(
			countLabel(state.memberCount, (uci.sections('wanguard', 'group') || []).length),
			(state.statusOk === true) ? _('rules in sync')
				: (state.statusOk === false ? _('rules out of sync (%s) - apply to fix').format(state.statusText)
					: state.statusText));
	node.innerHTML = '';
	if (state.statusCompact) { /* #53: prototype pill */
		var kind = state.statusOk === true ? 'ok' : (state.statusOk === false ? 'drift' : 'unknown');
		node.appendChild(E('span', { 'class': 'wg-sync wg-sync-' + kind }, [
			E('span', { 'class': 'wg-sync-dot' }), label
		]));
		return;
	}
	node.appendChild(E('span', { 'style': 'font-weight:bold' }, [
		E('span', { 'style': 'color:%s'.format(dot) }, '● '), label
	]));
}

function refreshStatus(node) {
	return callWanguard('/usr/bin/wanguard', [ 'list' ]).then(function(res) {
		parseStatus(res);
		if (node)
			updateStatusNode(node);
	});
}

/* full page load: UCI + leases + status + ifaces + devices + grouplist +
 * wanstatus (the call set of the monolith's load() + the #49 addition;
 * every consumer page uses this one loader — no new RPC surface vs.
 * #46's "ACL unchanged" rule: wanstatus is the same /usr/bin/wanguard
 * exec the ACL already grants) */
function load() {
	return Promise.all([
		uci.load('wanguard'),
		callLeaseFile('/tmp/dhcp.leases').catch(function() { return ''; }),
		callWanguard('/usr/bin/wanguard', [ 'list' ]).catch(function() { return null; }),
		callIfaceDump().catch(function() { return null; }),
		callWanguard('/usr/bin/wanguard', [ 'devices' ]).catch(function() { return null; }),
		callWanguard('/usr/bin/wanguard', [ 'grouplist' ]).catch(function() { return null; }),
		callWanguard('/usr/bin/wanguard', [ 'wanstatus' ]).catch(function() { return null; }),
		/* #158: mihomo liveness for the routes strip (same source as Diagnostics) */
		callWanguard('/usr/bin/wanguard', [ 'diag', 'health' ]).catch(function() { return null; })
	]).then(function(data) {
		var hh = parseDiagHealth((data[7] && data[7].stdout) || '');
		state.mihomoSvc = hh ? hh.mihomo : null;
		state.leases = parseLeases(data[1] || '');

		parseStatus(data[2]);

		/* `wanguard devices` (issue #14): merged leases+ARP — includes
		 * static-IP clients. Degrade to leases-only while the CLI on the
		 * router is older. */
		var inv = parseDevices((data[4] && data[4].stdout) || '');
		if (!inv.length)
			inv = state.leases.map(function(l) {
				return { mac: l.mac, ip: l.ip, name: (l.name && l.name != '*' && l.name != '-') ? l.name : '', online: false };
			});
		state.inventory = inv;

		/* netifd interfaces: `ifaces` = up-only names for the route/group
		 * pickers (#46 behavior); `allIfaces` = every dump iface with
		 * up/proto for the routes strip (#49). Degrade gracefully when
		 * ubus/ACL is unavailable. */
		var dump = data[3];
		state.ifaces = [];
		state.allIfaces = [];
		state.ifaceProto = {};
		if (dump && dump.interface) {
			dump.interface.forEach(function(i) {
				if (!i || !i.interface)
					return;
				state.ifaceProto[i.interface] = i.proto || '';
				state.allIfaces.push({ name: i.interface, up: !!i.up, proto: i.proto || '',
					/* #158: an egress owns a default route; LAN segments do not */
					defroute: (i.route || []).some(function(r) { return r && r.target == '0.0.0.0' && r.mask == 0; }) });
				if (i.up)
					state.ifaces.push(i.interface);
			});
			state.ifaces.sort();
			state.allIfaces.sort(function(a, b) { return a.name.localeCompare(b.name); });
		}

		/* `wanguard grouplist` (#40): authoritative device state for
		 * direct-lb slots; empty on CLIs without direct-lb support */
		state.LB_GROUPLIST = parseGrouplist((data[5] && data[5].stdout) || '');

		/* `wanguard wanstatus` (#6/#49): watched-WAN liveness for the
		 * routes strip; { wan: {} } on old CLIs (degradation) */
		state.wanstatus = parseWanstatus((data[6] && data[6].stdout) || '');
	});
}

/* re-read UCI + inventory + status from the router and rebuild the board */
function reloadState() {
	return Promise.all([
		uci.load('wanguard'),
		callWanguard('/usr/bin/wanguard', [ 'devices' ]).then(function(res) {
			var inv = parseDevices((res && res.stdout) || '');
			if (inv.length)
				state.inventory = inv;
		}).catch(function() {}),
		callWanguard('/usr/bin/wanguard', [ 'grouplist' ]).then(function(res) {
			state.LB_GROUPLIST = parseGrouplist((res && res.stdout) || '');
		}).catch(function() {}),
		refreshStatus(state.statusNode)
	]).then(function() {
		rebuildBoard();
		updateBoardFooter();
	});
}

/* ---------- board helpers (issue #14) ---------- */

function findMember(mac) {
	var out = null;
	(uci.sections('wanguard', 'member') || []).some(function(mm) {
		if (normalizeMac(mm.mac) == mac) {
			out = { sid: mm['.name'], group: mm.group || '',
				segment: mm.segment || '', ip: mm.ip || '' }; /* #121 */
			return true;
		}
		return false;
	});
	return out;
}

function inventoryOf(mac) {
	var out = null;
	(state.inventory || []).some(function(d) {
		if (d.mac == mac) {
			out = d;
			return true;
		}
		return false;
	});
	return out;
}

function macLabel(mac) {
	var mm = findMember(mac);
	if (mm) {
		var nm = uci.get('wanguard', mm.sid, 'name');
		if (nm)
			return nm;
	}
	var d = inventoryOf(mac);
	return (d && (d.name || d.ip)) || mac;
}

function boardGroups() {
	/* columns: direct groups alphabetically, then proxy, then Unclassified.
	 * #42: `label` keeps the technical "name — target" form (golden),
	 * `title` prefers the UCI display label; color/descr decorate the
	 * column header (dot + tooltip). */
	var gs = (uci.sections('wanguard', 'group') || []).map(function(g) {
		return { name: g['.name'], type: g.type || 'direct', iface: g.iface || '',
			metaLabel: g.label || '', color: GROUP_COLORS[g.color] || '', descr: g.description || '' };
	});
	var dirs = gs.filter(function(g) { return g.type != 'proxy'; })
		.sort(function(a, b) { return a.name.localeCompare(b.name); });
	var prox = gs.filter(function(g) { return g.type == 'proxy'; });
	return dirs.concat(prox).map(function(g) {
		/* hide the target when it duplicates the group name */
		var lbl = g.name;
		if (g.type == 'proxy') {
			if (g.name != 'mihomo')
				lbl += ' — mihomo';
		} else if (g.type == 'direct-lb')
			lbl += ' — LB';
		else if (g.iface != g.name)
			lbl += ' — ' + (g.iface || '?');
		return { name: g.name, type: g.type, iface: g.iface, label: lbl, title: g.metaLabel || lbl,
			color: g.color, descr: g.descr };
	});
}

function dndEnabled() {
	return state.statusOk !== false && !state.busy;
}

function buildCard(it, inGroup) {
	var el = E('div', {
		'class': 'wg-card',
		'data-mac': it.mac,
		'draggable': dndEnabled() ? 'true' : 'false',
		'title': it.mac + ' — ' + (inGroup
			? _('Drag to move, click for the menu')
			: _('Drag into a group to add, click for the menu'))
	}, [
		E('div', { 'class': 'wg-card-row' }, [
			it.type ? typeIcon(it.type) : E([]), /* #43: board icon */
			E('div', { 'class': 'wg-card-main' }, [
				E('div', { 'class': 'wg-name' }, [
					it.name || it.ip || it.mac,
					it.segment ? segChip(it.segment) : E([]) /* #121 */
				]),
				E('div', { 'class': 'wg-ip' }, [ it.ip || '—' ]),
				E('div', { 'class': 'wg-status ' + (it.online ? 'wg-on' : 'wg-off') },
					[ (it.online ? '● ' : '○ ') + (it.online ? _('Online') : _('Offline')) ])
			]),
			E('button', {
				'class': 'wg-card-menu',
				'title': _('Move to another group'),
				'aria-label': _('Move to another group'),
				'click': function(ev) {
					if (ev && ev.stopPropagation)
						ev.stopPropagation();
					if (!state.busy)
						showCardMenu(it.mac, inGroup);
				}
			}, [ '⋯' ])
		])
	]);

	el.addEventListener('dragstart', function(ev) {
		if (!dndEnabled()) {
			ev.preventDefault();
			return;
		}
		ev.dataTransfer.setData('text/plain', dragPayload(it.mac));
		ev.dataTransfer.effectAllowed = 'move';
	});
	el.addEventListener('dragend', function() {
		clearDropHl();
	});
	var sel = !!(state.boardSel && state.boardSel[it.mac]);
	if (sel)
		el.classList.add('wg-picked');
	var cb = E('input', {
		'type': 'checkbox',
		'class': 'wg-card-check',
		'title': _('Select for a bulk move'),
		'aria-label': _('Select %s').format(it.name || it.ip || it.mac)
	});
	cb.checked = sel;
	cb.addEventListener('click', function(ev) {
		if (ev && ev.stopPropagation)
			ev.stopPropagation();
	});
	cb.addEventListener('change', function(ev) {
		toggleBoardSel(it.mac, !!ev.target.checked);
	});
	el.appendChild(cb);
	el.addEventListener('click', function(ev) {
		if (ev && (ev.shiftKey || ev.ctrlKey || ev.metaKey)) {
			toggleBoardSel(it.mac);
			return;
		}
		if (!state.busy)
			showCardMenu(it.mac, inGroup);
	});
	return el;
}

function clearDropHl() {
	document.querySelectorAll('.wg-drop').forEach(function(n) {
		n.classList.remove('wg-drop');
	});
}

/* column counter: "7" — or "5/7" when offline devices are hidden */
function colCount(visible, total) {
	return (visible == total) ? String(total) : '%d/%d'.format(visible, total);
}

function hideOfflineMode() {
	try {
		return localStorage.getItem('wanguard-hide-offline') == '1';
	}
	catch (e) {
		return false;
	}
}

/* ---------- board 2.0 helpers (#47) ---------- */

/* toolbar search: substring over name/IP/MAC, case-insensitive; q
 * defaults to the board filter (state.filter), the group panel passes
 * its own device-search value (#49) */
function deviceMatches(it, q) {
	q = (q == null) ? state.filter : String(q);
	q = q.toLowerCase().replace(/^\s+|\s+$/g, '');
	if (!q)
		return true;
	return (it.name || '').toLowerCase().indexOf(q) !== -1 ||
		(it.ip || '').toLowerCase().indexOf(q) !== -1 ||
		(it.mac || '').toLowerCase().indexOf(q) !== -1;
}

function setFilter(q) {
	state.filter = (q == null) ? '' : String(q);
}

/* column route chip: "iface · WAN" / "iface · VPN" / "Proxy" /
 * direct-lb: "wan1+wan2 · LB". Degrades to UCI-only (WAN) when the
 * netifd dump is unavailable (no VPN detection). title keeps the full
 * allocation preview so the board stays clean without losing it. */
function routeChip(g) {
	if (g.type == 'proxy')
		return { text: _('Proxy'), title: allocPreview(g.name) };
	if (g.type == 'direct-lb') {
		var mem = lbMembers(g.name);
		return {
			text: (mem.length ? mem.join('+') : (g.iface || 'lb')) + ' · ' + _('LB'),
			title: allocPreview(g.name)
		};
	}
	var proto = state.ifaceProto[g.iface] || '';
	return {
		text: (g.iface || '?') + ' · ' + (proto == 'wireguard' ? 'VPN' : 'WAN'),
		title: allocPreview(g.name)
	};
}

/* pending staged-UCI changes (honest footer pill, #47): LuCI stages
 * client-side, uci.changes() is the same source the "Unsaved Changes"
 * badge uses; 0 when the API is unavailable (degraded/old LuCI) */
/* #170: real LuCI uci.changes() is an rpc (Promise of { conf: [...] }),
 * not an array - the pill read 0 forever. Count = client-side staged
 * (uci.state, not yet saved) + the server-side delta (saved, not applied),
 * the latter fetched async and cached; a sync array (old API / harness)
 * is still read directly. */
var pendingFetch = { busy: false, at: 0 };
function localPendingCount() {
	var st = uci.state || {};
	var n = 0;
	[ 'creates', 'deletes' ].forEach(function(k) {
		n += Object.keys((st[k] || {}).wanguard || {}).length;
	});
	var ch = (st.changes || {}).wanguard || {};
	Object.keys(ch).forEach(function(sid) { n += Object.keys(ch[sid] || {}).length; });
	return n;
}
function pendingCount() {
	try {
		if (typeof uci.changes == 'function') {
			var now = Date.now();
			if (!pendingFetch.busy && now - pendingFetch.at > 3000) {
				var c = uci.changes('wanguard');
				if (c && typeof c.then == 'function') {
					pendingFetch.busy = true;
					c.then(function(res) {
						var prev = state.serverPending;
						state.serverPending = ((res && res.wanguard) || []).length;
						pendingFetch.busy = false;
						pendingFetch.at = Date.now();
						if (state.serverPending !== prev)
							updateBoardFooter();
					}, function() { pendingFetch.busy = false; pendingFetch.at = Date.now(); });
				}
				else
					return (c && c.length) ? c.length : 0;
			}
			return localPendingCount() + (state.serverPending || 0);
		}
	}
	catch (e) {}
	return 0;
}

/* footer bar: "N devices · M groups" + pending pill (#47); global
 * totals (the column counters are the filtered ones). DRIFT keeps
 * the pill red and honest. */
function buildBoardFooter() {
	var node = E('div', { 'class': 'wg-footer' });
	state.footerNode = node;
	updateBoardFooter();
	return node;
}

function updateBoardFooter() {
	var node = state.footerNode;
	if (!node)
		return;
	var pend = pendingCount();
	var drift = (state.statusOk === false);
	var pill = drift
		? { cls: 'wg-pill wg-pill-drift', label: _('DRIFT — read-only') }
		: (pend > 0
			? { cls: 'wg-pill wg-pill-pending',
				label: '%d pending change(s) — Save & Apply'.format(pend) }
			: { cls: 'wg-pill wg-pill-ok', label: _('No pending changes') });
	node.innerHTML = '';
	/* #159: the Groups page table already counts - footer = pill only */
	if (!state.footerNoCounts)
	node.appendChild(E('span', { 'class': 'wg-footer-counts' }, [
		'%d %s · %d %s'.format(state.memberCount, _('devices'),
			(uci.sections('wanguard', 'group') || []).length, _('groups'))
	]));
	var host = state.saveHost;
	var clickable = (!drift && pend > 0 && host && host.handleSaveApply);
	node.appendChild(E('span', { 'class': pill.cls + (clickable ? ' wg-pill-action' : ''),
		'title': drift ? state.statusText : '',
		'role': clickable ? 'button' : null,
		/* #159: the pill IS the Save & Apply (no second button needed) */
		'click': clickable ? function() {
			/* local staged edits must reach the server delta before apply */
			Promise.resolve(localPendingCount() ? uci.save() : null).then(function() {
				return host.handleSaveApply(null, 'apply');
			}).then(function() {
				state.serverPending = 0;
				pendingFetch.at = 0;
				updateBoardFooter();
			});
		} : null }, [
		E('span', { 'class': 'wg-dot' }, []), ' ', pill.label
	]));
}

/* focus the lease-add panel with a group preselected (#47); the
 * Unassigned column and the toolbar menu pass '' = just focus */
function leaseFocus(group) {
	var panel = state.leasePanel;
	if (!panel)
		return;
	/* #53: the board's panel is collapsed until asked for */
	panel.classList.remove('wg-collapsed');
	if (typeof panel.scrollIntoView == 'function') {
		try { panel.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
	}
	var sel = null;
	(function walk(n) {
		if (sel || !n || !n.children)
			return;
		n.children.forEach(function(c) {
			if (!sel && c.attrs && c.attrs['data-wg'] == 'lease-group')
				sel = c;
			walk(c);
		});
	})(panel);
	if (sel && group)
		sel.value = group;
	panel.classList.add('wg-lease-flash');
	if (typeof setTimeout == 'function')
		setTimeout(function() { panel.classList.remove('wg-lease-flash'); }, 1600);
}

/* Board 3.0: group sidebar + one device pane. The sidebar lists
 * every group (dot, title, route chip, counter) plus Unassigned; a
 * click opens that group in the pane, a drop moves the dragged
 * device(s) there. The pane shows only the active group's devices
 * (or, while the toolbar search is non-empty, the matches of ALL
 * groups). Cards carry a checkbox: the selection drags as one
 * payload and moves through the "Move to" bar with ONE save+apply.
 * Moved devices leave the pane, the pane stays on the group. */

function activeGroupKey() {
	var keys = boardGroups().map(function(g) { return g.name; });
	keys.push('');
	var k = state.activeGroup;
	if (k == null) {
		try { k = localStorage.getItem('wanguard-active-group'); } catch (e) { k = null; }
	}
	if (k == null || keys.indexOf(k) === -1)
		k = keys[0];
	state.activeGroup = k;
	return k;
}

function selectGroup(key) {
	state.activeGroup = key || '';
	state.boardSel = {};
	try { localStorage.setItem('wanguard-active-group', state.activeGroup); } catch (e) {}
	rebuildBoard();
}

function boardSelMacs() {
	return Object.keys(state.boardSel || {});
}

function toggleBoardSel(mac, on) {
	if (!state.boardSel)
		state.boardSel = {};
	if (on == null)
		on = !state.boardSel[mac];
	if (on)
		state.boardSel[mac] = 1;
	else
		delete state.boardSel[mac];
	rebuildBoard();
}

/* items of one group ('' = Unassigned), sorted online-first then name */
function groupItems(key) {
	var sorter = function(a, b) {
		return (a.online == b.online)
			? (a.name || a.mac).localeCompare(b.name || b.mac)
			: (a.online ? -1 : 1);
	};
	if (!key) {
		var known = knownMacMap();
		return (state.inventory || []).filter(function(d) { return !known[d.mac]; })
			.map(function(d) {
				return { mac: d.mac, name: d.name || '', ip: d.ip || '', online: !!d.online,
					type: d.type || '', segment: '', group: '' };
			}).sort(sorter);
	}
	return (uci.sections('wanguard', 'member') || [])
		.filter(function(mm) { return (mm.group || '') == key; })
		.map(function(mm) {
			var mac = normalizeMac(mm.mac) || mm.mac;
			var d = inventoryOf(mac) || {};
			return {
				mac: mac,
				name: mm.name || d.name || '',
				ip: d.ip || '',
				online: !!d.online,
				type: d.type || '',
				segment: mm.segment || '', /* #121 */
				group: key
			};
		}).sort(sorter);
}

function visibleItems(items) {
	if (hideOfflineMode())
		items = items.filter(function(it) { return it.online; });
	return items.filter(function(it) { return deviceMatches(it); });
}

/* move several devices at once: one save+apply, then reload; the pane
 * stays on its group so the moved cards simply leave it. A single mac
 * keeps the classic applyMove path (incl. its unregister confirm). */
function moveMany(macs, target) {
	if (state.busy)
		return;
	macs = (macs || []).map(function(m) { return normalizeMac(m) || m; }).filter(function(m) { return !!m; });
	if (macs.length == 1) {
		state.boardSel = {};
		return applyMove(macs[0], target);
	}
	if (state.statusOk === false) {
		ui.addNotification(null, E('p', {}, _('State is DRIFT — moves are disabled until the router re-syncs.')), 'error');
		return;
	}
	macs = macs.filter(function(mac) {
		var mm = findMember(mac);
		return (mm ? (mm.group || '') : '') != target;
	});
	if (!macs.length) {
		state.boardSel = {};
		rebuildBoard();
		return;
	}

	var go = function() {
		macs.forEach(function(mac) { stageAssign(mac, target); });
		state.busy = true;
		return uci.save().then(function() {
			return uci.apply(5);
		}).then(function() {
			return applyNow();
		}).then(function() {
			state.busy = false;
			state.boardSel = {};
			return reloadState();
		}).catch(function(e) {
			state.busy = false;
			ui.addNotification(null, E('p', {}, _('Moving %d devices failed — the change is rolled back (%s).').format(macs.length, (e && e.message) || 'error')), 'error');
			return reloadState();
		}).then(function() {
			return ui.changes.init();
		});
	};

	if (!target) {
		ui.showModal(_('Unassign devices'), E('div', { 'style': 'max-width:32em' }, [
			E('p', {}, _('Unassign %d device(s)? They fall back to the main routing table.').format(macs.length)),
			E('div', { 'style': 'display:flex; gap:.5em; justify-content:flex-end; margin-top:1em' }, [
				E('button', {
					'class': 'btn cbi-button',
					'click': ui.createHandlerFn(null, function() { ui.hideModal(); })
				}, [ _('Cancel') ]),
				E('button', {
					'class': 'btn cbi-button cbi-button-negative important',
					'click': ui.createHandlerFn(null, function() { ui.hideModal(); return go(); })
				}, [ _('Unassign') ])
			])
		]));
		return;
	}
	return go();
}

/* "Move to" for the current selection: one button per group */
function showSelMenu() {
	var macs = boardSelMacs();
	if (!macs.length)
		return;
	var menu = E('div', { 'class': 'wg-menu' });
	boardGroups().forEach(function(g) {
		menu.appendChild(E('button', {
			'class': 'btn cbi-button',
			'click': ui.createHandlerFn(null, function() {
				ui.hideModal();
				return moveMany(macs, g.name);
			})
		}, [ _('Move to %s').format(g.title || g.label) ]));
	});
	menu.appendChild(E('button', {
		'class': 'btn cbi-button cbi-button-negative',
		'click': ui.createHandlerFn(null, function() {
			ui.hideModal();
			return moveMany(macs, '');
		})
	}, [ _('Unassign') ]));
	menu.appendChild(E('div', { 'class': 'button-row', 'style': 'margin-top:.75em; text-align:right' }, [
		E('button', {
			'class': 'btn cbi-button',
			'click': ui.createHandlerFn(null, function() { ui.hideModal(); })
		}, [ _('Close') ])
	]));
	ui.showModal(_('Move %d selected device(s)').format(macs.length), menu);
}

/* drag payload: the whole selection when the dragged card is part of
 * it, else just that card; comma-joined in text/plain */
function dragPayload(mac) {
	var sel = boardSelMacs();
	return (sel.indexOf(mac) !== -1) ? sel.join(',') : mac;
}

function payloadMacs(s) {
	return String(s || '').split(',').map(function(m) {
		return normalizeMac(m);
	}).filter(function(m) { return !!m; });
}

function buildBoard() {
	var root = E('div', {});

	if (state.statusOk === false)
		root.appendChild(E('div', {
			'class': 'alert-message warning',
			'style': 'margin-bottom:1em'
		}, [ _('State is DRIFT — the board is read-only until the router re-syncs (keepalive repairs this automatically within ~10 s).') ]));

	if (!state.boardSel)
		state.boardSel = {};
	var active = activeGroupKey();
	var searching = !!String(state.filter || '').replace(/^\s+|\s+$/g, '');

	var side = E('div', { 'class': 'wg-side' }, [
		E('div', { 'class': 'wg-side-h' }, [ _('Groups') ])
	]);

	var mkItem = function(key, title, total, vis, chip, color, descr) {
		var headAttrs = { 'class': 'wg-gitem-h' };
		if (descr) /* #42: the description is the tooltip */
			headAttrs['title'] = descr;
		var item = E('div', {
			'class': 'wg-gitem' + (key === active && !searching ? ' wg-active' : ''),
			'data-group': key,
			'role': 'button',
			'tabindex': '0'
		}, [
			E('div', headAttrs, [
				E('div', { 'class': 'wg-col-title' }, [
					E('span', { 'class': 'wg-dot', 'style': 'background:%s'.format(color || DEFAULT_GROUP_COLOR) }, []),
					title
				]),
				E('div', { 'class': 'wg-col-sub' }, [
					'%s %s'.format(colCount(vis, total), total == 1 ? _('device') : _('devices'))
				]),
				chip ? E('div', { 'class': 'wg-col-chip', 'title': chip.title || '' }, [ chip.text ]) : E([])
			]),
			E('span', { 'class': 'wg-gcount' }, [ String(vis) ])
		]);
		item.addEventListener('click', function() { selectGroup(key); });
		item.addEventListener('keydown', function(ev) {
			if (ev.key == 'Enter' || ev.key == ' ') {
				if (ev.preventDefault) ev.preventDefault();
				selectGroup(key);
			}
		});
		item.addEventListener('dragover', function(ev) {
			if (!dndEnabled())
				return;
			ev.preventDefault();
			ev.dataTransfer.dropEffect = 'move';
			item.classList.add('wg-drop');
		});
		item.addEventListener('dragleave', function(ev) {
			if (ev.target === item)
				item.classList.remove('wg-drop');
		});
		item.addEventListener('drop', function(ev) {
			ev.preventDefault();
			item.classList.remove('wg-drop');
			var macs = payloadMacs(ev.dataTransfer.getData('text/plain'));
			if (macs.length)
				return moveMany(macs, key);
		});
		return item;
	};

	var groups = boardGroups();
	var paneGroup = null;
	groups.forEach(function(g) {
		var items = groupItems(g.name);
		var vis = visibleItems(items);
		side.appendChild(mkItem(g.name, g.title, items.length, vis.length, routeChip(g), g.color, g.descr));
		if (g.name === active)
			paneGroup = { key: g.name, title: g.title, chip: routeChip(g), color: g.color, items: items, vis: vis };
	});
	var uall = groupItems('');
	var uvis = visibleItems(uall);
	side.appendChild(mkItem('', _('Unassigned'), uall.length, uvis.length, null, '', ''));
	if (active === '')
		paneGroup = { key: '', title: _('Unassigned'), chip: { text: _('main routing table') }, color: '', items: uall, vis: uvis };

	/* New group tile (#47): dashed shortcut to Groups & Routes */
	side.appendChild(E('div', { 'class': 'wg-newgroup' }, [
		E('button', {
			'class': 'wg-newgroup-btn',
			'title': _('Create and decorate groups on the Groups & Routes page'),
			'click': function() {
				var u = (typeof L != 'undefined' && L.url) ? L.url('admin/network/wanguard/groups') : '';
				if (u && typeof location != 'undefined')
					location.href = u;
			}
		}, [ uiIcon('plusCircle'), _('New group') ])
	]));

	/* pane content: the active group, or search matches over all groups */
	var cards, head;
	var gtitle = {};
	groups.forEach(function(g) { gtitle[g.name] = g.title; });
	if (searching) {
		var all = [];
		groups.forEach(function(g) { all = all.concat(groupItems(g.name)); });
		all = visibleItems(all.concat(uall));
		cards = all;
		head = E('div', { 'class': 'wg-pane-h' }, [
			E('div', { 'class': 'wg-pane-title' }, [ _('Search results') ]),
			E('span', { 'class': 'wg-pane-meta' }, [ _('%d device(s) in all groups').format(all.length) ])
		]);
	} else {
		cards = paneGroup.vis;
		var online = paneGroup.items.filter(function(it) { return it.online; }).length;
		var selAll = E('button', {
			'class': 'btn cbi-button wg-tbtn',
			'click': function() {
				var allSel = cards.length && cards.every(function(it) { return state.boardSel[it.mac]; });
				state.boardSel = {};
				if (!allSel)
					cards.forEach(function(it) { state.boardSel[it.mac] = 1; });
				rebuildBoard();
			}
		}, [ _('Select all') ]);
		var tools = [ selAll,
			E('button', {
				'class': 'btn cbi-button wg-tbtn wg-add-devices',
				'title': _('Pick a DHCP lease for this group'),
				'click': function() { leaseFocus(paneGroup.key || ''); }
			}, [ '+ ' + _('Add devices') ]) ];
		if (paneGroup.key)
			tools.push(E('button', {
				'class': 'btn cbi-button wg-tbtn',
				'click': function() {
					/* #159: straight to this group's editor, not the list */
					var u = (typeof L != 'undefined' && L.url) ? L.url('admin/network/wanguard/groups') + '#edit=' + encodeURIComponent(paneGroup.key) : '';
					if (u && typeof location != 'undefined')
						location.href = u;
				}
			}, [ _('Group settings') ]));
		head = E('div', { 'class': 'wg-pane-h' }, [
			E('div', { 'class': 'wg-pane-title' }, [
				E('span', { 'class': 'wg-dot', 'style': 'background:%s'.format(paneGroup.color || DEFAULT_GROUP_COLOR) }, []),
				paneGroup.title
			]),
			paneGroup.chip ? E('span', { 'class': 'wg-pane-chip', 'title': paneGroup.chip.title || '' }, [ paneGroup.chip.text ]) : E([]),
			E('span', { 'class': 'wg-pane-meta' }, [
				'%d %s · %d %s'.format(paneGroup.items.length,
					paneGroup.items.length == 1 ? _('device') : _('devices'), online, _('online'))
			]),
			E('div', { 'class': 'wg-pane-tools' }, tools)
		]);
	}

	/* drop stale selections (moved away / filtered out) */
	var shown = {};
	cards.forEach(function(it) { shown[it.mac] = 1; });
	Object.keys(state.boardSel).forEach(function(m) {
		if (!shown[m])
			delete state.boardSel[m];
	});
	var nsel = boardSelMacs().length;

	var pane = E('div', { 'class': 'wg-pane', 'data-group': searching ? '*' : paneGroup.key }, [ head ]);
	if (nsel)
		pane.appendChild(E('div', { 'class': 'wg-selbar' }, [
			E('b', {}, [ '%d %s'.format(nsel, _('selected')) ]),
			E('span', {}, [ _('drag to a group on the left, or') ]),
			E('button', {
				'class': 'btn cbi-button wg-selbar-move',
				'click': function() { if (!state.busy) showSelMenu(); }
			}, [ _('Move to') + ' \u25be' ]),
			E('button', {
				'class': 'btn cbi-button wg-selbar-clear',
				'click': function() { state.boardSel = {}; rebuildBoard(); }
			}, [ _('Clear') ])
		]));

	pane.appendChild(E('div', { 'class': 'wg-cards wg-grid' },
		cards.length ? cards.map(function(it) {
			var c = buildCard(it, !!it.group);
			if (searching && it.group !== undefined)
				c.children[0].children[1].appendChild(E('div', { 'class': 'wg-card-group' },
					[ it.group ? (gtitle[it.group] || it.group) : _('Unassigned') ]));
			return c;
		}) : [ E('div', { 'class': 'wg-empty' }, [
			searching ? _('No devices match the search.') : _('No devices in this group yet.')
		]) ]));

	root.appendChild(E('div', { 'class': 'wg-board' }, [ side, pane ]));
	return root;
}

function rebuildBoard() {
	if (!state.boardWrap || state.boardWrap.style.display == 'none')
		return;
	state.boardWrap.innerHTML = '';
	state.boardWrap.appendChild(buildBoard());
}

function markBusy(mac, on) {
	var n = document.querySelector('.wg-card[data-mac="%s"]'.format(mac));
	if (n)
		n.classList[on ? 'add' : 'remove']('wg-busy');
}

/* Move/add/remove a device via drag-drop or the card menu: silent apply
 * (no modal), spinner on the card, error -> toast + bounce-back through
 * a full rebuild from reloaded UCI. */
function applyMove(mac, target) {
	if (state.busy)
		return;
	if (state.statusOk === false) {
		ui.addNotification(null, E('p', {}, _('State is DRIFT — moves are disabled until the router re-syncs.')), 'error');
		return;
	}

	var mm = findMember(mac);
	var cur = mm ? mm.group : '';

	if (cur === target)
		return; /* same-column drop or unclassified -> unclassified */

	var label = macLabel(mac);

	if (!target) {
		/* drop into Unclassified = unregister, needs confirmation */
		ui.showModal(_('Remove device'), E('div', { 'style': 'max-width:32em' }, [
			E('p', {}, _('Remove %s from all groups? The device falls back to the main routing table.').format(label)),
			E('div', { 'style': 'display:flex; gap:.5em; justify-content:flex-end; margin-top:1em' }, [
				E('button', {
					'class': 'btn cbi-button',
					'click': ui.createHandlerFn(null, function() { ui.hideModal(); })
				}, [ _('Cancel') ]),
				E('button', {
					'class': 'btn cbi-button cbi-button-negative important',
					'click': ui.createHandlerFn(null, function() { ui.hideModal(); doApply(mac, ''); })
				}, [ _('Remove') ])
			])
		]));
		return;
	}

	return doApply(mac, target);
}

/* Stage-only assignment (#48, mechanical extraction from doApply):
 * add/move/remove the member section in client-side UCI — never
 * saves/applies. Shared by the board's silent moves (doApply), the
 * devices-table drawer and the bulk bar. Returns 'add' | 'move' |
 * 'remove' | '' (nothing to do). */
function stageAssign(mac, target) {
	var mm = findMember(mac);

	if (target) {
		if (mm) {
			uci.set('wanguard', mm.sid, 'group', target);
			return 'move';
		}
		var nm = macLabel(mac);
		if (nm == mac)
			nm = 'dev-' + mac.replace(/:/g, '').slice(-6);
		uci.add('wanguard', 'member');
		uci.set('wanguard', '@member[-1]', 'name', nm);
		uci.set('wanguard', '@member[-1]', 'mac', mac);
		uci.set('wanguard', '@member[-1]', 'group', target);
		return 'add';
	}

	if (mm) {
		uci.remove('wanguard', mm.sid);
		return 'remove';
	}
	return '';
}

/* ---------- #121: LAN segments (member label + dhcp lease render) ---------- */

var SEGMENT_TYPES = [ [ 'isolated', 'Isolated' ], [ 'guest', 'Guest' ] ];

function segLabel(s) {
	for (var i = 0; i < SEGMENT_TYPES.length; i++)
		if (SEGMENT_TYPES[i][0] == s)
			return _(SEGMENT_TYPES[i][1]);
	return s || '';
}

/* the small board/table badge: "Isolated" / "Guest" */
function segChip(s) {
	return E('span', { 'class': 'wg-segchip', 'title': _('LAN segment') },
		[ segLabel(s) ]);
}

/* #142 sort key: asc = Isolated -> Guest -> none. Unknown values ride
 * with none; empties group at the END of asc, desc is the strict
 * reverse (per the issue wording). */
function segSortOrder(s) {
	return (s == 'isolated') ? 0 : (s == 'guest') ? 1 : 2;
}

/* strict dotted quad, each octet 0..255 — mirrors wand.uc valid_ipv4() */
function validSegmentIp(s) {
	var f = String(s || '').split('.');
	if (f.length != 4)
		return false;
	for (var i = 0; i < 4; i++) {
		if (!/^[0-9]{1,3}$/.test(f[i]))
			return false;
		if (parseInt(f[i], 10) > 255)
			return false;
	}
	return true;
}

/* stage the member's segment label (+ lease ip); '' = clear both.
 * Plain UCI like stageAssign — the CLI's `wanguard segapply` (run by
 * Save&Apply after `apply`) turns it into the /etc/config/dhcp lease. */
function stageSegment(mac, seg, ip) {
	var mm = findMember(mac);
	if (!mm)
		return '';
	if (seg) {
		uci.set('wanguard', mm.sid, 'segment', seg);
		if (validSegmentIp(ip))
			uci.set('wanguard', mm.sid, 'ip', ip);
		else
			uci.remove('wanguard', mm.sid, 'ip');
	}
	else {
		uci.remove('wanguard', mm.sid, 'segment');
		uci.remove('wanguard', mm.sid, 'ip');
	}
	return 'segment';
}

/* render the committed move NOW instead of waiting for the keepalive
 * tick (up to 10 s): `wanguard apply` is an idempotent diff and safe
 * next to the loop; segapply follows for a removed segment member.
 * Failures are swallowed - the keepalive still converges. */
function applyNow() {
	return callWanguard('/usr/bin/wanguard', [ 'apply' ]).catch(function() {}).then(function() {
		return callWanguard('/usr/bin/wanguard', [ 'segapply' ]).catch(function() {});
	});
}

function doApply(mac, target) {
	var label = macLabel(mac);
	var verb = stageAssign(mac, target);

	if (!verb)
		return Promise.resolve();

	state.busy = true;
	markBusy(mac, true);

	/* same path as Save&Apply, minus the modal: stage -> apply. This
	 * LuCI's uci.apply() enables the rollback window and auto-confirms
	 * ~1 s later in the background, so no manual confirm is needed */
	return uci.save().then(function() {
		return uci.apply(5);
	}).then(function() {
		return applyNow();
	}).then(function() {
		state.busy = false;
		return reloadState();
	}).catch(function(e) {
		state.busy = false;
		ui.addNotification(null, E('p', {}, _('Moving %s failed — the change is rolled back (%s).').format(label, (e && e.message) || 'error')), 'error');
		return reloadState();
	}).then(function() {
		/* uci.save() lit the "Unsaved Changes" badge; the apply has
		 * committed (or failed), so re-query the server staging count
		 * and let the indicator tell the truth again */
		return ui.changes.init();
	});
}

function showCardMenu(mac, inGroup) {
	var cur = findMember(mac);
	var curGroup = cur ? cur.group : '';
	var menu = E('div', { 'class': 'wg-menu' });

	boardGroups().forEach(function(g) {
		if (g.name == curGroup)
			return;
		menu.appendChild(E('button', {
			'class': 'btn cbi-button',
			'click': ui.createHandlerFn(null, function() {
				ui.hideModal();
				applyMove(mac, g.name);
			})
		}, [ _('Move to %s').format(g.title || g.label) ]));
	});

	if (curGroup)
		menu.appendChild(E('button', {
			'class': 'btn cbi-button cbi-button-negative',
			'click': ui.createHandlerFn(null, function() {
				ui.hideModal();
				applyMove(mac, '');
			})
		}, [ _('Remove from all groups') ]));

	menu.appendChild(E('div', { 'style': 'margin-top:.75em; text-align:right' }, [
		E('button', {
			'class': 'btn cbi-button',
			'click': ui.createHandlerFn(null, function() { ui.hideModal(); })
		}, [ _('Close') ])
	]));

	ui.showModal(macLabel(mac) + (curGroup ? ' (' + curGroup + ')' : ' (' + _('unassigned') + ')'), menu);
}

/* ---------- Groups & Routes page (issue #49) ----------
 * Prototype build (designe/generated-image (3).png): inner Groups /
 * Routes tabs, a groups TABLE (color dot + label, assigned-route chip /
 * direct-lb slot lines, device counter, per-row "…" menu, search), a
 * routes strip (egress cards from the netifd dump, liveness from
 * `wanguard wanstatus`, mihomo when a proxy group exists) and the
 * New/Edit group panel. Group CRUD stages plain UCI with `groupadd`
 * semantics (named section = group name, type/iface, member sections
 * for the checked devices) and the stock Save&Apply; renaming = create
 * new + move members + delete (never silent — labels, the slot cascade
 * and member refs hang off the name). DRIFT keeps the page read-only.
 * The #46/#42 GridSection engine (addGroupsSection) stays in core for
 * the modal-parity tests (J11/M5) and possible reuse. */

/* group name validator: exact mirror of the CLI valid_group_name
 * ([A-Za-z0-9_], <=15, not globals/wan) */
function validGroupName(name) {
	return !!name && name != 'globals' && name != 'wan' &&
		/^[A-Za-z0-9_]{1,15}$/.test(name);
}

/* member sections of one group (device counter + panel sync) */
function groupMembersOf(name) {
	return (uci.sections('wanguard', 'member') || []).filter(function(m) {
		return (m.group || '') == name;
	}).map(function(m) {
		return { sid: m['.name'], mac: normalizeMac(m.mac) || m.mac || '', name: m.name || '' };
	});
}

/* type icons for the route chips (#49 prototype): globe = WAN,
 * shield = VPN, share = mihomo, layers = LB. Static strings from THIS
 * table only, never user data. */
var CHIP_SVG = {
	wan: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.6 2.6 14.4 0 17M12 3.5c-2.6 2.6-2.6 14.4 0 17"/></svg>',
	vpn: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 19 6v5.4c0 4.4-3 7.7-7 9.1-4-1.4-7-4.7-7-9.1V6z"/><path d="m9 11.5 2 2 4-4"/></svg>',
	proxy: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.2"/><circle cx="17.5" cy="5.5" r="2.2"/><circle cx="17.5" cy="18.5" r="2.2"/><path d="m8 11 7.5-4.5M8 13l7.5 4.5"/></svg>',
	lb: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m12 4 8 4.5-8 4.5-8-4.5z"/><path d="m4 13.5 8 4.5 8-4.5"/></svg>'
};

function chipIcon(type) {
	var el = E('span', { 'class': 'wg-chip-ic' });
	el.innerHTML = CHIP_SVG[type] || '';
	return el;
}

function routeChipNode(type, text, title) {
	return E('span', { 'class': 'wg-chip wg-chip-' + type, 'title': title || '' }, [
		chipIcon(type), text
	]);
}

/* one slot line of a direct-lb cell/preview: "wan1 70% 200/401"
 * (failed-over slot: "wan1→wan2 70% …", member_live #39) */
function slotText(s) {
	var ifc = (s.iface != s.member) ? '%s→%s'.format(s.member, s.iface) : s.iface;
	return '%s %d%% %d/%d'.format(ifc, s.b, s.mark, s.table);
}

/* Assigned-route cell of the groups table (#49): chips like the board
 * (routeChip), except proxy names the concrete target "mihomo · Proxy"
 * (prototype) and direct-lb shows the SLOT LINES instead of one chip
 * (issue #49: slots as in #40). */
function groupRouteCell(g) {
	if (g.type == 'proxy')
		return { type: 'proxy', text: 'mihomo · ' + _('Proxy'),
			title: allocPreview(g.name), slots: null };
	if (g.type == 'direct-lb') {
		var plan = lbSlotMap()[g.name] || {};
		return { type: 'lb',
			text: (lbMembers(g.name).length ? lbMembers(g.name).join('+') : (g.iface || 'lb')) + ' · ' + _('LB'),
			title: allocPreview(g.name) + (plan.note ? ' (' + plan.note + ')' : ''),
			slots: (plan.slots || []).map(slotText) };
	}
	var c = routeChip(g);
	return { type: (state.ifaceProto[g.iface] == 'wireguard') ? 'vpn' : 'wan',
		text: c.text, title: c.title, slots: null };
}

/* groups-table search (same pattern as the board's setFilter/deviceMatches) */
function setGroupFilter(q) {
	state.groupFilter = (q == null) ? '' : String(q);
}

function groupMatches(g) {
	var q = (state.groupFilter || '').toLowerCase().replace(/^\s+|\s+$/g, '');
	if (!q)
		return true;
	return g.name.toLowerCase().indexOf(q) !== -1 ||
		(g.title || '').toLowerCase().indexOf(q) !== -1;
}

/* routes strip cards (#49): egress targets = netifd ifaces (dump, all
 * states) + watched WANs (wanstatus) + mihomo when a proxy group exists.
 * Classification (issue #49): proto wireguard -> VPN, otherwise WAN.
 * Old CLI (no wanstatus) -> dump-only cards without liveness/RTT; no
 * dump either (ACL/ubus degraded) -> ifaces referenced by groups, state
 * unknown (#46 fallback pattern). */
function routeCards() {
	var wan = (state.wanstatus && state.wanstatus.wan) || {};
	var seen = {};
	var cards = [];
	var push = function(name, type, up) {
		var w = wan[name] || {};
		cards.push({
			name: name, type: type, up: up,
			device: w.device || '', wstate: w.state || '',
			rtt: w.rtt || '', anchors: w.anchors || '', since: w.since || '',
			window: (w.window && w.window != '-') ? w.window : ''
		});
	};
	/* #158: only egress targets are routes - an iface a group points at,
	 * a watched WAN, a wireguard tunnel or one holding a default route.
	 * LAN segments (lan/guest/isolated) and a pptp/pppoe underlay without
	 * a default route are not places to send a group's traffic. */
	var referenced = {};
	(uci.sections('wanguard', 'group') || []).forEach(function(g) {
		if (g.iface)
			referenced[g.iface] = 1;
		listOpt(g['.name'], 'member_iface').forEach(function(m) { referenced[m] = 1; });
	});
	(state.allIfaces || []).forEach(function(i) {
		if (i.name == 'loopback' || seen[i.name])
			return;
		if (!(referenced[i.name] || wan[i.name] || i.proto == 'wireguard' || i.defroute))
			return;
		seen[i.name] = true;
		push(i.name, (i.proto == 'wireguard') ? 'vpn' : 'wan', !!i.up);
	});
	Object.keys(wan).sort().forEach(function(n) {
		if (seen[n])
			return;
		seen[n] = true;
		var st = wan[n].state || '';
		push(n, 'wan', /^up/.test(st) ? true : (/^down/.test(st) ? false : null));
	});
	if (!cards.length) {
		var names = {};
		(uci.sections('wanguard', 'group') || []).forEach(function(g) {
			if (g.iface)
				names[g.iface] = 1;
			listOpt(g['.name'], 'member_iface').forEach(function(m) { names[m] = 1; });
		});
		Object.keys(names).sort().forEach(function(n) { push(n, 'wan', null); });
	}
	cards.sort(function(a, b) { return a.name.localeCompare(b.name); });
	var hasProxy = (uci.sections('wanguard', 'group') || []).some(function(g) {
		return g.type == 'proxy';
	});
	if (hasProxy)
		push('mihomo', 'proxy', (state.mihomoSvc == 'running') ? true
			: ((state.mihomoSvc == 'stopped' || state.mihomoSvc == 'dead') ? false : null));
	return cards;
}

/* ---------- page builders (#49) ---------- */

/* one route card; detail = the expanded variant (state/device/RTT/anchors/
 * since lines). #171: the Groups & Routes page is one page - the strip shows
 * compact cards, a click opens the detail panel of that route under the
 * strip (click again / Close folds it) */
/* wanstatus prints RTT in seconds ("0.030"); people read milliseconds */
function rttMs(s) {
	var v = parseFloat(s);
	return isNaN(v) ? s : '%d ms'.format(Math.round(v * 1000));
}

function routeCard(c, detail, selectable) {
	var mark, markCls;
	if (c.up === true) {
		mark = '●'; markCls = 'wg-on';
	}
	else if (c.up === false) {
		mark = '○'; markCls = 'wg-off';
	}
	else {
		mark = '·'; markCls = 'wg-off';
	}
	var markTitle = c.wstate ? _('watchdog: %s').format(c.wstate)
		: (c.up === true ? _('iface up') : (c.up === false ? _('iface down') : _('state unknown')));
	var typeLbl = (c.type == 'proxy') ? _('Proxy') : ((c.type == 'vpn') ? 'VPN' : 'WAN');
	var open = (selectable && state.routeOpen == c.name);
	var toggle = function() {
		state.routeOpen = (state.routeOpen == c.name) ? null : c.name;
		rebuildGroupsPage();
	};
	var card = E('div', {
		'class': 'wg-rcard' + (selectable ? ' wg-rcard-sel' : '') + (open ? ' wg-rcard-active' : '') + (detail ? ' wg-rcard-detail' : ''),
		'data-wg': 'route-card', 'data-route': c.name,
		'role': selectable ? 'button' : null,
		'tabindex': selectable ? '0' : null,
		'aria-expanded': selectable ? (open ? 'true' : 'false') : null,
		'title': selectable ? _('Show route details') : null,
		'click': selectable ? toggle : null,
		'keydown': selectable ? function(ev) {
			if (ev && (ev.key == 'Enter' || ev.key == ' ')) {
				if (ev.preventDefault) ev.preventDefault();
				toggle();
			}
		} : null
	}, [
		E('div', { 'class': 'wg-rcard-title' }, [
			E('span', { 'class': markCls, 'title': markTitle }, [ mark + ' ' ]),
			E('span', { 'class': 'wg-rcard-name' }, [ c.name ]),
			routeChipNode(c.type, typeLbl, '')
		])
	]);
	var subs = [];
	if (c.device && c.device != '-')
		subs.push(c.device);
	if (c.rtt && c.rtt != '-')
		subs.push(_('ping %s').format(rttMs(c.rtt)));
	if (c.anchors && c.anchors != '-' && c.anchors.charAt(0) != '-') /* '-/2' = no probe yet */
		subs.push(_('%s checks ok').format(c.anchors));
	if (!subs.length)
		subs.push(c.up === true ? _('up') : (c.up === false ? _('down') : ''));
	card.appendChild(E('div', { 'class': 'wg-rcard-sub' }, [ subs.join(' · ') ]));
	if (detail) {
		var lines = E('div', { 'class': 'wg-rcard-lines' });
		[
			[ _('Device'), c.device ],
			[ _('State'), c.wstate || (c.up === true ? 'up' : (c.up === false ? 'down' : '?')) ],
			[ _('Ping'), (c.rtt && c.rtt != '-') ? rttMs(c.rtt) : c.rtt ],
			[ _('Probe targets reachable'), c.anchors ],
			[ _('Ping over recent checks, avg/max (ms)'), c.window ],
			[ _('Since'), c.since ]
		].forEach(function(p) {
			lines.appendChild(E('div', {}, [ p[0] + ': ' + ((p[1] && p[1] != '-') ? p[1] : '-') ]));
		});
		card.appendChild(lines);
	}
	return card;
}

/* "+ New route" never duplicates the netifd editor (issue #49 decision):
 * routes are netifd interfaces, created under Network → Interfaces.
 * URL: on LuCI 25.12 (menu rework) the Interfaces page is registered at
 * admin/network/network (view network/interfaces, luci-mod-network.json)
 * — admin/network/interfaces 404s there (#55). */
function newRouteBtn() {
	return E('button', {
		'class': 'btn cbi-button',
		'data-wg': 'route-new',
		'title': _('Routes are netifd interfaces — this page does not duplicate the netifd editor'),
		'click': function() { location.href = L.url('admin/network/network'); }
	}, [ '+ ' + _('New route') ]);
}

function buildRoutesStrip() {
	var wrap = E('div', { 'class': 'wg-strip' });
	wrap.appendChild(E('div', { 'class': 'wg-strip-h' }, [
		E('h3', {}, [ _('Routes') ]), newRouteBtn()
	]));
	var strip = E('div', { 'class': 'wg-rstrip' });
	var cards = routeCards();
	if (!cards.length)
		strip.appendChild(E('div', { 'class': 'wg-hint' }, [
			_('No egress interfaces found (no netifd dump and no groups yet).')
		]));
	cards.forEach(function(c) { strip.appendChild(routeCard(c, false, true)); });
	wrap.appendChild(strip);
	var sel = cards.filter(function(c) { return c.name == state.routeOpen; })[0];
	if (!sel)
		state.routeOpen = null;   /* the route vanished (iface removed) */
	else
		wrap.appendChild(E('div', { 'class': 'wg-rdetail', 'data-wg': 'route-detail' }, [
			E('div', { 'class': 'wg-rdetail-h' }, [
				E('strong', {}, [ _('Route %s').format(sel.name) ]),
				E('button', {
					'class': 'btn cbi-button',
					'data-wg': 'route-detail-close',
					'click': function() { state.routeOpen = null; rebuildGroupsPage(); }
				}, [ _('Close') ])
			]),
			routeCard(sel, true, false),
			E('div', { 'class': 'wg-hint' }, [
				_('Liveness, RTT and probe anchors come from wanguard wanstatus (the watchdog); up/down comes from the netifd dump.')
			])
		]));
	return wrap;
}

function groupRow(g) {
	var cell = groupRouteCell(g);
	var members = groupMembersOf(g.name);
	var titleContent = [];
	if (g.color)
		titleContent.push(E('span', { 'class': 'wg-dot', 'style': 'background:%s'.format(g.color) }, []));
	titleContent.push(g.title);
	var routeTd = [ routeChipNode(cell.type, cell.text, cell.title) ];
	if (cell.slots && cell.slots.length) {
		var sl = E('div', { 'class': 'wg-slots' });
		cell.slots.forEach(function(t) { sl.appendChild(E('div', {}, [ t ])); });
		routeTd.push(sl);
	}
	return E('tr', { 'data-group': g.name }, [
		E('td', {}, [ E('span', { 'class': 'wg-gname' }, titleContent) ]),
		E('td', {}, routeTd),
		E('td', {}, [ '%d %s'.format(members.length, members.length == 1 ? _('device') : _('devices')) ]),
		E('td', { 'style': 'text-align:right' }, [
			E('button', {
				'class': 'wg-card-menu',
				'data-wg': 'group-menu',
				'title': _('Group menu'),
				'aria-label': _('Group menu'),
				'click': function() { showGroupMenu(g.name); }
			}, [ '⋯' ])
		])
	]);
}

function buildGroupsTab() {
	var search = E('input', {
		'type': 'search',
		'class': 'wg-search',
		'data-wg': 'group-search',
		'placeholder': _('Search groups'),
		'aria-label': _('Search groups'),
		'value': state.groupFilter
	});
	var timer = null;
	search.addEventListener('input', function() {
		if (typeof clearTimeout == 'function')
			clearTimeout(timer);
		timer = (typeof setTimeout == 'function') ? setTimeout(function() {
			setGroupFilter(search.value);
			rebuildGroupsPage();
		}, 200) : null;
	});
	var newBtn = E('button', {
		'class': 'btn cbi-button cbi-button-action',
		'data-wg': 'group-new',
		'click': function() { openGroupPanel(null); }
	}, [ '+ ' + _('New group') ]);

	var table = E('table', { 'class': 'wg-gtable' });
	table.appendChild(E('tr', {}, [
		E('th', {}, [ _('Group') ]),
		E('th', {}, [ _('Assigned route') ]),
		E('th', {}, [ _('Devices') ]),
		E('th', {}, [ '' ])
	]));
	var rows = boardGroups().filter(groupMatches);
	if (!rows.length)
		table.appendChild(E('tr', {}, [ E('td', { 'colspan': '4', 'class': 'wg-empty' }, [
			(uci.sections('wanguard', 'group') || []).length
				? _('No groups match the search')
				: _('No groups yet — create one with "+ New group"')
		]) ]));
	else
		rows.forEach(function(g) { table.appendChild(groupRow(g)); });

	return E('div', {}, [
		E('div', { 'class': 'wg-gtoolbar' }, [ search, newBtn ]),
		table,
		buildRoutesStrip()
	]);
}

function buildGroupsPage() {
	var root = E('div', {});
	if (state.statusOk === false)
		root.appendChild(E('div', { 'class': 'alert-message warning', 'style': 'margin-bottom:1em' }, [
			_('State is DRIFT — the page is read-only until the router re-syncs (keepalive repairs this automatically within ~10 s).')
		]));
	state.groupsRoot = E('div', {});
	root.appendChild(state.groupsRoot);
	root.appendChild(buildBoardFooter());
	rebuildGroupsPage();
	return root;
}

function rebuildGroupsPage() {
	if (!state.groupsRoot)
		return;
	state.groupsRoot.innerHTML = '';
	state.groupsRoot.appendChild(buildGroupsTab());
	updateBoardFooter();
}

function reloadGroupsPage() {
	return load().then(function() {
		rebuildGroupsPage();
	});
}

/* ---------- group menu / delete (#49) ---------- */

function showGroupMenu(name) {
	var menu = E('div', { 'class': 'wg-menu' });
	menu.appendChild(E('button', {
		'class': 'btn cbi-button',
		'click': ui.createHandlerFn(null, function() {
			ui.hideModal();
			openGroupPanel(name);
		})
	}, [ _('Edit') ]));
	menu.appendChild(E('button', {
		'class': 'btn cbi-button cbi-button-negative',
		'click': ui.createHandlerFn(null, function() {
			ui.hideModal();
			deleteGroup(name);
		})
	}, [ _('Delete') ]));
	menu.appendChild(E('div', { 'style': 'margin-top:.75em; text-align:right' }, [
		E('button', {
			'class': 'btn cbi-button',
			'click': ui.createHandlerFn(null, function() { ui.hideModal(); })
		}, [ _('Close') ])
	]));
	ui.showModal(_('Group') + ' ' + name, menu);
}

function deleteGroup(name) {
	if (state.statusOk === false) {
		ui.addNotification(null, E('p', {},
			_('State is DRIFT — group editing is disabled until the router re-syncs.')), 'error');
		return;
	}
	var used = groupMembersOf(name).map(function(m) { return m.name || m.mac; });
	if (used.length) {
		ui.addNotification(null, E('p', {},
			_('Group "%s" still has members (%s) — move them to another group first')
				.format(name, used.join(', '))), 'error');
		return;
	}
	ui.showModal(_('Remove group'), E('div', { 'style': 'max-width:32em' }, [
		E('p', {}, _('Delete group "%s"? Devices fall back to the main routing table.').format(name)),
		E('div', { 'style': 'display:flex; gap:.5em; justify-content:flex-end; margin-top:1em' }, [
			E('button', {
				'class': 'btn cbi-button',
				'click': ui.createHandlerFn(null, function() { ui.hideModal(); })
			}, [ _('Cancel') ]),
			E('button', {
				'class': 'btn cbi-button cbi-button-negative important',
				'click': function() {
					ui.hideModal();
					uci.remove('wanguard', name);
					var host = state.saveHost;
					Promise.resolve(host && host.handleSaveApply ? host.handleSaveApply(null, 'apply') : null)
						.then(function() { reloadGroupsPage(); });
				}
			}, [ _('Delete') ])
		])
	]));
}

/* ---------- New/Edit group panel (#49) ---------- */

/* route/device picker candidates: up ifaces (dump), degraded to the
 * ifaces referenced by groups when the dump is unavailable (#46
 * fallback pattern) */
function panelIfaces() {
	if ((state.ifaces || []).length)
		return state.ifaces.slice();
	var seen = {};
	(uci.sections('wanguard', 'group') || []).forEach(function(g) {
		if (g.iface)
			seen[g.iface] = 1;
		listOpt(g['.name'], 'member_iface').forEach(function(m) { seen[m] = 1; });
	});
	return Object.keys(seen).sort();
}

/* devices offered in the panel: the inventory + member sections the
 * inventory does not know about (static/old-CLI entries) */
function panelDevices() {
	var out = (state.inventory || []).slice();
	var have = {};
	out.forEach(function(d) { have[d.mac] = 1; });
	(uci.sections('wanguard', 'member') || []).forEach(function(m) {
		var mac = normalizeMac(m.mac);
		if (mac && !have[mac])
			out.push({ mac: mac, ip: '', name: m.name || '', online: false, type: '' });
	});
	return out;
}

/* route label for the live plate: the egress the checked devices will use */
function panelRouteLabel(sel) {
	if (sel.type == 'proxy')
		return 'mihomo';
	if (sel.type == 'direct-lb')
		return (sel.members || []).slice().sort().join('+') || 'LB';
	return sel.iface || '?';
}

/* Stage the panel spec into (client-side) UCI — the staged config is
 * the single source of truth for the live allocation preview (the SAME
 * allocPreview/lbSlotMap math the board uses; no duplicated cascade).
 * Create: named uci.add with `groupadd` semantics. Edit: in place with
 * the groupset stale-option rules (proxy drops iface, direct-lb drops
 * iface, stray weight_<iface> options follow their member). Devices are
 * synced to member sections; a device that was this group's member
 * before the panel opened and is now unchecked is unregistered, a
 * device moved in from another group and unchecked returns to its
 * original group (state.groupPanel.orig snapshot). Returns the staged
 * section id or null (create with a not-yet-valid name). Cancel
 * discards by reloading the config; Save&Apply commits it. */
function stageGroupPanel(sel) {
	var target;
	if (sel.origName) {
		target = sel.origName;
	}
	else {
		if (!validGroupName(sel.name))
			return null;
		target = sel.name;
		var cur = uci.get('wanguard', target);
		if (!cur)
			uci.add('wanguard', 'group', target);
		else if (cur['.type'] != 'group')
			return null;
	}

	var prev = uci.get('wanguard', target) || {};
	var members = (sel.members || []).slice().sort();

	uci.set('wanguard', target, 'type', sel.type);
	if (sel.type == 'direct-lb') {
		uci.set('wanguard', target, 'iface', null);
		uci.set('wanguard', target, 'member_iface', members);
	}
	else if (sel.type == 'proxy') {
		uci.set('wanguard', target, 'iface', null);
		uci.set('wanguard', target, 'member_iface', null);
	}
	else {
		uci.set('wanguard', target, 'iface', sel.iface || '');
		uci.set('wanguard', target, 'member_iface', null);
	}

	/* metadata (#42) — absent option = the pre-#42 look (rmempty) */
	uci.set('wanguard', target, 'label', sel.label || null);
	uci.set('wanguard', target, 'color', sel.color || null);
	uci.set('wanguard', target, 'description', sel.description || null);

	/* stray weights (#40 semantics): a dropped member loses its
	 * weight_<iface>, a switch away from direct-lb removes them all */
	Object.keys(prev).forEach(function(k) {
		if (k.indexOf('weight_') !== 0)
			return;
		var keep = (sel.type == 'direct-lb') &&
			members.indexOf(k.slice('weight_'.length)) != -1;
		if (!keep)
			uci.set('wanguard', target, k, null);
	});
	if (sel.type == 'direct-lb') {
		members.forEach(function(m) {
			var v = (sel.weights && sel.weights[m] != null) ? String(sel.weights[m]) : '';
			v = v.replace(/^\s+|\s+$/g, '');
			uci.set('wanguard', target, 'weight_' + m,
				(/^[0-9]+$/.test(v) && parseInt(v, 10) > 0) ? v : null);
		});
	}

	/* devices: sync member sections to the selection */
	var orig = (state.groupPanel && state.groupPanel.orig) || {};
	var want = {};
	(sel.devices || []).forEach(function(mac) { want[mac] = 1; });
	groupMembersOf(target).forEach(function(m) {
		if (!want[m.mac]) {
			if ((orig[m.mac] || '') == target || !orig[m.mac])
				uci.remove('wanguard', m.sid);
			else
				uci.set('wanguard', m.sid, 'group', orig[m.mac]);
		}
	});
	(sel.devices || []).forEach(function(mac) {
		var mm = findMember(mac);
		if (!mm) {
			var nm = macLabel(mac);
			if (nm == mac)
				nm = 'dev-' + mac.replace(/:/g, '').slice(-6);
			var sid = uci.add('wanguard', 'member');
			uci.set('wanguard', sid, 'name', nm);
			uci.set('wanguard', sid, 'mac', mac);
			uci.set('wanguard', sid, 'group', target);
		}
		else if ((mm.group || '') != target)
			uci.set('wanguard', mm.sid, 'group', target);
	});

	return target;
}

/* rename = create new + copy everything + re-point the members + delete
 * the old section (the name is load-bearing: slot cascade, labels,
 * member refs) — mirrors the grid/form.js rename, never silent (#49) */
function stageRename(oldName, newName) {
	var old = uci.get('wanguard', oldName);
	if (!old || oldName == newName || !validGroupName(newName) ||
		uci.get('wanguard', newName))
		return false;
	uci.add('wanguard', 'group', newName);
	[ 'type', 'iface', 'label', 'color', 'description' ].forEach(function(k) {
		var v = uci.get('wanguard', oldName, k);
		if (v != null)
			uci.set('wanguard', newName, k, v);
	});
	var mi = listOpt(oldName, 'member_iface');
	if (mi.length)
		uci.set('wanguard', newName, 'member_iface', mi);
	Object.keys(old).forEach(function(k) {
		if (k.indexOf('weight_') === 0)
			uci.set('wanguard', newName, k, uci.get('wanguard', oldName, k));
	});
	(uci.sections('wanguard', 'member') || []).forEach(function(m) {
		if ((m.group || '') == oldName)
			uci.set('wanguard', m['.name'], 'group', newName);
	});
	uci.remove('wanguard', oldName);
	return true;
}

/* the panel itself: a ui modal (the established #40/#47 pattern) with
 * the prototype's field set — name (section, a-z0-9_), label (display,
 * #42), description, color dots, route dropdown (+ Create route link →
 * Network → Interfaces), the direct-lb member/weight editor (#40
 * semantics: the weight field of an unchecked member disappears and its
 * stray option is dropped at staging), device multi-select with search
 * and the live "N devices will use <route>" plate. DRIFT refuses to
 * open. */
function openGroupPanel(sid) {
	if (state.statusOk === false) {
		ui.addNotification(null, E('p', {},
			_('State is DRIFT — group editing is disabled until the router re-syncs.')), 'error');
		return;
	}

	var edit = !!sid;
	var sec = edit ? uci.get('wanguard', sid) : null;
	if (edit && !sec)
		return;

	var panel = { origName: edit ? sid : '', stagedNew: false, stagedName: '', orig: {} };
	(uci.sections('wanguard', 'member') || []).forEach(function(m) {
		var mac = normalizeMac(m.mac);
		if (mac)
			panel.orig[mac] = m.group || '';
	});
	state.groupPanel = panel;

	var ifList = panelIfaces();
	var sel = {
		origName: panel.origName,
		name: panel.origName,
		type: edit ? ((sec.type == 'proxy' || sec.type == 'direct-lb') ? sec.type : 'direct') : 'direct',
		iface: edit ? (sec.iface || '') : (ifList[0] || ''),
		members: edit ? lbMembers(sid) : [],
		weights: {},
		label: edit ? (sec.label || '') : '',
		color: edit ? (sec.color || '') : 'blue',
		description: edit ? (sec.description || '') : '',
		devices: edit ? groupMembersOf(sid).map(function(m) { return m.mac; }) : []
	};

	var field = function(label, node) {
		return E('div', { 'class': 'wg-field' }, [ E('label', {}, [ label ]), node ]);
	};

	var nameNode = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'data-wg': 'panel-name',
		'placeholder': _('letters/digits/underscore, max 15')
	});
	nameNode.value = sel.name;
	nameNode.addEventListener('input', function() {
		sel.name = (nameNode.value || '').replace(/^\s+|\s+$/g, '');
		stageRefresh();
	});

	/* display label (#42) — the prototype's single "Group name" maps to
	 * the section name (issue #49 pins the a-z0-9_ validation), so the
	 * display name gets its own optional field */
	var labelNode = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'data-wg': 'panel-label'
	});
	labelNode.value = sel.label;
	labelNode.addEventListener('input', function() {
		sel.label = labelNode.value || '';
		stageRefresh();
	});

	var descrNode = E('textarea', {
		'class': 'cbi-input-textarea', 'rows': '2', 'data-wg': 'panel-descr'
	});
	descrNode.value = sel.description;
	descrNode.addEventListener('input', function() {
		sel.description = descrNode.value || '';
		stageRefresh();
	});

	var colorBox = E('div', { 'class': 'wg-colors', 'data-wg': 'panel-colors' });
	Object.keys(GROUP_COLORS).forEach(function(k) {
		var rb = E('input', { 'type': 'radio', 'name': 'wanguard-color', 'value': k });
		rb.checked = (sel.color == k);
		rb.addEventListener('change', function() {
			sel.color = k;
			stageRefresh();
		});
		colorBox.appendChild(E('label', { 'class': 'wg-color-opt', 'title': k }, [
			rb,
			E('span', { 'class': 'wg-dot', 'style': 'background:%s'.format(GROUP_COLORS[k]) }, [])
		]));
	});

	var routeSel = E('select', { 'class': 'cbi-input-select', 'data-wg': 'panel-route' });
	if (sel.type == 'direct' && sel.iface && ifList.indexOf(sel.iface) == -1)
		ifList.push(sel.iface);
	ifList.forEach(function(ifn) {
		routeSel.appendChild(E('option', { 'value': 'direct:' + ifn }, [
			ifn + ' · ' + ((state.ifaceProto[ifn] == 'wireguard') ? 'VPN' : 'WAN')
		]));
	});
	routeSel.appendChild(E('option', { 'value': 'proxy' }, [ 'mihomo · ' + _('Proxy') ]));
	routeSel.appendChild(E('option', { 'value': 'lb' }, [ _('Several interfaces (load balance)') ]));
	routeSel.value = (sel.type == 'proxy') ? 'proxy'
		: (sel.type == 'direct-lb') ? 'lb' : 'direct:' + (sel.iface || '');
	routeSel.addEventListener('change', function() {
		var v = routeSel.value || '';
		if (v == 'proxy')
			sel.type = 'proxy';
		else if (v == 'lb')
			sel.type = 'direct-lb';
		else if (v.indexOf('direct:') === 0) {
			sel.type = 'direct';
			sel.iface = v.slice('direct:'.length);
		}
		stageRefresh();
	});

	var createroute = E('div', { 'class': 'wg-createroute' }, [
		E('button', {
			'data-wg': 'panel-createroute', /* #55: same URL as newRouteBtn */
			'title': _('Routes are netifd interfaces — this page does not duplicate the netifd editor'),
			'click': function() { location.href = L.url('admin/network/network'); }
		}, [ '+ ' + _('Create route') ])
	]);

	/* direct-lb editor (#40 semantics, panel edition) */
	var lbBox = E('div', { 'data-wg': 'panel-lb', 'style': 'display:none' });
	var lbWrap = E('div', { 'class': 'wg-devpick' });
	lbBox.appendChild(E('div', { 'class': 'wg-field' }, [
		E('label', {}, [ _('Member interfaces') ]),
		lbWrap
	]));
	var weightRows = {};
	(function() {
		var cands = ifList.slice();
		sel.members.forEach(function(m) {
			if (cands.indexOf(m) == -1)
				cands.push(m);
		});
		cands.sort();
		cands.forEach(function(ifn) {
			var cb = E('input', { 'type': 'checkbox' });
			cb.checked = sel.members.indexOf(ifn) != -1;
			var w = E('input', { 'type': 'text', 'class': 'wg-weight', 'placeholder': '50' });
			var cur = edit ? uci.get('wanguard', sid, 'weight_' + ifn) : null;
			w.value = (cur != null) ? String(cur) : '';
			sel.weights[ifn] = w.value;
			var wr = E('label', { 'class': 'wg-devrow' }, [
				cb,
				E('span', { 'class': 'wg-devname' }, [ ifn ]),
				w
			]);
			weightRows[ifn] = wr;
			wr.style.display = cb.checked ? '' : 'none';
			cb.addEventListener('change', function() {
				if (cb.checked) {
					if (sel.members.indexOf(ifn) == -1)
						sel.members.push(ifn);
				}
				else {
					sel.members = sel.members.filter(function(m) { return m != ifn; });
					w.value = ''; /* stray weight dropped with the member (#40) */
				}
				sel.weights[ifn] = w.value;
				wr.style.display = cb.checked ? '' : 'none';
				stageRefresh();
			});
			w.addEventListener('input', function() {
				sel.weights[ifn] = w.value;
				stageRefresh();
			});
			lbWrap.appendChild(wr);
		});
	})();

	/* devices multi-select with search (#43 icons) */
	var devSearch = E('input', {
		'type': 'search', 'class': 'wg-search',
		'data-wg': 'panel-devsearch',
		'placeholder': _('Search devices'),
		'aria-label': _('Search devices')
	});
	var devBox = E('div', { 'class': 'wg-devpick', 'data-wg': 'panel-devices' });
	var devRow = function(d) {
		var mac = normalizeMac(d.mac) || d.mac;
		var cb = E('input', { 'type': 'checkbox' });
		cb.checked = sel.devices.indexOf(mac) != -1;
		cb.addEventListener('change', function() {
			sel.devices = sel.devices.filter(function(x) { return x != mac; });
			if (cb.checked)
				sel.devices.push(mac);
			stageRefresh();
		});
		return E('label', { 'class': 'wg-devrow' }, [
			cb,
			d.type ? typeIcon(d.type) : E([]),
			E('span', { 'class': 'wg-devname' }, [ d.name || mac ]),
			E('span', { 'class': 'wg-devip' }, [ d.ip || '' ])
		]);
	};
	var rebuildDevList = function() {
		devBox.innerHTML = '';
		var list = panelDevices().filter(function(d) { return deviceMatches(d, devSearch.value); });
		list.sort(function(a, b) {
			return (a.name || a.mac).localeCompare(b.name || b.mac);
		});
		if (!list.length)
			devBox.appendChild(E('div', { 'class': 'wg-hint', 'style': 'padding:.4em .6em' }, [
				_('No devices match the search')
			]));
		list.forEach(function(d) { devBox.appendChild(devRow(d)); });
	};
	devSearch.addEventListener('input', rebuildDevList);
	rebuildDevList();

	var plate = E('div', { 'class': 'wg-plate', 'data-wg': 'panel-plate' });
	var prevBox = E('div', { 'class': 'wg-slots', 'data-wg': 'panel-preview', 'style': 'margin-top:.5em' });
	var errBox = E('div', { 'class': 'wg-error', 'data-wg': 'panel-error' });

	var stageRefresh = function() {
		/* create-mode name churn: drop the previously staged new section */
		if (!sel.origName && panel.stagedNew && panel.stagedName &&
			panel.stagedName != sel.name) {
			uci.remove('wanguard', panel.stagedName);
			panel.stagedNew = false;
			panel.stagedName = '';
		}
		var t = stageGroupPanel(sel);
		if (t) {
			panel.stagedName = t;
			panel.stagedNew = !sel.origName;
		}

		plate.innerHTML = '';
		plate.appendChild(E('span', {}, [
			'%d %s will use %s.'.format(sel.devices.length,
				sel.devices.length == 1 ? _('device') : _('devices'), panelRouteLabel(sel))
		]));

		var target = sel.origName || (validGroupName(sel.name) ? sel.name : '');
		prevBox.innerHTML = '';
		prevBox.appendChild(E('div', {}, [
			_('Allocation') + ': ' + (target ? allocPreview(target) : '—')
		]));
		if (sel.type == 'direct-lb' && target) {
			var plan = lbSlotMap()[target] || {};
			(plan.slots || []).forEach(function(s) {
				prevBox.appendChild(E('div', {}, [ slotText(s) ]));
			});
			if (plan.note)
				prevBox.appendChild(E('div', {}, [ plan.note ]));
		}

		lbBox.style.display = (sel.type == 'direct-lb') ? '' : 'none';
	};

	var errShow = function(errs) {
		errBox.innerHTML = '';
		errs.forEach(function(e) { errBox.appendChild(E('p', {}, [ e ])); });
	};

	var panelCancel = function() {
		ui.hideModal();
		/* discard the staged client-side config (never applied) */
		try { uci.unload('wanguard'); } catch (e) { /* old LuCI */ }
		uci.load('wanguard').then(function() { rebuildGroupsPage(); });
	};

	var panelSave = function() {
		var errs = [];
		if (!validGroupName(sel.name))
			errs.push(_('Invalid group name — use letters/digits/underscore, max 15 chars, not globals/wan'));
		else if (sel.name != sel.origName && !panel.stagedNew && uci.get('wanguard', sel.name))
			errs.push(_('A config section named "%s" already exists — pick another name').format(sel.name));
		if (sel.type == 'proxy') {
			var others = (uci.sections('wanguard', 'group') || []).filter(function(g) {
				return g.type == 'proxy' && g['.name'] != (sel.origName || sel.name);
			});
			if (others.length)
				errs.push(_('mihomo is a singleton — only one proxy group is allowed (already: %s)').format(others[0]['.name']));
		}
		if (sel.type == 'direct' && !sel.iface)
			errs.push(_('Pick an interface for the group'));
		if (sel.type == 'direct-lb' && !sel.members.length)
			errs.push(_('Pick at least one member interface for load balancing'));
		if (errs.length) {
			errShow(errs);
			return;
		}
		stageGroupPanel(sel);
		if (sel.origName && sel.name != sel.origName)
			stageRename(sel.origName, sel.name);
		ui.hideModal();
		var host = state.saveHost;
		Promise.resolve(host && host.handleSaveApply ? host.handleSaveApply(null, 'apply') : null)
			.then(function() { reloadGroupsPage(); });
	};

	ui.showModal(edit ? _('Edit group') : _('New group'), E('div', {
		'class': 'wg-panel', 'style': 'max-width:34em; text-align:left'
	}, [
		E('div', { 'class': 'cbi-map-descr' }, [ edit
			? _('Renaming creates a new section, moves the members and deletes the old group (the name is load-bearing).')
			: _('Creates the group as staged UCI — Save & Apply runs "wanguard apply" instantly.')
		]),
		field(_('Group name'), nameNode),
		field(_('Label (optional)'), labelNode),
		field(_('Description (optional)'), descrNode),
		field(_('Color'), colorBox),
		field(_('Route'), E('div', {}, [ routeSel, createroute ])),
		lbBox,
		field(_('Devices'), E('div', {}, [ devSearch, devBox ])),
		plate,
		prevBox,
		errBox,
		E('div', { 'style': 'display:flex; justify-content:flex-end; gap:.5em; margin-top:1em' }, [
			E('button', {
				'class': 'btn cbi-button', 'data-wg': 'panel-cancel',
				'click': ui.createHandlerFn(null, panelCancel)
			}, [ _('Cancel') ]),
			E('button', {
				'class': 'btn cbi-button cbi-button-action important', 'data-wg': 'panel-save',
				'click': ui.createHandlerFn(null, panelSave)
			}, [ edit ? _('Save') : _('Create group') ])
		])
	]));
	stageRefresh();
}

/* ---------- Devices table page (issue #48) ----------
 * Prototype build (designe/generated-image (2).png): toolbar (search /
 * group dropdown / Online-only switch / "+ Add device"), a sortable
 * 5-column table (Device / IP address / Group / Route / Status) with
 * bulk checkboxes ("Move to group" / Unassign) and the "Device
 * details" drawer. Search and Online-only reuse the board's filters
 * (deviceMatches / hideOfflineMode, shared localStorage key); the
 * footer is the honest board footer (totals + pending/DRIFT pill).
 * DRIFT keeps the page read-only. The #46 GridSection devices grid
 * (buildDevicesGrid) stays in core for the M6 parity test only. */

/* row model (#48): the inventory enriched with the assignment ('' =
 * Unassigned), plus member sections the inventory does not know about
 * (static/old-CLI entries — the panelDevices pattern) */
function deviceRows() {
	var known = knownMacMap();
	var rows = (state.inventory || []).map(function(d) {
		return { mac: d.mac, name: d.name || '', ip: d.ip || '',
			online: !!d.online, type: d.type || '', group: known[d.mac] || '',
			segment: '' };
	});
	(uci.sections('wanguard', 'member') || []).forEach(function(m) {
		var mac = normalizeMac(m.mac);
		if (mac && !rows.some(function(r) { return r.mac == mac; }))
			rows.push({ mac: mac, name: m.name || '', ip: '', online: false,
				type: '', group: m.group || '', segment: m.segment || '' });
		else if (mac)
			rows.forEach(function(r) { /* #121: label rides on the member */
				if (r.mac == mac)
					r.segment = m.segment || '';
			});
	});
	return rows;
}

/* numeric IP compare, octet-wise (192.168.200.201 sorts AFTER
 * 192.168.200.58 — a plain string compare gets this wrong) */
function ipCompare(a, b) {
	var A = String(a || '').split('.'), B = String(b || '').split('.');
	for (var i = 0; i < 4; i++) {
		var d = (parseInt(A[i], 10) || 0) - (parseInt(B[i], 10) || 0);
		if (d)
			return d;
	}
	return 0;
}

/* filter + sort for the table: the four filters AND-combine (search
 * substring, group dropdown, segment dropdown (#142), Online-only).
 * Unassigned sorts under its own label; ties fall back to the device
 * label. */
function devicesView() {
	var t = state.devTable;
	var gmap = {};
	boardGroups().forEach(function(g) { gmap[g.name] = g; });
	var dir = (t.sortDir == 'desc') ? -1 : 1;
	var rows = deviceRows().filter(function(r) {
		if (hideOfflineMode() && !r.online)
			return false;
		if (!deviceMatches(r))
			return false;
		if (t.groupFilter == '(unassigned)') {
			if (r.group)
				return false;
		}
		else if (t.groupFilter && r.group != t.groupFilter)
			return false;
		/* #142: AND-combines with the rest (the groupFilter mechanics) */
		if (t.segmentFilter == '(nosegment)') {
			if (r.segment)
				return false;
		}
		else if (t.segmentFilter && r.segment != t.segmentFilter)
			return false;
		return true;
	});
	var routeOf = function(r) {
		return (r.group && gmap[r.group]) ? groupRouteCell(gmap[r.group]).text : '';
	};
	var groupOf = function(r) {
		return (r.group && gmap[r.group]) ? gmap[r.group].title : _('Unassigned');
	};
	rows.sort(function(a, b) {
		var d;
		if (t.sortKey == 'ip')
			d = ipCompare(a.ip, b.ip);
		else if (t.sortKey == 'group')
			d = groupOf(a).localeCompare(groupOf(b));
		else if (t.sortKey == 'route')
			d = routeOf(a).localeCompare(routeOf(b));
		else if (t.sortKey == 'segment')
			d = segSortOrder(a.segment) - segSortOrder(b.segment);
		else if (t.sortKey == 'status')
			d = (a.online ? 'Online' : 'Offline').localeCompare(b.online ? 'Online' : 'Offline');
		else
			d = (a.name || a.ip || a.mac).localeCompare(b.name || b.ip || b.mac);
		if (!d)
			d = (a.name || a.ip || a.mac).localeCompare(b.name || b.ip || b.mac);
		return d * dir;
	});
	return rows;
}

function setDevSort(key) {
	var t = state.devTable;
	if (t.sortKey == key)
		t.sortDir = (t.sortDir == 'asc') ? 'desc' : 'asc';
	else {
		t.sortKey = key;
		t.sortDir = 'asc';
	}
	rebuildDevicesPage();
}

/* drop bulk selections for devices that vanished from the inventory
 * (poll refresh); the rest survives table rebuilds */
function pruneSelection() {
	var live = {};
	deviceRows().forEach(function(r) { live[r.mac] = 1; });
	Object.keys(state.devTable.selected).forEach(function(mac) {
		if (!live[mac])
			delete state.devTable.selected[mac];
	});
}

var DEV_COLS = [
	[ 'name', 'Device' ],
	[ 'ip', 'IP address' ],
	[ 'group', 'Group' ],
	[ 'route', 'Route' ],
	[ 'segment', 'Segment' ], /* #142 */
	[ 'status', 'Status' ]
];

/* UX pass: the Segment column and filter show only once a segment is in
 * use (any member carries one) or the segment filter is active - an all-dash
 * column is noise for setups without LAN segments (#121 stays opt-in) */
function segmentsInUse() {
	if (state.devTable.segmentFilter)
		return true;
	return (uci.sections('wanguard', 'member') || []).some(function(m) { return !!m.segment; });
}

function devCols() {
	var seg = segmentsInUse();
	return DEV_COLS.filter(function(c) { return seg || c[0] != 'segment'; });
}

function devSortHead() {
	var t = state.devTable;
	var tr = E('tr', {}, [ E('th', { 'class': 'wg-dcheck' }, [ '\u00a0' ]) ]);
	devCols().forEach(function(c) {
		var mark = (t.sortKey == c[0]) ? ((t.sortDir == 'asc') ? ' ▲' : ' ▼') : ' ↕';
		tr.appendChild(E('th', {}, [
			E('button', {
				'class': 'wg-sort',
				'data-wg': 'sort-' + c[0],
				'title': _('Sort by %s').format(c[1]),
				'click': function() { setDevSort(c[0]); }
			}, [ c[1] + mark ])
		]));
	});
	return tr;
}

function devRow(r, gmap) {
	var t = state.devTable;
	var label = r.name || r.ip || r.mac;
	var g = r.group ? (gmap[r.group] || null) : null;

	var cb = E('input', { 'type': 'checkbox', 'aria-label': _('Select %s').format(label) });
	cb.checked = !!t.selected[r.mac];
	cb.addEventListener('click', function(ev) {
		if (ev && ev.stopPropagation)
			ev.stopPropagation(); /* not a row click (the drawer) */
	});
	cb.addEventListener('change', function(ev) {
		if (ev && ev.stopPropagation)
			ev.stopPropagation();
		if (cb.checked)
			t.selected[r.mac] = 1;
		else
			delete t.selected[r.mac];
		rebuildDevicesPage();
	});

	var routeTd;
	if (g) {
		var c = groupRouteCell(g);
		routeTd = E('td', {}, [ routeChipNode(c.type, c.text, c.title) ]);
	}
	else
		routeTd = E('td', {}, [ E('span', { 'class': 'wg-unassigned' }, [ '—' ]) ]);

	return E('tr', {
		'class': t.selected[r.mac] ? 'wg-sel' : '',
		'data-mac': r.mac,
		'title': _('Open device details'),
		'click': function() { if (!state.busy) openDeviceDrawer(r.mac); }
	}, [
		E('td', { 'class': 'wg-dcheck' }, [ cb ]),
		E('td', {}, [
			r.type ? typeIcon(r.type) : E([]),
			E('span', { 'class': 'wg-devname' }, [ label ])
		]),
		E('td', {}, [ r.ip || '—' ]),
		E('td', {}, (g ? [
			g.color ? E('span', { 'class': 'wg-dot', 'style': 'background:%s'.format(g.color) }, []) : E([]),
			E('span', { 'class': 'wg-devgroup' }, [ g.title ])
		] : [ E('span', { 'class': 'wg-unassigned' }, [ _('Unassigned') ]) ])),
		routeTd,
		/* #142: the chip lives in its own sortable column (moved out of
		 * the name cell); dash for non-segmented rows */
		segmentsInUse() ? E('td', {}, r.segment ? [ segChip(r.segment) ] :
			[ E('span', { 'class': 'wg-unassigned' }, [ '—' ]) ]) : E([]),
		E('td', {}, [ E('span', { 'class': r.online ? 'wg-on' : 'wg-off' },
			[ (r.online ? '● ' : '○ ') + (r.online ? _('Online') : _('Offline')) ]) ])
	]);
}

function buildDevicesToolbar() {
	var search = E('input', {
		'type': 'search',
		'class': 'wg-search',
		'data-wg': 'dev-search',
		'placeholder': _('Search devices, IP or MAC'),
		'aria-label': _('Search devices, IP or MAC'),
		'value': state.filter
	});
	var timer = null;
	search.addEventListener('input', function() {
		if (typeof clearTimeout == 'function')
			clearTimeout(timer);
		timer = (typeof setTimeout == 'function') ? setTimeout(function() {
			setFilter(search.value);
			rebuildDevicesPage();
		}, 200) : null;
	});

	var grpSel = E('select', { 'class': 'cbi-input-select',
		'data-wg': 'dev-group-filter', 'aria-label': _('Filter by group') });
	grpSel.appendChild(E('option', { 'value': '' }, [ _('All groups') ]));
	boardGroups().forEach(function(g) {
		grpSel.appendChild(E('option', { 'value': g.name }, [ g.title ]));
	});
	grpSel.appendChild(E('option', { 'value': '(unassigned)' }, [ _('Unassigned') ]));
	grpSel.value = state.devTable.groupFilter;
	grpSel.addEventListener('change', function() {
		state.devTable.groupFilter = grpSel.value || '';
		rebuildDevicesPage();
	});

	/* #142: segment filter, AND-combined with the rest (groupFilter
	 * mechanics) */
	var segSel = E('select', { 'class': 'cbi-input-select',
		'data-wg': 'dev-segment-filter', 'aria-label': _('Filter by segment') });
	segSel.appendChild(E('option', { 'value': '' }, [ _('All segments') ]));
	SEGMENT_TYPES.forEach(function(s) {
		segSel.appendChild(E('option', { 'value': s[0] }, [ _(s[1]) ]));
	});
	segSel.appendChild(E('option', { 'value': '(nosegment)' }, [ _('No segment') ]));
	segSel.value = state.devTable.segmentFilter;
	segSel.addEventListener('change', function() {
		state.devTable.segmentFilter = segSel.value || '';
		rebuildDevicesPage();
	});

	var sw = E('input', { 'type': 'checkbox' });
	sw.checked = hideOfflineMode();
	sw.addEventListener('change', function(ev) {
		try {
			localStorage.setItem('wanguard-hide-offline', ev.target.checked ? '1' : '0');
		}
		catch (e) { /* storage unavailable */ }
		rebuildDevicesPage();
	});

	return E('div', { 'class': 'wg-toolbar' }, [
		search, grpSel, segmentsInUse() ? segSel : E([]),
		E('label', { 'class': 'wg-switch' }, [
			sw, E('span', { 'class': 'wg-switch-track' }, []), _('Online only')
		]),
		E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'data-wg': 'dev-add',
			'title': _('Pick a DHCP lease'),
			'click': function() { deviceLeaseToggle(); }
		}, [ '+ ' + _('Add device') ])
	]);
}

/* "+ Add device": mount the DHCP-lease panel above the table (once;
 * the holder lives outside the table rebuild) and flash it (#47) */
function deviceLeaseToggle() {
	if (!state.leasePanel && state.devLeaseHolder) {
		state.leasePanel = buildLeasePanel();
		state.devLeaseHolder.appendChild(state.leasePanel);
	}
	leaseFocus('');
}

function buildBulkBar() {
	var sel = E('select', { 'class': 'cbi-input-select', 'data-wg': 'bulk-target',
		'aria-label': _('Target group') });
	groupChoices().forEach(function(g) {
		sel.appendChild(E('option', { 'value': g[0] }, [ g[1] ]));
	});
	return E('div', { 'class': 'wg-bulkbar', 'data-wg': 'bulk-bar' }, [
		E('span', { 'style': 'font-weight:bold' }, [
			'%d %s'.format(Object.keys(state.devTable.selected).length, _('selected'))
		]),
		sel,
		E('button', {
			'class': 'btn cbi-button cbi-button-action', 'data-wg': 'bulk-move',
			'click': function() { return bulkMove(sel.value || ''); }
		}, [ _('Move to group') ]),
		E('button', {
			'class': 'btn cbi-button cbi-button-negative', 'data-wg': 'bulk-unassign',
			'click': function() { return bulkMove(''); }
		}, [ _('Unassign') ]),
		E('button', {
			'class': 'btn cbi-button', 'data-wg': 'bulk-clear',
			'click': function() {
				state.devTable.selected = {};
				rebuildDevicesPage();
			}
		}, [ _('Clear selection') ])
	]);
}

/* bulk move (#48): stage every selected device (no-op skips), ONE
 * save+apply, full reload, selection cleared; failure -> toast +
 * reload (the staged config stays, the pending pill stays honest —
 * the B7 semantics). Unassign confirms first (a silent unregister
 * would be a surprise). */
function bulkMove(target) {
	if (state.busy)
		return;
	if (state.statusOk === false) {
		ui.addNotification(null, E('p', {}, _('State is DRIFT — bulk moves are disabled until the router re-syncs.')), 'error');
		return;
	}
	var macs = Object.keys(state.devTable.selected).filter(function(mac) {
		var mm = findMember(mac);
		return (mm ? (mm.group || '') : '') != target;
	});
	if (!macs.length) {
		state.devTable.selected = {};
		rebuildDevicesPage();
		return;
	}

	var go = function() {
		macs.forEach(function(mac) { stageAssign(mac, target); });
		state.busy = true;
		return uci.save().then(function() {
			return uci.apply(5);
		}).then(function() {
			return applyNow();
		}).then(function() {
			state.busy = false;
			state.devTable.selected = {};
			return reloadState().then(rebuildDevicesPage);
		}).then(function() {
			/* uci.save() lit the "Unsaved Changes" badge; re-query it */
			return ui.changes.init();
		}).catch(function(e) {
			state.busy = false;
			ui.addNotification(null, E('p', {}, _('Bulk move failed — the change is rolled back (%s).').format((e && e.message) || 'error')), 'error');
			return reloadState().then(rebuildDevicesPage);
		});
	};

	if (!target) {
		ui.showModal(_('Unassign devices'), E('div', { 'style': 'max-width:32em' }, [
			E('p', {}, _('Unassign %d device(s)? They fall back to the main routing table.').format(macs.length)),
			E('div', { 'style': 'display:flex; gap:.5em; justify-content:flex-end; margin-top:1em' }, [
				E('button', {
					'class': 'btn cbi-button',
					'click': ui.createHandlerFn(null, function() { ui.hideModal(); })
				}, [ _('Cancel') ]),
				E('button', {
					'class': 'btn cbi-button cbi-button-negative important',
					'click': ui.createHandlerFn(null, function() { ui.hideModal(); return go(); })
				}, [ _('Unassign') ])
			])
		]));
		return;
	}
	return go();
}

/* ---------- Device details drawer (#48) ---------- */

function openDeviceDrawer(mac) {
	state.devTable.drawerMac = mac;
	state.devTable.drawerDirty = false;
	rebuildDevicesPage();
}

/* × / Cancel: close, discarding the staged client-side config when the
 * drawer edited anything (the #49 panelCancel pattern); resolves after
 * the discard-reload rebuild */
function closeDeviceDrawer() {
	var dirty = state.devTable.drawerDirty;
	state.devTable.drawerMac = null;
	state.devTable.drawerDirty = false;
	if (dirty) {
		try { uci.unload('wanguard'); } catch (e) { /* old LuCI */ }
		return uci.load('wanguard').then(rebuildDevicesPage);
	}
	rebuildDevicesPage();
	return Promise.resolve();
}

/* clipboard helper: navigator.clipboard is unavailable on the router's
 * http:// LuCI (no secure context) — the execCommand fallback keeps
 * the copy buttons alive; every failure path degrades to a toast,
 * never throws */
function copyText(text) {
	var done = function(okflag) {
		ui.addNotification(null, E('p', {},
			okflag ? _('Copied: %s').format(text) : _('Copy failed')),
			okflag ? 'info' : 'error');
	};
	try {
		if (typeof navigator != 'undefined' && navigator.clipboard &&
			typeof navigator.clipboard.writeText == 'function') {
			navigator.clipboard.writeText(text).then(function() { done(true); },
				function() { copyFallback(text, done); });
			return;
		}
	}
	catch (e) { /* fall through to the fallback */ }
	copyFallback(text, done);
}

function copyFallback(text, done) {
	var okflag = false;
	try {
		if (typeof document != 'undefined' && typeof document.createElement == 'function' &&
			document.body) {
			var ta = document.createElement('textarea');
			ta.value = text;
			ta.setAttribute('readonly', '');
			ta.style.position = 'fixed';
			ta.style.opacity = '0';
			document.body.appendChild(ta);
			ta.select();
			try { okflag = (document.execCommand('copy') === true); }
			catch (e) { okflag = false; }
			document.body.removeChild(ta);
		}
	}
	catch (e) { okflag = false; }
	done(okflag);
}

function buildDeviceDrawer(mac) {
	var drift = (state.statusOk === false);
	var d = inventoryOf(mac) || {};

	var field = function(lbl, node) {
		return E('div', { 'class': 'wg-field' }, [ E('label', {}, [ lbl ]), node ]);
	};
	var copyRow = function(text) {
		return E('div', { 'class': 'wg-copyrow' }, [
			E('span', {}, [ text ]),
			E('button', {
				'class': 'wg-copy', 'data-wg': 'copy',
				'title': _('Copy'), 'aria-label': _('Copy'),
				'click': function() { copyText(text); }
			}, [ _('Copy') ])
		]);
	};

	var sel = E('select', { 'class': 'cbi-input-select', 'data-wg': 'drawer-group' });
	sel.appendChild(E('option', { 'value': '' }, [ _('Unassigned') ]));
	groupChoices().forEach(function(g) {
		sel.appendChild(E('option', { 'value': g[0] }, [ g[1] ]));
	});
	sel.value = (findMember(mac) || { group: '' }).group || '';
	sel.disabled = drift || state.busy;
	sel.addEventListener('change', function() {
		var target = sel.value || '';
		var mm = findMember(mac);
		var cur = mm ? (mm.group || '') : '';
		if (cur == target)
			return;
		stageAssign(mac, target);
		state.devTable.drawerDirty = true;
		rebuildDevicesPage();
	});

	/* the read-only route line follows the STAGED selection: what the
	 * device will use after Save (the panel-plate honesty, #49) */
	var rg = boardGroups().filter(function(g) { return g.name == (sel.value || ''); })[0];
	var routeLine;
	if (rg) {
		var c = groupRouteCell(rg);
		routeLine = routeChipNode(c.type, c.text, c.title);
	}
	else
		routeLine = E('span', { 'class': 'wg-unassigned' }, [ '—' ]);

	/* #121: segment label + lease ip. The lease itself is rendered by
	 * `wanguard segapply` (Save&Apply runs it after `apply`); here only
	 * the plain UCI options are staged. Requires membership (the lease
	 * hangs off a member section; cmd_add always creates one). */
	var mm = findMember(mac);
	var segSel = E('select', { 'class': 'cbi-input-select', 'data-wg': 'drawer-segment' });
	segSel.appendChild(E('option', { 'value': '' }, [ _('None') ]));
	SEGMENT_TYPES.forEach(function(s) {
		segSel.appendChild(E('option', { 'value': s[0] }, [ _(s[1]) ]));
	});
	segSel.value = mm ? (mm.segment || '') : '';
	segSel.disabled = drift || state.busy || !mm;
	if (!mm)
		segSel.title = _('Register the device in a group first');
	segSel.addEventListener('change', function() {
		var cur = (findMember(mac) || { segment: '' }).segment || '';
		if (cur == segSel.value)
			return;
		stageSegment(mac, segSel.value, segIpInput.value);
		state.devTable.drawerDirty = true;
		rebuildDevicesPage();
	});

	var segIpInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'data-wg': 'drawer-seg-ip',
		'placeholder': '192.168.200.20',
		'aria-label': _('Segment IP (static lease)'),
		'value': mm ? (mm.ip || '') : ''
	});
	segIpInput.disabled = drift || state.busy || !mm || !segSel.value;
	segIpInput.addEventListener('change', function() {
		if (!segSel.value)
			return;
		var v = segIpInput.value.replace(/^\s+|\s+$/g, '');
		if (v && !validSegmentIp(v)) {
			ui.addNotification(null, E('p', {},
				_('Invalid IP address — dotted quad, e.g. 192.168.200.20')), 'error');
			segIpInput.value = (findMember(mac) || { ip: '' }).ip || '';
			return;
		}
		var before = (findMember(mac) || { ip: '' }).ip || '';
		if (v == before)
			return;
		stageSegment(mac, segSel.value, v);
		state.devTable.drawerDirty = true;
	});

	var body = E('div', { 'class': 'wg-drawer', 'data-wg': 'drawer' }, [
		E('h3', {}, [
			E('button', {
				'class': 'wg-drawer-close', 'data-wg': 'drawer-close',
				'title': _('Close'), 'aria-label': _('Close'),
				'click': function() { return closeDeviceDrawer(); }
			}, [ '×' ]),
			d.type ? typeIcon(d.type) : E([]),
			E('span', {}, [ macLabel(mac) ]),
			E('span', { 'class': d.online ? 'wg-on' : 'wg-off' },
				[ (d.online ? '● ' : '○ ') + (d.online ? _('Online') : _('Offline')) ])
		]),
		field(_('Hostname'), E('span', { 'data-wg': 'drawer-host' }, [ d.name || '—' ])),
		field(_('IP address'), d.ip ? copyRow(d.ip) : E('span', {}, [ '—' ])),
		field(_('MAC address'), copyRow(mac)),
		field(_('Group'), sel),
		field(_('Configured route'), E('div', { 'data-wg': 'drawer-route' }, [ routeLine ])),
		field(_('Segment'), segSel),
		field(_('Segment IP (lease)'), segIpInput),
		E('div', { 'class': 'wg-plate' }, [
			_('Assignment reflects configuration, not a live traffic test.')
		])
	]);

	/* #121: a segment without a valid lease ip renders the chip only —
	 * say so before the user goes looking for the dhcp lease */
	if (mm && segSel.value && !validSegmentIp(segIpInput.value))
		body.appendChild(E('div', { 'class': 'wg-plate', 'data-wg': 'drawer-seg-hint' }, [
			_('No valid segment IP — Save renders the chip only (no static DHCP lease).')
		]));

	if (drift)
		body.appendChild(E('div', { 'class': 'wg-plate', 'data-wg': 'drawer-drift' }, [
			_('DRIFT — read-only until the router re-syncs.')
		]));

	var saveAttrs = {
		'class': 'btn cbi-button cbi-button-action important', 'data-wg': 'drawer-save',
		'click': ui.createHandlerFn(null, function() { return drawerSave(mac); })
	};
	if (drift)
		saveAttrs['disabled'] = 'disabled';
	body.appendChild(E('div', { 'style': 'display:flex; justify-content:flex-end; gap:.5em; margin-top:1em' }, [
		E('button', {
			'class': 'btn cbi-button', 'data-wg': 'drawer-cancel',
			'click': ui.createHandlerFn(null, function() { return closeDeviceDrawer(); })
		}, [ _('Cancel') ]),
		E('button', saveAttrs, [ _('Save changes') ])
	]));

	return body;
}

/* drawer Save: commit the staged assignment through the hosting view's
 * Save & Apply (uci.apply + `wanguard apply` — the #49 panel path);
 * the drawer STAYS OPEN with the refreshed data; failure -> toast +
 * staged-config discard (rollback), drawer still open */
function drawerSave(mac) {
	state.devTable.drawerDirty = false;
	state.busy = true;
	var host = state.saveHost;
	var finish = function() {
		state.busy = false;
		return reloadState().then(rebuildDevicesPage);
	};
	return Promise.resolve(host && host.handleSaveApply ? host.handleSaveApply(null, 'apply') : null)
		.then(finish, function(e) {
			state.busy = false;
			ui.addNotification(null, E('p', {}, _('Saving %s failed — the change is rolled back (%s).').format(macLabel(mac), (e && e.message) || 'error')), 'error');
			try { uci.unload('wanguard'); } catch (err) { /* old LuCI */ }
			return uci.load('wanguard').then(function() { return reloadState(); })
				.then(rebuildDevicesPage);
		});
}

/* ---------- page builders (#48) ---------- */

function buildDevicesPage() {
	var root = E('div', {});
	state.devLeaseHolder = E('div', {});
	root.appendChild(state.devLeaseHolder);
	/* the toolbar is built ONCE and lives outside the table rebuild:
	 * replacing the search input on every debounced keystroke would
	 * drop the focus mid-word (the overview keeps its toolbar static
	 * too — only the board container is rebuilt) */
	state.devToolbarHolder = E('div', {});
	root.appendChild(state.devToolbarHolder);
	state.devWrap = E('div', {});
	root.appendChild(state.devWrap);
	root.appendChild(buildBoardFooter());
	state.devToolbarHolder.appendChild(buildDevicesToolbar());
	rebuildDevicesPage();
	return root;
}

function rebuildDevicesPage() {
	if (!state.devWrap)
		return;
	pruneSelection();
	var t = state.devTable;
	var gmap = {};
	boardGroups().forEach(function(g) { gmap[g.name] = g; });

	var wrap = E('div', {});
	if (state.statusOk === false)
		wrap.appendChild(E('div', { 'class': 'alert-message warning', 'style': 'margin-bottom:1em' }, [
			_('State is DRIFT — the page is read-only until the router re-syncs (keepalive repairs this automatically within ~10 s).')
		]));

	if (Object.keys(t.selected).length)
		wrap.appendChild(buildBulkBar());

	var table = E('table', { 'class': 'wg-dtable', 'data-wg': 'dev-table' });
	table.appendChild(devSortHead());
	var rows = devicesView();
	rows.forEach(function(r) { table.appendChild(devRow(r, gmap)); });
	if (!rows.length)
		table.appendChild(E('tr', {}, [
			E('td', { 'colspan': String(DEV_COLS.length + 1), 'class': 'wg-empty' },
				[ _('No devices match the current filters') ])
		]));
	wrap.appendChild(E('div', { 'class': 'wg-dtable-wrap' }, [ table ]));

	if (t.drawerMac)
		wrap.appendChild(buildDeviceDrawer(t.drawerMac));

	state.devWrap.innerHTML = '';
	state.devWrap.appendChild(wrap);
	updateBoardFooter();
}

function reloadDevicesPage() {
	return load().then(rebuildDevicesPage);
}

/* ---------- Diagnostics page (#50; data plane = CLI #44/#45) ----------
 *
 * Read-only page over `wanguard syncstatus|events|diag|inspect|
 * diag-report` (docs/spike-ucode/wand.uc, TAB grammar). The only RPC is
 * the file.exec on /usr/bin/wanguard the ACL already grants — no new
 * rpcd surface. An old CLI (empty/malformed stdout, missing subcommand)
 * degrades to per-panel "unavailable" states; nothing throws.
 *
 * Poll contract (the thin view wires it): the light set (syncstatus,
 * events, diag health, grouplist) refreshes every 15 s — that is what
 * the status cards, the event feed and Service health read. The heavy
 * dumps (rules/tables/nft) are SNAPSHOTS loaded on tab open / Refresh —
 * a 15 s refetch would keep resetting the reader's scroll and selection
 * without new information (the Summary plate says exactly that). */

function parseSyncstatus(out) {
	/* status=|last_apply=|age= lines (wand.uc cmd_syncstatus); null when
	 * the CLI predates #44 (empty/malformed output) */
	var r = { status: '', lastApply: null, ageSec: null, fetchedAt: 0 };
	(out || '').split('\n').forEach(function(line) {
		var m = line.match(/^(status|last_apply|age)=(.*)$/);
		if (!m)
			return;
		if (m[1] == 'status')
			r.status = m[2];
		else if (m[1] == 'last_apply' && /^\d+$/.test(m[2]))
			r.lastApply = parseInt(m[2], 10);
		else if (m[1] == 'age' && /^\d+$/.test(m[2]))
			r.ageSec = parseInt(m[2], 10);
	});
	return r.status ? r : null;
}

function parseEvents(out) {
	/* ring tail rows: ts<TAB>code<TAB>detail (#44); garbage lines are
	 * skipped — the ring is machine-written, a foreign line is not a
	 * rendering emergency */
	var evs = [];
	(out || '').split('\n').forEach(function(line) {
		if (!line.trim())
			return;
		var f = line.split('\t');
		if (f.length < 2 || !/^\d+$/.test(f[0]))
			return;
		evs.push({ ts: parseInt(f[0], 10), code: f[1], detail: f.slice(2).join('\t') });
	});
	return evs;
}

function eventView(ev) {
	/* presentation mapping per ring code: icon class + human text.
	 * ok = healthy lifecycle (apply/validate/repair/flush/failback),
	 * warn = a guardrail tripped (failover, LB overflow),
	 * error = state or apply is broken (drift, apply_err) */
	var map = {
		apply_ok:         [ 'ok', (ev.detail == 'applied') ? _('Rules synchronized') : _('In-sync heartbeat') ],
		config_validated: [ 'ok', _('Configuration validated') ],
		restored:         [ 'ok', _('Drift repaired') ],
		flush:            [ 'ok', _('Flows flushed: %s').format(ev.detail) ],
		failback:         [ 'ok', _('Failback: %s').format(ev.detail) ],
		failover:         [ 'warn', _('Failover: %s').format(ev.detail) ],
		lbover:           [ 'warn', _('LB overflow: %s').format(ev.detail) ],
		degraded:         [ 'warn', _('Degraded (high RTT): %s').format(ev.detail) ],
		recovered:        [ 'ok', _('RTT recovered: %s').format(ev.detail) ],
		drift:            [ 'error', _('Drift detected: %s').format(ev.detail) ],
		apply_err:        [ 'error', _('Apply error: %s').format(ev.detail) ]
	};
	var v = map[ev.code];
	if (!v)
		v = [ 'warn', '%s: %s'.format(ev.code, ev.detail) ];
	return { icon: v[0], text: v[1] };
}

function formatEventTime(ts) {
	/* local HH:MM:SS for a ring unix-ts (padded manually — the %d of
	 * String.format eats the leading zero) */
	var d = new Date(ts * 1000);
	var p2 = function(n) { return (n < 10 ? '0' : '') + n; };
	return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
}

function parseDiagHealth(out) {
	/* `diag health` rows (wand.uc diag_health); null on old CLIs */
	var h = null;
	var ensure = function() {
		if (!h)
			h = { wanguard: 'unknown', mihomo: 'unknown', config: '', warnings: [], version: '' };
		return h;
	};
	(out || '').split('\n').forEach(function(line) {
		if (!line.trim())
			return;
		var f = line.split('\t');
		if (f[0] == 'service' && f[1])
			ensure()[f[1]] = f[2] || 'unknown';
		else if (f[0] == 'config')
			ensure().config = f[1] || '';
		else if (f[0] == 'warning')
			ensure().warnings.push(f.slice(1).join('\t'));
		else if (f[0] == 'version')
			ensure().version = f[1] || '';
	});
	return h;
}

function parseDiag(out) {
	/* split diag output on `section\t<name>` headers into
	 * { name: [verbatim lines] } — the dump lines keep their original
	 * (nft-indented) shape; blank lines are dropped for display */
	var sections = {};
	var cur = null;
	(out || '').split('\n').forEach(function(line) {
		var f = line.split('\t');
		if (f[0] == 'section' && f[1]) {
			cur = (sections[f[1]] = sections[f[1]] || []);
			return;
		}
		if (cur && line.trim())
			cur.push(line);
	});
	return sections;
}

function parseGrouplistFull(out) {
	/* ALL `wanguard grouplist` rows for the Diagnostics summary (#50):
	 * direct/direct-lb/proxy, one row per LB slot. The #40 parseGrouplist
	 * (direct-lb only -> state.LB_GROUPLIST) stays byte-untouched. */
	var rows = [];
	(out || '').split('\n').forEach(function(line) {
		var f = line.trim().split(/\s+/);
		if (f.length < 7 || f[0] == 'GROUP')
			return;
		rows.push({
			group: f[0], type: f[1], iface: f[2],
			mark: parseInt(f[3], 10), table: parseInt(f[4], 10),
			device: f[5], members: f[6]
		});
	});
	return rows;
}

function parseInspect(out) {
	/* `inspect` rows -> structured result (wand.uc cmd_inspect); null on
	 * empty output = the unresolvable-query contract answer (rc 1) or an
	 * old CLI. slot sub-fields are key=value TABs, member= is optional. */
	var r = null;
	var ensure = function() {
		if (!r)
			r = { device: '', mac: '', name: '', ip: '', online: false,
				group: '', segment: '', lease: '', note: '', slots: [], set: null, rules: [] };
		return r;
	};
	(out || '').split('\n').forEach(function(line) {
		if (!line.trim())
			return;
		var f = line.split('\t');
		var h = ensure();
		if (f[0] == 'device')
			h.device = f[1] || '';
		else if (f[0] == 'mac')
			h.mac = f[1] || '';
		else if (f[0] == 'name')
			h.name = f[1] || '';
		else if (f[0] == 'ip')
			h.ip = f[1] || '';
		else if (f[0] == 'online')
			h.online = (f[1] == '1');
		else if (f[0] == 'group')
			h.group = f[1] || '';
		else if (f[0] == 'segment') /* #121, only for segmented members */
			h.segment = f[1] || '';
		else if (f[0] == 'lease') /* #121 */
			h.lease = f[1] || '';
		else if (f[0] == 'note')
			h.note = f.slice(1).join('\t');
		else if (f[0] == 'slot') {
			var s = { type: f[1] || '', mark: null, table: null, prio: null,
				configured: '', member: '', live: '' };
			f.slice(2).forEach(function(kv) {
				var i = kv.indexOf('=');
				if (i == -1)
					return;
				var k = kv.slice(0, i), v = kv.slice(i + 1);
				if (k == 'mark' || k == 'table' || k == 'prio')
					s[k] = parseInt(v, 10);
				else
					s[k] = v;
			});
			h.slots.push(s);
		}
		else if (f[0] == 'set')
			h.set = { name: f[1] || '', state: f[2] || '' };
		else if (f[0] == 'rule')
			h.rules.push({ chain: f[1] || '', tag: f[2] || '',
				handle: (f[3] || '').replace(/^handle=/, '') });
	});
	return r;
}

function formatAge(sec) {
	/* "3 seconds ago" style for the Last-successful-sync card */
	if (sec == null || isNaN(sec))
		return _('unknown');
	if (sec < 60)
		return _('%d seconds ago').format(sec);
	if (sec < 3600)
		return _('%d minutes ago').format(Math.floor(sec / 60));
	if (sec < 86400)
		return _('%d hours ago').format(Math.floor(sec / 3600));
	return _('%d days ago').format(Math.floor(sec / 86400));
}

function diagSyncAge() {
	/* live age: the polled ageSec drifts forward between polls */
	var s = state.diag.sync;
	if (!s || s.ageSec == null)
		return null;
	var drift = Math.max(0, Math.floor((Date.now() - (s.fetchedAt || Date.now())) / 1000));
	return s.ageSec + drift;
}

function diagnosticsLoad() {
	/* the light poll set: syncstatus + events + diag health + grouplist
	 * (one exec each). Empty/failed answers -> null data -> "unavailable"
	 * panels; syncstatus is the availability probe. */
	return Promise.all([
		callWanguard('/usr/bin/wanguard', [ 'syncstatus' ]).catch(function() { return null; }),
		callWanguard('/usr/bin/wanguard', [ 'events', '20' ]).catch(function() { return null; }),
		callWanguard('/usr/bin/wanguard', [ 'diag', 'health' ]).catch(function() { return null; }),
		callWanguard('/usr/bin/wanguard', [ 'grouplist' ]).catch(function() { return null; })
	]).then(function(data) {
		state.diag.sync = parseSyncstatus((data[0] && data[0].stdout) || '');
		if (state.diag.sync)
			state.diag.sync.fetchedAt = Date.now();
		state.diag.events = parseEvents((data[1] && data[1].stdout) || '');
		state.diag.health = parseDiagHealth((data[2] && data[2].stdout) || '');
		state.diag.grouplist = parseGrouplistFull((data[3] && data[3].stdout) || '');
		state.diag.available = (state.diag.sync != null);
	});
}

function diagFetchSection(sec) {
	/* one diag section (rules|tables|nft) -> verbatim lines; a failed or
	 * empty answer stores null (the tab renders "unavailable"). Loaded
	 * once per session; Refresh refetches what is on the page. */
	if (state.diag.busyDump[sec])
		return Promise.resolve();
	state.diag.busyDump[sec] = true;
	rebuildDiagnosticsPage();
	return callWanguard('/usr/bin/wanguard', [ 'diag', sec ]).then(function(res) {
		var sections = parseDiag((res && res.stdout) || '');
		state.diag.dumps[sec] = sections[sec] || null;
		state.diag.loadedTabs[sec] = true;
		state.diag.busyDump[sec] = false;
		rebuildDiagnosticsPage();
	}).catch(function() {
		state.diag.dumps[sec] = null;
		state.diag.loadedTabs[sec] = true;
		state.diag.busyDump[sec] = false;
		rebuildDiagnosticsPage();
	});
}

function diagSetTab(tab) {
	/* tab switch: the heavy sections load lazily on first open */
	state.diag.activeTab = tab;
	if ((tab == 'rules' || tab == 'tables' || tab == 'nft') && !state.diag.loadedTabs[tab])
		return diagFetchSection(tab);
	rebuildDiagnosticsPage();
	return Promise.resolve();
}

function diagViewRules(group) {
	/* Inspect -> nftables tab with the group's wg:<group>: rules
	 * highlighted (the applied-state proof for that device) */
	state.diag.highlightGroup = group || '';
	state.diag.activeTab = 'nft';
	if (!state.diag.loadedTabs.nft)
		return diagFetchSection('nft');
	rebuildDiagnosticsPage();
	return Promise.resolve();
}

function diagInspect(q) {
	/* `wanguard inspect <q>`; unparseable/failed output -> failed=true —
	 * the "not found" inline state is a valid contract answer, not an
	 * exception path */
	q = (q == null) ? '' : ('' + q);
	state.diag.inspect.q = q;
	if (!q.trim()) {
		state.diag.inspect.result = null;
		state.diag.inspect.failed = false;
		rebuildDiagnosticsPage();
		return Promise.resolve();
	}
	state.diag.inspect.busy = true;
	rebuildDiagnosticsPage();
	return callWanguard('/usr/bin/wanguard', [ 'inspect', q.trim() ]).then(function(res) {
		state.diag.inspect.busy = false;
		var r = parseInspect((res && res.stdout) || '');
		state.diag.inspect.result = r;
		state.diag.inspect.failed = !r;
		rebuildDiagnosticsPage();
	}).catch(function() {
		state.diag.inspect.busy = false;
		state.diag.inspect.result = null;
		state.diag.inspect.failed = true;
		rebuildDiagnosticsPage();
	});
}

function diagnosticsRefresh() {
	/* the Refresh button: the light set + every opened dump + a running
	 * inspect query — everything the page has shown, fresh */
	var jobs = [ diagnosticsLoad() ];
	[ 'rules', 'tables', 'nft' ].forEach(function(sec) {
		if (state.diag.loadedTabs[sec])
			jobs.push(diagFetchSection(sec));
	});
	if (state.diag.inspect.q.trim())
		jobs.push(diagInspect(state.diag.inspect.q));
	return Promise.all(jobs).then(function() {
		rebuildDiagnosticsPage();
	});
}

function diagSaveFile(text) {
	/* Blob + a[download]: no secure-context requirement, so this works
	 * on the router's http:// LuCI; every failure degrades to a toast
	 * with the SSH fallback (never throws) */
	try {
		if (typeof Blob != 'function' || typeof URL == 'undefined' ||
			typeof URL.createObjectURL != 'function')
			throw new Error('no blob support');
		var blob = new Blob([ text ], { type: 'text/plain' });
		var url = URL.createObjectURL(blob);
		var a = document.createElement('a');
		a.href = url;
		a.download = 'wanguard-diag-report-' +
			new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19) + '.txt';
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		if (typeof setTimeout == 'function')
			setTimeout(function() {
				try { URL.revokeObjectURL(url); } catch (e) { /* gone already */ }
			}, 5000);
		return true;
	}
	catch (e) {
		ui.addNotification(null, E('p', {},
			_('Download failed — fetch the report over SSH: wanguard diag-report')), 'error');
		return false;
	}
}

function diagDownloadReport() {
	/* "Download report": diag-report (the #45 one-shot) as a file */
	if (state.diag.reportBusy)
		return Promise.resolve();
	state.diag.reportBusy = true;
	rebuildDiagnosticsPage();
	return callWanguard('/usr/bin/wanguard', [ 'diag-report' ]).then(function(res) {
		state.diag.reportBusy = false;
		var text = (res && res.stdout) || '';
		if (!text.trim()) {
			ui.addNotification(null, E('p', {},
				_('Report unavailable — update the wanguard package (old CLI).')), 'error');
			rebuildDiagnosticsPage();
			return;
		}
		diagSaveFile(text);
		rebuildDiagnosticsPage();
	}).catch(function() {
		state.diag.reportBusy = false;
		ui.addNotification(null, E('p', {},
			_('Report failed — try again or fetch it over SSH.')), 'error');
		rebuildDiagnosticsPage();
	});
}

/* ---------- Diagnostics page builders (#50) ---------- */

var DIAG_TABS = [
	[ 'summary', 'Summary' ],
	[ 'rules', 'IP rules' ],
	[ 'tables', 'Routing tables' ],
	[ 'nft', 'nftables' ]
];

function diagPillNode(kind, text) {
	var color = { ok: '#22c55e', warn: '#ea580c', error: '#d9534f', muted: '#999' }[kind] || '#999';
	return E('span', { 'class': 'wg-dpill', 'data-pill': kind }, [
		E('span', { 'class': 'wg-dot', 'style': 'background:%s'.format(color) }, []),
		text
	]);
}

function diagSyncVerdict() {
	/* the shared in-sync/DRIFT verdict (Configuration card, Routing
	 * rules card, Summary State column) — from syncstatus, the live
	 * probe; the header pill stays on `wanguard list` (unchanged) */
	var s = state.diag.sync;
	if (!state.diag.available || !s)
		return { kind: 'muted', text: _('Unavailable') };
	if (s.status == 'drift')
		return { kind: 'error', text: 'DRIFT' };
	if (s.status == 'in-sync')
		return { kind: 'ok', text: _('In sync') };
	return { kind: 'muted', text: s.status || _('unknown') };
}

function diagRowState(mutedText) {
	/* verdict -> the Applied / Out of sync wording (cards and rows) */
	var v = diagSyncVerdict();
	if (v.kind == 'ok')
		return { kind: 'ok', text: _('Applied') };
	if (v.kind == 'error')
		return { kind: 'error', text: _('Out of sync') };
	return { kind: 'muted', text: mutedText };
}

function diagStatusCard(title, state2) {
	return E('div', { 'class': 'wg-dcard' + (state2.kind == 'error' ? ' wg-dcard-bad' : '') }, [
		E('div', { 'class': 'wg-dcard-title' }, [ title ]),
		E('div', { 'class': 'wg-dcard-value' }, [ diagPillNode(state2.kind, state2.text) ])
	]);
}

function diagTypeCell(row) {
	/* WAN vs VPN via the netifd proto (wireguard = VPN — the #47 rule);
	 * grouplist has no proto, the dump does */
	if (row.type == 'proxy')
		return _('Proxy');
	if (row.type == 'direct-lb')
		return 'LB';
	var proto = state.ifaceProto[row.iface] || '';
	return (proto == 'wireguard') ? 'VPN' : 'WAN';
}

function diagMarkText(mark) {
	/* the prototype renders marks as hex: 100 -> 0x64 */
	return (mark != null && !isNaN(mark)) ? '0x' + mark.toString(16) : '—';
}

function diagLbWeight(row) {
	/* best-effort weight for an LB slot row — the client-side #40 math
	 * (staged config) matched onto the applied slot by mark; '' when the
	 * two diverge (honest: no invented numbers) */
	try {
		var slots = (lbSlotMap()[row.group] || {}).slots || [];
		for (var i = 0; i < slots.length; i++)
			if (slots[i].mark == row.mark)
				return ' · %d%%'.format(slots[i].b);
	}
	catch (e) { /* degrade silently */ }
	return '';
}

function diagSummaryNode() {
	var wrap = E('div', {});
	var rows = state.diag.grouplist || [];
	if (!state.diag.available) {
		wrap.appendChild(E('div', { 'class': 'wg-unavail' }, [
			_('Routing data unavailable — update the wanguard package (diag needs CLI #45).')
		]));
		return wrap;
	}
	if (!rows.length) {
		wrap.appendChild(E('div', { 'class': 'wg-unavail' }, [
			_('No routed groups (wanguard grouplist is empty).')
		]));
		return wrap;
	}
	var st = diagRowState(_('—'));
	var t = E('table', { 'class': 'wg-dtable', 'data-wg': 'diag-summary' });
	t.appendChild(E('tr', {}, [ 'Route', 'Type', 'Table', 'Mark', 'State' ].map(function(hh) {
		return E('th', {}, [ _(hh) ]);
	})));
	rows.forEach(function(r) {
		var routeCell;
		if (r.type == 'direct-lb') {
			/* one row per slot (issue #50): member + weight under the name */
			routeCell = E('div', {}, [
				E('div', {}, [ r.group ]),
				E('div', { 'class': 'wg-slots' }, [ '→ %s%s'.format(r.iface, diagLbWeight(r)) ])
			]);
		}
		else
			routeCell = E('div', {}, [ r.group ]);
		t.appendChild(E('tr', {}, [
			E('td', {}, [ routeCell ]),
			E('td', {}, [ diagTypeCell(r) ]),
			E('td', {}, [ String(r.table) ]),
			E('td', {}, [ diagMarkText(r.mark) ]),
			E('td', {}, [ diagPillNode(st.kind, st.text) ])
		]));
	});
	wrap.appendChild(t);
	wrap.appendChild(E('div', { 'class': 'wg-hint' }, [
		_('Configuration matches the last applied ruleset. This is not a live connectivity test.')
	]));
	return wrap;
}

function diagPreNode(sec) {
	/* a diag dump tab: monospace, scrollable, copyable; nft lines carrying
	 * the highlighted group's wg:<group>: tags get the yellow mark */
	var wrap = E('div', {});
	if (state.diag.busyDump[sec]) {
		wrap.appendChild(E('div', { 'class': 'wg-unavail' }, [ _('Loading…') ]));
		return wrap;
	}
	var lines = state.diag.dumps[sec];
	if (lines == null) {
		wrap.appendChild(E('div', { 'class': 'wg-unavail' }, [
			_('Section unavailable — update the wanguard package (diag needs CLI #45).')
		]));
		return wrap;
	}
	var hl = (sec == 'nft') ? state.diag.highlightGroup : '';
	var kids = [];
	lines.forEach(function(line, i) {
		if (i)
			kids.push('\n');
		if (hl && line.indexOf('wg:' + hl + ':') != -1)
			kids.push(E('span', { 'class': 'wg-hl' }, [ line ]));
		else
			kids.push(line);
	});
	wrap.appendChild(E('div', { 'class': 'wg-copyrow', 'style': 'justify-content:flex-end;margin-bottom:.35em' }, [
		E('button', {
			'class': 'wg-copy', 'data-wg': 'diag-copy-' + sec,
			'title': _('Copy'), 'aria-label': _('Copy'),
			'click': function() { copyText(lines.join('\n')); }
		}, [ _('Copy') ])
	]));
	wrap.appendChild(E('pre', { 'class': 'wg-pre', 'data-wg': 'diag-pre-' + sec },
		kids.length ? kids : [ _('(empty)') ]));
	return wrap;
}

function diagHealthRow(label, kind, text) {
	return E('div', { 'class': 'wg-drow' }, [
		E('span', { 'class': 'wg-drow-label' }, [ label ]),
		E('span', { 'class': 'wg-drow-val' }, [ diagPillNode(kind, text) ])
	]);
}

function rebuildDiagCards() {
	var h = state.diagHolders;
	if (!h)
		return;
	var v = diagSyncVerdict();
	var rules = diagRowState(_('Unavailable'));
	var mh = state.diag.health;
	var mihomo;
	if (!state.diag.available || !mh)
		mihomo = { kind: 'muted', text: _('Unavailable') };
	else if (mh.mihomo == 'running')
		mihomo = { kind: 'ok', text: _('Running') };
	else if (mh.mihomo == 'stopped')
		mihomo = { kind: 'error', text: _('Stopped') };
	else
		mihomo = { kind: 'muted', text: mh.mihomo || _('unknown') };
	var syncCard;
	if (!state.diag.available || !state.diag.sync)
		syncCard = { kind: 'muted', text: _('Unavailable') };
	else if (state.diag.sync.lastApply == null)
		syncCard = { kind: 'muted', text: _('Never') };
	else
		syncCard = { kind: 'ok', text: formatAge(diagSyncAge()) };

	h.cards.innerHTML = '';
	[
		diagStatusCard(_('Configuration'), v),
		diagStatusCard(_('Routing rules'), rules),
		diagStatusCard(_('Mihomo'), mihomo),
		diagStatusCard(_('Last successful sync'), syncCard)
	].forEach(function(c) { h.cards.appendChild(c); });
}

function rebuildDiagRouting() {
	var h = state.diagHolders;
	if (!h)
		return;
	var panel = E('div', { 'class': 'wg-dpanel' });
	panel.appendChild(E('h3', {}, [ _('Routing state') ]));
	var tabs = E('div', { 'class': 'wg-tabs', 'role': 'tablist' });
	DIAG_TABS.forEach(function(t) {
		tabs.appendChild(E('button', {
			'class': 'wg-tab' + (state.diag.activeTab == t[0] ? ' wg-tab-active' : ''),
			'role': 'tab', 'data-wg': 'diag-tab-' + t[0],
			'aria-selected': (state.diag.activeTab == t[0]) ? 'true' : 'false',
			'click': function() { diagSetTab(t[0]); }
		}, [ _(t[1]) ]));
	});
	panel.appendChild(tabs);
	panel.appendChild(state.diag.activeTab == 'summary'
		? diagSummaryNode()
		: diagPreNode(state.diag.activeTab));
	h.routing.innerHTML = '';
	h.routing.appendChild(panel);
}

function rebuildDiagEvents() {
	var h = state.diagHolders;
	if (!h)
		return;
	var panel = E('div', { 'class': 'wg-dpanel' });
	panel.appendChild(E('h3', {}, [ _('Recent events') ]));
	if (!state.diag.available) {
		panel.appendChild(E('div', { 'class': 'wg-unavail' }, [
			_('Event feed unavailable — update the wanguard package (events needs CLI #44).')
		]));
	}
	else {
		var evs = (state.diag.events || []).slice().reverse(); /* newest first */
		if (!evs.length) {
			panel.appendChild(E('div', { 'class': 'wg-empty' }, [
				_('No events yet — apply/tick events land here.')
			]));
		}
		else {
			var box = E('div', { 'class': 'wg-ev-scroll', 'data-wg': 'diag-events' });
			evs.forEach(function(ev) {
				var v = eventView(ev);
				box.appendChild(E('div', { 'class': 'wg-ev' }, [
					E('span', { 'class': 'wg-ev-time' }, [ formatEventTime(ev.ts) ]),
					E('span', { 'class': 'wg-ev-ic wg-ev-' + v.icon }, [ '●' ]),
					E('span', { 'class': 'wg-ev-text' }, [ v.text ])
				]));
			});
			panel.appendChild(box);
		}
	}
	h.events.innerHTML = '';
	h.events.appendChild(panel);
}

function rebuildDiagHealth() {
	var h = state.diagHolders;
	if (!h)
		return;
	var panel = E('div', { 'class': 'wg-dpanel' });
	panel.appendChild(E('h3', {}, [ _('Service health') ]));
	var mh = state.diag.health;
	if (!state.diag.available || !mh) {
		panel.appendChild(E('div', { 'class': 'wg-unavail' }, [
			_('Health data unavailable — update the wanguard package (diag needs CLI #45).')
		]));
	}
	else {
		var svcRow = function(name, label) {
			var st = mh[name] || 'unknown';
			return diagHealthRow(label,
				(st == 'running') ? 'ok' : (st == 'stopped' ? 'error' : 'muted'),
				st.charAt(0).toUpperCase() + st.slice(1));
		};
		/* #159: Mihomo + Configuration are the status cards above -
		 * Service health keeps what no card shows (the daemon, the
		 * package, the invalid-config warnings) */
		panel.appendChild(svcRow('wanguard', _('Wanguard')));
		if (mh.config == 'invalid')
			(mh.warnings || []).forEach(function(w) {
				panel.appendChild(E('div', { 'class': 'wg-diag-hint' }, [ '⚠ ' + w ]));
			});
		if (mh.version)
			panel.appendChild(diagHealthRow(_('Package'), 'muted', mh.version));
	}
	h.health.innerHTML = '';
	h.health.appendChild(panel);
}

function inspectRawText(r) {
	/* the raw inspect facts for Advanced details (the same TAB grammar
	 * the CLI prints — copyable verbatim) */
	var lines = [ 'device\t' + r.device ];
	if (r.mac)
		lines.push('mac\t' + r.mac);
	if (r.name)
		lines.push('name\t' + r.name);
	if (r.ip)
		lines.push('ip\t' + r.ip);
	lines.push('online\t' + (r.online ? '1' : '0'));
	if (r.group)
		lines.push('group\t' + r.group);
	r.slots.forEach(function(s) {
		lines.push('slot\t' + s.type +
			'\tmark=' + (s.mark == null ? '-' : s.mark) +
			'\ttable=' + (s.table == null ? '-' : s.table) +
			'\tprio=' + (s.prio == null ? '-' : s.prio) +
			'\tconfigured=' + (s.configured || '-') +
			(s.member ? '\tmember=' + s.member : '') +
			'\tlive=' + (s.live || 'down'));
	});
	if (r.set)
		lines.push('set\t' + r.set.name + '\t' + r.set.state);
	r.rules.forEach(function(x) {
		lines.push('rule\t' + x.chain + '\t' + x.tag + '\thandle=' + x.handle);
	});
	if (r.note)
		lines.push('note\t' + r.note);
	return lines.join('\n');
}

function rebuildDiagInspect() {
	var h = state.diagHolders;
	if (!h || !h.inspectResults)
		return;
	var box = E('div', {});
	var ins = state.diag.inspect;
	if (ins.busy) {
		box.appendChild(E('div', { 'class': 'wg-unavail' }, [ _('Resolving…') ]));
	}
	else if (ins.failed) {
		box.appendChild(E('div', { 'class': 'wg-unavail' }, [
			_('Device not found — try the name, IP or MAC exactly as the router knows it.')
		]));
	}
	else if (ins.result) {
		var r = ins.result;
		if (r.group == '-' || !r.slots.length) {
			/* outside the groups (valid answer) / no allocation slot */
			box.appendChild(diagHealthRow(_('Group'), 'muted',
				r.group == '-' ? _('Not registered') : r.group));
			if (r.note)
				box.appendChild(E('div', { 'class': 'wg-diag-hint' }, [ r.note ]));
		}
		else {
			box.appendChild(diagHealthRow(_('Group'), 'muted', r.group));
			var diverged = 0;
			r.slots.forEach(function(s) {
				var liveOk = s.live && s.live != 'down';
				if (!liveOk)
					diverged++;
				box.appendChild(diagHealthRow(_('Configured route'), 'muted', s.configured || '—'));
				box.appendChild(diagHealthRow(_('Interface (live)'), liveOk ? 'ok' : 'error', s.live || 'down'));
				box.appendChild(diagHealthRow(_('Routing table'), 'muted',
					(s.table != null) ? String(s.table) : '—'));
				if (s.type == 'direct-lb' && s.member)
					box.appendChild(diagHealthRow(_('LB member'), 'muted', s.member));
			});
			if (diverged)
				box.appendChild(E('div', { 'class': 'wg-diag-hint' }, [
					_('%d slot(s) have no live interface — configured vs live differ.').format(diverged)
				]));
		}
		if (r.group && r.group != '-') {
			box.appendChild(E('div', { 'style': 'margin-top:.6em' }, [
				E('button', {
					'class': 'btn cbi-button', 'data-wg': 'diag-viewrules',
					'click': function() { diagViewRules(r.group); }
				}, [ _('View matching rules') ])
			]));
		}
		box.appendChild(E('details', { 'class': 'wg-adv', 'data-wg': 'diag-advanced' }, [
			E('summary', {}, [ _('Advanced details') ]),
			E('div', { 'class': 'wg-diag-hint' }, [ _('Marks, generated rules and interface data.') ]),
			E('pre', { 'class': 'wg-pre wg-pre-s' }, [ inspectRawText(r) ])
		]));
	}
	else {
		box.appendChild(E('div', { 'class': 'wg-hint' }, [
			_('Type a device name, IP or MAC — the live routing facts come from wanguard inspect.')
		]));
	}
	h.inspectResults.innerHTML = '';
	h.inspectResults.appendChild(box);
}

function buildDiagInspectCard() {
	/* built ONCE (the #48 lesson): the search input must survive the
	 * 15 s poll rebuilds mid-word — only the results holder is refilled */
	var card = E('div', { 'class': 'wg-dpanel' });
	card.appendChild(E('h3', {}, [ _('Inspect device') ]));
	var input = E('input', {
		'type': 'search', 'class': 'wg-search', 'data-wg': 'diag-inspect',
		'placeholder': _('Search by device name, IP or MAC'),
		'aria-label': _('Search by device name, IP or MAC'),
		'value': state.diag.inspect.q
	});
	var timer = null;
	input.addEventListener('input', function() {
		if (typeof clearTimeout == 'function')
			clearTimeout(timer);
		timer = (typeof setTimeout == 'function') ? setTimeout(function() {
			diagInspect(input.value);
		}, 400) : null;
	});
	input.addEventListener('keydown', function(ev) {
		/* Enter resolves immediately (no debounce wait) */
		if (ev && ev.key == 'Enter' && typeof clearTimeout == 'function') {
			clearTimeout(timer);
			diagInspect(input.value);
		}
	});
	card.appendChild(input);
	state.diagHolders.inspectResults = E('div', { 'data-wg': 'diag-inspect-results' });
	card.appendChild(state.diagHolders.inspectResults);
	return card;
}

function buildDiagnosticsPage() {
	/* static skeleton (the #48 toolbar lesson): header + action buttons,
	 * the four panel holders and the inspect card are built once; every
	 * rebuild only refills the holders */
	var root = E('div', {});
	state.diagHolders = {
		toolbar: E('div', {}),
		cards: E('div', { 'class': 'wg-diag-cards', 'data-wg': 'diag-cards' }),
		routing: E('div', {}),
		events: E('div', {}),
		health: E('div', {}),
		inspectResults: null
	};

	state.diagHolders.toolbar.appendChild(E('div', { 'class': 'wg-diag-head' }, [
		E('div', { 'class': 'wg-header' }, [
			E('h2', {}, [ _('Diagnostics') ]),
			E('span', { 'class': 'wg-subtitle' }, [ _('Inspect applied routing rules and service health.') ])
		]),
		E('div', { 'class': 'wg-diag-actions' }, [
			E('button', {
				'class': 'btn cbi-button cbi-button-action', 'data-wg': 'diag-refresh',
				'click': function() { diagnosticsRefresh(); }
			}, [ _('Refresh') ]),
			E('button', {
				'class': 'btn cbi-button', 'data-wg': 'diag-download',
				'click': function() { diagDownloadReport(); }
			}, [ state.diag.reportBusy ? _('Preparing…') : _('Download report') ])
		])
	]));

	var left = E('div', { 'class': 'wg-diag-col' }, [
		state.diagHolders.routing, state.diagHolders.events
	]);
	var right = E('div', { 'class': 'wg-diag-col' }, [
		state.diagHolders.health, buildDiagInspectCard()
	]);

	root.appendChild(state.diagHolders.toolbar);
	root.appendChild(state.diagHolders.cards);
	root.appendChild(E('div', { 'class': 'wg-diag-grid' }, [ left, right ]));

	rebuildDiagnosticsPage();
	return root;
}

function rebuildDiagnosticsPage() {
	if (!state.diagHolders)
		return;
	rebuildDiagCards();
	rebuildDiagRouting();
	rebuildDiagEvents();
	rebuildDiagHealth();
	rebuildDiagInspect();
}

/* ---------- grid factories (issue #46) ---------- */

/* groups grid (named sections: the section id IS the group name);
 * shared by the overview map and the groups page */
function addGroupsSection(m) {
	var o;
	var groups = m.section(form.GridSection, 'group', _('Groups'));
	groups.addremove = true;
	groups.anonymous = false;
	groups.sortable = false;
	groups.modaltitle = _('Group');
	groups.description = _('Group names: letters/digits/underscore (members reference this name). Marks and ' +
		'routing tables are allocated automatically from the sorted direct-group names: proxy = 300/500 fixed, ' +
		'direct = 100,200,400,… → tables 400,401,…; direct-lb = one slot per SORTED member_iface, same cascade, ' +
		'weights via weight_<iface> (0/empty = 50). Renaming = create new + move members + delete.');

	o = groups.option(form.DummyValue, '_alloc', _('Allocation'));
	o.cfgvalue = function(sid) { return allocPreview(sid); };

	o = groups.option(form.ListValue, 'type', _('Type'));
	o.value('direct', _('direct — via netifd interface'));
	o.value('direct-lb', _('direct-lb — load balance across member interfaces'));
	o.value('proxy', _('proxy — via mihomo (singleton)'));
	o.rmempty = false;
	o.default = 'direct';
	o.validate = validateSingleProxy;

	o = groups.option(form.ListValue, 'iface', _('Interface'));
	o.rmempty = false;
	o.depends('type', 'direct');
	if (state.ifaces.length) {
		state.ifaces.forEach(function(i) { o.value(i, i); });
	}
	else {
		/* ACL/ubus degraded: fall back to ifaces already referenced by groups */
		var seen = {};
		(uci.sections('wanguard', 'group') || []).forEach(function(g) {
			if (g.iface && !seen[g.iface]) {
				seen[g.iface] = true;
				o.value(g.iface, g.iface + ' (?)');
			}
		});
		if (!Object.keys(seen).length)
			o.value('', _('(interface list unavailable — check ACL/ubus)'));
	}

	/* metadata (#42): UI-only options — the allocator, nft and the CLI
	 * commands never read them; label/color/description decorate the
	 * board and this grid (rmempty: absent option = the pre-#42 look) */
	o = groups.option(form.Value, 'label', _('Label'));
	o.rmempty = true;
	o.description = _('Display name for the board and grids (empty = the section name). UI-only: allocation, nft tags and the CLI keep using the section name.');

	o = groups.option(form.ListValue, 'color', _('Color'));
	o.value('', _('(none)'));
	Object.keys(GROUP_COLORS).forEach(function(k) { o.value(k, k); });
	o.rmempty = true;
	o.description = _('Marker color on the board (prototype palette). CLI equivalent: wanguard groupset %s -color <key>.');

	o = groups.option(form.Value, 'description', _('Description'));
	o.rmempty = true;
	o.description = _('Free-form note (shown as the board column tooltip).');

	/* direct-lb members/weights live in the modal only (#40): the grid
	 * rows keep the direct/proxy layout unchanged, and GridSection.save
	 * skips modal-only options, so staging stays untouched until the
	 * modal itself is saved. addModalOptions is called after the modal
	 * clone — the fields are rebuilt from live UCI on every open, so a
	 * member added mid-session gets its weight field right away. */
	groups.addModalOptions = function(s, sid) {
		var sec = uci.get('wanguard', sid);
		if (!sec || sec.type != 'direct-lb')
			return;

		var cur = lbMembers(sid);
		var names = (state.ifaces || []).slice();
		if (!names.length) {
			/* ACL/ubus degraded: fall back to ifaces referenced by groups */
			(uci.sections('wanguard', 'group') || []).forEach(function(g) {
				if (g.iface && names.indexOf(g.iface) == -1)
					names.push(g.iface);
			});
		}
		cur.forEach(function(m) {
			if (names.indexOf(m) == -1)
				names.push(m);
		});
		names.sort();

		var o = s.option(form.MultiValue, 'member_iface', _('Member interfaces'));
		o.modalonly = true;
		o.rmempty = false;
		o.description = _('WAN interfaces to balance across. Slots are allocated by the SORTED list — ' +
			'adding/removing a member renumbers the group\'s slots (flush of established flows, #24).');
		names.forEach(function(n) { o.value(n, n); });

		/* one weight field per candidate iface; visible (and written)
		 * only while the iface is staged as a member of THIS group —
		 * 'direct-lb' matches via substring containment of itself, and
		 * unchecking the member makes the field inactive, which removes
		 * its stray weight option on save (form.js parse semantics) */
		names.forEach(function(n) {
			var w = s.option(form.Value, 'weight_' + n, _('Weight %s').format(n));
			w.modalonly = true;
			w.datatype = 'uinteger';
			w.placeholder = '50';
			w.rmempty = true;
			w.description = _('Relative share of this member (%). Empty or 0 = 50.');
			w.depends({ type: 'direct-lb', member_iface: n, '!contains': true });
		});
	};

	/* deleting a group that still has members would silently drop them
	 * to the main table (fail-safe, but a surprise) — the CLI refuses
	 * this in groupdel, so does the UI */
	groups.handleRemove = function(ev, section_id) {
		var used = (uci.sections('wanguard', 'member') || []).filter(function(m) {
			return (m.group || '') == section_id;
		}).map(function(m) { return m.name || m.mac; });
		if (used.length) {
			ui.addNotification(null, E('p', {}, _('Group "%s" still has members (%s) — move them to another group first').format(section_id, used.join(', '))), 'error');
			return Promise.resolve();
		}
		return form.GridSection.prototype.handleRemove.call(this, ev, section_id);
	};

	return groups;
}

/* devices grid (kept for bulk edits / copy-paste of MACs);
 * shared by the overview map and the devices page */
function addDevicesSection(m) {
	var o;
	var grid = m.section(form.GridSection, 'member', _('Devices'));
	grid.addremove = true;
	grid.anonymous = true;
	grid.sortable = false;
	grid.modaltitle = _('Device');

	o = grid.option(form.Value, 'name', _('Name'));
	o.rmempty = false;

	o = grid.option(form.Value, 'mac', _('MAC address'));
	o.rmempty = false;
	o.validate = validateMac;

	o = grid.option(form.ListValue, 'group', _('Group'));
	var gch = groupChoices();
	if (!gch.length)
		gch = [ [ '', _('(no groups defined)') ] ];
	gch.forEach(function(g) { o.value(g[0], g[1]); });
	o.rmempty = false;

	/* device type (#43): the manual override that beats the CLI hostname
	 * heuristic; the value shows up as the board icon via `wanguard
	 * devices` column 5. Empty = auto (heuristic decides). */
	o = grid.option(form.ListValue, 'devtype', _('Device type'));
	o.value('', _('(auto — hostname heuristic)'));
	[ 'watch', 'tv', 'pc', 'printer', 'phone', 'tablet', 'generic' ].forEach(function(t) {
		o.value(t, t);
	});
	o.rmempty = true;
	o.description = _('Overrides the type guessed from the hostname (board icon). Reset: empty, or wanguard devset <mac> -.');

	return grid;
}

/* overview Table mode: BOTH grids in one Map — exactly the monolith
 * layout (#46 decision D2: Overview shows groups+devices as today) */
function buildMap() {
	var m = new form.Map('wanguard', _('WAN Guard — named groups'),
		_('Groups route member devices through a netifd interface (direct) or through mihomo (proxy, max 1). ' +
		  'Save &amp; Apply commits UCI and instantly runs "wanguard apply", which renders nft rules, ' +
		  'ip rules and per-group routing tables.'));
	addGroupsSection(m);
	addDevicesSection(m);
	return m;
}

function buildGroupsGrid() {
	var m = new form.Map('wanguard', _('WAN Guard — groups & routes'),
		_('Groups route member devices through a netifd interface (direct) or through mihomo (proxy, max 1). ' +
		  'Save &amp; Apply commits UCI and instantly runs "wanguard apply", which renders nft rules, ' +
		  'ip rules and per-group routing tables.'));
	return { map: m, groups: addGroupsSection(m) };
}

function buildDevicesGrid() {
	var m = new form.Map('wanguard', _('WAN Guard — devices'),
		_('Registered client devices for bulk edits / copy-paste of MACs. ' +
		  'Save &amp; Apply commits UCI and instantly runs "wanguard apply".'));
	return { map: m, devices: addDevicesSection(m) };
}

/* ---------- DHCP lease panel (overview) ---------- */

/* opts.collapsible (#53, the overview board): the panel starts collapsed,
 * leaseFocus() opens it and a close button folds it back */
function buildLeasePanel(opts) {
	opts = opts || {};
	var known = knownMacMap();

	var leaseSel = E('select', { 'class': 'cbi-input-select', 'style': 'min-width:24em', 'data-wg': 'lease' });
	state.leases.sort(function(a, b) { return (a.name || '').localeCompare(b.name || ''); });
	state.leases.forEach(function(l, i) {
		var inGroup = known[l.mac];
		var label = '%s (%s, %s)%s'.format(
			l.name || 'unnamed', l.mac, l.ip,
			inGroup ? ' — in group ' + inGroup : '');
		leaseSel.appendChild(E('option', { 'value': String(i) }, [ label ]));
	});

	var groupSel = E('select', { 'class': 'cbi-input-select', 'data-wg': 'lease-group' });
	var choices = groupChoices();
	if (!choices.length)
		choices = [ [ '', _('(no groups defined — create one below)') ] ];
	var proxyName = '';
	choices.forEach(function(g) {
		var sec = uci.sections('wanguard', 'group').filter(function(s) {
			return s['.name'] == g[0];
		})[0];
		groupSel.appendChild(E('option', { 'value': g[0] }, [ g[1] ]));
		if (sec && sec.type == 'proxy')
			proxyName = g[0];
	});
	groupSel.value = proxyName || choices[choices.length - 1][0];

	var btn = E('button', {
		'class': 'btn cbi-button cbi-button-add',
		'click': ui.createHandlerFn(null, function() {
			var lease = state.leases[parseInt(leaseSel.value, 10)];
			if (!lease)
				return;
			if (knownMacMap()[lease.mac]) {
				ui.addNotification(null, E('p', {}, _('%s is already registered').format(lease.mac)), 'error');
				return;
			}
			uci.add('wanguard', 'member');
			uci.set('wanguard', '@member[-1]', 'name', lease.name || ('dev-' + lease.ip));
			uci.set('wanguard', '@member[-1]', 'mac', lease.mac);
			uci.set('wanguard', '@member[-1]', 'group', groupSel.value);
			/* the hosting view's Save&Apply (uci.apply + `wanguard apply`) */
			var host = state.saveHost;
			return (host && host.handleSaveApply) ? host.handleSaveApply(null, 'apply') : undefined;
		})
	}, [ _('Add device') ]);

	if (!opts.collapsible)
		return E('div', { 'class': 'cbi-map-descr', 'style': 'margin-bottom:1em' }, [
			E('label', { 'style': 'margin-right:.5em' }, [ _('Add from DHCP leases:') ]),
			leaseSel, ' ', groupSel, ' ', btn
		]);

	var panel = E('div', { 'class': 'wg-lease-panel wg-collapsed' }, [
		E('label', {}, [ _('Add from DHCP leases:') ]),
		leaseSel, groupSel, btn
	]);
	panel.appendChild(E('button', {
		'class': 'wg-lease-close',
		'title': _('Close'),
		'aria-label': _('Close'),
		'click': function() { panel.classList.add('wg-collapsed'); }
	}, [ '×' ]));
	return panel;
}

/* ---------- Save & Apply (footer button and lease-add): commit UCI via
 * the stock flow, then instantly reconcile nft/routes with `wanguard apply`
 * and the segment leases with `wanguard segapply` (#121). `self` is the
 * hosting view — this.super() resolves the stock flow. */
function handleSaveApply(self, ev, mode) {
	return self.super('handleSaveApply', [ ev, mode ]).then(function() {
		return callWanguard('/usr/bin/wanguard', [ 'apply' ]).then(function(res) {
			var out = ((res && res.stdout) || '').trim() || 'done';
			/* #121: segment leases ride the same Save; an old CLI without
			 * segapply degrades to 'done' (the chip still renders, the
			 * dhcp lease waits for a CLI upgrade) */
			return callWanguard('/usr/bin/wanguard', [ 'segapply' ]).then(function(res2) {
				var out2 = ((res2 && res2.stdout) || '').trim() || 'done';
				ui.addNotification(null, E('p', {},
					(out2 == 'in-sync') ? _('wanguard apply: %s').format(out)
						: _('wanguard apply: %s · segapply: %s').format(out, out2)),
					(out === 'in-sync' && out2 === 'in-sync') ? 'info' : 'notice');
			}, function() {
				ui.addNotification(null, E('p', {}, _('wanguard segapply failed to run (ACL?)')), 'error');
			});
		}).catch(function() {
			ui.addNotification(null, E('p', {}, _('wanguard apply failed to run (ACL?)')), 'error');
		}).then(function() {
			refreshStatus(state.statusNode);
		});
	});
}

/* The LuCI module loader requires every module factory to yield a CLASS
 * (Class.isSubclass check) and instantiates it: `require wanguard.core as
 * wg` binds the INSTANCE — all logic lives in closures above, so the
 * instance is a stateless facade over `state`. */
return L.Class.extend({
	__name__: 'LuCI.wanguard.core',

	__init__() {},

	state: state,
	BOARD_CSS: BOARD_CSS,
	UI_SVG: UI_SVG,
	uiIcon: uiIcon,
	DEFAULT_GROUP_COLOR: DEFAULT_GROUP_COLOR,
	callWanguard: callWanguard,
	callLeaseFile: callLeaseFile,
	callIfaceDump: callIfaceDump,
	normalizeMac: normalizeMac,
	validateMac: validateMac,
	knownMacMap: knownMacMap,
	findMember: findMember,
	validateSingleProxy: validateSingleProxy,
	listOpt: listOpt,
	lbMembers: lbMembers,
	lbWeight: lbWeight,
	lbBuckets: lbBuckets,
	lbSlotMap: lbSlotMap,
	lbPreview: lbPreview,
	allocPreview: allocPreview,
	groupChoices: groupChoices,
	groupColor: groupColor,
	GROUP_COLORS: GROUP_COLORS,
	TYPE_SVG: TYPE_SVG,
	typeIcon: typeIcon,
	boardGroups: boardGroups,
	parseLeases: parseLeases,
	parseDevices: parseDevices,
	SEGMENT_TYPES: SEGMENT_TYPES,
	segLabel: segLabel,
	segChip: segChip,
	validSegmentIp: validSegmentIp,
	stageSegment: stageSegment,
	parseGrouplist: parseGrouplist,
	parseWanstatus: parseWanstatus,
	parseStatus: parseStatus,
	updateStatusNode: updateStatusNode,
	refreshStatus: refreshStatus,
	load: load,
	reloadState: reloadState,
	dndEnabled: dndEnabled,
	inventoryOf: inventoryOf,
	macLabel: macLabel,
	buildCard: buildCard,
	clearDropHl: clearDropHl,
	colCount: colCount,
	deviceMatches: deviceMatches,
	setFilter: setFilter,
	routeChip: routeChip,
	routeCards: routeCards,
	groupRouteCell: groupRouteCell,
	slotText: slotText,
	validGroupName: validGroupName,
	groupMembersOf: groupMembersOf,
	setGroupFilter: setGroupFilter,
	groupMatches: groupMatches,
	buildGroupsPage: buildGroupsPage,
	rebuildGroupsPage: rebuildGroupsPage,
	reloadGroupsPage: reloadGroupsPage,
	openGroupPanel: openGroupPanel,
	stageGroupPanel: stageGroupPanel,
	stageRename: stageRename,
	showGroupMenu: showGroupMenu,
	deleteGroup: deleteGroup,
	stageAssign: stageAssign,
	deviceRows: deviceRows,
	ipCompare: ipCompare,
	devicesView: devicesView,
	setDevSort: setDevSort,
	buildDevicesPage: buildDevicesPage,
	rebuildDevicesPage: rebuildDevicesPage,
	reloadDevicesPage: reloadDevicesPage,
	/* #50: Diagnostics page */
	parseSyncstatus: parseSyncstatus,
	parseEvents: parseEvents,
	eventView: eventView,
	formatEventTime: formatEventTime,
	parseDiagHealth: parseDiagHealth,
	parseDiag: parseDiag,
	parseGrouplistFull: parseGrouplistFull,
	parseInspect: parseInspect,
	formatAge: formatAge,
	diagSyncAge: diagSyncAge,
	diagnosticsLoad: diagnosticsLoad,
	diagnosticsRefresh: diagnosticsRefresh,
	diagFetchSection: diagFetchSection,
	diagSetTab: diagSetTab,
	diagViewRules: diagViewRules,
	diagInspect: diagInspect,
	diagDownloadReport: diagDownloadReport,
	diagSaveFile: diagSaveFile,
	buildDiagnosticsPage: buildDiagnosticsPage,
	rebuildDiagnosticsPage: rebuildDiagnosticsPage,
	deviceLeaseToggle: deviceLeaseToggle,
	bulkMove: bulkMove,
	openDeviceDrawer: openDeviceDrawer,
	closeDeviceDrawer: closeDeviceDrawer,
	buildDeviceDrawer: buildDeviceDrawer,
	drawerSave: drawerSave,
	copyText: copyText,
	panelIfaces: panelIfaces,
	panelDevices: panelDevices,
	pendingCount: pendingCount,
	buildBoardFooter: buildBoardFooter,
	updateBoardFooter: updateBoardFooter,
	leaseFocus: leaseFocus,
	hideOfflineMode: hideOfflineMode,
	buildBoard: buildBoard,
	selectGroup: selectGroup,
	moveMany: moveMany,
	applyNow: applyNow,
	toggleBoardSel: toggleBoardSel,
	dragPayload: dragPayload,
	rebuildBoard: rebuildBoard,
	markBusy: markBusy,
	applyMove: applyMove,
	doApply: doApply,
	showCardMenu: showCardMenu,
	buildLeasePanel: buildLeasePanel,
	buildMap: buildMap,
	buildGroupsGrid: buildGroupsGrid,
	buildDevicesGrid: buildDevicesGrid,
	handleSaveApply: handleSaveApply
});

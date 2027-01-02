/* WAN Guard overview (issues #46/#47/#48) — the board-first page:
 * compact sync pill in the header, toolbar (search / "Online only"
 * switch / Devices link / "+ Add"), the kanban board (#14) with
 * per-column add buttons and a "New group" tile, and the honest footer
 * (totals + pending pill). The former in-page Table mode is gone and
 * the Board|List toggle collapsed into a single Devices link (#20,
 * absorbed by the #48 devices table): sorting, bulk moves and the
 * device drawer live there, group editing on Groups & Routes.
 * All logic lives in the shared wanguard.core module. */
'use strict';
'require view';
'require poll';
'require ui';
'require wanguard.core as wg';

return view.extend({
	load: function() {
		return wg.load();
	},

	render: function() {
		var self = this;

		/* compact sync pill (#47): the counters moved to the footer */
		wg.state.statusCompact = true;
		var statusNode = E('div', {});
		wg.updateStatusNode(statusNode);
		wg.state.statusNode = statusNode;

		/* #53: prototype header - shield mark, stacked title, sync pill */
		var header = E('div', { 'class': 'wg-header' }, [
			E('div', { 'class': 'wg-brand' }, [
				wg.uiIcon('shield', 'wg-logo'),
				E('div', {}, [
					E('h2', {}, [ _('Wanguard') ]),
					E('span', { 'class': 'wg-subtitle' }, [ _('Device routing') ])
				])
			]),
			statusNode
		]);

		/* toolbar (#47): search / Online only / Board|List / + Add */
		this._search = E('input', {
			'type': 'search',
			'class': 'wg-search',
			'placeholder': _('Search devices, IP or MAC'),
			'aria-label': _('Search devices, IP or MAC')
		});
		this._search.addEventListener('input', function(ev) {
			clearTimeout(self._searchTimer);
			self._searchTimer = setTimeout(function() {
				wg.setFilter(ev.target.value);
				wg.rebuildBoard();
			}, 200);
		});

		var sw = E('input', { 'type': 'checkbox' });
		sw.checked = wg.hideOfflineMode();
		sw.addEventListener('change', function(ev) {
			try {
				localStorage.setItem('wanguard-hide-offline', ev.target.checked ? '1' : '0');
			}
			catch (e) { /* storage unavailable */ }
			wg.rebuildBoard();
		});
		this._sw = sw;

		this._btnDevices = E('button', {
			'class': 'btn cbi-button wg-tbtn',
			'title': _('Devices table: sorting, bulk moves and device details'),
			'click': function() {
				location.href = L.url('admin/network/wanguard/devices');
			}
		}, [ wg.uiIcon('list'), _('Devices') ]);

		this._btnAdd = E('button', {
			'class': 'btn cbi-button cbi-button-action wg-tbtn wg-tbtn-primary',
			'click': ui.createHandlerFn(this, function() { self.showAddMenu(); })
		}, [ wg.uiIcon('plus'), _('Add'), wg.uiIcon('chevron') ]);

		wg.state.boardWrap = E('div');
		wg.state.saveHost = this;

		var root = E([
			E('style', { 'type': 'text/css' }, [ wg.BOARD_CSS ]),
			header,
			/* #53: toolbar right under the header (prototype), the lease
			 * panel folds out below it on demand, the hint sits under the
			 * board */
			E('div', { 'class': 'wg-toolbar' }, [
				E('div', { 'class': 'wg-searchbox' }, [ wg.uiIcon('search'), this._search ]),
				E('label', { 'class': 'wg-switch' }, [
					sw,
					E('span', { 'class': 'wg-switch-track' }, []),
					_('Online only')
				]),
				this._btnDevices
				/* #159: no "+ Add" here - the sidebar New group and the pane
				 * "+ Add devices" already own both paths (showAddMenu stays for
				 * the keyboard/tests) */
			]),
			wg.state.leasePanel = wg.buildLeasePanel({ collapsible: true }),
			wg.state.boardWrap,
			E('div', { 'class': 'wg-hint' }, [
				wg.uiIcon('move'),
				_('Tick cards to pick several, then drag them onto a group on the left or use Move to. Tap a card for its own menu.')
			]),
			wg.buildBoardFooter()
		]);

		poll.add(function() {
			if (wg.state.busy)
				return;
			var prev = wg.state.statusOk;
			return wg.load().then(function() {
				/* the leaf pills refresh every tick (#74); the board itself
				 * rebuilds only on a verdict transition (DRIFT appears/heals,
				 * null<->true<->false) — a tickly full rebuild would cancel an
				 * active drag&drop of a card */
				wg.updateStatusNode(statusNode);
				wg.updateBoardFooter();
				if (wg.state.statusOk !== prev)
					wg.rebuildBoard();
			});
		}, 15);

		wg.rebuildBoard();
		return root;
	},

	/* "+ Add" dropdown (#47): lease-add focus or the groups page.
	 * Close lives in a .button-row wrapper (#52): stock LuCI's Esc
	 * handler (cancelModal on #modal_overlay, 25.12 ui.js) clicks the
	 * first '.button-row > .btn', so the menu closes on Esc too; a
	 * click-outside close is not a stock LuCI behavior at all. */
	showAddMenu: function() {
		ui.showModal(_('Add device or group'), E('div', { 'class': 'wg-menu' }, [
			E('button', {
				'class': 'btn cbi-button',
				'click': ui.createHandlerFn(null, function() {
					ui.hideModal();
					wg.leaseFocus('');
				})
			}, [ _('Add device') ]),
			E('button', {
				'class': 'btn cbi-button',
				'click': ui.createHandlerFn(null, function() {
					ui.hideModal();
					location.href = L.url('admin/network/wanguard/groups');
				})
			}, [ _('New group') ]),
			E('div', { 'class': 'button-row', 'style': 'margin-top:.75em' }, [
				E('button', {
					'class': 'btn cbi-button',
					'click': ui.createHandlerFn(null, function() { ui.hideModal(); })
				}, [ _('Close') ])
			])
		]));
	},

	/* Save & Apply (footer button + lease-add): stock commit flow, then
	 * `wanguard apply` renders nft/routes instantly */
	/* #170: no stock Save & Apply footer - the board footer's pending pill is
	 * the Save & Apply (it calls handleSaveApply below, as lease-add does) */
	addFooter: function() {
		return E([]);
	},

	handleSaveApply: function(ev, mode) {
		return wg.handleSaveApply(this, ev, mode);
	}
});

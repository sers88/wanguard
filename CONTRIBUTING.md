# Contributing to wanguard

## Commit convention

- `impl(N): <summary>` - a new capability for planning issue N
- `fix(N): <summary>` - a defect fix for planning issue N

N references the maintainer's planning tracker. Releases are `vX.Y.Z` tags;
a tag push runs the CI matrix and, on green, publishes the signed feed.

## Cross-package contracts with wanguard-antidpi

The add-on [wanguard-antidpi](https://github.com/sers88/wanguard-antidpi)
merges its LuCI menu into the WAN Guard menu from this repository. Its CI
keeps a byte snapshot of
`luci-app-wanguard/usr/share/luci/menu.d/luci-app-wanguard.json`, pinned
to a tag of this repository, and a daily job compares the snapshot with
the latest tag here. Versioned apk `depends` between the two sides are not
used on purpose: they pin `/etc/apk/world` and block upgrading one package
alone.

A change to any of these is breaking for the add-on:

1. the menu.d file name (`luci-app-wanguard.json` must sort before
   `wanguard-antidpi.json`) and the parent node `admin/network/wanguard`
   (key-level merge, its own ACL group, `firstchild` action);
2. the Anti-DPI placeholder node: path `admin/network/wanguard/antidpi`,
   `order` 35 (equal to the add-on's real node), view
   `wanguard/antidpi-placeholder` (the add-on owns `wanguard/antidpi`);
3. ACL group names referenced by the merged menu.

A commit touching one of them carries `(breaks: wanguard-antidpi)` at the
end of its subject and links the planning issue that syncs the add-on
snapshot. Releasing it turns the add-on's scheduled watch red until the
snapshot is re-copied.

## Issues

The issue tracker is for external reports only (installation problems,
packaging defects). Roadmap and planning live in the maintainer's private
tracker.

## License

By contributing you agree that your contributions are licensed under the
MIT license.

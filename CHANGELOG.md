# Changelog

## 0.5.1 — 2026-12-08

- Vendored and trimmed `fsearch` to default to **filename-only local indexing** (content indexing is now opt-in in Settings → Search), dropping idle/search RAM from 250+ MB down to ~44 MB while preserving 10–30 ms filename search; bounded live disk verification ("正在核对磁盘…") to 280 ms / 15,000 entries and skipped `/Volumes` and `/` when system folders are excluded.
- Added Andy Matuschak-style **stacked side-spine folder tabs** inside each pane (enabled by default, toggleable to classic top tabbar per pane or in Settings → General), showing full folder names vertically with left/right page-flipping via click, wheel/trackpad swipe, compact `‹ N/M ›` pager, and direct drag-and-drop onto spines.
- Added **multi-select `⌘⇧N` auto-grouping**: creating a new folder with 2 or more selected items automatically moves them into the new folder and enters inline rename with single-step `⌘Z` Undo (0 or 1 selected item still creates an empty folder).
- Added **Move / Copy to other open panes** (`移动到其他窗格` / `复制到其他窗格`) in the file context menu, listing each visible pane and its active folder.
- Added a **leftmost titlebar sidebar toggle button** and bound **`⌘S`** (Dia/Arc style, retaining `⌥⌘S` alias) to toggle the sidebar even when hidden.
- Added a **full clickable path bar** in the bottom status bar for the focused pane, allowing direct one-click navigation to any ancestor directory.
- Anchored the **layout picker** in the right titlebar with a refined thin-stroke grid icon aligned with the other toolbar controls, eliminating horizontal shifting when switching folders; polished context menu hover and submenu transitions.

## 0.5.0 — 2026-12-08

- Navigating up to a parent or ancestor directory (via breadcrumb click, `Backspace`, `⌘↑`, path menu, or collapsing a column) now automatically selects the directory you came from and scrolls it into view across list, icon, and column views.
- Added native macOS `QLThumbnailGenerator` thumbnails (with ImageIO 96px hardware-downsampled fallback) for images, PDFs, videos, PSD/AI/EPS, and RAW files, reusing the system thumbnail cache and eliminating multi-GB WebKit full-resolution image decoding.
- Made the `fsearch` local index optional (defaulting to lightweight macOS Spotlight mode to save ~200+ MB RAM and background indexing CPU) with a Settings → Search toggle, excluded system folders (`/System`, `/Library`, `~/Library` except iCloud Drive) by default with a quick "含系统目录" toggle, tuned search debounce, and virtualized search results.
- Bounded Rust/JS system icon caches by file type with LRU eviction and `autoreleasepool`, capped global `rayon` threads to 4, reused `Intl.Collator` and cached `fmtDate` day boundaries, gated recursive `dirActivity` scans to date-visible/sorted views, and pruned closed-tab caches and history limits.
- Fixed Copy and Select All in the focused native Quick Look preview, including PDF and text documents, while preserving file-list clipboard operations and copy-name/path shortcuts.

- Back and Forward restore each tab's per-visit selection after directory loading and scroll it into view. Missing or filtered items are skipped, new user selections cancel pending restores, and no-op navigation preserves selection.

- Added native Finder color labels with batch assignment, removal by clicking the checked color again, preserved custom tags, and tinted backgrounds across file and search views. Mixed selections receive the clicked color uniformly. Fixed Get Info to open Finder’s real information windows instead of setting their read-only visibility property; paths are passed as arguments and failures/timeouts are reported.

- Fixed live compression size tracking to include Info-ZIP temporary output before final rename. Successful compression and extraction select their outputs automatically and dismiss success feedback after four seconds; errors remain visible.

- Added tracked ZIP creation with generated-size feedback, cancellation, atomic collision-safe output publication and preserved guarded Undo; extraction now automatically selects successful output folders in the originating tab.

- Added tracked background archive extraction with cancellation, elapsed time, per-archive results, output-folder location, collision-safe new folders and marked partial output; preserves download quarantine and keeps Archive Utility available for password/unsupported archives.

- Redesigned preferences with a native-style icon sidebar, section headers, grouped controls, aligned shortcut keycaps, and responsive light/dark layouts.

- Added app shortcut customization with Finder/Commander presets, key recording, conflict protection, per-command reset/clear and separate JSON import/export; native file clipboard and basic editing keys remain unchanged.

- Added Copy Names in selection and Edit menus, with Shift-Command-C for newline-separated names; native file copy/paste and Option-Command-C path copying remain unchanged.
- Added delayed drag-hover expansion for collapsed folders in list view, with cancellation and stale-target checks. Drag-opened folders collapse after leaving their subtree or ending/cancelling the drag, while manual expansions remain open.

## 0.4.0 — 2026-11-03

- Improved global name matching and coverage; name and system indexes now run in parallel and stream initial results without waiting for every source. File results locate and select their file; folder results open directly.
- Added native Open With app icons and application selection, Finder Get Info, Quick Look, and Archive Utility extraction to the context menu, alongside creation, view, sort and column controls.
- Reduced file row height to 21px, refined the path bar and row corners, and kept copy-path controls in a fixed icon slot to avoid hover movement.
- Switched standard sidebar locations to macOS sidebar glyphs and improved dialog keyboard focus and accessibility.
- Added versioned manual settings backup/import and headless benchmark regression checks.
- Added privacy-conscious usage counts with an immediate opt-out in Settings → About. Reports contain only a random installation ID, app version, macOS and architecture; the owner dashboard is private.
- Updated English and Chinese documentation and separate Apple Silicon / Intel downloads.

## 0.3.1 — 2026-11-02

- Added native macOS views and menus, including focused-pane icon, list and column views. File rows now have a compact 24px height.
- Improved real file clipboard support, downloaded-file imports and PNG/TIFF image paste.
- Made file transfers more reliable, including files on hidden, non-startup APFS volumes, conflict handling, reveal-in-folder and session undo.
- Refreshed the app branding and bilingual documentation.
- Release downloads include architecture-specific Apple Silicon (`arm64`) and Intel (`x86_64`) assets. The Intel build is cross-compiled; native Intel hardware testing is pending.

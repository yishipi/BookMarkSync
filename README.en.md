# BookMarkSync

[简体中文](README.md) | **English** · [Download](https://github.com/yishipi/BookMarkSync/releases/latest)

Keep Chrome and Edge bookmarks in sync on the same computer. Install the extension in both browsers and choose the same local folder. Changes made in either browser are picked up by the other.

Bookmarks stay in local files. The extension needs no sync account or companion app and does not upload your data.

## Install

The extension follows your browser language automatically (Simplified Chinese and English).

1. Download `BookMarkSync-extension-<version>.zip` from [Releases](https://github.com/yishipi/BookMarkSync/releases/latest). Extract it to a permanent location and keep that folder.
2. Open `chrome://extensions/` in Chrome and `edge://extensions/` in Edge. Turn on **Developer mode**, click **Load unpacked**, and select the extracted folder that contains `manifest.json` in each browser.
3. Open BookMarkSync in each browser. Click **Choose folder**, choose the same local folder for exchanging bookmarks, and allow read/write access. Choose **Allow on every visit** if the browser offers it.
4. Check the merge preview, then click **Start auto sync** in both browsers.

If you install from source, load the repository's `extension` folder.

You can create separate workspaces under one shared folder. By default each browser profile syncs its entire bookmark collection into the workspace it joins. When you want to share only a single folder while keeping the rest private, choose **Single folder only** when creating a workspace (each profile binds its own local folder), or use **Sync scope and local exclusions** in full mode to exclude private local folders (excluding an existing folder detaches it locally without deleting it on other browsers). The workspace switch preview shows what each side would receive.

Local exclusions belong to the browser profile and apply across workspace switches. Every participant in a single-folder workspace needs version 1.3.0 or later.

When upgrading from 1.0.x, update every participant in the workspace to 1.1.0 and keep the existing shared folder. The new version can read the old replica files and uses separate publication files to preserve concurrent edits. Version 1.0.x cannot receive changes published in the new format.

## Everyday use

- You can close the settings page. Click the toolbar icon for a quick status popup to view metrics, run **Sync now**, or **Pause / Resume auto sync**. Bookmark changes trigger a sync, and the extension checks the other browser every 30 seconds by default. Browser scheduling or sleep can delay checks.
- The first merge keeps bookmarks from both browsers. After that, **deletions also sync to the other browser**.
- Built-in **Large deletion safeguard** (50% by default; configurable to 30% / 50% / 80% / Off) blocks incoming or outgoing batches that would delete at least 20 items and meet the threshold ratio, showing a diff preview for explicit confirmation.
- Use **Recovery records** to search by title, URL, or folder path, filter by type, dismiss conflicts, or restore another version. Use **Backup history and restore** to browse automatic backups (latest 10 healthy snapshots per browser in `backups/`) or import an exported JSON backup, preview changes, and either roll back the full bookmark tree causally or import into a separate recovery folder.
- When one browser is out of order and needs a one-shot reset, open **Advanced: one-time overwrite** to preview and run **Overwrite workspace with this device** or **Overwrite this device with workspace** (an automatic backup is always saved first).
- To update, replace the extension files in their existing folder, then click **Reload** on the browser's extensions page.
- If both browsers insert bookmarks between the same two items, the new bookmarks stay between them and each browser's insertion order is preserved. Update the extension in both browsers to use this behavior with your existing shared folder.

## Sync stopped after restarting the browser?

1. If you see **需要目录授权** (Folder access required), click **恢复目录授权** (Restore folder access). Choose **Allow on every visit** in the browser prompt if available.
2. If sync is still paused or waiting to start, click **恢复自动同步** (Resume automatic sync). Before the first successful sync, this button is called **开始自动同步** (Start automatic sync).
3. Check that the status says **自动同步中** (Automatic sync on) and that **最近同步** (Last sync) updates. If the saved folder connection was cleared, select the original shared folder again.

**立即同步** (Sync now) runs once; it does not turn on automatic sync. Each browser needs its own folder permission, and you must restore access manually if that permission expires.

## Things to know

- Only bookmarks are synced. Passwords, cookies, and website login sessions are not included.
- The browsers' built-in cloud sync can stay on. It will continue uploading and downloading bookmarks according to your browser settings.
- Opening a bookmarks menu or sidebar may not trigger an immediate check; background checks still run. Managed, read-only bookmarks are left alone.
- The installation prompt may mention access to browsing history. Tab access is used to recognize the bookmarks manager; the extension does not record browsing history or read webpage content.

## Development and feedback

Use Node.js 24 and run these commands from the project root:

```sh
npm test
npm run check
npm run package
```

[Report an issue](https://github.com/yishipi/BookMarkSync/issues) · [Release guide](docs/RELEASING.md) · [Validation notes](VALIDATION.md)

The linked guides are currently in Chinese.

## License

[MIT](LICENSE) © 2026 yishipi

# GIF Backup

A small tray app for Windows and Linux that backs up your Discord favorite GIFs, so you can clear space in Discord without losing any.

- **Backups & Favorites:** everything you've kept, in one place: GIFs backed up from Discord, plus any you star in GIF search. Removing a favorite in Discord never removes it here.
- **GIF search:** searches Klipy. Needs a [free key](https://partner.klipy.com), added in Settings.

Click a GIF to copy its link. Drag one to send the file itself. Right-click to rename, tag or remove it. Search matches names, tags, filenames and links.

Themes: Discord, Windows 98 and Windows 7 Aero (each light or dark), and MS-DOS. Change them in Settings.

## Install

Download the newest version from [Releases](https://github.com/ksox99/discordgifbackup/releases/latest). No GitHub account needed.

- **Windows:** `windows-setup.exe`, or `windows-portable.exe` to run without installing. The builds aren't signed, so SmartScreen may warn you: choose *More info*, then *Run anyway*.
- **Ubuntu, Debian, Mint:** the `.deb`.
- **Other Linux:** the `.AppImage`. Mark it executable first.

GNOME hides tray icons unless you have the AppIndicator extension. Without it, launch the app again to bring up its window.

### Updating

A dot on the Settings icon means there's a new version; open Settings to install it. The app asks GitHub at startup and once a day, which you can turn off with *Tell me about updates*. Nothing installs until you click. The Windows installer version updates and reopens itself. The AppImage updates its own file, then asks you to quit and reopen it. The portable and `.deb` versions open the download page instead.

### The window

It opens by the system tray. If you drag it somewhere else, it reopens there. To undo that, right-click the tray icon and choose *Move window back to tray*.

## Backing up from Discord

Click the download icon, then either:

1. **Log in to Discord.** This opens Discord's website in a window. Log in, open the GIF picker and click Favorites. The window closes once the list has loaded.
2. **Paste it in.** Follow the steps shown in the app to copy the list from your own browser.

Run it again whenever you like; only new GIFs are added.

### What it does with your account

Nothing is sent to Discord on your behalf. The login window is Discord's normal website, and the app reads one response that the page has already loaded: your saved favorites. It doesn't read your token, change your favorites or post messages. It then downloads each GIF from its public link, without your login. Your session stays on your computer until you choose *Log out of Discord* in Settings.

This isn't an official Discord feature, and Discord could change how favorites load. If you'd rather not log in inside another app, use the paste option.

### Does it talk to Google?

Only to download GIFs that live on Tenor, which Google owns. Each one is downloaded without a login or Google cookies, and after that the app shows your local copy. It has no analytics, and Chromium's own background requests to Google (spelling dictionaries and component updates) are turned off.

The window itself runs on Electron, which is built on Google's open-source Chromium.

## Where files go

`Pictures/GIF Backup` by default, with a `Backups` folder for GIFs from Discord and a `Favorites` folder for ones you starred in GIF search. You can rename, delete or add files there yourself; the app catches up the next time it opens. `library.json` holds the links, names and tags, so keep it with the files.

Tenor GIFs are saved as `.gif`. For thousands of GIFs, turning that off in Settings saves much smaller `.mp4` files instead. A button there converts the ones you already have, in either direction, by downloading them from Tenor again. Each original is kept until its replacement is saved.

## Development

```bash
npm install
npm start          # build and run
npm test           # unit tests
npm run e2e        # drive the real app against fake Discord and Klipy servers
npm run dist       # package for the current system
```

To release, change the version with `npm version 1.2.3 --no-git-tag-version` and push to the default branch. GitHub Actions publishes it once the tests pass on Windows and Linux.

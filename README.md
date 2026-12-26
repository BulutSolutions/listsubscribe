<p align="center"><img src="site/icon.svg" width="112" alt=""></p>
<h1 align="center">ListSubscribe</h1>
<p align="center">Move your YouTube subscriptions to another account.<br>A free Mac app that runs on your own computer.</p>
<p align="center"><a href="https://github.com/BulutSolutions/listsubscribe/releases/latest/download/ListSubscribe.dmg"><b>Download for Mac</b></a> (macOS 14 or later, Apple silicon and Intel) or <a href="https://listsubscribe.com">try it in your browser</a> with made-up channels</p>

![Two YouTube accounts side by side, with channels selected on the left and their places shown on the right](docs/window.png)

- **Copy, move or remove** channels by the handful, or make both accounts the same.
- **Undo** puts them back. A backup is saved before anything is removed.
- **Private.** No server of ours, no ads, no tracking. It talks to Google and YouTube only.
- **20 languages.**

## The first time you open it

Your Mac says that Apple could not verify the app. That is because we don’t pay for Apple’s developer membership, not because something was found.

1. Open the downloaded file, drag ListSubscribe onto Applications and open it there.
2. Press the grey **Done** button, not the blue one.
3. Open System Settings, then Privacy & Security. Scroll down to Security, press **Open Anyway** and enter your Mac password.

If you would rather not trust a download, build it yourself. It takes a minute; see below.

## Connecting an account

The app opens Google’s pages one after the other and waits for you: tick a box and continue, download a key file, allow, enable. About three minutes per account.

Google makes a small private project in your own account for this, so you get your own daily allowance: about 200 changes a day for each account. The app shows what is left and never starts more than the day covers.

## What it stores

Your Google sign-in is encrypted with a key from your Mac’s Secure Enclave and stays on your Mac. On Macs without one, the key is in the Keychain. Your Google password is only ever typed in your own browser. Everything is in `~/Library/Application Support/ListSubscribe`.

## Building it

You need Apple’s Command Line Tools (`xcode-select --install`) and Node 22.18 or later. Xcode is not needed.

```bash
npm install
npm run mac        # out/mac/ListSubscribe.app
npm run disk       # out/ListSubscribe.dmg (fetches dmgbuild into out/tools the first time)
```

| Tests | |
|---|---|
| `npm test` | the rules and every failure we could think of, against a fake Google |
| `npm run test:mac` | drives the real app window |
| `npm run test:fit` | opens every screen in every language and measures whether it fits (needs Chrome) |
| `CHAOS=1-150 node --test test/chaos.test.ts` | random faults: no channel may ever get lost |

## How it is put together

- `src/main/engine.ts` does the work. Every change is written to disk before it is sent. When an answer is lost, YouTube is asked before anything is repeated. A move adds first and removes only once that is confirmed.
- `src/main/controller.ts` connects accounts, loads lists and writes backups. `oauth.ts` is the sign-in in your browser (PKCE, answer on 127.0.0.1).
- `src/renderer/` is the window. It never receives a key or a token.
- `mac/App.swift` is the Mac part: window, menus, disk, network and the security chip. `mac/core.ts` runs the rules in macOS’s own JavaScript engine, which is why the app is so small.
- `npm start` runs the same rules and window in Electron. It is there for a possible Windows version.
- `site/` is listsubscribe.com.

## Languages

Every sentence is in `src/text/<code>.json`. Corrections from native speakers are very welcome. To add a language, copy `en.json`, add it to `languages.json` and `src/renderer/text.ts`, then run `node --test test/text.test.ts` and `npm run test:fit`.

## Problems and ideas

Open an issue, but leave out email addresses and key files. For anything about security, write to support@bulutsolutions.com instead.

## License

[MIT](LICENSE), © Bulut Solutions LLC. The typefaces Gabarito and Figtree have [their own license](FONTS.txt).

Uses YouTube API Services. Not affiliated with Google, YouTube or Apple.

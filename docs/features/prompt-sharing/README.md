---
name: browser-prompt-sharing
description: Share Text, Image, or synced Video prompts between browsers through independent links.
---

# Browser prompt sharing

## Share a prompt

1. On the controller, sign in to EC Lyrics with Google and open the Text, Image, or Video prompt you want to share. Image sharing appears in the Image Lyrics toolbar after sign-in; choose an image before creating its link.
2. Open the sharing dialog, select **Create link**, then select **Copy link**.
3. Send that link to up to two viewers. They can open it in a browser without signing in, downloading anything, or starting a helper. Each prompt type has its own link, so Text, Image, and Video can be shared at the same time. The Video link carries its lyrics and video together so they stay in sync. Video may require a click to start playback.
4. Keep the controller tab open while sharing. Select **Revoke link** in that prompt's dialog to end only that share. Closing the controller tab or signing out ends all of its active shares.

Sharing links are available in the browser version. The [desktop app downloads
page](/downloads) exposes the Windows 10/11 installer after a signed release
is tested and published; Apple silicon Mac remains in progress. The page links
through the signaling Worker, so visitors do not need a GitHub account or see
a repository URL. See [Windows release and download
steps](../../../desktop/README.md#windows-installer-and-app-updates) for the
release order.

## What travels between devices

- **Text:** The current prompt, formatting, and scroll or play state are sent to each viewer. The viewer sanitizes markup and animates the scroll locally.
- **Image:** The current image and scroll or play state are sent to each viewer. Shared images support AVIF, BMP, GIF, JPEG, PNG, and WebP, up to 64 MiB per file.
- **Video:** The controller sends the current lyrics, display settings, and playback timing. Viewers load built-in backgrounds from the website. The controller sends custom backgrounds and fonts directly. Shared backgrounds support MP4, Ogg, QuickTime, and WebM, up to 64 MiB per file, and custom fonts can be up to 10 MiB. Playback also depends on the browser's support for the file's codec.

The Cloudflare signaling Worker verifies the controller's Firebase ID token, controls room admission and revocation, and exchanges connection details. Prompt updates and custom media travel over encrypted WebRTC data channels between the browsers. The Worker stores room metadata needed to admit and disconnect viewers. Prompt and media data used by sharing stay in browser memory. Sharing uses zero Firestore reads or writes. The website continues to use Firebase for the lyric library and account permissions, with its existing lyric cache.

Both devices need internet access to reach the site and signaling service. WebRTC sends prompt updates and media directly between browsers, with no relay fallback. Some Wi-Fi networks, VPNs, or firewalls may block that connection. Anyone with the link who can connect to the controller can use one of the two viewer slots for that link.

## Run the branch locally

In one terminal, serve the website using the repository's existing Firebase Hosting development setup.

```sh
npm ci
npm run dev
```

In another terminal, start the local signaling Worker. The example assumes the website is open at `http://localhost:5501`. If using a different address, pass its exact origin, including port, in `ALLOWED_ORIGINS`.

```sh
cd signaling-worker
npm ci
npm run dev -- --port 8787 --var 'ALLOWED_ORIGINS:http://localhost:5501'
```

The browser defaults to the local Worker at `http://127.0.0.1:8787` when the website is served at localhost or 127.0.0.1. Room creation requires a Google-authenticated ID token for the Firebase project configured in the Worker. Use a local origin already authorized for your development sign-in, or use an authorized HTTPS branch preview for a two-device check. [Firebase Authentication troubleshooting](https://firebase.google.com/docs/auth/faq-and-troubleshooting)

## Enable sharing on a branch preview

1. Deploy the Worker from `signaling-worker/` using an authenticated Cloudflare account. It allows production origins from [wrangler.toml](../../../signaling-worker/wrangler.toml) and the project's `desktop-app-review` Firebase Hosting preview channel.

   ```sh
   npm ci
   npm run deploy
   ```

2. In GitHub repository settings, set the Actions variable `EC_LYRICS_SHARE_ENDPOINT` to the deployed Worker's HTTPS origin. Use only the origin, with no path.
3. Open the [branch preview workflow](../../../.github/workflows/firebase-hosting-preview.yml) in GitHub Actions, choose **Run workflow**, and use the branch `codex/desktop-app-migration`. The workflow stops if the endpoint variable is missing.
4. Open the preview URL from the successful workflow run in Brave. Verify Google sign-in on the controller, then use a second internet-connected device to check the viewer. Test Text updates, Image scrolling, Video lyric and playback sync with a custom background and font, two viewers per link, a third viewer being refused, and independent revocation. Create fresh links and confirm that closing the controller tab ends all shares.

The checkout contains the feature code and deployment configuration. A successful build or legacy helper test does not establish that the browser-only flow works on a hosted preview. Treat the two-device Brave check as pending until it has been run against the configured Worker.

## Implementation references

- [Controller session](../../../public/js/features/prompt-sharing/session.js) creates and revokes links and publishes prompt state.
- [WebRTC transport](../../../public/js/features/prompt-sharing/rtc-transport.js) handles direct connections, prompt updates, in-memory media, and cleanup.
- [Signaling Worker](../../../signaling-worker/src/worker.js) routes room admission, connection messages, and revocation.
- [Preview workflow](../../../.github/workflows/firebase-hosting-preview.yml) passes the configured Worker origin to the branch build.
- [Built-in backgrounds](../../../public/js/features/video-lyrics/backgrounds.js) and the [Video viewer](../../../public/js/features/prompt-sharing/video-viewer.js) must agree on each background's ID and version. When changing the video bytes, publish a versioned asset path and update the related controller and stage mappings together.

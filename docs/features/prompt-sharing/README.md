---
name: browser-lan-prompt-sharing
description: Share Text, Image, and Video prompts directly between browsers on the same network.
---

# Browser prompt sharing

## Share a prompt

1. On the computer running the prompt, sign in to the EC Lyrics website with Google and open the Text, Image, or Video prompt you want to share.
2. Open the sharing dialog, select **Create link**, then select **Copy link**.
3. Send the link to up to two viewers. They open it in Brave while connected to the same Wi-Fi. They can view the prompt without signing in, downloading anything, or starting a helper. Video may require a click to start playback.
4. Keep the controller tab open while sharing. Select **Revoke link** to end the share and disconnect viewers. Closing the controller tab or signing out also ends the share. Revoke the current link before sharing a different prompt type.

The controller and viewers use the website. The Tauri desktop app has a separate workflow. Older links that contain the previous LAN endpoint still use the legacy connection path. A new link created in the browser uses the flow above.

## What travels between devices

- **Text:** The current prompt, formatting, and scroll or play state are sent to each viewer. The viewer sanitizes markup and animates the scroll locally.
- **Image:** The current image and scroll or play state are sent to each viewer. Shared images support AVIF, BMP, GIF, JPEG, PNG, and WebP, up to 64 MiB per file.
- **Video:** The controller sends the current lyrics, display settings, and playback timing. Viewers load built-in backgrounds from the website. The controller sends custom backgrounds and fonts directly. Shared backgrounds support MP4, Ogg, QuickTime, and WebM, up to 64 MiB per file, and custom fonts can be up to 10 MiB. Playback also depends on the browser's support for the file's codec.

The Cloudflare signaling Worker verifies the controller's Firebase ID token, controls room admission and revocation, and exchanges connection details. Prompt updates and custom media travel over encrypted WebRTC data channels between the browsers. The Worker stores room metadata needed to admit and disconnect viewers. Prompt and media data used by sharing stay in browser memory. Sharing uses zero Firestore reads or writes. The website continues to use Firebase for the lyric library and account permissions, with its existing lyric cache.

The browsers need internet access to reach the site and signaling service. The WebRTC connection uses endpoints on the devices and has no relay fallback. Guest Wi-Fi or network settings that block communication between devices can prevent a connection even when both devices show the same Wi-Fi name. Use a trusted network and send the link only to the intended viewers. Anyone who has the link and can reach the controller can use an available viewer slot.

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

1. Find the exact Firebase Hosting preview origin. For preview QA, set the Worker's `ALLOWED_ORIGINS` to that origin, or to a comma-separated list of exact preview origins. Keep the scheme and host, and omit paths, trailing slashes, and wildcards. The defaults in [wrangler.toml](../../../signaling-worker/wrangler.toml) list the production website origins, so override them for this preview deployment.
2. Deploy the Worker from `signaling-worker/` using an authenticated Cloudflare account. Replace `https://YOUR-PREVIEW.web.app` with the actual preview origin. [Wrangler deploy reference](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy)

   ```sh
   npm ci
   npm run deploy -- --var 'ALLOWED_ORIGINS:https://YOUR-PREVIEW.web.app'
   ```

3. In GitHub repository settings, set the Actions variable `EC_LYRICS_SHARE_ENDPOINT` to the deployed Worker's HTTPS origin. Use only the origin, with no path. Run a Firebase Hosting **branch preview** build after setting the variable. The workflow writes the endpoint into the website assets before deployment.
4. Open the preview in Brave. Verify Google sign-in on the controller, then use a second device on the same Wi-Fi to check the viewer. Test Text updates, Image scrolling, Video with a custom background and font, two concurrent viewers, a third viewer being refused, and revocation. Create a fresh link and confirm that closing the controller tab also ends the share.

The checkout contains the feature code and deployment configuration. A successful build or legacy helper test does not establish that the browser-only flow works on a hosted preview. Treat the two-device Brave check as pending until it has been run against the configured Worker.

## Implementation references

- [Controller session](../../../public/js/features/prompt-sharing/session.js) creates and revokes links and publishes prompt state.
- [WebRTC transport](../../../public/js/features/prompt-sharing/rtc-transport.js) handles direct connections, prompt updates, in-memory media, and cleanup.
- [Signaling Worker](../../../signaling-worker/src/worker.js) routes room admission, connection messages, and revocation.
- [Preview workflow](../../../.github/workflows/firebase-hosting-preview.yml) passes the configured Worker origin to the branch build.
- [Built-in backgrounds](../../../public/js/features/video-lyrics/backgrounds.js) and the [Video viewer](../../../public/js/features/prompt-sharing/video-viewer.js) must agree on each background's ID and version. When changing the video bytes, publish a versioned asset path and update the related controller and stage mappings together.

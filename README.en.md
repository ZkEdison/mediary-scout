<p align="center">
  <img src="docs/images/hero.svg" alt="Mediary Scout" width="600">
</p>

<p align="center">
  <b>Mediary Scout 1.0.0</b><br>
  <b>Turn cloud-drive share links into a media library ready for fnOS Media / players.</b>
</p>

<p align="center">
  <a href="https://github.com/ZkEdison/mediary-scout/releases/tag/v1.0.0"><img src="https://img.shields.io/github/v/release/ZkEdison/mediary-scout?display_name=tag" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="license"></a>
  <a href="docs/deploy-1.0.0.md"><img src="https://img.shields.io/badge/deploy-Docker%20%2F%20fnOS-2ea44f" alt="Deployment guide"></a>
</p>

<p align="center">
  <a href="https://github.com/ZkEdison/mediary-scout/releases/tag/v1.0.0">📥 Download</a> ·
  <a href="docs/deploy-1.0.0.md">📘 Deploy 1.0.0</a> ·
  <a href="README.md">中文</a>
</p>

> **Branch note:** this is a **1.0.0 fork/custom branch** based on upstream [`fancydirty/mediary-scout`](https://github.com/fancydirty/mediary-scout), not an official upstream release. The default branch here is `release/1.0.0`.

## What 1.0.0 focuses on

```text
Share link → analyze → confirm → transfer / 115 rapid-upload
→ media-library registration → LitePan-style naming → subtitle handling → STRM + 302 playback
```

### Share-link import

- **Aliyun Drive shares**: save the selected version into your own Aliyun Drive, read SHA1/preid, use 115 rapid-upload, then remove the temporary Aliyun copy after success. **Agent acquisition/replace runs also accept Aliyun share candidates** (Aliyun Drive must be connected): save into your own Aliyun Drive → rapid-upload to 115 staging → clean up the intermediate; failures are reported loud.
- **115 shares**: supports `115.com/s/...` and `115cdn.com/s/...`, transfers directly into your 115 media-library folders.
- Extraction codes (in the URL or entered separately), version selection, expiry errors, retries, timeouts, skipping existing files and filling missing episodes.
- Job progress/results persist across page reloads.
- “Backfill from 115” scans 115 folders that are not yet in the media library and syncs STRM.

### 115 library, naming and subtitles

- TMDB-based movie/TV/anime tracking with seasons, episodes, file copies and subtitles.
- **LitePan-style naming**:
  - folder: `Title (Year) {tmdb-id}`
  - episode: `Title (Year) {tmdb-id} S01E01 [1080p H264 DDP5.1 6ch].mkv`
  - movie: `Chinese - Original (Year) {tmdb-id} [1080p H264].mkv`
  - subtitle: `<video base>.zh-Hans.srt` / `.zh-Hant.srt` / `.eng.srt` / `.jpn.srt`
- Naming changes use **preview → confirm → apply**. The plan lists old → new names and skips unmatched items.
- When one episode has multiple video copies, only the primary file is renamed; duplicate subtitles are skipped safely.
- Sidecar subtitles from Aliyun imports and from 115 folders are registered locally and copied next to STRM files. Embedded subtitles are not extracted yet.

### STRM and playback

- STRM paths mirror the LitePan naming and stay in sync with the library.
- Empty-result guard: if the plan is empty because all library items were skipped, existing valid STRM files are preserved.
- Share import automatically runs normalization, subtitle handling and STRM sync; untracking triggers a fresh export that removes stale STRM files.
- Playback URLs return **HTTP 302 to the 115 CDN direct link**; video traffic does not pass through the Mediary Scout server. Whether a player/media server transcode depends on that player.

### 115 file index

- Successful share imports, Agent acquisitions and naming passes update the index incrementally in real time; the daily 03:30 run is the full consistency check (reconciling deleted/moved entries). “立即同步” is still available for a manual full scan.
- Indexing only reads metadata (directories/files/videos/subtitles); it does not download or modify files.

## Quick start

### Option 1: Docker Compose (recommended)

See **[docs/deploy-1.0.0.md](docs/deploy-1.0.0.md)** (Chinese) for full steps, environment variables, backup and upgrade notes.

```bash
git clone -b release/1.0.0 https://github.com/ZkEdison/mediary-scout.git
cd mediary-scout
cp .env.example .env
# Edit .env: at least WEB_PORT, MEDIA_TRACK_STRM_HOST_DIR and MEDIA_TRACK_PUBLIC_BASE_URL
docker compose up -d --build web postgres pansou
```

Open `http://<NAS-IP>:3000`. A fresh deployment starts with an empty database; configure your own 115 connection, Aliyun Drive (if needed) and AI model in Settings.

### Option 2: fnOS ARM FPK

- Release assets: `mediary-scout-test-1.0.0-arm.fpk`, `SHA256SUMS-1.0.0.txt`
- This is an **unsigned ARM64 development/test package**: app name `mediary-scout-test`, default port `3010`, isolated from an existing port-3000 deployment.
- **The FPK does not contain a Docker image.** The target NAS must already have an ARM64 image built from this branch (`mediary-scout-fnos-web:latest`), or you must set a reachable Web image in the install wizard.
- Back up the database and STRM directory before uninstalling/reinstalling: in practice App Center uninstall may remove `/vol1/@appdata/mediary-scout-test`.

See **[docs/fnos-fpk.md](docs/fnos-fpk.md)** and **[docs/deploy-1.0.0.md](docs/deploy-1.0.0.md)** for details.

## Basic workflow

1. **Settings** → connect 115 (and Aliyun Drive if using Aliyun shares; configure an AI model if needed).
2. **分享入库** → paste an Aliyun or 115 share link → analyze → confirm title/year/type/season → start import.
3. Import registers the library entry, normalizes 115 names, scans subtitles and regenerates STRM.
4. For manual cleanup use **预览 LitePan 整理** → review plan → **确认执行整理**; use **从 115 补登记旧作品** for older 115 folders.
5. Check the STRM output directory and `MEDIA_TRACK_PUBLIC_BASE_URL` in Settings → 资源与服务.
6. Add the host STRM directory to fnOS Media / Emby / Jellyfin and scan.

## Current limitations

- The built-in **Virtual Emby server is not included** in this branch; playback uses STRM + 302 or your own media server.
- No desktop app release is published on this branch; use Docker Compose or the fnOS FPK.
- 1.0.0 validates the **115 library + Aliyun/115 share-import** path. Upstream code for other drives and Agent search/acquisition remains in the repo but is not covered by this release validation.
- Share imports and successful Agent acquisitions both run LitePan normalization, subtitle scanning and STRM sync automatically, and incrementally refresh the 115 file index in real time; failed/no-coverage runs do not trigger post-processing. The daily 03:30 job remains the full consistency check.
- Sidecar subtitles exist only where the source provides them; embedded subtitles are not extracted. The 115 share analyzer may show a file count of 0 when the share root is a folder; importing still works.
- No public Docker/GHCR image is published with the Release yet; build the image locally or obtain it from the publisher.

## Security and data

- Each deployment starts with a **fresh database** and contains no one else's test data, 115 cookies, Aliyun tokens, model keys or library records.
- Never commit `.env`, cookies, tokens or database backups to Git or share them with others.
- Backups may contain credentials; store and clean them carefully.
- All media comes from your own drive; Mediary Scout only performs file operations and 302 redirects.

## More docs

- [Deploy 1.0.0](docs/deploy-1.0.0.md) (Chinese)
- [fnOS ARM FPK project](docs/fnos-fpk.md) (Chinese)
- [STRM + subtitles on fnOS](docs/strm-feiniu.md) (Chinese)
- [Upstream project](https://github.com/fancydirty/mediary-scout) (full upstream Agent/multi-drive features; some content does not apply to this branch)

## Disclaimer

Mediary Scout is open-source, self-hosted software. It is not a hosted service. Use it only with your own cloud drives and media you have the right to access. It is not affiliated with 115, Aliyun Drive, Quark, TMDB or any indexer.

## Credits and license

- Upstream: [fancydirty/mediary-scout](https://github.com/fancydirty/mediary-scout)
- Resource search backend: [PanSou](https://github.com/fish2018/pansou-web)
- 115 API reference: [p115client](https://github.com/ChenyangGao/p115client)
- Metadata: [TMDB](https://www.themoviedb.org/) (not endorsed or certified by TMDB)
- License: [0BSD](LICENSE)

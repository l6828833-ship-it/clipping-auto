# Deploy Clip Maker on Rundploy

The project root contains a Dockerfile that builds the Vite website and starts the Express API. The native iOS app can use the same HTTPS origin for YouTube imports.

1. In [Rundploy](https://rundploy.com/dashboard/apps), create a web app. Upload the deployment folder or connect a GitHub branch that contains this build. Use the root `Dockerfile` if the app settings offer Docker builds. The deployment needs a running Node service with FFmpeg and Python.
2. Set the service port to `3000` if prompted. The server also honors a platform-provided `PORT`. If a health check path is available, use `/health` (or `/`). Don't use `/healthz`: Cloud Run reserves it on the public URL and answers 404 there. Any other path gets a 404 from the app. The server opens its port before it touches the database, so a slow database doesn't fail the deploy.
3. Add the following values as runtime environment secrets.

   | Name | Value |
   | --- | --- |
   | `DATABASE_URL` | The existing production PostgreSQL connection string. For Supabase on an IPv4-only host, use the Session pooler string from **Connect**. Keep the database tables private to the server. |
   | `CLIP_MAKER_DB_SCHEMA` | Optional. The app keeps its tables in the `clip_maker` schema by default and creates them at start-up if they are missing, because the production Supabase database (`zmlrtyzrwmhbydcidpku`) is shared with another app that owns `public.users`. Set it to `public` only for a database where Clip Maker's tables are in `public` (then run `npm run db:migrate`). |
   | `JWT_SECRET` | The existing production signing secret to keep sessions valid, or a new value from `openssl rand -hex 32` for a fresh installation. |
   | `OPENAI_API_KEY` | An OpenAI API key for highlights, visual analysis, titles and hooks. |
   | `GROQ_API_KEY` | A Groq API key for audio transcription and word timings. |
   | `OPENAI_MODEL` | The OpenAI model for those AI steps, such as `gpt-5-mini` (the default) or `gpt-5`. |

4. Start with one instance. The web app stores uploaded videos, generated clips, and reels on disk. Mount writable persistent storage at `/app/.data`, or set `CLIP_MAKER_DATA_DIR` to the writable mount path supplied by the host. Confirm that files survive a redeploy before moving real users. When moving an existing site, copy its media volume as well as reusing the database.
5. For a fresh database, run `npm run db:migrate` once with `DATABASE_URL` set before creating web accounts. For an existing deployment, check its Drizzle migration history before running migrations.
6. Open the assigned HTTPS URL and test web sign-in, video import, and clip export. Then set the Xcode target’s `CLIP_MAKER_SERVICE_URL` to that HTTPS origin. The iOS YouTube flow does not require a Clip Maker account.

### Sign-in with Google or an email link

Users can sign in with Google or request a link by email. Supabase Auth project `zmlrtyzrwmhbydcidpku` handles sign-in. Clip Maker accounts and media records use the existing `DATABASE_URL`.

1. **Runtime variables** (already set if email links are being sent). Use the **Publishable key** from Supabase and keep the existing `JWT_SECRET`.

   | Variable | Value |
   | --- | --- |
   | `CLIP_MAKER_AUTH_SUPABASE_URL` | `https://zmlrtyzrwmhbydcidpku.supabase.co` |
   | `CLIP_MAKER_AUTH_SUPABASE_KEY` | The project's `sb_publishable_…` key |
   | `CLIP_MAKER_AUTH_SITE_URL` | `https://clip-maker.com` |

2. In **Supabase Auth → URL Configuration**, set the site URL to `https://clip-maker.com`. Allow `https://clip-maker.com/api/auth/email/confirm` and `https://clip-maker.com/api/auth/google/callback`. Enable Google under **Sign In / Providers** with the Clip Maker web OAuth client. [Supabase Google setup](https://supabase.com/docs/guides/auth/social-sign-in/auth-google)

3. **Send from clip-maker.com.** Without a custom SMTP server Supabase sends from `noreply@mail.app.supabase.io`, only a few emails an hour. In Supabase Auth → Emails → SMTP Settings, enable custom SMTP. With Cloudflare Email Service (the domain must use Cloudflare DNS, and sending to any recipient needs the Workers Paid plan):

   | Setting | Value |
   | --- | --- |
   | Sender email | `login@clip-maker.com` |
   | Sender name | `Clip Maker` |
   | Host | `smtp.mx.cloudflare.net` |
   | Port | `465` |
   | Username | `api_token` |
   | Password | A Cloudflare API token with the **Email Sending: Edit** permission |

   First onboard the domain in the Cloudflare dashboard under Compute → Email Service → Email Sending → Onboard Domain; Cloudflare adds the SPF, DKIM and DMARC records itself. [Cloudflare SMTP reference](https://developers.cloudflare.com/email-service/api/send-emails/smtp/). Any other SMTP provider works the same way with its own host and credentials. [Supabase SMTP setup](https://supabase.com/docs/guides/auth/auth-smtp)

4. **Make the link work in any browser.** In Supabase Auth → Emails → Templates, set the link in both the **Confirm signup** and the **Magic Link** template to:

   ```
   {{ .SiteURL }}/api/auth/email/confirm?token_hash={{ .TokenHash }}&type=email
   ```

   With Supabase's default `{{ .ConfirmationURL }}` the link still works, but only in the browser that asked for it.

5. Test with an inbox outside the Supabase team. Existing users should use the email already on their Clip Maker account to keep their projects.

### Cloudflare R2 media storage

The private R2 bucket `clip-maker-media` already exists in the Cloudflare account. Create an **Object Read & Write** API token scoped to that bucket (R2 → Manage API tokens); it gives the access key ID and secret. Set these runtime variables in the app's deployment settings. Keep the access key and secret on the server.

| Variable | Value |
| --- | --- |
| `CLIP_MAKER_S3_ENDPOINT` | The S3 endpoint from the R2 dashboard, such as `https://<account-id>.r2.cloudflarestorage.com` |
| `CLIP_MAKER_S3_BUCKET` | `clip-maker-media` |
| `CLIP_MAKER_S3_REGION` | `auto` |
| `CLIP_MAKER_S3_ACCESS_KEY_ID` | The R2 token's access key ID |
| `CLIP_MAKER_S3_SECRET_ACCESS_KEY` | The R2 token's secret access key |

Clip Maker saves new imports and exports to the bucket. After checking ownership, it gives the browser a temporary link for playback or download. Re-render an older export if its server copy was lost before R2 was connected. See the [Cloudflare R2 token instructions](https://developers.cloudflare.com/r2/api/tokens/).

The image includes OpenAI Whisper and its multilingual `base` model. When a source has no usable captions, the server downloads its audio and transcribes it on the CPU. Moroccan Darija (chosen, or found by auto-detect from Darija-only words in a short sample) uses the open-source `darija-turbo` model: Whisper `large-v3-turbo` with the MIT-licensed `anaszil/whisper-large-v3-turbo-darija` adapter merged in. `scripts/darija_turbo_int8.py` downloads both at pinned, checksummed revisions, merges them and converts them to INT8 during the Docker build (about 820 MB kept); no paid speech API is required. It ran at about real time on 4 threads; Whisper now uses every CPU the container is given (up to 8; `WHISPER_THREADS` overrides). General Arabic settings do not override the Darija model. The Docker image also defaults other Arabic speech to `large-v3-turbo`; an explicit `WHISPER_MODEL_ARABIC` environment override still takes precedence for non-Darija sources. Allocate 4 GiB for server-side Darija transcription and allow background analysis to finish before stopping the instance. The OpenAI key is used for AI highlights.

Caption lines with Arabic in them read right to left, in the preview and in the export, even when they open on a French or English word. A short word such as ف, و, ما or ديال stays on the line of the word after it, and a stray ؟ or ! from the transcriber joins the word before it (`shared/captions.mjs`).

Arabic and Darija accuracy depends on the model. `scripts/whisper_words.py` picks it from the machine's memory: Darija defaults to `darija-turbo` (set `WHISPER_MODEL_DARIJA=darija-finetune` for the small Darija model: about 3x faster, far less accurate on real conversation); other Arabic uses `large-v3-turbo` on 8 GiB or more (downloaded on first use, about 1.5 GB), else `small` (4 GiB) or `WHISPER_MODEL`. Override with `WHISPER_MODEL_ARABIC` or `WHISPER_MODEL_DARIJA` (`darija-finetune` selects the fine-tune). When the download worker is connected, a selected part of a YouTube video is fetched and transcribed on the worker's computer: it downloads the whole low-bitrate audio track (6.5 hours took under 30 seconds), cuts the part, runs Whisper there and sends back the timed words, while the 360p video for frames follows as a second job. On an M3 Mac, `darija-turbo` took 49 s for 2 minutes of audio, against about real time on the server's 4 vCPUs. Set `CLIP_MAKER_WORKER_TRANSCRIBE=0` on the server to have the worker send audio only; it also sends audio when a language uses Groq, or when Whisper fails on the worker. Selecting Moroccan Darija uses the self-hosted model. Auto can switch detected Arabic speech to the local dialect check. The worker also transcribes eligible YouTube, Kick and Twitch videos up to one hour when Clip Maker selects self-hosted speech recognition. When the worker is offline or cannot transcribe, the server handles the audio. The worker sends a sign of life every 30 seconds, so a long download no longer trips the 10-minute stall limit. On a Mac (local development), the CTranslate2 models run on the Apple GPU (Metal), since CTranslate2 has no fast INT8 path for Apple CPUs: `darija-turbo` took 40 s per 30 seconds of audio there in INT8 and about 3 s on the GPU.

How the audio is cut matters as much as the model. Speech is found with Silero VAD at a 0.25 threshold (`WHISPER_VAD_THRESHOLD`); its usual 0.5 dropped telephone-quality speech and speech under music. Speech is packed into pieces of up to 28 seconds across pauses shorter than 3 seconds (`WHISPER_CHUNK_GAP`), since every piece costs a full 30-second pass however short it is; long speech is cut at its quietest moment. A piece that comes back with far fewer words than its speech holds (the decoder looped and lost the rest) is read again in shorter parts. On 16 minutes of Moroccan radio speech from the ALAMA dataset (three human reference transcripts per clip), these changes took `darija-turbo` from 41.1% to 34.9% word error rate (character error rate 20.6% to 15.7%) with 50 pieces instead of 77.

With `GROQ_API_KEY` set, the server sends audio to Groq for speech-to-text. The default model is `whisper-large-v3-turbo` (override with `GROQ_TRANSCRIBE_MODEL`). Audio is split into five-minute pieces for word timings. Selecting Moroccan Darija sends Arabic and a Darija prompt. The worker supplies the audio in this mode. If Groq returns an error, the app reports it so a slow local job does not start automatically. Set `CLIP_MAKER_TRANSCRIBE=local` to use local Whisper. The OpenAI key, base URL and GPT model configure AI analysis and titles separately.

Video styles (Normal, four single-speaker looks and four split-screen layouts) are stored per clip in a new nullable `clips.layout` column (migration `0003_clip_layout`, also added on start-up). The style is applied at render time (`server/montage.mjs`). The two footage styles use one of the user's own uploaded videos as the lower half; no footage ships with the app.

Facecam + Gameplay puts the streamer's camera in the top half and the game in the bottom half. `scripts/auto_frame.py` finds the facecam as a small face that stays in one place near an edge. It looks again at that corner, enlarged, which finds the face in 94–100% of frames of a 480p stream instead of a third to two thirds. It also finds the overlay's rectangle from edges that stay put while the game moves, so the top half shows only the camera and the game below leaves the overlay out (when the border can't be seen, as in a dark scene, both are estimated from the face). The clip is then judged one second at a time: while the camera fills the screen (the streamer talks to chat or stands up), that stretch is exported full screen on the streamer, and gameplay with the facecam is split; switches shorter than 2–3 seconds are ignored. A clip with no style saved is exported this way when it shows a facecam, and the preview says "facecam found"; picking Normal by hand is now saved as `{"style":"normal"}` and keeps it normal. Normal framing no longer follows the facecam's face, which made it slide between the game and the corner.

Kick links (`kick.com/<channel>/videos/<id>` and `kick.com/<channel>/clips/<id>`) import through yt-dlp 2026.10.26 like any other link. A part of a long stream now downloads: the 3-hour length limit applies to whole videos only, and it used to refuse every part of a longer stream, from Kick or YouTube. Kick serves sections slowly (40 seconds of 1080p60 took about 2.5 minutes here; a 2-minute 360p part for analysis took 40 seconds). The range picker plays Kick VODs and clips (and other sites with a single HLS or MP4 stream, such as Twitch) in the browser: `extract.previewStream` asks yt-dlp for the stream's address (cached 10 minutes), and the video then streams from the platform to the browser through hls.js, loaded only for such links. If the server can't read the stream, the picker says so and the times can still be typed.

A Kick channel link (`kick.com/<channel>`) clips the stream that is on air. Such a link is not a video: the page asks `extract.kickStream`, which reads Kick's public list of the channel's streams (`kick.com/api/v2/channels/<channel>/videos`, `server/kick.mjs`) and returns the recording of the one on air, or of the last one when nothing is. The recording is a playlist on `stream.kick.com` that Kick writes while the stream runs (it was 4 to 20 seconds behind in tests), so everything else works on it as on a video link: the picker plays it and opens on the latest ten minutes, a part downloads through yt-dlp (one minute at 160p took 4 seconds), and the saved video keeps the recording's address, which stays valid after the stream ends. The recording has no title of its own, so the page sends the stream's title, channel and language along with the transcription request; without them it is called "Kick stream" and the minute it began. "Get the latest minutes" on the page opens the recording again, since the player reads its length once. If Kick turns the server's request for the list away (a hosting provider's address can be, where a home connection is not), the server asks the download worker to read it, which needs a worker restarted after this change (`X-Clip-Maker-Features: links kick`); without one the page says to paste the stream's own link from the channel's Videos tab. A channel that streams without recording (Kick lets streamers turn recordings off) has nothing to clip until it ends, and the page then offers its last recorded stream. Not handled: Twitch channel links, and following a stream as it goes on (each Continue analyzes the part chosen at that moment).

With the download worker connected, a selected part of a Kick or Twitch link is fetched and transcribed on the worker's computer too, like YouTube (only those sites: the worker checks the link against its own list, since it runs on a private network). Before, those were transcribed on the server, and Whisper's 8 threads on 4 vCPUs left no CPU for requests: Cloud Run turned pages away with 429 ("waiting too long for an available instance") and the browser showed "unexpected response". Whisper on the server now leaves one vCPU free (`CLIP_MAKER_CPUS`, default 4 on Cloud Run, sets how many the instance has), and the browser retries a 429 a few times before showing "Clip Maker is busy right now".

"Full video" has no length limit (it was one hour). The time an import may take grows with the video: twice its length, two hours at least, on the server (`importBudgetMs`) and for the worker's job. The page keeps polling for as long, a finished transcript is kept two hours for the page to collect (it was five minutes), and a poll that finds no job is retried for about two minutes before the page says the analysis expired. What still bounds a long video: the worker's sound upload when it does not transcribe itself (28 MiB, about three and a half hours at the lowest bitrate), the full import for rendering (180 minutes; clips of a longer video render from their own part), and that a job lives in one server instance's memory, so a deploy or restart during it loses it.

A selected part can be up to an hour long (`MAX_ANALYSIS_RANGE_SECONDS`, was 15 minutes); times can be typed as h:mm:ss. Through the download worker, a part over 15 minutes is sent for visual analysis at 240p, 10 frames a second, so an hour still fits the 28 MiB upload limit; worker jobs may now run two hours.

The Create wizard has four steps: Input (where the video style is chosen, or left to the AI), Highlights, Captions and Export. On Input, one Continue button reads the link, transcribes it and saves the video, with the progress shown; if no speech comes back it stops there with the reason, a Try again button and a way on to the manual clip picker. Highlights then runs by itself, and as soon as the AI answers, every suggested clip's part of the video is fetched in the background, best first (`videos.prefetch`), followed by the speaker framing that clip will be exported with. Going back to Highlights shows the same results without asking the AI again. A range that is already being fetched is shared rather than downloaded twice. On Captions, the preview plays the clip's own timed words, split into lines as the export splits them, two sliders place the caption exactly (its centre, in percent of the frame, the same numbers the export uses), and every setting changed there (design, size, colours, position, outline) applies at once and wins over the clip's video style, which used to override it (`own` in the saved caption style, see `shared/video-styles.mjs`). Export saves a clip for every selected highlight and renders them one after another; with the parts already fetched and framed it mostly encodes. Framing, cuts and per-clip styles can still be changed afterwards from the Clips page. Every file imported for a video is served to that video's owner, so a clip's part fetched in the background plays in the preview before the video row points at it.

The AI steps (highlights, titles, hooks) call the OpenAI API directly with the model in `OPENAI_MODEL` (default `gpt-5-mini`; `CLIP_MAKER_AI_MODEL` is still read if `OPENAI_MODEL` is unset, without any `openai/` prefix). Settings a model refuses, such as a temperature on reasoning models, are dropped automatically. If a reasoning model returns no text because its thinking used the whole allowance, it is asked again with four times the room. Set `OPENAI_REASONING_EFFORT` (`low`, `medium`, `high`) to tune reasoning models. The model that answered is logged as `[AI] Highlights analysed by …`.

Dual Speaker is worked out shot by shot: a shot with two people on screen is split, one person per half; a shot with one person keeps the whole frame and follows them. The editor previews ask the server for that plan (`videos.previewFraming` with `style: "dual"`) and for which clip ranges are already imported (`videos.sections`), so moving between clips plays each from its own file instead of importing it again. Imported files live on the instance's disk: run a single instance, or another instance will not have them.

Speaker framing (`scripts/auto_frame.py`) cuts to whoever is talking when two people share a shot and are too far apart for one crop. It judges this from mouth movement, so it needs faces large enough to see; set `CLIP_MAKER_AUTO_REFRAME=0` to switch automatic framing off.

Clips are encoded with the x264 `veryfast` preset, which is several times quicker than `slow` on a small instance for a somewhat larger file; set `CLIP_MAKER_X264_PRESET` (`faster`, `medium`, `slow`, …) to trade speed for size. When a direct YouTube download of a clip stalls for 75 seconds and the download worker is connected, the worker fetches that part instead. The worker now fetches clip parts at 720p (whole videos stay at 480p); restart it after updating so it picks this up. A selected analysis range longer than two minutes is fetched as the whole 360p video and cut on the Mac: yt-dlp's section download goes through ffmpeg at about twice playback speed, so the first 15 minutes of a video never finished inside the 3-minute limit (the whole 86-minute video took 59 seconds, and the cut 18). A timed-out download now also stops the ffmpeg it started.

Run exactly one instance (minimum 1, maximum 1) with CPU always allocated. Imported videos and rendered clips are files on the instance's disk and renders run after the request has returned, so a second instance has neither the files nor the job. A running import or render stamps its row every half minute; one whose stamp is three minutes old is released as failed (checked at start-up and every two minutes), which replaces the old behaviour of failing every running job whenever any instance started. Download worker jobs live in the instance's memory too: a worker upload answered with a 404 (logged as "which this instance does not have") means the server restarted after handing the job out, or a second instance answered. A job's 15 minutes count from when the worker claims it, so a job that waited behind others no longer expires mid-download.

Two settings exist only for local testing: `OPENAI_BASE_URL` points the AI and transcription calls at a stand-in server, and `CLIP_MAKER_DB_POOL_MAX` caps the database pool for a test database that accepts one connection at a time. Leave both unset in production.

Jump cuts ("Tighten") are stored in a new nullable `clips.cuts` column (migration `0002_clip_cuts`). The server also adds it on start-up with `ADD COLUMN IF NOT EXISTS`, so a deploy works before `npm run db:migrate` has been run. AI reframing needs `onnxruntime` (in `scripts/requirements-whisper.txt`) and `assets/models/face-rfb-320.onnx`.

Rendered clips fetch their own source range at up to 1440p (`CLIP_MAKER_MAX_SECTION_HEIGHT`, set `2160` for 4K or `CLIP_MAKER_HQ_SECTIONS=0` to render from the 1080p import only). A 9:16 crop keeps a third of a 16:9 frame, so the extra resolution is what keeps exports sharp.

### YouTube blocks the server's downloads

If the logs show “Sign in to confirm you’re not a bot,” set `YTDLP_YOUTUBE_PROXY` as a Rundploy runtime secret to an HTTP CONNECT proxy you control and that can reach YouTube. Use `http://host:port` or `http://username:password@host:port`. Redeploy and try the same video again. The web app uses this connection for YouTube metadata, source audio, and video downloads. Whisper still runs in the app container.

If you have no proxy, run Clip Maker’s download worker on a Mac or another computer that can download from YouTube. It connects out to the website over HTTPS and sends back audio or a selected video range when YouTube blocks the hosting server. The worker supports transfers up to 28 MiB and uses the single-instance deployment described above.

1. Generate a random token with `openssl rand -hex 32` and save it in the app’s Rundploy environment settings as the runtime secret `CLIP_MAKER_YOUTUBE_WORKER_TOKEN`. Redeploy. Rundploy recreates the service configuration from its own settings, so save the token there for future deployments.
2. On the worker computer, set the same `CLIP_MAKER_YOUTUBE_WORKER_TOKEN` and `CLIP_MAKER_SERVICE_URL` to the website’s HTTPS origin in the local, ignored `.env` file. Install Node 22, FFmpeg, a current yt-dlp with its JavaScript components, and the Python dependencies in `scripts/requirements-whisper.txt`. The worker runs Whisper locally for selected parts of YouTube videos (see above). Run `python3 scripts/darija_turbo_int8.py` to build the default Darija model before its first use. Set `WHISPER_PYTHON`, `CLIP_MAKER_YTDLP`, and `CLIP_MAKER_FFMPEG` to the executable paths if they’re outside your PATH.
3. Run `npm run youtube:worker` from the project directory and leave it running while using the website.

### Visual and mixed-content highlights

The Create flow can analyse a saved video without a transcript. It combines timestamped frames, speech, replay peaks when available, and local sound-energy measurements. It asks for alternate candidates and verifies visual candidates with denser frame sequences. Speech candidates need spoken words in their interval; visual candidates keep their own event timing. Users can choose Auto, Interview, Football/Sport, Music/Performance, Comedy or Mixed.

This uses the existing `OPENAI_API_KEY` and an image-capable `OPENAI_MODEL` (the default `gpt-5-mini`). Frames are sent to that API; speech transcription uses Groq when `GROQ_API_KEY` is set. For local speech recognition set `CLIP_MAKER_TRANSCRIBE=local`. No Inworld speech API is used.

A 360p analysis copy may need downloading before the model can inspect frames. It is separate from the render-quality cache. If preparing it takes over a minute, the current request falls back to speech with a visible notice; retry can reuse the completed import. Model calls share a 270-second budget below the current 300-second request timeout. Uploaded originals avoid YouTube download failures.

Limits: sampled frames may miss brief goals or jokes. Loudness is not beat, chorus or music understanding. Visual analysis does not listen to the audio. Darija/code-switching ASR still makes mistakes, particularly with noise, overlapping voices and music; preview captions and clips before exporting. Do not promise a fixed number of highlights when evidence is insufficient.

Validation: `node --test tests/media-evidence.test.mjs`; `python3 tests/whisper_quality_test.py` with Python 3.10+; `npm run build`. The 50-second sample around 6:03 of `XTcpkSnhZW0` was exercised locally. The new mixed-language configuration preserved its English passage; no human-verified Darija reference transcript was available. Full-video local evidence extraction produced 56 frames in about 13 seconds after download. Production AI selection and Linux INT8 runtime quality still need deployment validation.

### WhisperX, auto-editor and what was taken from OpenShorts

Three open-source tools feed the pipeline the app already had. Each is optional: when one is missing its step is skipped and the app behaves as before.

| Tool | What it adds | Where |
|------|--------------|-------|
| [WhisperX](https://github.com/m-bain/whisperX) | Re-times every word against a phoneme model, then trims the silence at word edges. With a Hugging Face token it also labels the speakers (`S1`, `S2`, ...). The text is not changed, so the Darija model's transcript is kept. | `scripts/whisperx_refine.py`, called at the end of `scripts/whisper_words.py` (server and Mac worker) |
| [auto-editor](https://github.com/WyattBlue/auto-editor) | Measures the loudness of the sound track. The clip picker sees laughter and applause between the words as `(loud sound, no words)` lines and ends a clip after a reaction it heard. Tighten no longer cuts a pause that holds one, and works on clips without a transcript. | `server/auto-editor.mjs`, used by `gemini.detectHighlights` and `clips.tighten` |
| [OpenShorts](https://github.com/mutonby/openshorts) | Its ideas, not its code. Selection rules: the two-second hook test, fixing context by starting earlier, and no two clips on the same point. Its layout for shots with nobody in them: the whole frame on a blurred copy of itself instead of a blind centre crop (`fit: "blur"` on a framing section). The app's own framing already follows the speaker by mouth movement where OpenShorts goes by face size. | `server/highlights.mjs`, `scripts/auto_frame.py`, `blurFitFilter` in `dist/index.js` |

Setup on the machine that transcribes (the Mac worker, or a local server):

```bash
uv venv --python 3.12 .venv-whisperx
uv pip install --python .venv-whisperx/bin/python -r scripts/requirements-whisperx.txt
.venv-whisperx/bin/python scripts/whisperx_refine.py --fetch en,ar
```

Both tools are then found in `.venv-whisperx` without further settings. WhisperX pins PyTorch 2.8, which is why it has an environment of its own. The environment is about 1 GB; the English model 360 MB and the Arabic one 2.4 GB.

Speakers need a free Hugging Face token: accept the terms of `pyannote/speaker-diarization-community-1` on huggingface.co, put `HF_TOKEN=...` in `.env` (and in the worker's environment), and run the `--fetch` line again so the model is cached for `HF_HUB_OFFLINE=1`.

Settings:

- `CLIP_MAKER_WHISPERX=0` turns the WhisperX pass off. `CLIP_MAKER_WHISPERX_PYTHON` names another interpreter.
- `CLIP_MAKER_WHISPERX_ALIGN=0`, `CLIP_MAKER_WHISPERX_TRIM=0`, `CLIP_MAKER_WHISPERX_DIARIZE=0` turn off one stage each.
- `WHISPERX_ALIGN_MODEL_FR` (and `_ES`, `_DE`, `_IT`, ...) names a wav2vec2 model for one language. WhisperX's own models for French, Spanish, German and Italian are licensed CC BY-NC 4.0, so they are not used unless `CLIP_MAKER_WHISPERX_NONCOMMERCIAL=1`; those languages get the loudness trim only.
- `CLIP_MAKER_AUTO_EDITOR` is the path of the auto-editor binary; `0` turns it off.
- `CLIP_MAKER_BLUR_FIT=0` stops AI reframing from putting empty shots on a blurred backdrop; they keep the centre crop as before. A section can still be switched by hand with "Whole frame" in the editor's timeline.

The blurred backdrop applies to a shot at least two seconds long with no face in nine tenths of its frames, to shorter ones that continue such a stretch, and to every empty shot of a clip that has almost no faces at all. A one-second cutaway between two shots of people keeps its crop. Split-screen styles ignore it. A clip with nobody in it used to be left on the centre crop by AI reframing; it is now shown whole, including on export of a clip nobody framed by hand.

Limits: the container image has neither tool yet. auto-editor's Linux build needs glibc 2.38, newer than the image's Debian bookworm base, and WhisperX would add PyTorch audio and pyannote to it. Videos transcribed by Groq do not pass through WhisperX. Loudness cannot tell a laugh from a door slam: the model is told it is a hint. Speaker labelling has not been run here (no token on this machine); its code path is covered by tests with a stand-in.

Validation: `npm test` (52 tests; the one that renders with ffmpeg runs when `CLIP_MAKER_FFMPEG` is set), `python3 tests/whisperx_refine_test.py`, `python3 tests/auto_frame_fit_test.py` and `python3 tests/whisper_quality_test.py` with Python 3.10+. Measured on two local samples against auto-editor's loudness readings: the share of word time that is really silence fell from 22% to 10% on 75 seconds of English and from 23% to 15% on 50 seconds of Darija, and the pauses of half a second or more that the timings show went from 5 to 11 and from 4 to 7.

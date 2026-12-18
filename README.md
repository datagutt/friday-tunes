# friday-tunes

A local index of one person's music history, built for themed playlists. Every Friday at 15:00 work posts a music theme ("songs that evoke magic", "a color in the title"). A Claude Code skill searches this index, proposes a grouped list, and creates a private Spotify playlist after approval.

The index lives in SQLite. It combines these sources:
- Spotify: Liked Songs, own playlists, top and recent tracks, followed artists.
- Last.fm: every scrobble since the account started, top artists, and track and artist tags.
- Catalogs of followed and top artists: Last.fm top tracks, plus Spotify discographies that fill in slowly.
- Lyrics from LRCLIB, with Genius as a fallback.
- Genius notes: each song's About text and its top listener annotations.
- Voices: who sings on each song, from Genius credits, and whether each artist sings as a woman, a man or a band with both, from Wikidata, MusicBrainz and Last.fm tags. Searches can then keep only duets of a woman and a man, or only women or men.
- Artist bios from Last.fm and Genius. They are stored but not embedded: in tests they pulled unrelated artists into every artist search.
- Song summaries from a local Ollama language model: two sentences on what each song is about, plus the playlist themes it would fit. Only songs with lyrics or Genius notes get one, so the model summarizes text instead of guessing from a title.
- Embeddings from a local Ollama model, for vibe searches. Tracks are embedded from their title, tags, lyrics and Genius notes. Artists are embedded from their tags, because a theme like "autumn" is mostly about how an artist sounds.

## Setup

You need macOS, Bun, and a Spotify developer app (the one from spotify-mcp-server works).

1. Install the native pieces:
   ```sh
   brew install sqlite ollama
   brew services start ollama
   ollama pull bge-m3
   ollama pull gemma4:26b-mlx
   ```
   The summary model runs on Ollama's MLX engine and needs about 18 GB of memory while it works. Set `OLLAMA_SUMMARY_MODEL` to use another one.
2. Install dependencies and link the CLI and the skill:
   ```sh
   bun install
   ln -s "$PWD/bin/ft" ~/.local/bin/ft
   ln -s "$PWD/skill" ~/.claude/skills/friday-tunes
   ```
3. Copy `.env.example` to `.env` and fill it in. Get a Last.fm key at https://www.last.fm/api/account/create. A Genius token (https://genius.com/api-clients) is optional.
4. Log in to Spotify, run the first sync, and install the schedule:
   ```sh
   ft auth
   ft sync --full
   ft schedule install
   ```

The first full sync walks the whole Last.fm history (200 scrobbles per call) and fetches tags and lyrics for the library. Expect it to take an hour or more. Every step saves its progress, so you can stop it and run it again.

## Use

In Claude Code, give the theme: "Friday theme: songs with a color in the title". The skill does the rest.

The CLI also works on its own:
```sh
ft search title magic
ft search title 'witch*' --source liked
ft search artist aurora --json
ft search lyrics rain
ft search meaning "written about his father"
ft search about "cold war"
ft search about-vibe "anti-war protest songs"
ft search tag "dream pop" --min-plays 5
ft search playlist jul
ft search vibe "enchanted forest, fairytale"
ft search artist-vibe "indie folk, acoustic, nordic folk"
ft search year 1990-1999 --exclude-tag metal
ft theme --vibe "magical, enchanting" --sound "dream pop, ethereal, folk" \
  --word magic --word 'witch*' --tag "dream pop" --exclude-tag metal --clean
ft theme --vibe "halloween, spooky, haunted" --avoid christmas --word ghost
ft theme --vibe "religion, faith" --word god --posted 1530 --posted 9280
ft search vocals mixed --limit 200
ft theme --vibe "love song, two people singing to each other" --vocals mixed
ft voice "Bastian!"
ft voice "Bastian!" male
ft artist never "Some Artist"
ft playlist create --name "Magic" --proposed 506,912,786,1404 \
  --vibe "magical, enchanting" --word magic 506 912 786
ft playlist add https://open.spotify.com/playlist/... 1602 10239
ft playlist remove https://open.spotify.com/playlist/... 1602
ft playlist check 1602 10239
ft stats
ft eval
ft learn
```

A search runs a quick sync first when the index is more than 12 hours old. Pass `--no-sync` to skip it.

## Sync

- `ft sync` runs the quick steps: `spotify` and `lastfm`.
- `ft sync --full` also runs `catalog`, `discography`, `tags`, `bios`, `lyrics`, `genius`, `voices`, `summary`, `embed` and `learn`. The `learn` step runs `ft learn` on the fresh index; when it cannot run, it logs a warning and the sync still succeeds.
- `ft sync --step <name>` runs one step. Repeat `--step` for several.
- `--summary-minutes <n>` stops the `summary` step after n minutes. Without it, the step runs until it is done.

`ft schedule install` adds two launchd jobs. A full sync runs on Fridays at 13:00. A trickle job runs the `discography`, `genius`, `voices` and `summary` steps every hour; each run spends a small call budget, so they fill in over days without tripping rate limits. The `genius` step spends its budget on new songs first, then on the singer credits of songs fetched earlier, then on artist bios. The `voices` step asks Wikidata about every artist with a Spotify or Genius ID in a few minutes, then asks MusicBrainz about the rest at one call per second. Both jobs pass `--summary-minutes 20`, so the `summary` step writes for 20 minutes per run, library songs first, and the Mac is not busy for hours. `ft sync --step summary` started by hand has no limit and runs until every song is summarized, which takes hours on the first pass. Logs go to `data/launchd.log`. If the Mac sleeps through a run, launchd starts it on wake. If the Mac is off, the run is skipped.

## Things that will surprise you

- **Spotify limits.** A development mode Spotify app gets a small, unpublished call budget. A few minutes at 5 calls per second earned a block of almost 23 hours, for every tool that uses the same client ID. friday-tunes therefore does most discovery through Last.fm and calls Spotify at 2 calls per second. It spends Spotify calls on discographies only in small hourly slices. When Spotify answers with a long `Retry-After`, the index stores the time and makes no Spotify calls until then.
- **Other people's playlists.** Spotify returns no contents for playlists the user neither owns nor collaborates on. Those are stored as `not_owned`. Some owned playlists also break Spotify's paging, and the sync skips them with a warning.
- **One row per song.** Album, single and remaster versions share one row, keyed on the normalized primary artist and title. Remixes, live and acoustic versions stay separate. See `src/normalize.ts`.
- **Lazy Spotify IDs.** Tracks that come only from Last.fm have no Spotify ID. The `ft playlist` commands look them up when they need them and cache the result, including misses. When a song is not on Spotify, they list other indexed versions of it.
- **Explicit is often unknown.** The explicit flag comes from Spotify, so scrobble-only tracks have none until a playlist command looks them up. `--clean` keeps unknown tracks.
- **Tags come from artists.** Last.fm has track tags for few songs. Nearly every track still carries its artists' tags, so tag searches find genres well and occasions like "halloween" poorly.
- **Voices are partly unknown.** Wikidata and MusicBrainz know most well known artists and miss many small Norwegian ones. `--vocals` leaves out songs whose singers are unknown, so check `ft stats` and set the artists you know with `ft voice "<artist>" female|male|mixed|nonbinary` (`clear` removes it). A band counts as mixed only when its singing members include a woman and a man. A song without Genius credits counts its Spotify artists as singers, so a producer credited as an artist still counts.
- **Apple SQLite.** The system SQLite on macOS cannot load extensions, and sqlite-vec is one. friday-tunes loads Homebrew's SQLite instead. Set `SQLITE_LIB` if yours lives elsewhere.

## Development

```sh
bun test
bun run typecheck
bun run lint
```

### Measuring and learning from themes

Every `ft playlist create` records a theme: the playlist, the `ft theme` arguments that found its songs, the songs kept and the songs proposed but turned down. `ft playlist add` and `remove` on that playlist update the verdicts. The skill passes the arguments and `--proposed`.

`ft eval` replays every recorded theme with search arguments and reports how many kept songs rank in the top 20 and top 50, plus a gain score that also rewards a song moving from rank 40 to 10. Measure a change to the weights or the embedded text with it before keeping it.

`ft learn` tries two things against the recorded themes, each judged on themes it did not see: it fits every theme but one, scores the one left out, and repeats for each.

- **Ranking weights.** A search over the signal weights and the plays and liked boosts, starting from the weights in use. When the fitted values beat those on themes left out of the fit, it saves them in the database and `ft theme` and `ft eval` use them from then on. Without saved weights, both use `DEFAULT_RANK_PARAMS` in `src/search/theme.ts`. Saved weights are fitted on every recorded theme, so `ft eval` scores them partly on themes they were fitted to.
- **Taste model.** A logistic regression over track embeddings that tells songs the user kept from songs they turned down or passed over in the same theme. It only reorders what the theme search found, by at most its strength in either direction. `ft learn` saves it only when it beats ranking without it, and deletes the old one otherwise. It also prints which genres the model favors among played songs, so a model that only learned one genre is easy to spot.

`ft learn` needs three recorded themes with search arguments and takes a few minutes. The Friday full sync runs it, so each new theme counts from the next week. `ft eval` leaves the taste model out, because it was trained on the same themes.

## License

MIT. See `LICENSE`.

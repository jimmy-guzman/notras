<p align="center">
  <img src="assets/hero.png" alt="notras: write another note" width="640">
</p>

<p align="center">
  A keyboard-driven notes app. Your notes are markdown files in a folder you own.
</p>

<p align="center">
  <img src="assets/editor.png" alt="A note open in notras: a heading, wikilinks, a task list, a tip callout, a highlighted TypeScript block and a drawn mermaid flowchart, with three tabs above" width="960">
</p>

## Features

- **Portable**: plain `.md` in a folder you pick, written as GFM, so any editor opens it, and markdown you did not edit is saved as you wrote it. Attachments are files, frontmatter keys notras does not use stay as written, and the filename follows the heading. On macOS a note exports to PDF.
- **CSV beside the notes**: a `.csv` a note links to, or one opened from your file manager, shows as a read-only table at the window's full width, and one action opens it in the app that edits it.
- **Code beside the notes**: a `.json`, `.ts`, `.py`, `.yaml` or any other text file the highlighter has a lexer for, linked from a note or opened from your file manager, shows as a read-only highlighted file at the window's full width. A `.txt` shows the same way as plain text. A linked `.svg` opens as the picture. The same action opens either in the app that edits it, and refuses a program the system would run.
- **Safe beside agents**: Claude Code or a script can write to the folder. An open note picks up the change within a second, and edits to the same lines wait for your review.
- **Keyboard friendly**: `⌘P` finds a note, `⌘⇧P` runs any action and shows any shortcut it has.
- **Search from anywhere**: `⌘⌥P` on macOS or `Ctrl+Alt+P` on Windows and Linux X11 opens a note search over the current app while notras is running. You can also open it from the tray.
- **Capture from anywhere**: `⌘⇧N` opens a jot window over any app, and `esc` saves it.
- **Made for code**: code copied from VS Code, Cursor or Zed pastes as code, and highlighting works offline.
- **Diagrams as text**: a `mermaid` block draws as you type and folds its code away when you leave it. The PDF export prints the drawing.
- **Callouts as GitHub writes them**: a quote opening on `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]` shows its type as a label, and search and find match that label.
- **Tabs like a browser**: undo per tab, `⌘⇧T` reopens a closed one, `⌘1` to `⌘9` jump, and the open set comes back on relaunch.
- **Tags in the file**: a frontmatter `tags:` list rather than a database. `⌘⇧Y` edits them, `#tag` filters search, and the sidebar lists them.
- **Links you can query**: `[[wikilinks]]` with autocomplete and aliases, the notes that link to or mention this one and the ones it links to in the note panel, and search filters for tags, folders, links and mentions.
- **Search from the terminal**: `notras search`, `links` and `graph` answer from your files, for you or an agent, with the app open or closed. See [Command line](#command-line).
- **Themes**: 13 of them, each light and dark, with Catppuccin, GitHub, Gruvbox and Tokyo Night among them. Choose one in settings (`⌘,`) or the action palette.
- **WYSIWYG markdown**: `⌘E` for the source, a `/` menu, blocks you drag or move with `⌥↑` and `⌥↓`, and autosave.

Search and quick capture, the two windows that open over any app: `⌘⌥P` finds a note and `⌘⇧N` jots one.

<p align="center">
  <img src="assets/search.png" alt="The search window with ethiopian typed, listing three notes, each with the matching text highlighted" width="49%">
  <img src="assets/capture.png" alt="The quick capture window with a one-line jot, and Esc saves note in its footer" width="49%">
</p>

The note browser, with a mode each for folders, tags, history and pinned notes.

<p align="center">
  <img src="assets/browser.png" alt="The note browser beside a note, showing the folder tree" width="960">
</p>

The review, after an agent changed the line you were editing: each overlapping place, with your text beside the version on disk.

<p align="center">
  <img src="assets/review.png" alt="The review for a note, with one overlapping place showing the unsaved text beside the version on disk and a resolve button" width="960">
</p>

The note panel, `⌘⇧L` on its links: every note that links here or mentions it and every note this one links to, each with the line that does.

<p align="center">
  <img src="assets/panel.png" alt="The note panel beside a note, listing the notes that link to it or mention it and the notes it links to, each with the line that does" width="960">
</p>

The action palette, each action with its shortcut.

<p align="center">
  <img src="assets/palette.png" alt="The action palette over a note, each action with its shortcut" width="960">
</p>

Home, with the five most recent notes under `⌘1` to `⌘5`.

<p align="center">
  <img src="assets/home.png" alt="Home, with the mark and the five most recent notes under ⌘1 to ⌘5" width="960">
</p>

One note in four themes: Tokyo Night and Gruvbox in dark, Rosé Pine and Catppuccin in light.

<p align="center">
  <img src="assets/theme-tokyo-night.png" alt="A note in the Tokyo Night theme, dark" width="49%">
  <img src="assets/theme-gruvbox.png" alt="The same note in the Gruvbox theme, dark" width="49%">
  <img src="assets/theme-rose-pine.png" alt="The same note in the Rosé Pine theme, light" width="49%">
  <img src="assets/theme-catppuccin.png" alt="The same note in the Catppuccin theme, light" width="49%">
</p>

## Install

```bash
brew install --cask jimmy-guzman/tap/notras
```

Or grab an installer from [releases](https://github.com/jimmy-guzman/notras/releases): `.dmg` on macOS, `.AppImage`, `.deb` or `.rpm` on Linux, `.msi` or `.exe` on Windows.

notras needs macOS 26 or later, and the build is universal. On Linux it supports the Ubuntu release behind GitHub Actions' `ubuntu-latest` runner, with current updates. Older Ubuntu releases and other distributions are unsupported.

Builds are not signed with an Apple Developer ID yet ([#171](https://github.com/jimmy-guzman/notras/issues/171)), so macOS quarantines the app on first launch. Check the download against the release's `SHA256SUMS.txt` first:

```bash
shasum -a 256 -c SHA256SUMS.txt --ignore-missing   # macOS
sha256sum -c SHA256SUMS.txt --ignore-missing       # Linux
```

`--ignore-missing` skips the platforms you did not download. It is not a signature, since the sums sit on the same release as the files.

Then clear the flag, which skips Gatekeeper for this app:

```bash
xattr -dr com.apple.quarantine /Applications/notras.app
```

## Keyboard shortcuts

Change a main window shortcut, quick capture or search notes under shortcuts in settings (`⌘,`). The tab number keys, `⌃⇥`, the editor's keys and the palette's, find bar's, review's and windows' own keys stay as listed. `⌘\` and `⌘⇧\` use the key that types `\` on a US keyboard, and the app names it by what that key types on yours.

<details>
<summary>All shortcuts</summary>

| Shortcut | Action |
| --- | --- |
| `⌘\` | toggle the note browser |
| `⌘⌥1` to `⌘⌥4` | browse folders, tags, history or pinned |
| `⌘⇧\` | toggle the note panel |
| `⌘P` | find a note |
| `⌘⇧P` | run an action |
| `⌘N` | new note, in a new tab |
| `⌘⏎` | (palette) open in a new tab |
| `⌘W` | close tab |
| `⌘⌥⇧W` | close other tabs |
| `⌘⇧T` | reopen the last closed tab |
| `⌘1`-`⌘9` | nth tab, or nth recent note on home; `⌘9` is the last tab |
| `⌃⇥` | next tab (`⌃⇧⇥` for previous) |
| `⌘⌥→` | next tab (`⌘⌥←` for previous) |
| `⌘⌥⇧→` | move the tab right (`⌘⌥⇧←` left) |
| `⌘⇧A` | show every open tab |
| `⌘E` | toggle raw markdown source |
| `⌘F` | find in the current buffer |
| `⌘G` / `⌘⇧G` | next / previous match |
| `⌥↑`/`⌥↓` | move the selected blocks |
| `⌃⌘↑` / `⌃⌘↓` | previous / next heading |
| `⇧⏎` | line break inside the block (in a heading, the same as `⏎`) |
| `⏎` | (table) the cell below, or a new row under the last one |
| `⌘⌥⇧V` | paste as plain text |
| `⌘⇧K` | add / edit link |
| `⌘⇧O` | open the link, image or diagram |
| `⌘=` / `⌘-` / `⌘0` | zoom the open image or diagram |
| `⌘⇧H` | the note's outline, in the note panel |
| `⌘⇧L` | the note's links, in the note panel |
| `⌘⇧Y` | edit tags, in the note panel |
| `⌘⇧D` | pin or unpin the note |
| `⌘,` | settings |
| `esc` / `⌘W` | (settings window) close |
| `⌘⌥P` | search notes, from any app |
| `esc` | (search window) dismiss |
| `⏎` | (search window) open selected note |
| `⌘⇧N` | quick capture, from any app |
| `esc` | (capture window) save + hide |
| `⌘⏎` | (capture window) save + hide |
| `⌘O` | (capture window) save + continue in the main window |
| `⌘⇧⌫` | (capture window) discard + hide |
| `esc` | (review) back to the note |
| `⌘⏎` | (review) resolve |

- `⌘⇧D`, `⌘⇧Y` and `⌘⇧L` need a note from your library. A file opened from outside has no frontmatter and is not in the index.
- The palette and tab shortcuts do not reach the capture window. `esc`, `⌘⏎`, `⌘O`, `⌘⇧⌫`, `⌘F` and the editor's own keys do. Closing the capture window or quitting saves the jot, the same as `esc`.

</details>

## Command line

The `notras` command reads the folder the app uses and writes nothing. The app does not have to be running, and `notras open` starts it.

```bash
notras search tauri -plugin              # notes with tauri, without plugin
notras search --tag work --since 7d      # tagged work, changed this week
notras links "Pour over"                 # what links to a note or mentions it, and what it links to
notras graph --broken                    # links to notes that do not exist
notras open "Pour over"                  # open a note in the app
```

- Words must all match, each from its start, so `tea` finds `team`.
- Words joined by punctuation, like `pour-over`, must be side by side.
- When the whole search is a note's path, title or filename, that note comes first. A path comes before a title, and a title before a filename. A path can be full or start in the library, and `.md` is optional.
- `OR` in capitals finds either side: `coffee OR tea`.
- Quotes find an exact phrase of whole words. The shell removes one pair, so wrap them: `'"pour over"'`.
- `-word` leaves out every note that has the word, wherever it stands in the search. A note whose title, filename or path is the whole search stays.
- `--json` prints JSON, and `--notes` reads another folder. `notras search --help` lists every filter.
- `links` and `open` take a note's title, filename or path. When several notes share the name, they list them and stop.

The app's search reads words, filenames, `OR`, quotes and `-word` the same way.

To tell an agent about it in every project, paste this into your personal instructions for it, such as `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`:

```md
`notras` searches my notes and shows how they connect. Run `notras --help` first.
```

Homebrew puts `notras` on your PATH. With the other installers:

- **`.dmg`**: it is at `/Applications/notras.app/Contents/MacOS/notras`.
- **`.deb` and `.rpm`**: it is on your PATH.
- **`.msi` and `.exe`**: it is in the folder notras was installed to, which is not on your PATH. If the `.exe` updated a version without the command, run it once more.
- **`.AppImage`**: it is inside the image, which cannot run it directly.

> [!NOTE]
> If you installed with Homebrew and the app updated itself from a version without the command, reinstall it once and clear the quarantine flag again:
>
> ```bash
> brew update && brew reinstall --cask notras
> xattr -dr com.apple.quarantine /Applications/notras.app
> ```

## Your folder

- Search runs on a SQLite index built from the files. Delete it and the next launch rebuilds it.
- The app reads the whole folder so attachments render. Share it only with people and jobs you trust.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) covers setup and scripts.

## License

[MIT](LICENSE)

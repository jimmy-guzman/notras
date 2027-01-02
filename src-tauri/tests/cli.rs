//! Runs the built `notras`, since exit codes, pipes, settings and blocked
//! writes belong to the process and not to a function in it.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{Duration, SystemTime};

use serde_json::{json, Value};

const DAY: Duration = Duration::from_secs(24 * 60 * 60);

struct Library {
    directory: tempfile::TempDir,
}

struct Run {
    code: i32,
    stderr: String,
    stdout: String,
}

fn read(output: Output) -> Run {
    Run {
        code: output.status.code().unwrap(),
        stderr: String::from_utf8(output.stderr).unwrap(),
        stdout: String::from_utf8(output.stdout).unwrap(),
    }
}

fn program() -> Command {
    Command::new(env!("CARGO_BIN_EXE_notras"))
}

impl Library {
    /// An empty notes folder.
    fn new() -> Self {
        let library = Self {
            directory: tempfile::tempdir().unwrap(),
        };
        fs::create_dir(library.root()).unwrap();
        library
    }

    fn root(&self) -> PathBuf {
        self.directory.path().join("notes")
    }

    fn path(&self, path: &str) -> PathBuf {
        path.split('/')
            .fold(self.root(), |folder, part| folder.join(part))
    }

    fn write(&self, path: &str, content: &str) {
        let note = self.path(path);
        fs::create_dir_all(note.parent().unwrap()).unwrap();
        fs::write(&note, content).unwrap();
    }

    /// Set when the note at `path` last changed.
    fn age(&self, path: &str, days: u32) {
        File::options()
            .write(true)
            .open(self.path(path))
            .unwrap()
            .set_modified(SystemTime::now() - DAY * days)
            .unwrap();
    }

    fn run(&self, args: &[&str]) -> Run {
        let output = program()
            .arg("--notes")
            .arg(self.root())
            .args(args)
            .current_dir(self.directory.path())
            .output();
        read(output.unwrap())
    }

    fn json(&self, args: &[&str]) -> Vec<Value> {
        let run = self.run(&[args, &["--json"]].concat());
        assert_eq!(run.code, 0, "{args:?}: {}", run.stderr);
        serde_json::from_str(&run.stdout).unwrap()
    }

    /// The path of a result, from the notes folder.
    fn short(&self, path: &Value) -> String {
        Path::new(path.as_str().unwrap())
            .strip_prefix(self.root())
            .unwrap()
            .to_str()
            .unwrap()
            .replace('\\', "/")
    }

    fn found(&self, args: &[&str]) -> Vec<String> {
        let args = [&["search"], args].concat();
        let mut paths: Vec<_> = self
            .json(&args)
            .iter()
            .map(|note| self.short(&note["path"]))
            .collect();
        paths.sort();
        paths
    }
}

fn files(folder: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files(&path));
        } else {
            found.insert(path.clone(), fs::read(&path).unwrap());
        }
    }
    found
}

#[test]
fn should_list_every_note_pinned_first_then_newest() {
    let library = Library::new();
    library.write("older.md", "# Older\n");
    library.write("newer.md", "# Newer\n");
    library.write("work/pinned.md", "---\npinned: true\n---\n# Pinned\n");
    library.age("older.md", 2);
    library.age("newer.md", 1);
    library.age("work/pinned.md", 3);

    for (args, expected) in [
        (&["search"][..], ["work/pinned.md", "newer.md", "older.md"]),
        (
            &["search", "--sort", "modified"],
            ["newer.md", "older.md", "work/pinned.md"],
        ),
    ] {
        let paths: Vec<_> = library
            .json(args)
            .iter()
            .map(|note| library.short(&note["path"]))
            .collect();
        assert_eq!(paths, expected, "{args:?}");

        let text = library.run(args).stdout;
        let printed: Vec<_> = text.lines().step_by(2).map(PathBuf::from).collect();
        assert_eq!(printed, expected.map(|path| library.path(path)), "{args:?}");
    }
}

#[test]
fn should_show_a_note_with_its_title_tags_day_and_matching_lines() {
    let library = Library::new();
    library.write(
        "tea.md",
        "---\ntags: [drinks, coffee]\n---\n\n# Team drinks\ntea leaves\n\n```sh\nboil --water\n```\n",
    );
    let run = library.run(&["search", "boil"]);

    let lines: Vec<_> = run.stdout.lines().collect();
    assert_eq!(lines[0], library.root().join("tea.md").to_str().unwrap());
    assert!(lines[1].starts_with("  Team drinks  20"), "{}", lines[1]);
    assert!(lines[1].ends_with("  #drinks  #coffee"), "{}", lines[1]);
    assert_eq!(lines[2], "    9: boil --water");
    assert_eq!(lines.len(), 3);
    assert_eq!(run.stderr, "");
}

#[test]
fn should_give_the_same_notes_and_lines_in_json() {
    let library = Library::new();
    library.write(
        "tea.md",
        "---\ntags: [drinks, coffee]\n---\n\n# Team drinks\ntea leaves\n\n```sh\nboil --water\n```\n",
    );
    let found = library.json(&["search", "boil"]);

    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["title"], "Team drinks");
    assert_eq!(found[0]["tags"], json!(["drinks", "coffee"]));
    assert_eq!(found[0]["pinned"], false);
    assert_eq!(
        found[0]["lines"],
        json!([{ "line": 9, "text": "boil --water" }])
    );
    let modified = found[0]["modified"].as_str().unwrap();
    assert_eq!(modified.len(), "2026-12-28T17:08:00Z".len());
    assert!(modified.ends_with('Z'));
}

#[test]
fn should_read_or_quotes_and_left_out_words_beside_flags() {
    let library = Library::new();
    library.write("cafe.md", "# Cafe\npour over\n");
    library.write(
        "coffee/beans.md",
        "---\ntags: [coffee]\n---\n# Beans\nfor a pour over\n",
    );
    library.write("grinder.md", "# Grinder\nburrs\n");
    library.write("tea.md", "---\ntags: [coffee]\n---\n# Leaves\nfor tea\n");
    library.write("team.md", "# Team\nleaves early\n");
    for (args, expected) in [
        (&["burrs", "OR", "cafe"][..], &["cafe.md", "grinder.md"][..]),
        (&["burrs OR cafe"], &["cafe.md", "grinder.md"]),
        (&["burrs", "OR"], &["grinder.md"]),
        (&["burrs", "OR", "cafe", "-grinder"], &["cafe.md"]),
        (&["leaves", "tea"], &["tea.md", "team.md"]),
        (&["leaves", "\"tea\""], &["tea.md"]),
        (&["\"over pour\""], &[]),
        (&["leaves", "-early"], &["tea.md"]),
        (&["-pour", "--tag", "coffee"], &["tea.md"]),
        (&["--tag", "coffee", "-pour"], &["tea.md"]),
        (
            &["pour over", "-cafe", "--folder", "coffee"],
            &["coffee/beans.md"],
        ),
    ] {
        assert_eq!(library.found(args), expected, "{args:?}");
    }
}

#[test]
fn should_keep_only_notes_that_pass_every_filter() {
    let library = Library::new();
    library.write("coffee/pour-over.md", "# Pour over\nwith a [[Kettle]]\n");
    library.write(
        "coffee/beans.md",
        "---\ntags: [coffee]\n---\n# Beans\nfor the [[Pour over]]\nand a pour over again\n",
    );
    library.write("coffee/gear/grinder.md", "# Grinder\n");
    library.write("ride.md", "# Ride\nthe cafe does a pour over\n");
    library.write("tea.md", "---\ntags: [drinks, coffee]\n---\n# Tea\n");
    library.write(
        "site.md",
        "# Site\n[one](https://github.com/tea) and [again](coffee/pour-over.md)\n",
    );
    let coffee = library.root().join("coffee");
    let all = library.found(&[]);
    assert_eq!(all.len(), 6);
    for (args, expected) in [
        (&["--tag", "Coffee"][..], &["coffee/beans.md", "tea.md"][..]),
        (&["--tag", "#coffee", "--tag", "drinks"], &["tea.md"]),
        (&["--folder", "coffee/gear"], &["coffee/gear/grinder.md"]),
        (
            &["--folder", "Coffee/", "--tag", "coffee"],
            &["coffee/beans.md"],
        ),
        (
            &["--folder", coffee.to_str().unwrap()],
            &[
                "coffee/beans.md",
                "coffee/gear/grinder.md",
                "coffee/pour-over.md",
            ],
        ),
        (&["--link", "Pour over"], &["coffee/beans.md", "site.md"]),
        (&["--link", "github.com"], &["site.md"]),
        (&["--link", "kettle"], &["coffee/pour-over.md"]),
        (&["--mention", "Pour Over"], &["coffee/beans.md", "ride.md"]),
        (&["--mention", " cafe "], &["ride.md"]),
        (
            &["--mention", "pour over", "--link", "pour over"],
            &["coffee/beans.md"],
        ),
        (
            &[
                "again",
                "--link",
                "pour over",
                "--tag",
                "coffee",
                "--limit",
                "1",
            ],
            &["coffee/beans.md"],
        ),
    ] {
        assert_eq!(library.found(args), expected, "{args:?}");

        let text = library.run(&[&["search"], args].concat()).stdout;
        let mut paths: Vec<_> = text
            .lines()
            .filter(|line| !line.starts_with(' '))
            .map(PathBuf::from)
            .collect();
        paths.sort();
        let mut expected: Vec<_> = expected.iter().map(|path| library.path(path)).collect();
        expected.sort();
        assert_eq!(paths, expected, "{args:?}");
    }
    assert_eq!(library.found(&["--folder", "."]), all);
    assert_eq!(
        library.found(&["--folder", library.root().to_str().unwrap()]),
        all
    );
}

#[test]
fn should_number_every_line_as_the_file_does() {
    let library = Library::new();
    library.write(
        "beans.md",
        "---\ntags: [coffee]\n---\n# Beans\nfor the [[Pour over]]\nand a pour over again\n",
    );
    library.write("tea.md", "# Leaves\n\n```sh\nboil tea\n```\n");
    for (args, word) in [
        (&["search", "pour"][..], "pour"),
        (&["search", "tea"], "tea"),
        (&["search", "--mention", "pour over"], "pour over"),
    ] {
        let mut checked = 0;
        for note in library.json(args) {
            let content = fs::read_to_string(note["path"].as_str().unwrap()).unwrap();
            for line in note["lines"].as_array().unwrap() {
                let number = line["line"].as_u64().unwrap() as usize;
                let written = content.lines().nth(number - 1).unwrap().to_lowercase();
                assert!(written.contains(word), "{word} on {number}: {written}");
                checked += 1;
            }
        }
        assert!(checked > 0, "{args:?}");
    }
}

#[test]
fn should_say_how_many_notes_the_limit_left_out() {
    let library = Library::new();
    for path in ["one.md", "two.md", "three.md"] {
        library.write(path, "# Note\n");
    }
    let run = library.run(&["search", "--limit", "2"]);

    assert_eq!(run.stdout.lines().count(), 4);
    assert_eq!(run.stderr, "2 of 3 shown. Add --tag or raise --limit.\n");
}

#[test]
fn should_keep_notes_changed_since_a_day_or_a_number_of_days() {
    let library = Library::new();
    library.write("new.md", "# New\n");
    library.write("old.md", "# Old\n");
    library.age("new.md", 2);
    library.age("old.md", 4);

    assert_eq!(library.found(&["--since", "3d"]), ["new.md"]);
    let text = library.run(&["search", "--since", "3d"]).stdout;
    assert!(
        text.contains("new.md") && !text.contains("old.md"),
        "{text}"
    );
    assert_eq!(
        library.found(&["--since", "2001-01-01"]),
        ["new.md", "old.md"]
    );
    assert!(library.found(&["--since", "2999-01-01"]).is_empty());
}

#[test]
fn should_show_three_lines_per_note_unless_asked_for_all() {
    let library = Library::new();
    library.write("map.md", "# Map\n");
    let body = "# Long\n".to_owned() + &"kettle and Map\n".repeat(5);
    library.write("long.md", &body);

    for args in [&["search", "\"kettle and\""], &["links", "long"]] {
        let args = &args[..];
        let short = library.run(args).stdout;
        let long = library.run(&[args, &["--all"]].concat()).stdout;
        assert!(
            short.contains("    2 more lines, shown with --all"),
            "{short}"
        );
        assert!(!short.contains("    5: kettle"), "{short}");
        assert!(long.contains("    6: kettle and Map"), "{long}");
        assert!(!long.contains("more line"), "{long}");
    }
}

#[test]
fn should_show_what_connects_to_a_note_both_ways() {
    let library = Library::new();
    library.write(
        "coffee/pour-over.md",
        "# Pour over\n\n15g of [[Beans]] and a [[Kettle]]\n",
    );
    library.write(
        "coffee/beans.md",
        "# Beans\nfor the [[Pour over]]\nand a pour over again\n",
    );
    library.write("ride.md", "# Ride\nthe cafe does a pour over\n");
    library.write("site.md", "# Site\nsee [this](coffee/pour-over.md)\n");
    let run = library.run(&["links", "Pour over"]);
    let path = |name: &str| library.path(name).display().to_string();

    assert_eq!(run.code, 0);
    assert_eq!(
        run.stdout,
        format!(
            "{}\n\nlinks here (2)\n  {}\n    2: for the Pour over\n  {}\n    2: see this\n\
             \nmentioned in (2)\n  {}\n    3: and a pour over again\n  {}\n    2: the cafe does a pour over\n\
             \nlinks to (1)\n  {}\n    3: 15g of Beans and a Kettle\n\
             \nlinks to no note (1)\n  Kettle\n    3: 15g of Beans and a Kettle\n",
            path("coffee/pour-over.md"),
            path("coffee/beans.md"),
            path("site.md"),
            path("coffee/beans.md"),
            path("ride.md"),
            path("coffee/beans.md"),
        )
    );
}

#[test]
fn should_agree_between_links_filters_and_the_graph() {
    let library = Library::new();
    library.write("pour-over.md", "# Pour over\n[[Beans]] and a [[Kettle]]\n");
    library.write(
        "beans.md",
        "# Beans\nfor the [[Pour over]]\nand a pour over again\n",
    );
    library.write("ride.md", "# Ride\na pour over with no beans\n");
    library.write("gear.md", "# Gear\nlisted in `pour-over.md`\n");
    let graph = library.json(&["graph"]);
    for (path, title, linked, mentioned) in [
        (
            "pour-over.md",
            "Pour over",
            &["beans.md"][..],
            &["beans.md", "gear.md", "ride.md"][..],
        ),
        ("beans.md", "Beans", &["pour-over.md"], &["ride.md"]),
    ] {
        let links = library.json(&["links", path]);
        let full = library.path(path);
        let part: Vec<_> = graph
            .iter()
            .filter(|row| {
                row["from"] == full.to_str().unwrap()
                    || (row["kind"] != "missing" && row["to"] == full.to_str().unwrap())
            })
            .cloned()
            .collect();
        assert_eq!(links, part, "{path}");

        for (flag, kind, expected) in [
            ("--link", "link", linked),
            ("--mention", "mention", mentioned),
        ] {
            let mut from: Vec<_> = links
                .iter()
                .filter(|row| row["kind"] == kind && row["to"] == full.to_str().unwrap())
                .map(|row| library.short(&row["from"]))
                .collect();
            from.sort();
            assert_eq!(from, expected, "{kind} {title}");
            assert_eq!(library.found(&[flag, title]), expected, "{flag} {title}");
        }
    }
}

// Windows looks the home folder up in the system, so a run there cannot be
// given another.
#[cfg(unix)]
#[test]
fn should_count_a_path_written_from_home_as_a_mention() {
    let library = Library::new();
    library.write("recipes/pour-over.md", "# Pour over\n");
    library.write(
        "gear.md",
        "# Gear\nlisted in `~/notes/recipes/pour-over.md`\n",
    );

    let output = program()
        .env("HOME", library.directory.path())
        .arg("--notes")
        .arg(library.root())
        .args(["graph", "--json"])
        .output();
    let run = read(output.unwrap());
    assert_eq!(run.code, 0, "{}", run.stderr);
    let rows: Vec<Value> = serde_json::from_str(&run.stdout).unwrap();

    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["kind"], "mention");
    assert_eq!(library.short(&rows[0]["from"]), "gear.md");
    assert_eq!(library.short(&rows[0]["to"]), "recipes/pour-over.md");
}

#[test]
fn should_print_the_graph_in_four_columns() {
    let library = Library::new();
    library.write("beans.md", "# Beans\nin a [[Kettle]]\n");
    library.write("kettle.md", "# Kettle\nfor beans\n");
    library.write("tabbed.md", "# Tabbed\n[[no\tsuch]]\n");
    let path = |name: &str| library.path(name).display().to_string();
    let missing = format!("missing\t{}\tno such\t2\n", path("tabbed.md"));

    assert_eq!(
        library.run(&["graph"]).stdout,
        format!(
            "link\t{beans}\t{kettle}\t2\nmention\t{kettle}\t{beans}\t2\n{missing}",
            beans = path("beans.md"),
            kettle = path("kettle.md"),
        )
    );
    assert_eq!(library.run(&["graph", "--broken"]).stdout, missing);
    let broken = library.json(&["graph", "--broken"]);
    assert_eq!(broken.len(), 1);
    assert_eq!(broken[0]["kind"], "missing");
    assert_eq!(library.short(&broken[0]["from"]), "tabbed.md");
}

#[test]
fn should_list_as_orphans_only_notes_with_no_written_link() {
    let library = Library::new();
    library.write("from.md", "# From\n[[Target]]\n");
    library.write("target.md", "# Target\n");
    library.write("missing.md", "# Missing\n[[nowhere]]\n");
    library.write("mentions.md", "# Mentions\nnames target\n");
    let orphans = library.json(&["graph", "--orphans"]);

    assert_eq!(orphans.len(), 1);
    assert_eq!(library.short(&orphans[0]["path"]), "mentions.md");
    let text = library.run(&["graph", "--orphans"]).stdout;
    let lines: Vec<_> = text.lines().collect();
    assert_eq!(lines[0], library.path("mentions.md").to_str().unwrap());
    assert!(lines[1].starts_with("  Mentions  20"), "{text}");
    assert_eq!(lines.len(), 2);
}

#[test]
fn should_find_a_note_by_path_title_or_filename_in_any_case() {
    let library = Library::new();
    library.write("coffee/pour-over.md", "# Pour over\n");
    library.write("tea.md", "# Leaves\n");
    library.write("drinks.md", "# Tea\n");
    let full = library.root().join("coffee").join("pour-over.md");
    for name in [
        "Pour over",
        "POUR OVER",
        "pour-over",
        "Pour-Over.md",
        "coffee/pour-over.md",
        "Coffee/Pour-Over.md",
        "notes/coffee/pour-over.md",
        "./notes/coffee/../coffee/pour-over.md",
        full.to_str().unwrap(),
    ] {
        let run = library.run(&["links", name]);
        assert_eq!(run.code, 0, "{name}: {}", run.stderr);
        assert_eq!(run.stdout.lines().next(), full.to_str(), "{name}");
    }

    let titled = library.run(&["links", "tea"]).stdout;
    assert!(titled.starts_with(library.root().join("drinks.md").to_str().unwrap()));
}

#[test]
fn should_list_the_notes_a_shared_name_could_mean() {
    let library = Library::new();
    library.write("one.md", "# Map\n");
    library.write("work/two.md", "# Map\n");
    for args in [&["links", "map"][..], &["search", "--link", "Map"]] {
        let run = library.run(args);
        assert_eq!((run.code, run.stdout.as_str()), (1, ""));
        assert!(
            run.stderr.starts_with("2 notes are named"),
            "{}",
            run.stderr
        );
        for path in ["one.md", "work/two.md"] {
            let path = library.path(path);
            assert!(
                run.stderr.contains(path.to_str().unwrap()),
                "{}",
                run.stderr
            );
        }
    }
}

#[test]
fn should_refuse_to_open_a_note_it_cannot_tell_as_links_does() {
    let library = Library::new();
    library.write("one.md", "# Map\n");
    library.write("work/two.md", "# Map\n");

    let unknown = library.run(&["open", "Kettle"]);
    assert_eq!((unknown.code, unknown.stdout.as_str()), (1, ""));
    assert_eq!(
        unknown.stderr,
        "No note is named \"Kettle\". Find it with notras search.\n"
    );
    assert_eq!(unknown.stderr, library.run(&["links", "Kettle"]).stderr);

    let shared = library.run(&["open", "map"]);
    assert_eq!((shared.code, shared.stdout.as_str()), (1, ""));
    assert!(
        shared.stderr.starts_with("2 notes are named"),
        "{}",
        shared.stderr
    );
    assert_eq!(shared.stderr, library.run(&["links", "map"]).stderr);
}

/// A copy of the command in `folder`, away from the app Cargo builds beside it.
/// A link, since a program still open for writing in another test's child
/// cannot be started.
fn command_in(folder: &Path) -> Command {
    fs::create_dir_all(folder).unwrap();
    let command = folder.join(format!("notras{}", std::env::consts::EXE_SUFFIX));
    fs::hard_link(env!("CARGO_BIN_EXE_notras"), &command).unwrap();
    Command::new(command)
}

#[test]
fn should_refuse_to_open_a_note_with_no_app_beside_the_command() {
    let library = Library::new();
    library.write("pour-over.md", "# Pour over\n");
    let folder = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();

    let run = read(
        command_in(folder.path())
            .arg("--notes")
            .arg(library.root())
            .args(["open", "Pour over"])
            .output()
            .unwrap(),
    );

    assert_eq!((run.code, run.stdout.as_str()), (1, ""));
    assert_eq!(run.stderr, "The notras app is not beside this command\n");
}

#[cfg(target_os = "macos")]
#[test]
fn should_say_in_words_that_macos_could_not_start_the_app() {
    let library = Library::new();
    library.write("pour-over.md", "# Pour over\n");
    let folder = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let contents = folder.path().join("too-new.app/Contents");
    let mut command = command_in(&contents.join("MacOS"));
    fs::write(
        contents.join("Info.plist"),
        r#"<plist version="1.0"><dict>
            <key>CFBundleExecutable</key><string>notras</string>
            <key>CFBundlePackageType</key><string>APPL</string>
            <key>LSMinimumSystemVersion</key><string>99.0</string>
        </dict></plist>"#,
    )
    .unwrap();

    let run = read(
        command
            .arg("--notes")
            .arg(library.root())
            .args(["open", "Pour over"])
            .output()
            .unwrap(),
    );

    assert_eq!((run.code, run.stdout.as_str()), (1, ""));
    assert_eq!(run.stderr, "macOS could not start the notras app\n");
}

#[cfg(target_os = "macos")]
#[test]
fn should_pass_on_the_reason_macos_gives_for_not_starting_the_app() {
    let library = Library::new();
    library.write("pour-over.md", "# Pour over\n");
    let folder = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let contents = folder.path().join("broken.app/Contents");
    let mut command = command_in(&contents.join("MacOS"));
    fs::write(
        contents.join("Info.plist"),
        r#"<plist version="1.0"><dict>
            <key>CFBundleExecutable</key><string>gone</string>
            <key>CFBundlePackageType</key><string>APPL</string>
        </dict></plist>"#,
    )
    .unwrap();

    let run = read(
        command
            .arg("--notes")
            .arg(library.root())
            .args(["open", "Pour over"])
            .output()
            .unwrap(),
    );

    assert_eq!((run.code, run.stdout.as_str()), (1, ""));
    assert!(
        run.stderr.contains("its executable is missing"),
        "{}",
        run.stderr
    );
}

#[cfg(target_os = "linux")]
#[test]
fn should_start_the_app_beside_the_command_with_the_full_path_of_the_note() {
    let library = Library::new();
    let folder = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let mut command = command_in(folder.path());
    // The app here is a shell, which runs the note it is handed.
    std::os::unix::fs::symlink("/bin/sh", folder.path().join("notras-app")).unwrap();
    library.write("pour-over.md", "# Pour over\necho \"$0\" > \"$0.opened\"\n");

    let run = read(
        command
            .arg("--notes")
            .arg(library.root())
            .args(["open", "Pour over"])
            .output()
            .unwrap(),
    );

    assert_eq!(
        (run.code, run.stdout.as_str(), run.stderr.as_str()),
        (0, "", "")
    );
    let opened = library.path("pour-over.md.opened");
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let expected = format!("{}\n", library.path("pour-over.md").display());
    while fs::read_to_string(&opened).unwrap_or_default() != expected {
        assert!(
            std::time::Instant::now() < deadline,
            "the app was not started with the note"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn should_refuse_a_request_that_cannot_mean_anything() {
    let library = Library::new();
    for (args, code) in [
        (&["search", ""][..], 2),
        (&["search", "??"], 2),
        (&["search", "--tag", ""], 2),
        (&["search", "--link", " "], 2),
        (&["search", "--since", "soon"], 2),
        (&["search", "--since", "2026-02-31"], 2),
        (&["search", "--sort", "title"], 2),
        (&["search", "--nope"], 2),
        (&["nope"], 2),
        (&["links"], 2),
        (&["graph", "--orphans", "--broken"], 2),
        (&["links", "nobody"], 1),
        (&["search", "--folder", "nowhere"], 1),
    ] {
        let run = library.run(args);
        assert_eq!((run.code, run.stdout.as_str()), (code, ""), "{args:?}");
        assert_eq!(run.stderr.lines().count(), 1, "{args:?}: {}", run.stderr);
        assert!(
            !run.stderr.starts_with(char::is_lowercase),
            "{args:?}: {}",
            run.stderr
        );
        assert!(!run.stderr.contains('\u{1}'), "{args:?}");
    }
}

#[test]
fn should_search_for_a_note_by_the_full_path_it_prints() {
    let library = Library::new();
    library.write("tests/the-note.md", "# Something else\nbody\n");
    library.write("other.md", "# The tests\nthis note is not md\n");
    let path = library.path("tests/the-note.md").display().to_string();

    assert_eq!(library.found(&[&path]), ["tests/the-note.md"]);
}

#[test]
fn should_call_finding_nothing_a_success_and_say_what_was_searched() {
    let library = Library::new();
    library.write("grinder.md", "# Grinder\nburrs\n");
    library.write("tea.md", "# Tea\nleaves\n");
    for (args, message) in [
        (
            &["search", "zzz"][..],
            "No notes match zzz. Try another word.\n",
        ),
        (
            &["search", "burrs", "leaves"],
            "No notes match burrs leaves. Try fewer words, or OR between them.\n",
        ),
        (
            &["search", "tag:burrs"],
            "No notes match tag:burrs. tag: is not read in a search. Use --tag instead.\n",
        ),
        (
            &["search", "--tag", "nope"],
            "No notes match --tag \"nope\". Try fewer filters.\n",
        ),
        (
            &["links", "Grinder"],
            "Nothing links to or mentions Grinder.\n",
        ),
    ] {
        let run = library.run(args);
        assert_eq!((run.code, run.stderr.as_str()), (0, message), "{args:?}");
        assert!(library.json(args).is_empty(), "{args:?}");
    }
}

#[test]
fn should_say_what_is_missing_when_nothing_is_listed() {
    let empty = Library::new();
    let alone = Library::new();
    alone.write("note.md", "# Note\n");
    let linked = Library::new();
    linked.write("one.md", "# One\n[[Two]]\n");
    linked.write("two.md", "# Two\n");
    let no_notes = format!("There are no notes in {}.\n", empty.root().display());
    for (library, args, message) in [
        (&empty, &["search"][..], no_notes.as_str()),
        (&empty, &["graph"], &no_notes),
        (&empty, &["graph", "--broken"], &no_notes),
        (&empty, &["graph", "--orphans"], &no_notes),
        (&alone, &["graph"], "No notes connect.\n"),
        (
            &linked,
            &["graph", "--broken"],
            "Every link leads to a note.\n",
        ),
        (
            &linked,
            &["graph", "--orphans"],
            "Every note has a link in or out.\n",
        ),
    ] {
        let run = library.run(args);
        assert_eq!((run.code, run.stderr.as_str()), (0, message), "{args:?}");
        assert_eq!(run.stdout, "", "{args:?}");
    }
}

#[test]
fn should_name_a_folder_or_note_it_cannot_read() {
    let library = Library::new();
    let absent = library.directory.path().join("absent");
    let run = read(
        program()
            .args(["search", "--notes"])
            .arg(&absent)
            .output()
            .unwrap(),
    );
    assert_eq!((run.code, run.stdout.as_str()), (1, ""));
    assert!(
        run.stderr.contains(absent.to_str().unwrap()),
        "{}",
        run.stderr
    );
    assert!(!absent.exists());

    let broken = library.root().join("broken.md");
    fs::write(&broken, [0xff]).unwrap();
    let refused = library.run(&["search", "tea"]);
    assert_eq!((refused.code, refused.stdout.as_str()), (1, ""));
    assert!(
        refused.stderr.contains(broken.to_str().unwrap()),
        "{}",
        refused.stderr
    );
}

#[cfg(unix)]
#[test]
fn should_follow_a_linked_folder_as_the_file_system_does() {
    use std::os::unix::fs::symlink;

    let library = Library::new();
    library.write("a.md", "# Root\n");
    library.write("sub/a.md", "# Below\n");
    library.write("sub/deep/c.md", "# Deep\n");
    symlink(library.path("sub/deep"), library.path("alias")).unwrap();
    symlink(library.directory.path(), library.path("out")).unwrap();

    let run = library.run(&["links", "alias/../a.md"]);
    assert_eq!(run.stderr, "Nothing links to or mentions Below.\n");
    assert_eq!(
        library.found(&["--folder", "alias/.."]),
        ["sub/a.md", "sub/deep/c.md"]
    );

    fs::write(library.directory.path().join("a.md"), "# Outside\n").unwrap();
    let outside = library.run(&["links", "out/a.md"]);
    assert_eq!(outside.code, 1, "{}", outside.stdout);
}

#[cfg(unix)]
#[test]
fn should_print_a_path_on_one_line_whatever_its_name_holds() {
    let library = Library::new();
    let name = "odd\nname\u{1b}[31m.md";
    library.write(name, "# Odd\n\nSee [[Plain]].\n");
    library.write("plain.md", "# Plain\n");

    for args in [
        &["search", "odd"][..],
        &["links", "odd"],
        &["links", "plain"],
        &["graph"],
    ] {
        let run = library.run(args);
        assert!(
            run.stdout.contains("odd name [31m.md"),
            "{args:?}: {}",
            run.stdout
        );
        assert!(!run.stdout.contains('\u{1b}'), "{args:?}");
    }
    assert_eq!(library.found(&["odd"]), [name]);

    library.write("more/odd\nname\u{1b}[31m.md", "# Odd\n");
    let shared = library.run(&["links", "odd"]);
    assert_eq!(shared.stderr.lines().count(), 3, "{}", shared.stderr);
    fs::write(library.path(name), b"\xff").unwrap();
    let unreadable = library.run(&["search"]);
    assert_eq!(
        unreadable.stderr.lines().count(),
        1,
        "{}",
        unreadable.stderr
    );
    assert!(!unreadable.stderr.contains('\u{1b}'));
}

#[cfg(unix)]
#[test]
fn should_refuse_a_notes_folder_whose_path_it_cannot_print() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt as _;

    let output = program()
        .args(["search", "--notes"])
        .arg(OsStr::from_bytes(b"/notes-\xff"))
        .output();
    let run = read(output.unwrap());
    assert_eq!(run.code, 1);
    assert_eq!(
        run.stderr,
        "The path to the notes folder is not UTF-8 text: /notes-\u{fffd}\n"
    );
}

#[test]
fn should_start_help_with_examples_and_print_the_app_version() {
    let help = read(program().output().unwrap());
    assert_eq!((help.code, help.stderr.as_str()), (0, ""));
    assert!(help.stdout.starts_with("Examples:"), "{}", help.stdout);

    let package: Value = serde_json::from_str(include_str!("../../package.json")).unwrap();
    let version = read(program().arg("--version").output().unwrap());
    assert_eq!(
        version.stdout,
        format!("notras {}\n", package["version"].as_str().unwrap())
    );
}

#[test]
fn should_leave_the_notes_as_they_were_and_print_no_marks() {
    let library = Library::new();
    library.write("tea.md", "# Tea\ntea in a [[Pot]]\n");
    library.write("cup.md", "# Cup\nof tea\n");
    let before = files(&library.root());
    for args in [
        &["search", "tea"][..],
        &["search", "tea", "--json"],
        &["links", "tea"],
        &["graph", "--json"],
        &["graph", "--orphans"],
    ] {
        let run = library.run(args);
        assert_eq!(run.code, 0, "{args:?}");
        assert!(
            !run.stdout.contains(['\u{1}', '\u{2}']) && !run.stdout.contains("\\u0001"),
            "{args:?}"
        );
    }
    assert_eq!(files(&library.root()), before);
}

#[test]
fn should_give_the_same_answer_to_runs_that_overlap() {
    let library = Library::new();
    library.write("beans.md", "# Beans\nin a [[Kettle]]\n");
    library.write("kettle.md", "# Kettle\nfor beans\n");
    let alone = library.run(&["graph", "--json"]).stdout;
    assert!(alone.contains("beans.md"), "{alone}");
    let answers: Vec<_> = std::thread::scope(|scope| {
        let runs: Vec<_> = (0..8)
            .map(|_| scope.spawn(|| library.run(&["graph", "--json"]).stdout))
            .collect();
        runs.into_iter().map(|run| run.join().unwrap()).collect()
    });
    assert!(answers.iter().all(|answer| *answer == alone));
}

#[cfg(unix)]
#[test]
fn should_end_normally_when_the_reader_stops_early() {
    let library = Library::new();
    // More than a pipe holds, so the write outlives `head`.
    let body = "# Big\n".to_owned() + &"[[nowhere in particular]] \n".repeat(4000);
    library.write("big.md", &body);
    let run = read(
        Command::new("bash")
            .args([
                "-c",
                r#"set -o pipefail; "$0" --notes "$1" links big --all | head -1"#,
            ])
            .arg(env!("CARGO_BIN_EXE_notras"))
            .arg(library.root())
            .output()
            .unwrap(),
    );
    assert_eq!((run.code, run.stderr.as_str()), (0, ""));
    assert_eq!(run.stdout.lines().count(), 1);
}

/// Windows finds these folders without an environment variable to redirect, so
/// `settings.rs` covers the file there.
#[cfg(unix)]
#[test]
fn should_read_the_folder_the_app_saved_whatever_else_settings_hold() {
    let library = Library::new();
    library.write("grinder.md", "# Grinder\nburrs for [[Beans]]\n");
    let home = library.directory.path().join("home");
    let data = if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else {
        home.join("data")
    };
    let saved = data.join("codes.jimmy.notras");
    fs::create_dir_all(&saved).unwrap();
    let run = |args: &[&str]| {
        let output = program()
            .args(args)
            .env("HOME", &home)
            .env("XDG_DATA_HOME", &data)
            .output();
        read(output.unwrap())
    };

    let unset = run(&["search"]);
    assert_eq!(unset.code, 1);
    assert!(unset.stderr.contains(home.join("notras").to_str().unwrap()));

    fs::create_dir(home.join("notras")).unwrap();
    fs::write(home.join("notras/own.md"), "# Own\n").unwrap();
    assert!(run(&["search"]).stdout.contains("home/notras/own.md"));

    let settings = json!({ "notesDir": library.root(), "shortcuts": { "new-note": 7 } });
    fs::write(saved.join("settings.json"), settings.to_string()).unwrap();
    let before = files(&home);
    for args in [&["search", "burrs"][..], &["links", "grinder"], &["graph"]] {
        let stdout = run(args).stdout;
        assert!(stdout.contains("grinder.md"), "{args:?}: {stdout}");
    }
    assert_eq!(files(&home), before);

    fs::write(saved.join("settings.json"), "{").unwrap();
    let invalid = run(&["search"]);
    assert_eq!((invalid.code, invalid.stdout.as_str()), (1, ""));
    assert!(invalid.stderr.contains("settings.json is invalid"));
}

#[cfg(target_os = "macos")]
#[test]
fn should_answer_where_every_write_is_blocked() {
    let library = Library::new();
    // More than SQLite sorts in its cache, so it reaches for a temporary file.
    // A wikilink holds 1,000 bytes at most.
    let links: String = (0..3_200)
        .map(|number| format!("[[{number}{}]]\n", "long ".repeat(190)))
        .collect();
    library.write("big.md", &format!("# Big\n{links}"));
    for args in [&["search", "big"][..], &["links", "big"], &["graph"]] {
        let run = read(
            Command::new("sandbox-exec")
                .args(["-p", "(version 1)(allow default)(deny file-write*)"])
                .arg(env!("CARGO_BIN_EXE_notras"))
                .arg("--notes")
                .arg(library.root())
                .args(args)
                .output()
                .unwrap(),
        );
        assert_eq!(run.code, 0, "{args:?}: {}", run.stderr);
        assert!(run.stdout.contains("big.md"), "{args:?}");
    }
}

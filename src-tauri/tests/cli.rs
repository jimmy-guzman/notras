//! Runs the built `notras-cli`, since exit codes, pipes, settings and blocked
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
    Command::new(env!("CARGO_BIN_EXE_notras-cli"))
}

impl Library {
    /// Notes that hold every way to connect, oldest first.
    fn new() -> Self {
        let library = Self {
            directory: tempfile::tempdir().unwrap(),
        };
        for (age, path, content) in [
            (9, "coffee/pour-over.md", "# Pour over\n\n15g of [[Beans]] and a [[Kettle]]\n"),
            (8, "coffee/beans.md", "---\ntags: [coffee]\n---\n# Beans\nfor the [[Pour over]]\nand a pour over again\n"),
            (7, "coffee/gear/grinder.md", "# Grinder\nburrs\n"),
            (6, "ride.md", "# Saturday ride\nthe cafe does a pour over\n"),
            (5, "tea.md", "---\ntags: [drinks, coffee]\n---\n\n# Team drinks\ntea leaves\n\n```sh\nboil --water\n```\n"),
            (4, "drinks.md", "# Tea\n[site](https://github.com/tea) and [again](coffee/pour-over.md)\n"),
            (3, "map.md", "# Map\nalone\n"),
            (2, "work/map.md", "---\npinned: true\n---\n# Map\nalone too\n"),
            (1, "tabbed.md", "# Tabbed\n[[no\tsuch]]\n"),
        ] {
            library.write(path, content, SystemTime::now() - DAY * age);
        }
        library
    }

    fn root(&self) -> PathBuf {
        self.directory.path().join("notes")
    }

    fn write(&self, path: &str, content: &str, modified: SystemTime) {
        let note = self.root().join(path);
        fs::create_dir_all(note.parent().unwrap()).unwrap();
        fs::write(&note, content).unwrap();
        File::options()
            .write(true)
            .open(&note)
            .unwrap()
            .set_modified(modified)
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
    let paths: Vec<_> = library
        .json(&["search"])
        .iter()
        .map(|note| library.short(&note["path"]))
        .collect();

    assert_eq!(
        paths,
        [
            "work/map.md",
            "tabbed.md",
            "map.md",
            "drinks.md",
            "tea.md",
            "ride.md",
            "coffee/gear/grinder.md",
            "coffee/beans.md",
            "coffee/pour-over.md"
        ]
    );
    let newest = library.json(&["search", "--sort", "modified"]);
    assert_eq!(library.short(&newest[0]["path"]), "tabbed.md");
}

#[test]
fn should_show_a_note_with_its_title_tags_day_and_matching_lines() {
    let library = Library::new();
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
    for (args, expected) in [
        (
            &["burrs", "OR", "cafe"][..],
            &["coffee/gear/grinder.md", "ride.md"][..],
        ),
        (&["burrs OR cafe"], &["coffee/gear/grinder.md", "ride.md"]),
        (&["burrs", "OR"], &["coffee/gear/grinder.md"]),
        (&["burrs", "OR", "cafe", "-grinder"], &["ride.md"]),
        (&["tea"], &["drinks.md", "tea.md"]),
        (&["leaves", "\"tea\""], &["tea.md"]),
        (&["\"tea drinks\""], &[]),
        (&["alone", "-too"], &["map.md"]),
        (&["-pour", "--tag", "coffee"], &["tea.md"]),
        (&["--tag", "coffee", "-pour"], &["tea.md"]),
        (
            &["pour over", "-cafe", "--folder", "coffee"],
            &["coffee/beans.md", "coffee/pour-over.md"],
        ),
    ] {
        assert_eq!(library.found(args), expected, "{args:?}");
    }
}

#[test]
fn should_keep_only_notes_that_pass_every_filter() {
    let library = Library::new();
    let coffee = library.root().join("coffee");
    let all = library.found(&[]);
    for (args, expected) in [
        (&["--tag", "Coffee"][..], &["coffee/beans.md", "tea.md"][..]),
        (&["--tag", "#coffee", "--tag", "drinks"], &["tea.md"]),
        (&["--folder", "coffee/gear"], &["coffee/gear/grinder.md"]),
        (
            &["--folder", "Coffee/", "--tag", "coffee"],
            &["coffee/beans.md"],
        ),
        (&["--link", "Pour over"], &["coffee/beans.md", "drinks.md"]),
        (&["--link", "github.com"], &["drinks.md"]),
        (&["--link", "kettle"], &["coffee/pour-over.md"]),
        (&["--mention", "Pour Over"], &["coffee/beans.md", "ride.md"]),
        (
            &["--mention", "pour over", "--link", "pour over"],
            &["coffee/beans.md"],
        ),
        (
            &[
                "again",
                "--link",
                "pour over",
                "--limit",
                "1",
                "--tag",
                "coffee",
            ],
            &["coffee/beans.md"],
        ),
    ] {
        assert_eq!(library.found(args), expected, "{args:?}");
    }
    assert_eq!(
        library.found(&["--folder", coffee.to_str().unwrap()]).len(),
        3
    );
    assert_eq!(library.found(&["--folder", "."]), all);
    assert_eq!(
        library.found(&["--folder", library.root().to_str().unwrap()]),
        all
    );
}

#[test]
fn should_number_every_line_as_the_file_does() {
    let library = Library::new();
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
    let run = library.run(&["search", "--limit", "2"]);

    assert_eq!(run.stdout.lines().count(), 4);
    assert_eq!(run.stderr, "2 of 9 shown. Add --tag or raise --limit.\n");
}

#[test]
fn should_keep_notes_changed_since_a_day_or_a_number_of_days() {
    let library = Library::new();
    assert_eq!(
        library.found(&["--since", "3d"]),
        ["tabbed.md", "work/map.md"]
    );
    assert_eq!(library.found(&["--since", "2001-01-01"]).len(), 9);
    assert!(library.found(&["--since", "2999-01-01"]).is_empty());
}

#[test]
fn should_show_three_lines_per_note_unless_asked_for_all() {
    let library = Library::new();
    let body = "# Long\n".to_owned() + &"kettle and Map\n".repeat(5);
    library.write("long.md", &body, SystemTime::now());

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
    let run = library.run(&["links", "Pour over"]);
    let path = |name: &str| {
        name.split('/')
            .fold(library.root(), |folder, part| folder.join(part))
            .display()
            .to_string()
    };

    assert_eq!(run.code, 0);
    assert_eq!(
        run.stdout,
        format!(
            "{}\n\nlinks here (2)\n  {}\n    5: for the Pour over\n  {}\n    2: site and again\n\
             \nmentioned in (2)\n  {}\n    6: and a pour over again\n  {}\n    2: the cafe does a pour over\n\
             \nlinks to (1)\n  {}\n    3: 15g of Beans and a Kettle\n\
             \nlinks to no note (1)\n  Kettle\n    3: 15g of Beans and a Kettle\n",
            path("coffee/pour-over.md"),
            path("coffee/beans.md"),
            path("drinks.md"),
            path("coffee/beans.md"),
            path("ride.md"),
            path("coffee/beans.md"),
        )
    );
}

#[test]
fn should_agree_between_links_filters_and_the_graph() {
    let library = Library::new();
    let graph = library.json(&["graph"]);
    for note in library.json(&["search"]) {
        let path = note["path"].as_str().unwrap();
        let links = library.json(&["links", path]);
        let part: Vec<_> = graph
            .iter()
            .filter(|row| {
                row["from"] == note["path"]
                    || (row["kind"] != "missing" && row["to"] == note["path"])
            })
            .cloned()
            .collect();
        assert_eq!(links, part, "{path}");

        for (flag, kind) in [("--link", "link"), ("--mention", "mention")] {
            let title = note["title"].as_str().unwrap();
            if title == "Map" {
                continue;
            }
            let mut from: Vec<_> = links
                .iter()
                .filter(|row| row["kind"] == kind && row["to"] == note["path"])
                .map(|row| library.short(&row["from"]))
                .collect();
            from.sort();
            if flag == "--mention" || !from.is_empty() {
                assert_eq!(library.found(&[flag, title]), from, "{flag} {title}");
            }
        }
    }
}

#[test]
fn should_print_the_graph_in_four_columns() {
    let library = Library::new();
    let run = library.run(&["graph"]);

    for row in run.stdout.lines() {
        assert_eq!(row.split('\t').count(), 4, "{row}");
    }
    assert!(run.stdout.contains("\tno such\t2\n"), "{}", run.stdout);
    let missing: String = run
        .stdout
        .split_inclusive('\n')
        .filter(|row| row.starts_with("missing\t"))
        .collect();
    assert_eq!(library.run(&["graph", "--broken"]).stdout, missing);
}

#[test]
fn should_list_as_orphans_only_notes_with_no_written_link() {
    let library = Library::new();
    let paths: Vec<_> = library
        .json(&["graph", "--orphans"])
        .iter()
        .map(|note| library.short(&note["path"]))
        .collect();

    assert_eq!(
        paths,
        [
            "work/map.md",
            "map.md",
            "tea.md",
            "ride.md",
            "coffee/gear/grinder.md"
        ]
    );
}

#[test]
fn should_find_a_note_by_path_title_or_filename_in_any_case() {
    let library = Library::new();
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
    for args in [&["links", "map"][..], &["search", "--link", "Map"]] {
        let run = library.run(args);
        assert_eq!((run.code, run.stdout.as_str()), (1, ""));
        assert!(
            run.stderr.starts_with("2 notes are named"),
            "{}",
            run.stderr
        );
        for path in ["map.md", "work/map.md"] {
            let path = path
                .split('/')
                .fold(library.root(), |dir, part| dir.join(part));
            assert!(
                run.stderr.contains(path.to_str().unwrap()),
                "{}",
                run.stderr
            );
        }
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
        assert!(!run.stderr.contains('\u{1}'), "{args:?}");
    }
}

#[test]
fn should_call_finding_nothing_a_success_and_say_what_was_searched() {
    let library = Library::new();
    for (args, message) in [
        (
            &["search", "burrs", "leaves"][..],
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
    let alone = library.run(&["graph", "--json"]).stdout;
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
    library.write("big.md", &body, SystemTime::now());
    let run = read(
        Command::new("bash")
            .args([
                "-c",
                r#"set -o pipefail; "$0" --notes "$1" links big --all | head -1"#,
            ])
            .arg(env!("CARGO_BIN_EXE_notras-cli"))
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
    let home = library.directory.path().join("home");
    let data = if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else {
        home.join("data")
    };
    let saved = data.join("codes.jimmy.notras");
    fs::create_dir_all(&saved).unwrap();
    let run = || {
        let output = program()
            .args(["search", "burrs"])
            .env("HOME", &home)
            .env("XDG_DATA_HOME", &data)
            .output();
        read(output.unwrap())
    };

    let unset = run();
    assert_eq!(unset.code, 1);
    assert!(unset.stderr.contains(home.join("notras").to_str().unwrap()));

    fs::create_dir(home.join("notras")).unwrap();
    fs::write(home.join("notras/own.md"), "# Own\nburrs").unwrap();
    assert!(run().stdout.contains("home/notras/own.md"));

    let settings = json!({ "notesDir": library.root(), "shortcuts": { "new-note": 7 } });
    fs::write(saved.join("settings.json"), settings.to_string()).unwrap();
    let before = files(&home);
    assert!(run().stdout.contains("coffee/gear/grinder.md"));
    assert_eq!(files(&home), before);

    fs::write(saved.join("settings.json"), "{").unwrap();
    let invalid = run();
    assert_eq!((invalid.code, invalid.stdout.as_str()), (1, ""));
    assert!(invalid.stderr.contains("settings.json is invalid"));
}

#[cfg(target_os = "macos")]
#[test]
fn should_answer_where_every_write_is_blocked() {
    let library = Library::new();
    let run = read(
        Command::new("sandbox-exec")
            .args(["-p", "(version 1)(allow default)(deny file-write*)"])
            .arg(env!("CARGO_BIN_EXE_notras-cli"))
            .arg("--notes")
            .arg(library.root())
            .args(["search", "burrs", "--json"])
            .output()
            .unwrap(),
    );
    assert_eq!(run.code, 0, "{}", run.stderr);
    assert!(run.stdout.contains("grinder.md"));
}

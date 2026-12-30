//! The vault with a real keychain, in a real terminal. infra/test-vault.sh runs it with a keychain
//! of its own: never with yours.
use nix::pty::openpty;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_consent-layer-daemon");
const TOKEN: &str = "ghp_not-a-real-token";

struct Home(PathBuf);
impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
impl Home {
    fn new(name: &str) -> Self {
        let home = std::env::temp_dir().join(format!("consent-vault-{name}-{}", std::process::id()));
        fs::create_dir_all(home.join(".config/consent-layer")).unwrap();
        Self(home)
    }
    fn vault(&self) -> PathBuf {
        self.0.join(".config/consent-layer/vault.json")
    }
    fn command(&self, args: &[&str]) -> Command {
        let mut it = Command::new(BIN);
        it.args(args).env("XDG_CONFIG_HOME", self.0.join(".config"));
        // macOS looks for the keychains in the home of the user.
        #[cfg(not(target_os = "macos"))]
        it.env("HOME", &self.0);
        it
    }
    /// In a terminal: waits for each question, then types the answer. The exit code, and all that
    /// the terminal showed.
    fn typed(&self, args: &[&str], answers: &[(&str, &str)]) -> (i32, String) {
        self.typed_after(args, answers, || ())
    }
    /// `between` runs while the terminal waits for the first answer.
    fn typed_after(&self, args: &[&str], answers: &[(&str, &str)], between: impl FnOnce()) -> (i32, String) {
        let mut between = Some(between);
        let pty = openpty(None, None).unwrap();
        let end = || Stdio::from(pty.slave.try_clone().unwrap());
        let mut child = self.command(args).stdin(end()).stdout(end()).stderr(end()).spawn().unwrap();
        drop(pty.slave);
        let mut terminal = File::from(pty.master);
        let mut shown = String::new();
        let mut buffer = [0; 1024];
        let mut answers = answers.iter();
        let mut next = answers.next();
        // Linux says EIO at the end.
        while let Ok(n @ 1..) = terminal.read(&mut buffer) {
            shown += &String::from_utf8_lossy(&buffer[..n]);
            if let Some((question, answer)) = next
                && shown.contains(question)
            {
                if let Some(work) = between.take() {
                    work();
                }
                terminal.write_all(answer.as_bytes()).unwrap();
                next = answers.next();
            }
        }
        (child.wait().unwrap().code().unwrap(), shown)
    }
    fn run(&self, args: &[&str]) -> (i32, String) {
        let said = self.command(args).stdin(Stdio::null()).output().unwrap();
        let text = [said.stdout, said.stderr].concat();
        (said.status.code().unwrap(), String::from_utf8(text).unwrap())
    }
    /// The token that a tool server gets, and the log of the gateway.
    fn given(&self, name: &str) -> (String, String) {
        let key = self.0.join(".config/consent-layer/service.key");
        // 32 bytes that differ, in base64.
        fs::write(&key, "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=").unwrap();
        fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
        let (config, got) = (self.0.join("consent.config.json"), self.0.join("got"));
        let _ = fs::remove_file(&got);
        let server = serde_json::json!({
            "name": "github", "command": "/bin/sh", "args": ["-c", "printf %s \"$T\" > got"],
            "env": { "T": { "vault": name } },
        });
        let config_text = serde_json::json!({ "servers": [server], "api_url": "http://127.0.0.1:9" });
        fs::write(&config, config_text.to_string()).unwrap();
        let (_, log) = self.run(&["--config", config.to_str().unwrap()]);
        (fs::read_to_string(got).unwrap_or_default(), log)
    }
}

#[test]
fn without_a_keychain_or_a_terminal_nothing_is_saved() {
    let home = Home::new("none");
    let (code, said) = home.run(&["vault", "set", "github"]);
    assert_eq!((code, said.contains("needs a terminal")), (1, true), "{said}");
    #[cfg(target_os = "linux")]
    {
        let bus = format!("unix:path={}/nothing", home.0.display());
        let pty = openpty(None, None).unwrap();
        let mut terminal = File::from(pty.master);
        let mut child = home
            .command(&["vault", "set", "github"])
            .env("DBUS_SESSION_BUS_ADDRESS", bus)
            .stdin(Stdio::from(pty.slave))
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(500));
        terminal.write_all(format!("{TOKEN}\r").as_bytes()).unwrap();
        let mut said = String::new();
        child.stderr.take().unwrap().read_to_string(&mut said).unwrap();
        assert!(!child.wait().unwrap().success());
        assert!(said.contains("the keychain of the system does not answer"), "{said}");
        assert!(!said.contains(TOKEN));
    }
    assert!(!home.vault().exists());
}

#[test]
fn a_signal_at_the_question_gives_the_terminal_back() {
    use nix::sys::{signal, termios};
    let home = Home::new("signal");
    let pty = openpty(None, None).unwrap();
    let echo = || termios::tcgetattr(&pty.slave).unwrap().local_flags.contains(termios::LocalFlags::ECHO);
    let end = || Stdio::from(pty.slave.try_clone().unwrap());
    // A terminal reads what it shows. macOS waits for that before it changes the terminal.
    let mut screen = File::from(pty.master);
    std::thread::spawn(move || std::io::copy(&mut screen, &mut std::io::sink()));
    for name in [signal::SIGTERM, signal::SIGHUP] {
        let mut child = home.command(&["vault", "set", "github"]).stdin(end()).stdout(end()).spawn().unwrap();
        let start = std::time::Instant::now();
        while echo() {
            assert!(start.elapsed().as_secs() < 10);
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        signal::kill(nix::unistd::Pid::from_raw(child.id().cast_signed()), name).unwrap();
        assert!(!child.wait().unwrap().success());
        assert!(echo());
    }
    assert!(!home.vault().exists());
}

#[test]
#[ignore = "needs the keychain of infra/test-vault.sh"]
fn a_token_goes_in_and_to_its_server_only() {
    assert!(std::env::var("TEST_KEYCHAIN").is_ok(), "this is not for your own keychain");
    let home = Home::new("real");
    let paste = "It is not shown: ";
    let token = format!("{TOKEN}\r");

    // Ctrl-C and Ctrl-D save nothing.
    for key in ["\x03", "\x04"] {
        let (code, _) = home.typed(&["vault", "set", "github"], &[(paste, key)]);
        assert_eq!((code, home.vault().exists()), (130, false));
    }

    let (code, said) = home.typed(&["vault", "set", "github"], &[(paste, &token)]);
    assert_eq!(code, 0, "{said}");
    assert!(said.contains("Saved.") && !said.contains(TOKEN), "{said}");
    let file = fs::read_to_string(home.vault()).unwrap();
    assert!(!file.contains(TOKEN));
    assert_eq!(fs::metadata(home.vault()).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(home.run(&["vault", "list"]), (0, "github\n".into()));

    let (given, log) = home.given("github");
    assert_eq!(given, TOKEN, "{log}");
    assert!(!log.contains(TOKEN), "{log}");

    // Two terminals at the same time: neither loses what the other one did.
    let last = |name: &str, between: &dyn Fn()| {
        home.typed_after(&["vault", "set", name], &[(paste, "x\r")], between)
    };
    let (code, _) = last("a", &|| {
        home.typed(&["vault", "set", "b"], &[(paste, "x\r")]);
    });
    assert_eq!((code, home.run(&["vault", "list"]).1), (0, "a\nb\ngithub\n".into()));
    let (code, _) = last("c", &|| {
        home.typed(&["vault", "remove", "a"], &[("Type remove", "remove\r")]);
    });
    assert_eq!((code, home.run(&["vault", "list"]).1), (0, "b\nc\ngithub\n".into()));
    let (code, said) = last("d", &|| {
        home.typed(&["vault", "set", "d"], &[(paste, "x\r")]);
    });
    assert!(code == 1 && said.contains("another command just saved"), "{said}");
    for name in ["b", "c", "d"] {
        home.typed(&["vault", "remove", name], &[("Type remove", "remove\r")]);
    }
    let file = fs::read_to_string(home.vault()).unwrap();

    // Another word changes nothing.
    let (code, _) = home.typed(&["vault", "set", "github"], &[("Type replace", "yes\r")]);
    assert_eq!((code, fs::read_to_string(home.vault()).unwrap()), (0, file));
    let (code, _) =
        home.typed(&["vault", "set", "github"], &[("Type replace", "replace\r"), (paste, "second\r")]);
    assert_eq!((code, home.given("github").0), (0, "second".into()));

    // Nobody can give a server the token of another one by a change of the file.
    home.typed(&["vault", "set", "mail"], &[(paste, "for mail\r")]);
    let own = fs::read_to_string(home.vault()).unwrap();
    let mut changed: serde_json::Value = serde_json::from_str(&own).unwrap();
    changed["tokens"]["mail"] = changed["tokens"]["github"].clone();
    fs::write(home.vault(), changed.to_string()).unwrap();
    let (given, log) = home.given("mail");
    assert_eq!(given, "");
    assert!(log.contains("it was changed"), "{log}");
    fs::write(home.vault(), &own).unwrap();
    assert_eq!(home.given("mail").0, "for mail");

    let (code, _) = home.typed(&["vault", "remove", "github"], &[("Type remove", "remove\r")]);
    assert_eq!((code, home.run(&["vault", "list"]).1), (0, "mail\n".into()));
    home.typed(&["vault", "remove", "mail"], &[("Type remove", "remove\r")]);
    assert_eq!(home.run(&["vault", "list"]).1, "The vault is empty.\n");
    // With the last token its key goes too, so an old copy of the file opens nothing.
    fs::write(home.vault(), &own).unwrap();
    let (given, log) = home.given("mail");
    assert_eq!(given, "");
    assert!(log.contains("no key for this vault"), "{log}");
}

mod api;
mod checks;
mod commands;
mod config;
mod conformance;
mod decide;
mod files;
mod gateway;
mod js;
mod keys;
mod log;
mod manifest;
mod name;
mod paths;
mod policy;
mod provenance;
mod shell;
mod stores;
mod tools;
mod trust;
mod upstream;
mod vault;
mod web;

use crate::config::{Server, Setting, Token};
use crate::log::log;
use serde_json::json;
use std::pin::Pin;
use std::process::ExitCode;
use std::sync::Arc;
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, ReadBuf};
use tokio::sync::Notify;

/// Yours, also if the environment does not say it.
pub fn home() -> String {
    let named = std::env::var("HOME").ok().filter(|it| it.starts_with('/'));
    let known = || nix::unistd::User::from_uid(nix::unistd::getuid()).ok().flatten();
    named.or_else(|| Some(known()?.dir.to_string_lossy().into_owned())).unwrap_or_else(|| "/".into())
}
fn env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args[..] {
        ["conformance"] => {
            conformance::run().expect("stdin and stdout");
            ExitCode::SUCCESS
        }
        ["vault", ref what @ ..] => vault::main(what),
        ["--help" | "-h"] => {
            println!("{HELP}");
            ExitCode::SUCCESS
        }
        ref args => match run(args) {
            Ok(()) => ExitCode::SUCCESS,
            Err(why) => {
                log("error", "gateway_failed", json!({ "error": why }));
                ExitCode::FAILURE
            }
        },
    }
}
const HELP: &str = "Consent Layer's MCP gateway as one small program.

  consent-layer-daemon [--config <file>] [--cwd <folder>]
      Your MCP client starts this. The config is consent.config.json by default.
  consent-layer-daemon vault set <name>
  consent-layer-daemon vault list
  consent-layer-daemon vault remove <name>
      The tokens of your tool servers, encrypted with a key from the keychain of the system.";

/// Only these of our environment go to a tool server, and what the config gives it.
const INHERITED: [&str; 6] = ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];
fn launch(server: &Server, cwd: &str, home: &str) -> Result<upstream::Launch, String> {
    let Some(command) = &server.command else {
        return Err(format!(
            "server \"{}\": this program starts tool servers on this computer only. Use the TypeScript gateway for a remote (url) server.",
            server.name
        ));
    };
    let mut own = Vec::new();
    let mut tokens = Vec::new();
    for (name, setting) in server.env.iter().flatten() {
        let what = format!("server \"{}\", {name}", server.name);
        let value = match setting {
            Setting::Text(text) => text.clone(),
            Setting::Token(it) => {
                let token = match it {
                    Token::File(file) => keys::tool_token(&what, file, &env, home)?,
                    Token::Vault(name) => {
                        vault::Vault::load(&env, home)?.token(name).map_err(|why| format!("{what}: {why}"))?
                    }
                };
                tokens.push(token.clone());
                token
            }
        };
        own.push((name.clone(), value));
    }
    let inherited = INHERITED.iter().filter_map(|it| Some(((*it).to_owned(), env(it)?)));
    Ok(upstream::Launch {
        name: server.name.clone(),
        command: command.clone(),
        args: server.args.clone().unwrap_or_default(),
        env: inherited.chain(own).collect(),
        cwd: cwd.into(),
        timeout: std::time::Duration::from_secs(server.timeout_sec.unwrap_or(60).into()),
        tokens,
    })
}

/// Our stdin. The library goes on with the calls that run after its end, but then the client is gone.
struct Input {
    stdin: tokio::io::Stdin,
    ended: Arc<Notify>,
}
impl AsyncRead for Input {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let free = buf.remaining();
        let read = Pin::new(&mut self.stdin).poll_read(cx, buf);
        if read.is_ready() && free > 0 && buf.remaining() == free {
            self.ended.notify_one();
        }
        read
    }
}

/// This program's file, and the link that started it if there is one.
fn own_program() -> Result<Vec<String>, String> {
    let exe = std::env::current_exe().map_err(|err| format!("cannot find this program: {err}"))?;
    let here = std::env::current_dir().unwrap_or_default();
    let typed = std::env::args_os().next().unwrap_or_default();
    // Without a slash, it was looked for in PATH.
    let typed = match typed.to_string_lossy().contains('/') {
        true => Some(here.join(typed)),
        false => std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .map(|dir| here.join(dir).join(&typed))
            .find(|it| it.is_file()),
    };
    let mut own = vec![js::resolve(&[&exe.to_string_lossy()])];
    if let Some(it) = typed.map(|it| js::resolve(&[&it.to_string_lossy()])).filter(|it| *it != own[0]) {
        own.push(it);
    }
    Ok(own)
}

fn run(args: &[&str]) -> Result<(), String> {
    let (mut file, mut cwd) = (env("CONSENT_CONFIG").unwrap_or_else(|| "consent.config.json".into()), None);
    for pair in args.chunks(2) {
        match *pair {
            ["--config", value] => file = value.into(),
            ["--cwd", value] => cwd = Some(value.to_owned()),
            _ => return Err(format!("unknown arguments\n{HELP}")),
        }
    }
    if env("CONSENT_APPROVER_SECRET").is_some() {
        return Err("CONSENT_APPROVER_SECRET is in the environment of the gateway. Remove it: whoever has it can approve, and an agent may read the environment.".into());
    }
    let home = home();
    let (secret, warning) = keys::service_secret(&env, &home)?;
    if let Some(message) = warning {
        log("warn", "dev_secret_in_env", json!({ "message": message }));
    }
    let loaded = config::load(&file, &env, &home)?;
    if loaded.config.registry.is_some() {
        return Err("registry: this program does not know it, and would start a revoked server. Use the TypeScript gateway, or delete \"registry\" from the config.".into());
    }
    if let Some(message) = &loaded.warning {
        log("error", "config_holds_secrets", json!({ "message": message }));
    }
    let cwd = cwd.unwrap_or_else(|| loaded.dir.clone());
    if !cwd.starts_with('/') {
        return Err("--cwd: use an absolute path".into());
    }
    let own = own_program()?;
    let config = &loaded.config;
    let names: Vec<_> = config.servers.iter().map(|it| it.name.clone()).collect();
    let (api_url, kill_switch) = (config.api_url.clone(), config.kill_switch);
    let options = gateway::Options {
        id: stores::gateway_id(&config.state_dir)?,
        api: api::Api::new(&config.api_url, secret.clone())?,
        own: config::own_manifests(config)?,
        paths: config::protected_paths(&loaded, &env, &home, &cwd, &own)?,
        proposals: stores::Proposals::open(&config.state_dir)?,
        pins: stores::Pins::open(&config.state_dir),
        servers: config.servers.iter().map(|it| launch(it, &cwd, &home)).collect::<Result<_, _>>()?,
        secret,
        loaded,
    };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build();
    let runtime = runtime.map_err(|err| err.to_string())?;
    let ended = runtime.block_on(async {
        use tokio::signal::unix::{SignalKind, signal};
        let mut end = signal(SignalKind::terminate()).map_err(|err| err.to_string())?;
        let mut stop = signal(SignalKind::interrupt()).map_err(|err| err.to_string())?;
        let gateway = gateway::Gateway::start(options).await;
        log(
            "info",
            "gateway_ready",
            json!({
                "servers": names, "api_url": api_url, "kill_switch": kill_switch,
            }),
        );
        let front = gateway::Front(gateway.clone());
        // On its own: while the gateway stops, the calls that run still answer the client.
        let ended = Arc::new(Notify::new());
        let over = ended.clone();
        let client = tokio::spawn(async move {
            let (stdin, stdout) = rmcp::transport::stdio();
            match rmcp::serve_server(front, (Input { stdin, ended: over }, stdout)).await {
                Ok(served) => drop(served.waiting().await),
                Err(err) => {
                    log("error", "client_failed", json!({ "error": js::head(&err.to_string(), 300) }))
                }
            }
        });
        tokio::select! {
            _ = client => {}
            () = ended.notified() => {}
            _ = end.recv() => {}
            _ = stop.recv() => {}
        }
        gateway.stop().await;
        Ok(())
    });
    // A thread still waits for stdin, and would hold the program.
    runtime.shutdown_background();
    ended
}

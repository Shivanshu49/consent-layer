mod checks;
mod commands;
mod config;
mod conformance;
mod decide;
mod files;
mod js;
mod keys;
mod manifest;
mod name;
mod paths;
mod policy;
mod shell;
mod tools;
mod trust;
mod vault;
mod web;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["conformance"] {
        conformance::run().expect("stdin and stdout");
    }
}

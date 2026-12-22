mod assignments;
mod client;
mod discovery;
mod identity;
mod local;
mod node;
mod profile;
mod pull;
mod seeding;
mod swarm;
mod verify;

use clap::{Args, Parser, Subcommand};
use client::Registry;
use std::{path::PathBuf, process::ExitCode};

#[derive(Parser)]
#[command(version, about = "Coordinate open-weight model preservation")]
struct Cli {
    /// Private identity path. Defaults to .weight-index.key in your home directory.
    #[arg(long, global = true)]
    key: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Create a new identity without overwriting an existing key.
    Init,
    /// Download a model from mirrors, Hugging Face or people sharing it. No signing key needed.
    Pull(pull::Options),
    /// Let other people download a model you have. Off until you run this. They see your IP address.
    Share(pull::Share),
    /// Search the live catalog by repository and estimated GPU memory.
    Search(pull::Search),
    /// Hash local model files in place against the public catalog. No uploads.
    Scan(discovery::Scan),
    /// Check GitHub Releases and install a checksum-verified binary.
    Update {
        #[arg(long)]
        check: bool,
    },
    /// Submit a public HTTPS directory for independent verification.
    AdvertiseMirror {
        #[arg(long)]
        registry: String,
        #[arg(long)]
        snapshot: String,
        #[arg(long)]
        url: String,
    },
    /// Register this public key and its storage budget.
    Register(Budget),
    /// Change the budget. Use zero to pause new assignments.
    Capacity(Budget),
    /// Check a pinned snapshot locally and prove possession of its sampled ranges.
    Verify(verify::Options),
    /// Manage public attribution of future proofs. Private by default.
    Profile {
        #[arg(long)]
        registry: String,
        #[arg(value_enum)]
        action: profile::Action,
    },
    /// Report an existing external public DHT seed for one hour. Peers see your address.
    ReportSeeding {
        #[arg(long)]
        registry: String,
        #[arg(long)]
        snapshot: String,
        /// Full lowercase v2 SHA-256 infohash from the external client.
        #[arg(long)]
        infohash: String,
    },
    /// Withdraw a report. This does not control the external client.
    StopSeeding {
        #[arg(long)]
        registry: String,
        #[arg(long)]
        snapshot: String,
    },
    /// List current plans and snapshots that fit the remaining budget.
    Recommend {
        #[arg(long)]
        registry: String,
    },
    /// Plan to preserve a current snapshot within 48 hours.
    Reserve {
        #[arg(long)]
        registry: String,
        #[arg(long)]
        snapshot: String,
    },
    /// Release a reservation made by this key.
    Release {
        #[arg(long)]
        registry: String,
        #[arg(long)]
        reservation: String,
    },
    /// Show what this node holds, its verified copies and what is safe to drop.
    Holdings {
        #[arg(long)]
        registry: String,
    },
    /// Tell the registry you deleted your copy. It stops counting at once.
    Withdraw {
        #[arg(long)]
        registry: String,
        #[arg(long)]
        snapshot: String,
    },
    /// Make room for a model you want to run. Drops only copies at least three others keep.
    Use {
        #[arg(long)]
        registry: String,
        /// Hugging Face repository id, such as org/name.
        repo: String,
        /// Your node folder. Each model goes in its own subfolder.
        #[arg(long)]
        root: Option<PathBuf>,
        /// Drop the listed copies without asking.
        #[arg(long)]
        yes: bool,
    },
    /// Stop protecting a model you no longer run. It stays on the node.
    Unuse {
        /// Hugging Face repository id, such as org/name.
        repo: String,
    },
}

#[derive(Args)]
struct Budget {
    /// Registry origin, such as http://127.0.0.1:3000 for development.
    #[arg(long)]
    registry: String,
    /// Storage available in bytes.
    #[arg(long, value_parser = clap::value_parser!(u64).range(0..=9_007_199_254_740_991))]
    bytes: u64,
}

fn run(cli: Cli) -> Result<(), &'static str> {
    if let Command::Pull(options) = cli.command {
        return pull::run(options);
    }
    match cli.command {
        Command::Search(options) => return pull::search(options),
        Command::Share(options) => return pull::share(options),
        Command::Scan(options) => return discovery::scan(options),
        Command::Update { check } => return discovery::update(check),
        _ => {}
    }
    let key_path = cli
        .key
        .or_else(|| std::env::home_dir().map(|home| home.join(".weight-index.key")))
        .ok_or("No home directory. Specify --key.")?;
    let load = || identity::load(&key_path).map_err(|_| "Cannot load private key.");
    let (path, budget, expected) = match cli.command {
        Command::Pull(_)
        | Command::Share(_)
        | Command::Search(_)
        | Command::Scan(_)
        | Command::Update { .. } => {
            unreachable!()
        }
        Command::AdvertiseMirror {
            registry,
            snapshot,
            url,
        } => {
            if !weight_index::catalog::valid_id(&snapshot) {
                return Err("Invalid snapshot.");
            }
            let response = Registry::new(&registry, &load()?)?.post(
                "/api/mirrors",
                &serde_json::json!({"snapshot_id":snapshot,"mirror_url":url}),
            )?;
            if response.status().as_u16() != 202 {
                return Err("Mirror advertisement declined. Check eligibility, identity and URL.");
            }
            println!("Pending independent verification.");
            return Ok(());
        }
        Command::Init => {
            let key = identity::create(&key_path)
                .map_err(|_| "Cannot create key. Choose an unused private path with --key.")?;
            println!("Public key {}", hex::encode(key.verifying_key().to_bytes()));
            return Ok(());
        }
        Command::Profile { registry, action } => {
            return profile::run(&Registry::new(&registry, &load()?)?, action);
        }
        Command::ReportSeeding {
            registry,
            snapshot,
            infohash,
        } => {
            return seeding::report(
                &Registry::new(&registry, &load()?)?,
                snapshot,
                Some(infohash),
            );
        }
        Command::StopSeeding { registry, snapshot } => {
            return seeding::report(&Registry::new(&registry, &load()?)?, snapshot, None);
        }
        Command::Recommend { registry } => {
            return assignments::recommend(&Registry::new(&registry, &load()?)?);
        }
        Command::Reserve { registry, snapshot } => {
            return assignments::reserve(&Registry::new(&registry, &load()?)?, snapshot);
        }
        Command::Release {
            registry,
            reservation,
        } => return assignments::release(&Registry::new(&registry, &load()?)?, reservation),
        Command::Holdings { registry } => {
            return node::holdings(
                &Registry::new(&registry, &load()?)?,
                &key_path.with_extension("in-use"),
            );
        }
        Command::Withdraw { registry, snapshot } => {
            node::withdraw(&Registry::new(&registry, &load()?)?, &snapshot, None)?;
            println!("Withdrawn. Delete the files now; this copy no longer counts.");
            return Ok(());
        }
        Command::Use {
            registry,
            repo,
            root,
            yes,
        } => {
            let in_use = key_path.with_extension("in-use");
            return node::use_model(
                &Registry::new(&registry, &load()?)?,
                node::UseOptions {
                    repo: &repo,
                    root: root.as_deref(),
                    yes,
                    in_use: &in_use,
                    registry: &registry,
                },
            );
        }
        Command::Unuse { repo } => return node::unuse(&key_path.with_extension("in-use"), &repo),
        Command::Verify(options) => {
            let key = identity::load(&key_path).map_err(|_| "Cannot load private key.")?;
            return verify::run(options, &key);
        }
        Command::Register(b) if b.bytes == 0 => {
            return Err("Registration requires a positive capacity.");
        }
        Command::Register(b) => ("/api/nodes/register", b, 201),
        Command::Capacity(b) => ("/api/nodes/capacity", b, 200),
    };
    let key = identity::load(&key_path)
        .map_err(|_| "Cannot load private key. Check the path and permissions.")?;
    let mut response = Registry::new(&budget.registry, &key)?
        .post(path, &serde_json::json!({"capacity_bytes":budget.bytes}))?;
    match response.status().as_u16() {
        code if code == expected => (),
        401 => return Err("Identity rejected. Check the key, registry and clock."),
        409 => return Err("Request conflict. For an existing identity use capacity."),
        429 => return Err("Rate limited. Retry later."),
        _ => return Err("Registry refused the request."),
    }
    let invalid = "Invalid registry response.";
    let data = response
        .body_mut()
        .with_config()
        .limit(4096)
        .read_to_vec()
        .map_err(|_| invalid)?;
    let result: serde_json::Value = serde_json::from_slice(&data).map_err(|_| invalid)?;
    if result["capacity_bytes"].as_u64() != Some(budget.bytes) || result["auth_method"] != "ed25519"
    {
        return Err(invalid);
    }
    println!("Storage budget saved ({} bytes).", budget.bytes);
    Ok(())
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

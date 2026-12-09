//! Home Cinema Ambilight for TVs: reads the picture of an HDMI capture card (e.g. between a
//! Fire TV stick and the TV) and drives the lights in the room from it.

mod capture;
mod config;
mod output;

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use ambilight_core::layout::Placement;
use ambilight_core::light::Address;
use ambilight_core::scanner::Scanner;
use clap::{Parser, Subcommand};
use tokio::sync::watch;

use crate::capture::Pipeline;
use crate::config::Config;

#[derive(Parser)]
#[command(version, about = "Ambilight for your TV: syncs LED lights with the picture of an HDMI capture card.")]
struct Cli {
    /// Configuration file.
    #[arg(short, long, default_value = config::DEFAULT_PATH)]
    config: PathBuf,
    /// Print the colors in the terminal instead of sending them to the lights.
    #[arg(long)]
    dry_run: bool,
    /// Log more details.
    #[arg(short, long)]
    verbose: bool,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// List nearby Bluetooth devices, to find the id of your LED controller.
    Scan,
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    init_logging(cli.verbose);

    let result = match cli.command {
        Some(Command::Scan) => scan().await,
        None => run(&cli).await,
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            tracing::error!("{e}");
            ExitCode::FAILURE
        }
    }
}

fn init_logging(verbose: bool) {
    let level = if verbose { tracing::Level::DEBUG } else { tracing::Level::INFO };
    let builder = tracing_subscriber::fmt()
        .with_max_level(level)
        .with_target(false)
        .with_writer(std::io::stderr);
    // The journal adds its own timestamps.
    if std::env::var_os("JOURNAL_STREAM").is_some() {
        builder.without_time().init();
    } else {
        builder.init();
    }
}

async fn scan() -> Result<(), String> {
    let scanner = Scanner::try_create().await.map_err(|e| e.to_string())?;
    eprintln!("Scanning for Bluetooth devices, make sure your lights are switched on ...");
    let devices = scanner.scan().await.map_err(|e| e.to_string())?;
    println!("{:<40} {:<24} SIGNAL", "ID", "NAME");
    for device in devices {
        // macOS hides addresses; its ids are what has to go into the configuration there.
        let id = if device.address.trim_start_matches(['0', ':']).is_empty() { device.id } else { device.address };
        let signal = device.rssi.map_or("-".to_owned(), |rssi| format!("{rssi} dBm"));
        println!("{id:<40} {:<24} {signal}", device.name);
    }
    Ok(())
}

async fn run(cli: &Cli) -> Result<(), String> {
    let config = Config::load(&cli.config)?;
    capture::check_ffmpeg()?;

    let mut labels: Vec<String> = config.lights.iter().map(|l| l.label()).collect();
    let mut zones: Vec<_> = config.lights.iter().map(|l| l.placement.regions()).collect();
    if config.lights.is_empty() {
        if !cli.dry_run {
            return Err(format!(
                "No lights configured. Add them to {} (see `ambilight-hdmi scan`).",
                cli.config.display()
            ));
        }
        // Preview the whole picture.
        labels.push("picture".to_owned());
        zones.push(Placement::default().regions());
    }

    let pipeline = Pipeline::new(config.colors, config.brightness, zones);
    let (senders, receivers): (Vec<_>, Vec<_>) =
        labels.iter().map(|_| watch::channel(Vec::new())).unzip();

    let capture_config = config.clone();
    std::thread::spawn(move || capture::run(&capture_config, pipeline, senders));

    let (stop, shutdown) = watch::channel(false);
    tokio::spawn(async move {
        wait_for_signal().await;
        tracing::info!("stopping");
        let _ = stop.send(true);
    });

    if cli.dry_run {
        output::print(labels, receivers, shutdown).await;
        return Ok(());
    }

    let needs_bluetooth = config.lights.iter().any(|l| matches!(l.address, Address::Bluetooth { .. }));
    let scanner = if needs_bluetooth {
        Some(Arc::new(Scanner::try_create().await.map_err(|e| format!("Bluetooth: {e}"))?))
    } else {
        None
    };

    let tasks: Vec<_> = config
        .lights
        .into_iter()
        .zip(labels)
        .zip(receivers)
        .map(|((light, label), colors)| {
            tokio::spawn(output::drive(label, light.address, scanner.clone(), colors, shutdown.clone()))
        })
        .collect();
    for task in tasks {
        let _ = task.await;
    }
    Ok(())
}

/// Resolves on Ctrl+C or, on Unix, when systemd stops the service (SIGTERM).
async fn wait_for_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut terminate) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = terminate.recv() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
